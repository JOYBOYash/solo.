// Local API bridge for `npm run dev`.
//
// Production serves `api/` as Vercel Edge Functions. Vite does not know that,
// so this plugin turns the dev server into the same HTTP surface: it maps the
// two proxy endpoints and the Together catch-all, then loads the TypeScript
// handlers through Vite's SSR module runner.
//
// The in-memory store, temporary server secret and loopback-only defaults live
// in `api/_lib/env.ts` and `api/_lib/store.ts`; they cannot activate on a real
// deployment because those modules fail closed.

import type { Plugin, ViteDevServer } from 'vite';

const MAX_BODY_BYTES = 64 * 1024;

interface NodeReadable extends AsyncIterable<Uint8Array> {
  url?: string;
  method?: string;
  headers: Record<string, string | string[] | undefined>;
  on(event: 'aborted', listener: () => void): void;
}

interface NodeWritable {
  statusCode: number;
  readonly headersSent?: boolean;
  setHeader(name: string, value: string): void;
  end(body?: Uint8Array | string): void;
}

type Next = (error?: unknown) => void;

interface ApiRoute {
  module: string;
  matches(pathname: string): boolean;
}

const ROUTES: ApiRoute[] = [
  {
    module: '/api/youtube/search.ts',
    matches: (pathname) => pathname === '/api/youtube/search',
  },
  {
    module: '/api/youtube/trending.ts',
    matches: (pathname) => pathname === '/api/youtube/trending',
  },
  {
    module: '/api/together/[...path].ts',
    matches: (pathname) => pathname.startsWith('/api/together/'),
  },
];

// Hop-by-hop headers must not be forwarded into a Fetch `Request`.
const SKIP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

function headerValue(value: string | string[] | undefined): string {
  if (Array.isArray(value)) return value.join(', ');
  return value ?? '';
}

function requestHeaders(source: NodeReadable): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(source.headers)) {
    if (SKIP_HEADERS.has(name.toLowerCase())) continue;
    const joined = headerValue(value);
    if (!joined) continue;
    try {
      headers.set(name, joined);
    } catch {
      /* skip malformed header names */
    }
  }
  return headers;
}

async function readBody(source: NodeReadable): Promise<Uint8Array | null> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of source) {
    total += chunk.byteLength;
    if (total > MAX_BODY_BYTES) {
      throw new Error('body_too_large');
    }
    chunks.push(chunk);
  }
  if (!total) return null;
  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

function writeJson(res: NodeWritable, status: number, message: string): void {
  const body = new TextEncoder().encode(
    JSON.stringify({ error: { code: 'bad_request', message } }),
  );
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(body);
}

async function toWebRequest(source: NodeReadable): Promise<Request> {
  const proto = headerValue(source.headers['x-forwarded-proto']) || 'http';
  const host = headerValue(source.headers.host);
  const target = source.url ?? '/';
  const url = new URL(target, `${proto}://${host || '127.0.0.1'}`);
  const method = (source.method ?? 'GET').toUpperCase();
  const headers = requestHeaders(source);
  let body: Uint8Array | null = null;
  if (method !== 'GET' && method !== 'HEAD') {
    body = await readBody(source);
  }
  return new Request(url, {
    method,
    headers,
    body,
    redirect: 'manual',
  });
}

async function writeResponse(target: Response, res: NodeWritable): Promise<void> {
  res.statusCode = target.status;
  target.headers.forEach((value, name) => {
    try {
      res.setHeader(name, value);
    } catch {
      /* ignore a header the local server cannot represent */
    }
  });
  if (target.status === 204 || target.status === 304 || !target.body) {
    res.end();
    return;
  }
  res.end(new Uint8Array(await target.arrayBuffer()));
}

function routeFor(pathname: string): ApiRoute | null {
  return ROUTES.find((route) => route.matches(pathname)) ?? null;
}

async function handleApi(
  server: ViteDevServer,
  source: NodeReadable,
  res: NodeWritable,
): Promise<void> {
  const url = source.url ?? '/';
  let pathname = '';
  try {
    pathname = new URL(url, 'http://127.0.0.1').pathname;
  } catch {
    writeJson(res, 400, 'That request could not be read.');
    return;
  }
  const route = routeFor(pathname);
  if (!route) {
    writeJson(res, 404, 'Not found.');
    return;
  }

  let request: Request;
  try {
    request = await toWebRequest(source);
  } catch (error) {
    if (error instanceof Error && error.message === 'body_too_large') {
      writeJson(res, 413, 'That request is too large.');
      return;
    }
    writeJson(res, 400, 'That request could not be read.');
    return;
  }

  try {
    const loaded = await server.ssrLoadModule(route.module);
    const handler = loaded.default;
    if (typeof handler !== 'function') {
      throw new Error('missing handler');
    }
    const response = await handler(request);
    if (!(response instanceof Response)) {
      throw new Error('invalid handler response');
    }
    await writeResponse(response, res);
  } catch (error) {
    server.config.logger.error(
      `[solo-api] ${request.method} ${pathname} failed: ${
        error instanceof Error ? error.stack ?? error.message : String(error)
      }`,
    );
    if (!res.headersSent) {
      writeJson(res, 500, 'Something went wrong. Try again.');
    }
  }
}

function apiMiddleware(server: ViteDevServer) {
  return (source: NodeReadable, res: NodeWritable, next: Next): void => {
    const pathname = (source.url ?? '/').split('?')[0] ?? '/';
    if (pathname !== '/api' && !pathname.startsWith('/api/')) {
      next();
      return;
    }
    void handleApi(server, source, res).catch((error: unknown) => {
      server.config.logger.error(
        `[solo-api] ${error instanceof Error ? error.message : String(error)}`,
      );
      if (!res.headersSent) writeJson(res, 500, 'Something went wrong. Try again.');
    });
  };
}

/**
 * Attach the local API during `vite`. `vite preview` stays a plain static
 * server; deploy the real functions (or run `vercel dev`) to exercise the API
 * against a production build.
 */
export function devApi(): Plugin {
  return {
    name: 'solo-dev-api',
    apply: 'serve',
    configureServer(server) {
      server.middlewares.use(apiMiddleware(server));
      server.config.logger.info(
        '[solo-api] /api/youtube/* and /api/together/* are served locally ' +
          '(in-memory store; loopback only).',
      );
    },
  };
}
