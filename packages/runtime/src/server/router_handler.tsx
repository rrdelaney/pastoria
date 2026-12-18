import {createRouter} from 'radix3';
import {DocumentNode, execute, parse, specifiedRules, validate} from 'graphql';
import {ComponentType, PropsWithChildren} from 'react';
import {renderToReadableStream} from 'react-dom/server';
import {
  createOperationDescriptor,
  GraphQLResponse,
  GraphQLSingularResponse,
  OperationDescriptor,
  PayloadData,
  PreloadableQueryRegistry,
} from 'relay-runtime';
import type {Manifest} from 'vite-plus';
import {z} from 'zod/v4-mini';
import {
  AnyPreloadedEntryPoint,
  AnyPreloadedQuery,
  EnvironmentProvider,
  PASTORIA_ID_EXTENSION,
  RouterOps,
} from '../relay_client_environment.js';
import {graphiqlScript} from './graphiql.js';
import {createServerEnvironment} from './relay_server_environment.js';
import {PastoriaEnvironment} from './environment.js';

type SrcOfModuleId = (id: string) => string | null;
type AppComponent = ComponentType<PropsWithChildren<{}>>;
type RouterRootComponent = ComponentType<{
  preloadModules?: string[];
  preloadStylesheets?: string[];
  App?: AppComponent | null;
}>;
type CreateRouterRootFn = (
  initialEntryPoint: AnyPreloadedEntryPoint | null,
  provider: EnvironmentProvider,
  initialPath?: string,
) => RouterRootComponent;
type LoadEntryPointFn = (
  provider: EnvironmentProvider,
  initialPath?: string,
) => Promise<AnyPreloadedEntryPoint | null>;

const jsonSchema = z.record(z.string(), z.json());

const requestSchema = z.object({
  query: z.nullish(z.string()),
  operationName: z.pipe(
    z.nullish(z.string()),
    z.transform((op) => (op ? op : undefined)),
  ),
  variables: z.nullish(jsonSchema),
  extensions: z.nullish(jsonSchema),
});

export type RouteHandler = (
  request: Request,
  params: Record<string, string>,
) => Response | Promise<Response>;

export type FetchHandler = (
  request: Request,
  onNotFound?: () => Response,
) => Promise<Response>;

function isProduction() {
  return (
    typeof process === 'undefined' || process.env.NODE_ENV === 'production'
  );
}

// Bound GraphQL requests even when the client omits Content-Length.
const maxGraphQLBytes = 100 * 1024;

async function readGraphQLBody(request: Request) {
  const reader = request.body?.getReader();
  if (!reader) return new Response('Invalid JSON', {status: 400});
  const decoder = new TextDecoder();
  let text = '';
  let bytes = 0;
  try {
    while (true) {
      const {done, value} = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxGraphQLBytes) {
        void reader.cancel();
        return new Response('Payload Too Large', {status: 413});
      }
      text += decoder.decode(value, {stream: true});
    }
    return requestSchema.safeParse(JSON.parse(text + decoder.decode()));
  } catch {
    return new Response('Invalid JSON', {status: 400});
  }
}

const htmlHeaders = {'Content-Type': 'text/html; charset=utf-8'};

function createGraphqlHandler(
  environment: PastoriaEnvironment,
  persistedQueries: Record<string, string>,
) {
  const parsedPersistedQueries: Record<string, DocumentNode> =
    Object.create(null);
  for (const [id, doc] of Object.entries(persistedQueries)) {
    try {
      parsedPersistedQueries[id] = parse(doc);
    } catch (e) {
      console.error(`Could not parse persisted query: ${id}`);
      console.error(e);
    }
  }

  return async (req: Request) => {
    const allowGraphiQL =
      !isProduction() || environment.enableGraphiQLInProduction;

    if (req.method === 'GET' && allowGraphiQL) {
      return new Response(graphiqlScript(), {headers: htmlHeaders});
    } else if (req.method !== 'POST') {
      return new Response('Not Found', {status: 404});
    }

    const contentType = req.headers.get('content-type');
    if (
      contentType?.split(';')[0]?.trim().toLowerCase() !== 'application/json'
    ) {
      return new Response(`Unsupported Content-Type: ${contentType}`, {
        status: 400,
      });
    }

    const requestDataResult = await readGraphQLBody(req);
    if (requestDataResult instanceof Response) return requestDataResult;
    if (requestDataResult.error != null) {
      return Response.json({
        errors: requestDataResult.error.issues,
      });
    }

    let {
      query: querySource,
      extensions: queryExtensions,
      operationName,
      variables,
    } = requestDataResult.data;

    let requestDocument: DocumentNode;
    if (typeof queryExtensions?.[PASTORIA_ID_EXTENSION] === 'string') {
      const persistedQueryId = queryExtensions?.[PASTORIA_ID_EXTENSION];
      if (parsedPersistedQueries[persistedQueryId] == null) {
        return new Response(
          `Unable to find persisted query: ${persistedQueryId}`,
          {status: 400},
        );
      }

      requestDocument = parsedPersistedQueries[persistedQueryId];
    } else if (querySource == null) {
      return new Response('Query is required.', {status: 400});
    } else {
      // If persistedQueriesOnlyInProduction is enabled, reject plain text
      // queries in production unless allowPlainTextQuery admits the request.
      if (
        isProduction() &&
        environment.persistedQueriesOnlyInProduction &&
        !(await environment.allowPlainTextQuery(req))
      ) {
        return Response.json({
          errors: [
            'Only persisted queries are allowed in production. Plain text queries are disabled.',
          ],
        });
      }

      try {
        requestDocument = parse(querySource);
      } catch (e) {
        return new Response(`Could not parse query: ${e as string}`, {
          status: 400,
        });
      }
    }

    const validationErrors = validate(
      environment.schema,
      requestDocument,
      specifiedRules,
    );
    if (validationErrors.length) {
      return Response.json({errors: validationErrors.map((e) => e.toString())});
    }

    const graphqlResponse = await execute({
      document: requestDocument,
      schema: environment.schema,
      operationName,
      contextValue: await environment.createContext(req),
      variableValues: variables,
      abortSignal: req.signal,
    });

    graphqlResponse.errors?.forEach((err) => {
      console.error(err);
    });

    return Response.json(graphqlResponse);
  };
}

function createReactHandler(
  srcOfModuleId: SrcOfModuleId,
  loadEntryPoint: LoadEntryPointFn,
  createAppFromEntryPoint: CreateRouterRootFn,
  App: AppComponent | null,
  environment: PastoriaEnvironment,
  persistedQueries: Record<string, string>,
  manifest?: Manifest | null,
) {
  return async (req: Request) => {
    const context = await environment.createContext(req);
    const provider = createServerEnvironment(
      req,
      environment.schema,
      persistedQueries,
      context,
    );

    const ep = await loadEntryPoint(provider, req.url);
    const ops = ep == null ? [] : await loadQueries(ep);
    const RouterApp = createAppFromEntryPoint(ep, provider, req.url);

    const {
      preloadModules,
      preloadStylesheets,
      bootstrapScriptContent,
      bootstrapModules,
    } = bootstrapScripts(srcOfModuleId, ep, ops, manifest);

    const stream = await renderToReadableStream(
      <RouterApp
        App={App}
        preloadModules={preloadModules}
        preloadStylesheets={preloadStylesheets}
      />,
      {
        bootstrapScriptContent,
        bootstrapModules,
        onError(err, {componentStack}) {
          console.error(`Error at: ${componentStack}:`, err);
        },
        signal: req.signal,
      },
    );
    return new Response(stream, {headers: htmlHeaders});
  };
}

export function createRouterHandler(
  routes: string[],
  srcOfModuleId: SrcOfModuleId,
  loadEntryPoint: LoadEntryPointFn,
  createAppFromEntryPoint: CreateRouterRootFn,
  App: AppComponent | null,
  environment: PastoriaEnvironment,
  persistedQueries: Record<string, string>,
  manifest?: Manifest | null,
  apiRoutes: Record<string, RouteHandler> = {},
): FetchHandler {
  const graphqlHandler = createGraphqlHandler(environment, persistedQueries);

  const reactHandler = createReactHandler(
    srcOfModuleId,
    loadEntryPoint,
    createAppFromEntryPoint,
    App,
    environment,
    persistedQueries,
    manifest,
  );

  const pages = createRouter();
  for (const path of routes) pages.insert(path, {});
  const api = createRouter<{handler: RouteHandler}>();
  for (const [path, handler] of Object.entries(apiRoutes)) {
    api.insert(path, {handler});
  }

  return async (request, onNotFound) => {
    const {pathname} = new URL(request.url);
    let response: Response;
    if (pathname === '/api/graphql' || pathname === '/api/graphql/') {
      response = await graphqlHandler(request);
    } else if (
      (request.method === 'GET' || request.method === 'HEAD') &&
      pages.lookup(pathname)
    ) {
      response = await reactHandler(request);
    } else {
      const match = api.lookup(pathname);
      if (!match) {
        return typeof onNotFound === 'function'
          ? onNotFound()
          : new Response('Not Found', {status: 404});
      }
      let params: Record<string, string>;
      try {
        params = Object.fromEntries(
          Object.entries(match.params ?? {}).map(([key, value]) => [
            key,
            decodeURIComponent(value),
          ]),
        );
      } catch {
        return new Response('Invalid path parameter', {status: 400});
      }
      response = await match.handler(request, params);
    }
    if (request.method === 'HEAD') {
      await response.body?.cancel();
      return new Response(null, response);
    }
    return response;
  };
}

async function loadQueries(entryPoint: AnyPreloadedEntryPoint) {
  const preloadedQueryOps: [OperationDescriptor, PayloadData][] = [];
  for (const query of Object.values(
    entryPoint?.queries ?? {},
  ) as AnyPreloadedQuery[]) {
    try {
      const payload = await ensureQueryFlushed(query);
      const concreteRequest =
        query.id == null ? null : PreloadableQueryRegistry.get(query.id);

      if (concreteRequest != null) {
        const desc = createOperationDescriptor(
          concreteRequest,
          query.variables,
        );

        preloadedQueryOps.push([
          desc,
          (payload as GraphQLSingularResponse).data!,
        ]);
      }
    } catch (e) {
      console.error(e);
      throw e;
    }
  }

  for (const nestedEntry of Object.values(entryPoint.entryPoints)) {
    preloadedQueryOps.push(...(await loadQueries(nestedEntry)));
  }

  return preloadedQueryOps;
}

async function ensureQueryFlushed(
  query: AnyPreloadedQuery,
): Promise<GraphQLResponse> {
  return new Promise((resolve, reject) => {
    if (query.source == null) {
      resolve({data: {}});
    } else {
      query.source.subscribe({
        next: resolve,
        error: reject,
      });
    }
  });
}

interface RouterBootstrap {
  preloadModules: string[];
  preloadStylesheets: string[];
  bootstrapScriptContent: string;
  bootstrapModules: string[];
}

function bootstrapScripts(
  srcOfModuleId: SrcOfModuleId,
  entryPoint: AnyPreloadedEntryPoint | null,
  ops: RouterOps,
  manifest?: Manifest | null,
): RouterBootstrap {
  const bootstrap: RouterBootstrap = {
    preloadModules: [],
    preloadStylesheets: [],
    bootstrapModules: [],
    bootstrapScriptContent: `window.__router_ops = ${JSON.stringify(ops).replaceAll('<', '\\u003c')};`,
  };

  function crawlImports(moduleName: string) {
    const chunk = manifest?.[moduleName];
    if (!chunk) return;

    chunk.imports?.forEach(crawlImports);
    bootstrap.preloadModules.push('/' + chunk.file);
    if (chunk?.css) {
      bootstrap.preloadStylesheets.push(...chunk.css.map((css) => '/' + css));
    }
  }

  function crawlEntryPoint(ep: AnyPreloadedEntryPoint) {
    const rootModuleSrc = srcOfModuleId(ep.rootModuleID);
    if (rootModuleSrc == null) return bootstrap;

    const mainChunk = manifest?.[rootModuleSrc];
    if (mainChunk) {
      bootstrap.bootstrapModules.push('/' + mainChunk.file);
    }

    crawlImports(rootModuleSrc);

    for (const nestedEntryPoint of Object.values(ep.entryPoints ?? {})) {
      crawlEntryPoint(nestedEntryPoint);
    }
  }

  if (!isProduction()) {
    bootstrap.preloadStylesheets.push('/pastoria/globals.css');
    bootstrap.bootstrapModules.push(
      '/@vite/client',
      '/@id/virtual:pastoria-entry-client.tsx',
    );
  } else if (entryPoint != null) {
    crawlEntryPoint(entryPoint);
    crawlImports('virtual:pastoria-entry-client.tsx');

    // The client entry is what hydrates the page, so it has to run, not just
    // be preloaded — a modulepreload only fetches. Page chunks used to reach it
    // by accident, when the bundler happened to put code they share into the
    // entry's chunk, but nothing guarantees that split; when it moves, the
    // page renders and never becomes interactive.
    const clientEntry = manifest?.['virtual:pastoria-entry-client.tsx'];
    if (clientEntry) {
      bootstrap.bootstrapModules.push('/' + clientEntry.file);
    }
  }

  return bootstrap;
}
