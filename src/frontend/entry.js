'use strict';

// ReleaseLens Custom UI — bundle entry point.
//
// esbuild bundles this file together with ./app.js and the official
// @forge/bridge package into app.bundle.js (see package.json
// "build"); index.html loads only the bundle. The host transport
// global (window.__bridge) is provided by the platform's own serving
// layer — exactly as in Atlassian's official templates, which load
// no bridge script of their own. (Round 5 removed a manual
// global-bridge.js <script> tag that used to sit in index.html: the
// round-4 bisection showed it bootstraps a SECOND GlobalBridge that
// races the platform's own for the ready handshake.)
// This entry is the ONLY place that touches the package, and
// it does so carefully, for one reason: @forge/bridge captures
// window.__bridge.callBridge at IMPORT time (out/invoke/invoke.js
// runs getCallBridge() at module top level) and throws when the
// transport global is absent. So the require below happens lazily,
// only after the transport global provided by the platform is
// actually present — never at bundle evaluation time.
//
// If the transport never appears (page opened outside Jira, or the
// platform transport failed to initialize), boot(null) renders the
// honest "Forge bridge unavailable" error instead of an eternal
// spinner.

var POLL_MS = 100;
var WAIT_MS = 20000;

function transportReady() {
  var b = window.__bridge;
  return !!(b && typeof b.callBridge === 'function');
}

function safeSessionStorage() {
  try {
    return window.sessionStorage || null;
  } catch (e) {
    return null;
  }
}

function start() {
  var app = require('./app.js');
  var hooks = {
    storage: safeSessionStorage(),
    reload: function () {
      window.location.reload();
    },
  };
  var waited = 0;

  function loadPackage() {
    var pkg = null;
    try {
      pkg = require('@forge/bridge');
    } catch (e) {
      pkg = null;
    }
    app.boot(pkg, hooks);
  }

  if (transportReady()) {
    loadPackage();
    return;
  }
  var timer = setInterval(function () {
    if (transportReady()) {
      clearInterval(timer);
      loadPackage();
      return;
    }
    waited += POLL_MS;
    if (waited >= WAIT_MS) {
      clearInterval(timer);
      app.boot(null, hooks);
    }
  }, POLL_MS);
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', start);
} else {
  start();
}
