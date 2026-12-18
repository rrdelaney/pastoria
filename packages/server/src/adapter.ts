import type {FetchHandler} from '@pastoria/runtime/server';
import type {IncomingMessage, ServerResponse} from 'node:http';
import {Readable} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import {TLSSocket} from 'node:tls';

export function toNodeHandler(
  handler: FetchHandler | ((request: Request) => Response),
) {
  return async (
    req: IncomingMessage,
    res: ServerResponse,
    next?: (error?: unknown) => void,
  ) => {
    const controller = new AbortController();
    res.once('close', () => {
      if (!res.writableEnded) controller.abort();
    });

    try {
      const headers = new Headers();
      for (const [key, value] of Object.entries(req.headers)) {
        if (Array.isArray(value)) {
          for (const item of value) headers.append(key, item);
        } else if (value !== undefined) headers.set(key, value);
      }
      const protocol = req.socket instanceof TLSSocket ? 'https' : 'http';
      const origin = new URL(`${protocol}://${req.headers.host ?? 'localhost'}`)
        .origin;
      const init: RequestInit & {duplex?: 'half'} = {
        method: req.method,
        headers,
        signal: controller.signal,
      };
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        init.body = Readable.toWeb(req) as ReadableStream<Uint8Array>;
        init.duplex = 'half';
      }
      const request = new Request(origin + (req.url ?? '/'), init);
      // Only unmatched routes fall through. Preserve intentional API 404s.
      let missed = false;
      const response = await handler(request, () => {
        missed = true;
        return new Response(null, {status: 404});
      });
      if (missed && next) return next();

      res.statusCode = response.status;
      response.headers.forEach((value, name) => {
        if (name !== 'set-cookie') res.setHeader(name, value);
      });
      const cookies = response.headers.getSetCookie();
      if (cookies.length) res.setHeader('set-cookie', cookies);
      if (response.body && req.method !== 'HEAD') {
        await pipeline(response.body, res);
      } else {
        res.end();
      }
    } catch (error) {
      if (controller.signal.aborted) return;
      if (next) return next(error);
      console.error(error);
      if (res.headersSent) res.destroy();
      else res.writeHead(500).end('Internal Server Error');
    }
  };
}
