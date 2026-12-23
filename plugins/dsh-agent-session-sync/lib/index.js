/**
 * Host half of `dsh-agent-session-sync`.
 *
 * Dependency-free by design: it imports only Node built-ins and its own local
 * modules, so the package installs as a plain symlink into the profile with no
 * registry access and no DSH peer resolution. The only harness surfaces it
 * touches are public:
 *
 *  - `ctx.webServer.register({ kind: 'prefix', path: '/session-import', handler })`
 *    — a named HTTP route on the Web GUI's own server. Relative browser fetches
 *    reach it same-origin, and the Desktop `dsh-app://` protocol handler proxies
 *    non-shell paths to the same server.
 *  - route authentication — on DSH 0.2 plugins had to call
 *    `ctx.connection.requestRejection(req)` themselves. DSH 0.3 removed that
 *    method; `webServer` now authenticates a route before calling its handler.
 *    The registration below therefore declares `auth: 'required'` (the 0.3
 *    default), and only the old-host branch calls `requestRejection`.
 *  - `ctx.get('sessionPersistence')` — the public session-persistence seam,
 *    resolved lazily so a profile without a backend still loads the plugin and
 *    reports a readable error instead of failing activation.
 *  - `ctx.logger`.
 *
 * JSON protocol: `POST /session-import/<endpoint>` with a JSON body, answered by
 * `{ ok: true, value }` or `{ ok: false, error: { code, message, details } }`.
 */
import { ImportService } from './host/service.js';
import { ExportService } from './host/export-service.js';
import { cursorDataAvailable } from './host/cursor-store.js';

/**
 * Loader identity. Matches the package name so logs and error messages name the
 * same thing the user installed. The `cordis.patch.yml` row uses the shorter
 * `session-import` as its id — that id is the stable handle other patch layers
 * target, so it is deliberately not renamed with the package.
 */
export const name = 'dsh-agent-session-sync';

/** Route prefixes owned by this plugin; keep them unique across the composition. */
const ROUTE_PREFIX = '/session-import';
const EXPORT_ROUTE_PREFIX = '/session-export';

/** Largest request body accepted by the JSON endpoints (bytes). */
const MAX_BODY_BYTES = 4 * 1024 * 1024;

/** Header the browser half sends on every request; see the route handler. */
const REQUEST_HEADER = 'x-dsh-agent-session-sync';
const REQUEST_HEADER_VALUE = '1';

/** Answer one request with JSON. */
function respondJson(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(text),
  });
  res.end(text);
}

/** Read a small request body as text. */
async function readBody(req) {
  const chunks = [];
  let received = 0;
  for await (const chunk of req) {
    received += chunk.byteLength;
    if (received > MAX_BODY_BYTES) {
      const error = new Error('request body too large');
      error.status = 413;
      throw error;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * Mount the host half.
 * @param ctx - profile-scope Cordis context.
 */
export function apply(ctx) {
  const service = new ImportService(ctx);
  ctx.effect(() => () => service.dispose(), 'dsh-agent-session-sync: service');
  const exporter = new ExportService(ctx);
  ctx.effect(() => () => exporter.dispose(), 'dsh-agent-session-sync: export service');

  // `webServer` serves the named route; `connection` supplies the shared
  // Host/Origin fence and cookie authentication. Waiting for both instead of
  // exporting a hard `inject` keeps the plugin loadable in profiles that have
  // no browser transport at all (it then simply serves nothing).
  ctx.inject(['webServer', 'connection'], (webCtx) => {
    /**
     * Build one prefix handler. Import and export share the exact same fence,
     * method check, body parsing and error envelope — only the prefix and the
     * service differ.
     * @param prefix - route prefix owned by this plugin.
     * @param dispatch - `(endpoint, payload) => Promise<RemoteResult>`.
     */
    const handlerFor = (prefix, dispatch) => async (req, res) => {
      try {
        // DSH 0.3: webServer.authorize() + the connection's
        // "webserver/authorize" listener have already verified the request
        // before this handler runs. The route declares auth: 'required', so
        // there is no second gate to call here (requestRejection was removed
        // in 0.2.2-rc.2 and is undefined in 0.3).
        //
        // DSH 0.2 compatibility: when the old method still exists, keep
        // using the shared Host/Origin fence and browser-cookie check.
        // The Desktop carrier may proxy the request with a rewritten or
        // stripped Origin, so a same-origin caller that presents the
        // plugin's own request header is accepted as well; a cross-site
        // page cannot set that header without a CORS preflight this route
        // never grants.
        if (typeof webCtx.connection?.requestRejection === 'function') {
          const rejection = webCtx.connection.requestRejection(req);
          const pluginHeader = req.headers[REQUEST_HEADER] === REQUEST_HEADER_VALUE;
          if (rejection !== undefined && !pluginHeader) {
            res.writeHead(rejection, { 'cache-control': 'no-store' });
            res.end(rejection === 401 ? 'unauthorized' : 'forbidden');
            return;
          }
        }
        const pathname = new URL(req.url ?? '/', 'http://dsh.internal').pathname;
        if (!pathname.startsWith(`${prefix}/`)) {
          respondJson(res, 404, { ok: false, error: { code: 'not-found', message: 'not found', details: {} } });
          return;
        }
        const endpoint = pathname.slice(prefix.length + 1);
        if (req.method !== 'POST') {
          respondJson(res, 405, { ok: false, error: { code: 'method-not-allowed', message: 'POST required', details: {} } });
          return;
        }
        let payload;
        try {
          const text = await readBody(req);
          payload = text === '' ? {} : JSON.parse(text);
        } catch (error) {
          const status = error?.status === 413 ? 413 : 400;
          respondJson(res, status, {
            ok: false,
            error: { code: 'bad-request', message: `invalid JSON body: ${String(error?.message ?? error)}`, details: {} },
          });
          return;
        }
        respondJson(res, 200, await dispatch(endpoint, payload));
      } catch (error) {
        ctx.logger.warn(`dsh-agent-session-sync: route failure on ${prefix}: ${String(error)}`);
        try {
          respondJson(res, 500, {
            ok: false,
            error: { code: 'internal', message: error instanceof Error ? error.message : String(error), details: {} },
          });
        } catch {
          // The socket may already be gone; nothing else to do.
        }
      }
    };

    webCtx.effect(
      () =>
        webCtx.webServer.register({
          kind: 'prefix',
          path: ROUTE_PREFIX,
          auth: 'required',
          handler: handlerFor(ROUTE_PREFIX, (endpoint, payload) => service.handle(endpoint, payload)),
        }),
      'dsh-agent-session-sync: HTTP route',
    );
    webCtx.effect(
      () =>
        webCtx.webServer.register({
          kind: 'prefix',
          path: EXPORT_ROUTE_PREFIX,
          auth: 'required',
          handler: handlerFor(EXPORT_ROUTE_PREFIX, (endpoint, payload) => exporter.handle(endpoint, payload)),
        }),
      'dsh-agent-session-sync: export HTTP route',
    );
    console.log(`dsh-agent-session-sync: HTTP routes ${ROUTE_PREFIX}/* and ${EXPORT_ROUTE_PREFIX}/* registered`);
  });

  const available = cursorDataAvailable();
  ctx.logger.info(
    `dsh-agent-session-sync: host half active (cursor data ${available ? 'found' : 'not found'}, state map ${service.statePath})`,
  );
  // The CLI's Cordis logger is not wired to the terminal, so emit one plain
  // line the launcher log (and the verification harness) can observe.
  console.log(`dsh-agent-session-sync: host half active (cursor data ${available ? 'found' : 'not found'})`);
}
