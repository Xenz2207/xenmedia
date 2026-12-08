const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const source = fs.readFileSync(require.resolve('../public/web-offline.js'), 'utf8');
const main = 'https://main.example';

async function boot(initial, servers, config = main, sessionInitial = {}) {
  const saved = new Map(Object.entries(initial));
  const session = new Map(Object.entries(sessionInitial));
  const requests = [];
  const window = { location: { hostname: 'xenmedia.vercel.app', origin: 'https://xenmedia.vercel.app' } };
  vm.runInNewContext(source, {
    window, navigator: {}, document: { readyState: 'loading', addEventListener() {} },
    localStorage: {
      getItem: key => saved.get(key) || null,
      setItem: (key, value) => saved.set(key, value),
      removeItem: key => saved.delete(key),
    },
    sessionStorage: {
      getItem: key => session.get(key) || null,
      setItem: (key, value) => session.set(key, value),
      removeItem: key => session.delete(key),
    },
    URL, AbortController, setTimeout, clearTimeout,
    fetch: async url => {
      requests.push(url);
      if (url === '/server-config.json') return { ok: true, json: async () => ({ serverUrl: config }) };
      const data = servers[url.replace(/\/api\/config$/, '')];
      if (!data) throw new Error('Offline');
      return { ok: true, json: async () => data };
    },
  });
  await window.XenMediaWebLocal.ready;
  return { saved, session, requests, local: window.XenMediaWebLocal.isLocalMode() };
}

(async () => {
  // 1. Fresh visit from any new device
  let result = await boot({}, { [main]: { appName: 'XenMedia' } });
  assert.equal(result.saved.get('xenmedia_api_base'), main, 'Fresh visit must discover main server');
  assert.equal(result.local, false);

  // 2. Previously fell back to local when server was off -> new session must auto-connect when server is back on
  result = await boot({ xenmedia_web_mode: 'local' }, { [main]: { appName: 'XenMedia' } });
  assert.equal(result.saved.get('xenmedia_api_base'), main, 'New visit must auto-connect even after prior offline fallback');
  assert.equal(result.local, false);

  // 3. Explicit manual offline choice in the current tab/session must stay offline without probing
  result = await boot({ xenmedia_web_mode: 'local' }, { [main]: { appName: 'XenMedia' } }, main, { xenmedia_manual_local: '1' });
  assert.equal(result.local, true);
  assert.equal(result.requests.length, 0, 'Manual offline choice in current session must not probe servers');

  // 4. Stale tunnel URL must recover using main config
  result = await boot({ xenmedia_api_base: 'https://old.example', xenmedia_web_mode: 'server' }, { [main]: { appName: 'XenMedia' } });
  assert.equal(result.saved.get('xenmedia_api_base'), main, 'Stale tunnel must recover using main config');
  assert.equal(result.local, false);

  // 5. Explicit custom server takes precedence for the current tab only.
  result = await boot({ xenmedia_api_base: 'https://custom.example' }, { 'https://custom.example': { appName: 'XenMedia' } }, main, { xenmedia_explicit_server: 'https://custom.example' });
  assert.equal(result.requests.length, 1, 'Working custom server takes precedence');
  assert.equal(result.local, false);

  // A migrated main PC must win over a still-reachable former PC.
  result = await boot({ xenmedia_api_base: 'https://former.example' }, {
    'https://former.example': { appName: 'XenMedia' }, [main]: { appName: 'XenMedia' },
  });
  assert.equal(result.saved.get('xenmedia_api_base'), main, 'New main server must replace reachable former server');
  assert.equal(result.local, false);

  // A temporary outage of the config/main must preserve a working saved server.
  result = await boot({ xenmedia_api_base: 'https://former.example' }, { 'https://former.example': { appName: 'XenMedia' } }, '');
  assert.equal(result.saved.get('xenmedia_api_base'), 'https://former.example');
  assert.equal(result.local, false);

  // 6. Identity check + parallel loopback fallback on PC
  result = await boot({}, { [main]: { appName: 'Other app' }, 'http://127.0.0.2:3457': { appName: 'XenMedia' } });
  assert.equal(result.saved.get('xenmedia_api_base'), 'http://127.0.0.2:3457');
  assert.equal(result.local, false);

  // 7. All servers unavailable (even with stale saved URL) must leave personal vault usable without manual-local lock
  result = await boot({ xenmedia_api_base: 'https://dead.example', xenmedia_web_mode: 'server' }, {});
  assert.equal(result.local, true, 'Unavailable servers must fall back to personal vault cleanly');
  assert.equal(result.session.get('xenmedia_manual_local'), undefined, 'Fallback must not block future auto-connect');

  console.log('PASS: fresh visit, auto-reconnect after offline, manual local session, stale tunnel, custom server, identity check, all offline');
})().catch(error => { console.error(error); process.exitCode = 1; });
