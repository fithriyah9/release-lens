'use strict';

/**
 * ReleaseLens — frontend load-path regression tests (2026-12-04).
 *
 * Two bugs pinned here:
 *
 * 1. (round 1) src/frontend/app.js is a classic script in <head>, so
 *    it executes BEFORE the parser reaches <main id="app">. The old
 *    code captured document.getElementById('app') at script-evaluation
 *    time — null forever — and every render/error path then threw
 *    "Cannot set properties of null" inside a promise callback,
 *    leaving the static "Loading ReleaseLens…" text on screen forever
 *    on every site (found live on a clean-site production install;
 *    the backend resolver was healthy the whole time).
 *
 * 2. (round 2) The frontend treated window.__bridge AS the
 *    @forge/bridge package API (bridge.invoke, bridge.view.getContext).
 *    The real global bridge exposes ONLY { callBridge, __SEMVER } —
 *    the package APIs are wrappers: invoke(fn, payload) is
 *    callBridge('invoke', { functionKey, payload }) and
 *    view.getContext() is callBridge('getContext') (verified against
 *    global-bridge.js and @forge/bridge 7.4.0 source). bridge.invoke
 *    is undefined in every real iframe, so the availability guard
 *    fired "Forge bridge unavailable" INSIDE Jira. Round-1 tests
 *    missed it because their mock bridge was shaped like the imagined
 *    package API; the mock below is shaped like the REAL global
 *    bridge, and two tests pin the readiness wait (bridge arriving
 *    late still loads; bridge never arriving ends in the honest
 *    error, not a spinner).
 *
 * These tests run app.js in a vm with a fake DOM that reproduces the
 * real timing: getElementById('app') returns null until
 * DOMContentLoaded. They assert the page always reaches a readable
 * state: normal data, the no-fixVersion empty state, a resolver error
 * payload, an invoke rejection, and an invoke that never settles
 * (load watchdog). Plain node:test, no network, no Forge runtime.
 * NOTE: passing here is necessary, not sufficient — the bridge
 * handshake with a real host is only proven by live browser
 * verification against a real Jira site.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const APP_JS = fs.readFileSync(path.join(__dirname, '..', 'src', 'frontend', 'app.js'), 'utf8');

function flush(times = 12) {
  let p = Promise.resolve();
  for (let i = 0; i < times; i += 1) {
    p = p.then(() => new Promise((r) => setImmediate(r)));
  }
  return p;
}

/**
 * A mock shaped EXACTLY like the real Forge global bridge:
 * { callBridge, __SEMVER } and nothing else. `invoke` (the test's
 * resolver stub) is only reachable through callBridge('invoke', …),
 * and the context only through callBridge('getContext') — so a
 * frontend that reaches for bridge.invoke / bridge.view fails here
 * the same way it fails in a real iframe.
 */
function makeGlobalBridge({ context, invoke }) {
  return {
    __SEMVER: '1.16.0',
    callBridge: (action, args) => {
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
 * Boot app.js with a fake global bridge + fake DOM. `domReady` flips
 * only when the captured DOMContentLoaded handler fires — mirroring
 * how a browser parser reaches <main id="app"> after head scripts
 * ran. Pass `bridge: null` to start with NO bridge on window; the
 * returned setBridge() installs one later (host still starting up).
 * Returns { el, fireTimers, setBridge }.
 */
async function boot({ context, invoke, fakeTimers = false, bridge } = {}) {
  const el = { innerHTML: '<p class="muted">Loading ReleaseLens…</p>' };
  let domReady = false;
  let dclHandler = null;
  const timeoutCallbacks = [];
  const intervalCallbacks = new Map();
  let nextTimerId = 1;
  const document = {
    readyState: 'loading',
    getElementById: (id) => (domReady && id === 'app' ? el : null),
    addEventListener: (ev, fn) => {
      if (ev === 'DOMContentLoaded') dclHandler = fn;
    },
  };
  const win = {};
  const globalBridge =
    bridge === undefined ? makeGlobalBridge({ context, invoke }) : bridge;
  if (globalBridge) win.__bridge = globalBridge;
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
  const fakeClearInterval = (id) => {
    intervalCallbacks.delete(id);
  };
  const sandbox = {
    window: win,
    document,
    console,
    Promise,
    setTimeout: fakeTimers ? fakeSetTimeout : setTimeout,
    clearTimeout: fakeTimers ? () => {} : clearTimeout,
    setInterval: fakeTimers ? fakeSetInterval : setInterval,
    clearInterval: fakeTimers ? fakeClearInterval : clearInterval,
  };
  vm.createContext(sandbox);
  vm.runInContext(APP_JS, sandbox, { filename: 'app.js' });
  domReady = true;
  if (dclHandler) dclHandler();
  await flush();
  return {
    el,
    fireTimers: async () => {
      // One-shot timeouts are consumed; intervals fire once per
      // round and stay registered until cleared — like real ticks.
      timeoutCallbacks.splice(0).forEach((fn) => fn());
      [...intervalCallbacks.values()].forEach((fn) => fn());
      await flush();
    },
    setBridge: (b) => {
      win.__bridge = b;
    },
    makeBridge: () => makeGlobalBridge({ context, invoke }),
  };
}

const EMPTY_STATE = {
  projectKey: 'KAN',
  versions: [],
  message:
    'No unreleased fix versions found in this project. Create a fix version and assign issues to it, then reload this page.',
};

test('frontend: no-fixVersion empty state renders guidance (clean-site case)', async () => {
  const { el } = await boot({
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
  const { el } = await boot({
    invoke: () => Promise.resolve({ projectKey: 'KAN', error: 'Could not list versions: HTTP 403' }),
  });
  assert.match(el.innerHTML, /Could not list versions: HTTP 403/);
  assert.doesNotMatch(el.innerHTML, /Loading ReleaseLens/);
});

test('frontend: invoke rejection renders "Failed to load", not a spinner', async () => {
  const { el } = await boot({
    invoke: () => Promise.reject(new Error('resolver exploded')),
  });
  assert.match(el.innerHTML, /Failed to load: resolver exploded/);
  assert.doesNotMatch(el.innerHTML, /Loading ReleaseLens/);
});

test('frontend: invoke that never settles ends in the watchdog error', async () => {
  const { el, fireTimers } = await boot({
    fakeTimers: true,
    invoke: () => new Promise(() => {}),
  });
  assert.match(el.innerHTML, /Loading ReleaseLens/); // still waiting pre-timeout
  await fireTimers();
  assert.match(el.innerHTML, /did not answer within 60 seconds/);
  assert.doesNotMatch(el.innerHTML, /Loading ReleaseLens/);
});

test('frontend: bridge arriving after page load still loads (readiness wait)', async () => {
  const { el, fireTimers, setBridge, makeBridge } = await boot({
    fakeTimers: true,
    bridge: null, // host has not provided window.__bridge yet
    invoke: (name) => {
      assert.equal(name, 'getProjectPageData');
      return Promise.resolve(EMPTY_STATE);
    },
  });
  // Still waiting for the bridge — no error, no premature verdict.
  assert.match(el.innerHTML, /Loading ReleaseLens/);
  // The host finishes starting up: the bridge appears, the next poll
  // tick sees it, and the page loads normally.
  setBridge(makeBridge());
  await fireTimers();
  assert.match(el.innerHTML, /No unreleased fix versions found/);
  assert.doesNotMatch(el.innerHTML, /Loading ReleaseLens/);
  assert.doesNotMatch(el.innerHTML, /Forge bridge unavailable/);
});

test('frontend: bridge that never arrives ends in the honest error', async () => {
  const { el, fireTimers } = await boot({
    fakeTimers: true,
    bridge: null,
    invoke: () => Promise.resolve(EMPTY_STATE),
  });
  // 20 s of polling at 100 ms ticks, plus slack.
  for (let i = 0; i < 220; i += 1) {
    await fireTimers();
  }
  assert.match(el.innerHTML, /Forge bridge unavailable — open this page inside Jira\./);
  assert.doesNotMatch(el.innerHTML, /Loading ReleaseLens/);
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
  const { el } = await boot({ invoke: () => Promise.resolve(payload) });
  assert.match(el.innerHTML, /ReleaseLens — KAN/);
  assert.match(el.innerHTML, /NO-GO/);
  assert.match(el.innerHTML, /RELEASE HELD/);
  assert.doesNotMatch(el.innerHTML, /Loading ReleaseLens/);
});

test('frontend: issue panel without fix versions renders its empty state', async () => {
  const { el } = await boot({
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
