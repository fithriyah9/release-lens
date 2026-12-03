'use strict';

/**
 * ReleaseLens — frontend load-path regression tests (2026-12-04).
 *
 * Bug pinned here: src/frontend/app.js is a classic script in <head>,
 * so it executes BEFORE the parser reaches <main id="app">. The old
 * code captured document.getElementById('app') at script-evaluation
 * time — null forever — and every render/error path then threw
 * "Cannot set properties of null" inside a promise callback, leaving
 * the static "Loading ReleaseLens…" text on screen forever on every
 * site (found live on a clean-site production install; the backend
 * resolver was healthy the whole time).
 *
 * These tests run app.js in a vm with a fake DOM that reproduces the
 * real timing: getElementById('app') returns null until
 * DOMContentLoaded. They assert the page always reaches a readable
 * state: normal data, the no-fixVersion empty state, a resolver error
 * payload, an invoke rejection, and an invoke that never settles
 * (load watchdog). Plain node:test, no network, no Forge runtime.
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
 * Boot app.js with a fake bridge + fake DOM. `domReady` flips only
 * when the captured DOMContentLoaded handler fires — mirroring how a
 * browser parser reaches <main id="app"> after head scripts ran.
 * Returns { el, fireTimers }.
 */
async function boot({ context, invoke, fakeTimers = false }) {
  const el = { innerHTML: '<p class="muted">Loading ReleaseLens…</p>' };
  let domReady = false;
  let dclHandler = null;
  const timerCallbacks = [];
  const document = {
    readyState: 'loading',
    getElementById: (id) => (domReady && id === 'app' ? el : null),
    addEventListener: (ev, fn) => {
      if (ev === 'DOMContentLoaded') dclHandler = fn;
    },
  };
  const bridge = {
    view: { getContext: () => Promise.resolve(context || { extension: {} }) },
    invoke,
  };
  const sandbox = {
    window: { __bridge: bridge },
    document,
    console,
    Promise,
    setTimeout: fakeTimers
      ? (fn) => {
          timerCallbacks.push(fn);
          return timerCallbacks.length;
        }
      : setTimeout,
    clearTimeout: fakeTimers ? () => {} : clearTimeout,
  };
  vm.createContext(sandbox);
  vm.runInContext(APP_JS, sandbox, { filename: 'app.js' });
  domReady = true;
  if (dclHandler) dclHandler();
  await flush();
  return {
    el,
    fireTimers: async () => {
      timerCallbacks.forEach((fn) => fn());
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
