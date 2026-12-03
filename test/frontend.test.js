'use strict';

/**
 * ReleaseLens — frontend load-path regression tests (2026-12-04).
 *
 * Three rounds of bugs pinned here:
 *
 * 1. (round 1) The frontend script executes BEFORE the parser
 *    reaches <main id="app">. Capturing getElementById('app') at
 *    script-evaluation time yields null forever, and every render
 *    then threw inside a promise callback — the static
 *    "Loading ReleaseLens…" text stayed on screen forever on every
 *    site (found live on a clean-site production install; the
 *    backend resolver was healthy the whole time). The root element
 *    is looked up lazily at render time; the fake DOM below keeps
 *    returning null until the harness flips domReady.
 *
 * 2. (round 2) window.__bridge is NOT the @forge/bridge API — the
 *    global is only the transport { callBridge, __SEMVER }. Treating
 *    it as the package (bridge.invoke / bridge.view.getContext)
 *    fired the "Forge bridge unavailable" guard inside real Jira
 *    pages. The UI now consumes the real package (bundled by
 *    esbuild via entry.js), never the raw global.
 *
 * 3. (round 3) "Failed to establish ready state with product" is
 *    raised inside the bridge transport: every callBridge awaits a
 *    ONE-SHOT ready race (the host answering the bridge's "__ready"
 *    request). If the race times out (20 s), the bridge is dead for
 *    the life of the page and every later call rejects with the
 *    same cached error — a page reload is the only fresh race.
 *    Proven against the real bridge transport in a real browser
 *    with a post-robot host: a silent host reproduces the live
 *    error verbatim at 20.1 s, and an answering host renders this
 *    UI end-to-end. boot() therefore retries a ready-state failure
 *    with ONE bounded reload (sessionStorage mark, 10-minute
 *    window); a second failure renders the honest error.
 *
 * 4. (round 5) index.html no longer loads a manual global-bridge.js
 *    script: the official templates load none — the platform's
 *    serving layer provides window.__bridge. The round-4 bisection
 *    named our manual tag suspect #1 (two GlobalBridge bootstraps
 *    racing the ready handshake); removing it leaves transport
 *    purely to the platform, as in the templates.
 *
 * The fakes below model the bridge's REAL initialization:
 * loadPackage() mirrors @forge/bridge — it captures the transport's
 * callBridge at "import" time and throws when the transport global
 * is absent — and the fake transport models the ready race: with
 * ready:'fail', EVERY callBridge rejects with the ready-state
 * error, exactly like a bridge whose race already timed out.
 *
 * Plain node:test, no network, no Forge runtime. NOTE: passing here
 * is necessary, not sufficient — the handshake with a real host is
 * only proven by live browser verification against a real Jira site.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const FRONTEND = path.join(__dirname, '..', 'src', 'frontend');
const APP_JS = fs.readFileSync(path.join(FRONTEND, 'app.js'), 'utf8');
const ENTRY_JS = fs.readFileSync(path.join(FRONTEND, 'entry.js'), 'utf8');

function flush(times = 12) {
  let p = Promise.resolve();
  for (let i = 0; i < times; i += 1) {
    p = p.then(() => new Promise((r) => setImmediate(r)));
  }
  return p;
}

function makeStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)); },
    removeItem: (k) => { map.delete(k); },
  };
}

/**
 * A fake host TRANSPORT shaped exactly like the real global bridge
 * ({ callBridge, __SEMVER } and nothing else). With ready:'fail' it
 * models a bridge whose one-shot ready race already timed out:
 * every call rejects with the ready-state error.
 */
function makeTransport({ context, invoke, ready = 'ok' } = {}) {
  return {
    __SEMVER: '1.16.0',
    callBridge: (action, args) => {
      if (ready === 'fail') {
        return Promise.reject(new Error('Failed to establish ready state with product'));
      }
      if (action === 'getContext') {
        return Promise.resolve(context || { extension: {} });
      }
      if (action === 'invoke') {
        return invoke(args.functionKey, args.payload);
      }
      return Promise.reject(new Error(`unexpected bridge action: ${action}`));
    },
  };
}

/**
 * Mirrors @forge/bridge's load semantics: the package captures the
 * transport's callBridge at import time (out/invoke/invoke.js) and
 * throws when the global is absent (out/bridge.js getCallBridge).
 * The returned package exposes invoke + view.getContext, which are
 * the wrappers over callBridge('invoke' | 'getContext').
 */
function loadPackage(transport) {
  if (!transport || typeof transport.callBridge !== 'function') {
    throw new Error('Unable to establish a connection with the Custom UI bridge.');
  }
  const callBridge = transport.callBridge;
  return {
    invoke: (functionKey, payload) => callBridge('invoke', { functionKey, payload }),
    view: { getContext: () => callBridge('getContext') },
  };
}

/**
 * Boot one "page load" of app.js: fresh vm + fresh DOM, shared
 * sessionStorage (sessionStorage survives a reload in a real tab,
 * so the ready-retry tests pass one storage across boots). The
 * package is loaded from the transport exactly like entry.js does
 * it; pass transport:null to model the package failing to load.
 */
async function bootPage({ context, invoke, ready = 'ok', fakeTimers = false, storage, transport } = {}) {
  const el = { innerHTML: '<p class="muted">Loading ReleaseLens…</p>' };
  let domReady = false;
  const timeoutCallbacks = [];
  const intervalCallbacks = new Map();
  let nextTimerId = 1;
  const document = {
    readyState: 'loading',
    getElementById: (id) => (domReady && id === 'app' ? el : null),
    addEventListener: () => {},
  };
  const win = {};
  const reloads = [];
  const store = storage || makeStorage();
  const hooks = { storage: store, reload: () => { reloads.push(Date.now()); } };
  const fakeSetTimeout = (fn) => {
    timeoutCallbacks.push(fn);
    return timeoutCallbacks.length;
  };
  const fakeSetInterval = (fn) => {
    const id = nextTimerId;
    nextTimerId += 1;
    intervalCallbacks.set(id, fn);
    return id;
  };
  const sandbox = {
    window: win,
    document,
    console,
    Promise,
    setTimeout: fakeTimers ? fakeSetTimeout : setTimeout,
    clearTimeout: fakeTimers ? () => {} : clearTimeout,
    setInterval: fakeTimers ? fakeSetInterval : setInterval,
    clearInterval: fakeTimers ? (id) => { intervalCallbacks.delete(id); } : clearInterval,
  };
  vm.createContext(sandbox);
  vm.runInContext(APP_JS, sandbox, { filename: 'app.js' });
  domReady = true;
  const t = transport === undefined ? makeTransport({ context, invoke, ready }) : transport;
  let pkg = null;
  try {
    pkg = loadPackage(t);
  } catch (e) {
    pkg = null;
  }
  win.__releaseLens.boot(pkg, hooks);
  await flush();
  return {
    el,
    reloads,
    storage: store,
    fireTimers: async () => {
      timeoutCallbacks.splice(0).forEach((fn) => fn());
      [...intervalCallbacks.values()].forEach((fn) => fn());
      await flush();
    },
  };
}

const EMPTY_STATE = {
  projectKey: 'KAN',
  versions: [],
  message:
    'No unreleased fix versions found in this project. Create a fix version and assign issues to it, then reload this page.',
};

test('frontend: no-fixVersion empty state renders guidance (clean-site case)', async () => {
  const { el } = await bootPage({
    invoke: (name) => {
      assert.equal(name, 'getProjectPageData');
      return Promise.resolve(EMPTY_STATE);
    },
  });
  assert.match(el.innerHTML, /No unreleased fix versions found/);
  assert.match(el.innerHTML, /Create a fix version/);
  assert.doesNotMatch(el.innerHTML, /Loading ReleaseLens/);
});

test('frontend: resolver error payload renders a readable error', async () => {
  const { el } = await bootPage({
    invoke: () => Promise.resolve({ projectKey: 'KAN', error: 'Could not list versions: HTTP 403' }),
  });
  assert.match(el.innerHTML, /Could not list versions: HTTP 403/);
  assert.doesNotMatch(el.innerHTML, /Loading ReleaseLens/);
});

test('frontend: invoke rejection renders "Failed to load", not a spinner', async () => {
  const { el, reloads } = await bootPage({
    invoke: () => Promise.reject(new Error('resolver exploded')),
  });
  assert.match(el.innerHTML, /Failed to load: resolver exploded/);
  assert.doesNotMatch(el.innerHTML, /Loading ReleaseLens/);
  assert.equal(reloads.length, 0); // a resolver error is not a bridge failure
});

test('frontend: invoke that never settles ends in the watchdog error', async () => {
  const { el, fireTimers } = await bootPage({
    fakeTimers: true,
    invoke: () => new Promise(() => {}),
  });
  assert.match(el.innerHTML, /Loading ReleaseLens/); // still waiting pre-timeout
  await fireTimers();
  assert.match(el.innerHTML, /did not answer within 60 seconds/);
  assert.doesNotMatch(el.innerHTML, /Loading ReleaseLens/);
});

test('frontend: ready-state failure triggers exactly one bounded reload', async () => {
  const { el, reloads, storage } = await bootPage({
    ready: 'fail',
    invoke: () => Promise.resolve(EMPTY_STATE),
  });
  assert.equal(reloads.length, 1);
  assert.match(el.innerHTML, /Connecting to Jira/);
  assert.ok(storage.getItem('releaseLens.bridgeRetryAt'));
});

test('frontend: after the retry reload, a healthy bridge renders and clears the mark', async () => {
  const storage = makeStorage();
  const first = await bootPage({
    ready: 'fail',
    storage,
    invoke: () => Promise.resolve(EMPTY_STATE),
  });
  assert.equal(first.reloads.length, 1);
  // The reload: a fresh page (fresh vm/DOM), the SAME sessionStorage.
  const second = await bootPage({
    storage,
    invoke: () => Promise.resolve(EMPTY_STATE),
  });
  assert.match(second.el.innerHTML, /No unreleased fix versions found/);
  assert.equal(second.reloads.length, 0);
  assert.equal(storage.getItem('releaseLens.bridgeRetryAt'), null);
});

test('frontend: a second ready-state failure renders the honest error, no reload loop', async () => {
  const storage = makeStorage();
  const first = await bootPage({
    ready: 'fail',
    storage,
    invoke: () => Promise.resolve(EMPTY_STATE),
  });
  assert.equal(first.reloads.length, 1);
  const second = await bootPage({
    ready: 'fail',
    storage,
    invoke: () => Promise.resolve(EMPTY_STATE),
  });
  assert.equal(second.reloads.length, 0);
  assert.match(second.el.innerHTML, /Failed to load: Failed to establish ready state with product/);
  assert.doesNotMatch(second.el.innerHTML, /Loading ReleaseLens/);
});

test('frontend: an expired retry mark (>10 min) earns one fresh reload', async () => {
  const storage = makeStorage();
  storage.setItem('releaseLens.bridgeRetryAt', String(Date.now() - 11 * 60 * 1000));
  const { reloads } = await bootPage({
    ready: 'fail',
    storage,
    invoke: () => Promise.resolve(EMPTY_STATE),
  });
  assert.equal(reloads.length, 1);
});

test('frontend: package that failed to load renders the honest unavailable error', async () => {
  const { el, reloads } = await bootPage({ transport: null });
  assert.match(el.innerHTML, /Forge bridge unavailable — open this page inside Jira\./);
  assert.doesNotMatch(el.innerHTML, /Loading ReleaseLens/);
  assert.equal(reloads.length, 0);
});

test('frontend: full evaluation payload renders score and verdict', async () => {
  const payload = {
    projectKey: 'KAN',
    versionName: '1.4.0',
    versions: ['1.4.0'],
    evaluatedAt: new Date().toISOString(),
    score: 50,
    verdict: 'NO-GO',
    fails: 3,
    warns: 1,
    issueCount: 8,
    checklist: { found: false, available: true, title: null },
    issues: [],
    violations: [],
    graph: null,
    trend: {
      points: [],
      current: 50,
      previous: null,
      delta: 0,
      direction: 'flat',
      slopePerDay: null,
      evaluations: 1,
    },
    gate: { gateBlocked: true, threshold: 80, followUpIssues: [], blockedTransitions: [] },
    gateExecution: null,
  };
  const { el } = await bootPage({ invoke: () => Promise.resolve(payload) });
  assert.match(el.innerHTML, /ReleaseLens — KAN/);
  assert.match(el.innerHTML, /NO-GO/);
  assert.match(el.innerHTML, /RELEASE HELD/);
  assert.doesNotMatch(el.innerHTML, /Loading ReleaseLens/);
});

test('frontend: issue panel without fix versions renders its empty state', async () => {
  const { el } = await bootPage({
    context: { extension: { issue: { key: 'KAN-1' } } },
    invoke: (name) => {
      assert.equal(name, 'getIssuePanelData');
      return Promise.resolve({
        issueKey: 'KAN-1',
        issue: { summary: 'Fix the login redirect', fixVersions: [] },
        versions: [],
      });
    },
  });
  assert.match(el.innerHTML, /Fix the login redirect/);
  assert.match(el.innerHTML, /no fix version/);
  assert.doesNotMatch(el.innerHTML, /Loading ReleaseLens/);
});

/**
 * Entry-point wiring: entry.js must not touch @forge/bridge until
 * the transport global exists (the package throws at import time
 * without it), and must boot the app with null when the transport
 * never arrives.
 */
async function bootEntry() {
  const win = { sessionStorage: makeStorage(), location: { reload: () => {} } };
  let dclHandler = null;
  const intervalCallbacks = new Map();
  let nextTimerId = 1;
  const document = {
    readyState: 'loading',
    addEventListener: (ev, fn) => {
      if (ev === 'DOMContentLoaded') dclHandler = fn;
    },
  };
  const booted = [];
  const fakeApp = { boot: (pkg) => { booted.push(pkg); } };
  const fakeRequire = (id) => {
    if (id === './app.js') return fakeApp;
    if (id === '@forge/bridge') return loadPackage(win.__bridge);
    throw new Error(`unexpected require: ${id}`);
  };
  const sandbox = {
    window: win,
    document,
    console,
    require: fakeRequire,
    setInterval: (fn) => {
      const id = nextTimerId;
      nextTimerId += 1;
      intervalCallbacks.set(id, fn);
      return id;
    },
    clearInterval: (id) => { intervalCallbacks.delete(id); },
  };
  vm.createContext(sandbox);
  vm.runInContext(ENTRY_JS, sandbox, { filename: 'entry.js' });
  if (dclHandler) dclHandler();
  return {
    booted,
    setTransport: (t) => { win.__bridge = t; },
    fireTimers: async () => {
      [...intervalCallbacks.values()].forEach((fn) => fn());
      await flush();
    },
  };
}

test('entry: transport arriving late still boots the app with the package', async () => {
  const { booted, setTransport, fireTimers } = await bootEntry();
  assert.equal(booted.length, 0); // no transport yet — and no import-time throw
  setTransport(makeTransport({ invoke: () => Promise.resolve({}) }));
  await fireTimers();
  assert.equal(booted.length, 1);
  assert.ok(booted[0] && typeof booted[0].invoke === 'function');
});

test('entry: transport that never arrives boots the app with null (honest error path)', async () => {
  const { booted, fireTimers } = await bootEntry();
  for (let i = 0; i < 220; i += 1) {
    await fireTimers();
  }
  assert.equal(booted.length, 1);
  assert.equal(booted[0], null);
});
