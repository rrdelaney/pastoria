import {createServer} from 'node:http';
import {once} from 'node:events';
import {expect, it} from 'vite-plus/test';
import {toNodeHandler} from './adapter.js';

it('bridges request bodies, separate cookies and intentional 404s with middleware fallback', async () => {
  const handler = toNodeHandler(async (request, fallback) => {
    if (new URL(request.url).pathname === '/asset') return fallback!();
    const headers = new Headers();
    headers.append('Set-Cookie', 'a=1');
    headers.append('Set-Cookie', 'b=2');
    return new Response(await request.text(), {status: 404, headers});
  });
  const server = createServer((req, res) => {
    void handler(req, res, () => res.end('static'));
  });
  server.listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw Error('No server port');
    const url = 'http://127.0.0.1:' + address.port;
    const response = await fetch(url, {method: 'POST', body: 'echo'});
    expect(response.status).toBe(404);
    expect(response.headers.getSetCookie()).toEqual(['a=1', 'b=2']);
    expect(await response.text()).toBe('echo');
    expect(await (await fetch(url + '/asset')).text()).toBe('static');
  } finally {
    server.close();
  }
});
