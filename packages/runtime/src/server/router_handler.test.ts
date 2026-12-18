import {buildSchema} from 'graphql';
import {expect, it, vi} from 'vite-plus/test';
import {PastoriaEnvironment} from './environment.js';
import {createRouterHandler, type RouteHandler} from './router_handler.js';

function setup(apiRoutes: Record<string, RouteHandler> = {}) {
  const createContext = vi.fn((_req: Request) => ({}));
  const load = vi.fn(async () => null);
  const handler = createRouterHandler(
    ['/hello/:name'],
    () => null,
    load,
    () => () => 'Hello!',
    null,
    new PastoriaEnvironment({
      schema: buildSchema('type Query { greeting: String }'),
      createContext,
      allowPlainTextQuery: (req) =>
        req.headers.get('authorization') === 'trusted',
    }),
    {saved: '{ __typename }'},
    undefined,
    apiRoutes,
  );
  return {handler, createContext, load};
}

it('streams HTML and passes the full request URL and query to the router', async () => {
  const {handler, createContext, load} = setup();
  const req = new Request('https://example.com/hello/A?tab=details');
  const response = await handler(req);
  expect(createContext).toHaveBeenCalledWith(req);
  expect(load).toHaveBeenCalledWith(expect.anything(), req.url);
  expect(response.headers.get('content-type')).toContain('text/html');
  expect(response.body).toBeInstanceOf(ReadableStream);
  expect(await response.text()).toContain('Hello!');
});

it('passes decoded params and a readable request to the matching API only', async () => {
  const {handler} = setup({
    '/api/:name': async (req, params) =>
      Response.json({name: params.name, body: await req.text()}, {status: 201}),
  });
  const url = 'https://example.com/api/A%20B';
  const response = await handler(
    new Request(url + '?x=1', {method: 'POST', body: 'hi'}),
  );
  expect(response.status).toBe(201);
  expect(await response.json()).toEqual({name: 'A B', body: 'hi'});
  expect((await handler(new Request(url, {method: 'HEAD'}))).body).toBeNull();
  expect((await handler(new Request(url + '/extra'))).status).toBe(404);
  expect((await handler(new Request(url + '%'))).status).toBe(400);
});

function post(body: string, authorization = '') {
  return new Request('https://example.com/api/graphql', {
    method: 'POST',
    headers: {'content-type': 'application/json; charset=utf-8', authorization},
    body,
  });
}

it('enforces persisted queries and passes Web Requests to production hooks', async () => {
  vi.stubEnv('NODE_ENV', 'production');
  try {
    const {handler, createContext} = setup();
    const plain = JSON.stringify({query: '{ __typename }'});
    expect(await (await handler(post(plain))).json()).toHaveProperty('errors');
    for (const request of [
      post(plain, 'trusted'),
      post(JSON.stringify({extensions: {'pastoria-id': 'saved'}})),
    ]) {
      const response = await handler(request);
      expect(await response.json()).toEqual({data: {__typename: 'Query'}});
      expect(createContext).toHaveBeenCalledWith(request);
    }
    expect(
      (await handler(new Request('https://example.com/api/graphql'))).status,
    ).toBe(404);
  } finally {
    vi.unstubAllEnvs();
  }
});

it('rejects invalid, oversized and unknown GraphQL requests', async () => {
  const {handler} = setup();
  expect((await handler(post('{'))).status).toBe(400);
  expect((await handler(post(' '.repeat(102401)))).status).toBe(413);
  expect(
    (await handler(post('{"extensions":{"pastoria-id":"constructor"}}')))
      .status,
  ).toBe(400);
});
