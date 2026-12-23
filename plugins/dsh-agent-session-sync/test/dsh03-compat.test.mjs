/**
 * DSH 0.3 compatibility tests.
 *
 * DSH 0.3 removed `connection.requestRejection(req)`; routes registered through
 * `webServer.register` now authenticate before calling their handler (the
 * policy defaults to `required`). It also replaced the host `sessions.prepare`
 * signature used by the optional import-time projection warm-up.
 *
 * These tests exercise the plugin entry with small fake hosts: they assert that
 * the 0.3 host is never called through the removed method, that the old 0.2
 * fence is still honoured when it exists, and that only the old host takes the
 * session warm-up path.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';

import { apply, name } from '../lib/index.js';
import { ImportService } from '../lib/host/service.js';

/** Minimal request as the http server passes it to a prefix handler. */
function request(path, { method = 'POST', headers = {}, body = '' } = {}) {
  const req = Readable.from(body === '' ? [] : [Buffer.from(body)]);
  req.url = path;
  req.method = method;
  req.headers = headers;
  return req;
}

/** Response recorder. */
function response() {
  return {
    status: 0,
    headers: {},
    body: '',
    writeHead(status, headers = {}) { this.status = status; this.headers = headers; },
    end(body = '') { this.body += String(body); },
  };
}

/**
 * Fake Cordis ctx for the entry module.
 *
 * `host` chooses the DSH generation:
 *  - `'0.3'`: `connection` has no requestRejection; webServer.register must be
 *    called with `auth: 'required'` (or omitted, which is also required).
 *  - `'0.2'`: `connection.requestRejection` exists and decides as the real one did.
 */
function fakeHost(generation) {
  const routes = [];
  const ctx = {
    logger: { info() {}, warn() {} },
    effect(fn) { const dispose = fn(); if (typeof dispose === 'function') this.disposers.push(dispose); },
    disposers: [],
    get(serviceName) {
      // The entry's service constructors resolve DSH_HOME and read a small
      // state file; none of the services used by the route path need a value.
      return undefined;
    },
    inject(deps, callback) {
      callback({
        connection: generation === '0.2'
          ? { requestRejection: (req) => (req.headers.host === 'trusted' ? undefined : 403) }
          : {},
        webServer: {
          register(route) { routes.push(route); return () => {}; },
        },
        effect(fn) { fn(); },
      });
    },
  };
  return { ctx, routes };
}

/** Run one route invocation and return the recorded response. */
async function callRoute(route, req) {
  const res = response();
  await route.handler(req, res);
  return res;
}

test('DSH 0.3: registering routes advertises required auth and never calls the removed method', async () => {
  const previousHome = process.env.DSH_HOME;
  const home = mkdtempSync(join(tmpdir(), 'dsh-compat-test-'));
  process.env.DSH_HOME = home;
  try {
    const { ctx, routes } = fakeHost('0.3');
    apply(ctx);

    assert.equal(name, 'dsh-agent-session-sync');
    assert.equal(routes.length, 2, 'import and export routes must both register');
    for (const route of routes) {
      assert.equal(route.kind, 'prefix');
      assert.equal(route.auth, 'required', '0.3 default is required; make the contract explicit');
    }
    assert.deepEqual(routes.map((route) => route.path), ['/session-import', '/session-export']);

    // A 0.3 connection object has no requestRejection. The old code ran
    // `webCtx.connection.requestRejection(req)` unconditionally and turned
    // every request into a TypeError → HTTP 500 with "reading Cursor data failed".
    const importRoute = routes.find((route) => route.path === '/session-import');
    const req = request('/session-import/unknown', { headers: { 'content-type': 'application/json' }, body: '{}' });
    const res = await callRoute(importRoute, req);
    assert.equal(res.status, 200, 'the handler must run; auth is owned by webServer');
    assert.equal(JSON.parse(res.body).ok, false);
    assert.equal(JSON.parse(res.body).error.code, 'unknown-endpoint');
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = previousHome;
    rmSync(home, { recursive: true, force: true });
  }
});

test('DSH 0.2: when requestRejection exists it is still called and its refusal is honoured', async () => {
  const previousHome = process.env.DSH_HOME;
  const home = mkdtempSync(join(tmpdir(), 'dsh-compat-test-'));
  process.env.DSH_HOME = home;
  try {
    const { ctx, routes } = fakeHost('0.2');
    apply(ctx);
    const route = routes.find((entry) => entry.path === '/session-import');

    const refused = await callRoute(route, request('/session-import/list', { headers: { host: 'untrusted' }, body: '{}' }));
    assert.equal(refused.status, 403);
    assert.equal(refused.body, 'forbidden');

    const allowed = await callRoute(route, request('/session-import/unknown', { headers: { host: 'trusted' }, body: '{}' }));
    assert.equal(allowed.status, 200);
    assert.equal(JSON.parse(allowed.body).error.code, 'unknown-endpoint');
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = previousHome;
    rmSync(home, { recursive: true, force: true });
  }
});

/** Service instance with only the collaborators `warmProjectionCache` needs. */
function warmService({ hasSessionData, sessions, cache, logger }) {
  const ctx = {
    logger,
    get(serviceName) {
      if (serviceName === 'sessions') return sessions;
      if (serviceName === 'sessionProjectionCache') return cache;
      if (serviceName === 'sessionData') return hasSessionData ? { open() {} } : undefined;
      return undefined;
    },
  };
  return new ImportService(ctx);
}

const plan = {
  header: { createdAt: 1, cwd: '/tmp/x' },
  events: [{ type: 'session/title' }],
};

test('DSH 0.3: sessionData present → skip the old sessions.prepare warm-up instead of calling it', async () => {
  let prepareCalls = 0;
  let cacheWrites = 0;
  const previousHome = process.env.DSH_HOME;
  const home = mkdtempSync(join(tmpdir(), 'dsh-compat-test-'));
  process.env.DSH_HOME = home;
  try {
    const service = warmService({
      hasSessionData: true,
      sessions: { get: () => undefined, prepare() { prepareCalls += 1; throw new TypeError("Cannot read properties of undefined (reading 'events')"); } },
      cache: { write: async () => { cacheWrites += 1; } },
      logger: { info() {}, warn() {} },
    });
    const warmed = await service.warmProjectionCache('session-x', plan);
    assert.equal(warmed, false);
    assert.equal(prepareCalls, 0, '0.3 has a different prepare signature; the old call must not run');
    assert.equal(cacheWrites, 0);
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = previousHome;
    rmSync(home, { recursive: true, force: true });
  }
});

test('DSH 0.2: without sessionData the warm-up still calls sessions.prepare(id, {seed, meta}) and writes the cache', async () => {
  let prepareCalls = 0;
  let cacheWrites = 0;
  let seen = null;
  const previousHome = process.env.DSH_HOME;
  const home = mkdtempSync(join(tmpdir(), 'dsh-compat-test-'));
  process.env.DSH_HOME = home;
  try {
    const service = warmService({
      hasSessionData: false,
      sessions: {
        get: () => undefined,
        prepare(id, options) { prepareCalls += 1; seen = { id, options }; return { id }; },
      },
      cache: { write: async (session) => { cacheWrites += 1; assert.deepEqual(session, { id: 'session-x' }); } },
      logger: { info() {}, warn() {} },
    });
    const warmed = await service.warmProjectionCache('session-x', plan);
    assert.equal(warmed, true);
    assert.equal(prepareCalls, 1);
    assert.equal(cacheWrites, 1);
    assert.equal(seen.id, 'session-x');
    assert.deepEqual(seen.options, {
      seed: plan.events,
      meta: { createdAt: plan.header.createdAt, cwd: plan.header.cwd, isSeeded: false, delegationDepth: 0 },
    });
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = previousHome;
    rmSync(home, { recursive: true, force: true });
  }
});
