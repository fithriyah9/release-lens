'use strict';

/**
 * ReleaseLens — storage adapter.
 *
 * The classic `storage` export of @forge/api was removed in
 * @forge/api 8.x (this app declares ^8.4.0); key-value storage now
 * lives in @forge/kvs under the same `storage:app` manifest scope.
 * evaluate.js / index.js were written against the classic
 * `storage.get(key)` / `storage.set(key, value)` surface, so this
 * adapter keeps exactly that surface over `kvs` (found live
 * 2026-12-04: every storage call threw "Cannot read properties of
 * undefined (reading 'get')" — see demo-seed-2026-12-04.md).
 */

const { kvs } = require('@forge/kvs');

module.exports = {
  get: (key) => kvs.get(key),
  set: (key, value) => kvs.set(key, value),
};
