// config.test.js - settings validation, link params, and storage that may throw (findings 8, 9, 11).
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { validateSettings, paramsFromLocation, parseChainId, loadSaved, save, clearSaved, resolveStorage, storagePersistent, memoryStorage } from '../js/config.js';

const REG = '0x5FbDB2315678afecb367f032d93F642f64180aa3';
const ok = (o = {}) => ({ rpc: 'https://rpc-a.example', rpc2: '', registry: REG, chain: '31337', ...o });

function withStorage(descriptor, fn) {
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { ...descriptor, configurable: true });
  try {
    return fn();
  } finally {
    if (saved) Object.defineProperty(globalThis, 'localStorage', saved);
    else delete globalThis.localStorage;
  }
}

test('validateSettings: a complete, valid set', () => {
  const r = validateSettings(ok({ rpc2: 'https://rpc-b.example' }));
  assert.deepEqual(r.errors, []);
  assert.equal(r.value.rpc, 'https://rpc-a.example/');
  assert.equal(r.value.rpc2, 'https://rpc-b.example/');
  assert.equal(r.value.registry, REG.toLowerCase());
  assert.equal(r.value.chainId, 31337n);
  assert.equal(validateSettings(ok()).value.rpc2, null, 'the second RPC is optional');
});

test('validateSettings: second RPC must differ from the first and be a valid URL', () => {
  const same = validateSettings(ok({ rpc2: 'https://rpc-a.example' }));
  assert.equal(same.value, null);
  assert.match(same.errors.join('\n'), /Second RPC URL: must be a different endpoint/);
  assert.match(validateSettings(ok({ rpc2: 'ftp://x' })).errors.join('\n'), /Second RPC URL/);
});

test('finding 9: a mixed-case registry with a bad EIP-55 checksum is rejected; lowercase / correct checksum pass', () => {
  const bad = REG.replace('F', 'f');
  const r = validateSettings(ok({ registry: bad }));
  assert.equal(r.value, null);
  assert.match(r.errors.join('\n'), /Registry: bad EIP-55 checksum/);
  assert.equal(validateSettings(ok({ registry: REG })).errors.length, 0);
  assert.equal(validateSettings(ok({ registry: REG.toLowerCase() })).errors.length, 0);
  assert.match(validateSettings(ok({ registry: '0x12' })).errors.join('\n'), /Registry: must be a 0x address/);
});

test('validateSettings collects every error; chain ids', () => {
  const r = validateSettings({ rpc: 'not a url', registry: 'x', chain: '0' });
  assert.equal(r.value, null);
  assert.equal(r.errors.length, 3);
  assert.equal(parseChainId('31337'), 31337n);
  assert.equal(parseChainId('0x7a69'), 31337n);
  for (const bad of ['0', '-1', '', 'abc', '1e3', '0x', '99999999999999999999999', null, undefined]) assert.equal(parseChainId(bad), null, String(bad));
});

test('paramsFromLocation: query string and hash query, first one wins; rpc2 included', () => {
  const p = paramsFromLocation({ search: '?rpc=https%3A%2F%2Fa.example&rpc2=https%3A%2F%2Fb.example&chain=1', hash: '#/bond/3?registry=0x1&chain=2&bond=3' });
  assert.deepEqual(p, { rpc: 'https://a.example', rpc2: 'https://b.example', chain: '1', registry: '0x1', bond: '3' });
  assert.deepEqual(paramsFromLocation({}), {});
  assert.deepEqual(paramsFromLocation({ search: '', hash: '#/' }), {});
});

test('finding 8: blocked localStorage (property getter throws SecurityError) never breaks loadSaved / save / clearSaved', () => {
  const blocked = {
    get() {
      const e = new Error('The operation is insecure.');
      e.name = 'SecurityError';
      throw e;
    },
  };
  withStorage(blocked, () => {
    assert.doesNotThrow(() => resolveStorage());
    assert.equal(resolveStorage().kind, 'memory');
    assert.equal(storagePersistent(), false);
    assert.equal(loadSaved(), null);
    const v = validateSettings(ok({ rpc2: 'https://rpc-b.example' })).value;
    assert.deepEqual(save(v), { persisted: false });
    // memory fallback keeps the value for this page load
    assert.deepEqual(loadSaved(), v);
    assert.doesNotThrow(() => clearSaved());
    assert.equal(loadSaved(), null);
  });
});

test('finding 8: localStorage that exists but throws on use (quota / disabled) degrades to memory', () => {
  const throwing = { value: { getItem() { throw new Error('denied'); }, setItem() { throw new Error('QuotaExceededError'); }, removeItem() { throw new Error('denied'); } } };
  withStorage(throwing, () => {
    assert.equal(resolveStorage().kind, 'memory');
    const v = validateSettings(ok()).value;
    assert.doesNotThrow(() => save(v));
    assert.doesNotThrow(() => clearSaved());
  });
  // a store that passes the probe but whose setItem throws afterwards
  const flaky = { getItem: () => null, setItem() { throw new Error('QuotaExceededError'); }, removeItem() {} };
  const v = validateSettings(ok()).value;
  assert.deepEqual(save(v, flaky), { persisted: false });
  assert.deepEqual(loadSaved(), v, 'the fallback memory store took it');
  clearSaved();
});

test('working storage: round trip, bad saved data is ignored, nothing is saved by loading', () => {
  const store = new Map();
  const fake = { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => void store.set(k, v), removeItem: (k) => void store.delete(k) };
  assert.equal(loadSaved(fake), null);
  const v = validateSettings(ok({ rpc2: 'https://rpc-b.example' })).value;
  assert.deepEqual(save(v, fake), { persisted: true });
  assert.deepEqual(loadSaved(fake), v);
  const [key] = store.keys();
  store.set(key, 'not json');
  assert.equal(loadSaved(fake), null);
  store.set(key, JSON.stringify({ rpc: 'javascript:alert(1)', registry: REG, chain: '1' }));
  assert.equal(loadSaved(fake), null, 'saved settings are re-validated');
  store.set(key, JSON.stringify({ rpc: 'https://a.example', registry: REG.replace('F', 'f'), chain: '1' }));
  assert.equal(loadSaved(fake), null, 'a saved bad checksum is rejected too');
  clearSaved(fake);
  assert.equal(store.size, 0);
  assert.equal(memoryStorage().getItem('x'), null);
});

/* ------------------------------------------------------------------ DCO-7: anti-framing */

import { isFramed } from '../js/config.js';

test('DCO-7: isFramed is true when window.top is not window.self, when top is null, and when reading it throws (fail closed)', () => {
  const self = {};
  assert.equal(isFramed({ top: self, self }), false, 'a top-level page');
  assert.equal(isFramed({ top: {}, self }), true, 'embedded in another page');
  assert.equal(isFramed({ top: null, self }), true, 'a detached or sandboxed frame');
  assert.equal(isFramed({ get top() { throw new DOMException('blocked', 'SecurityError'); }, self }), true, 'unreadable: assume framed');
  assert.equal(isFramed(undefined), false, 'no window at all (unit tests): not a frame');
});

test('DCO-7: save() writes NOTHING when framed, and returns {persisted: false, framed: true}', () => {
  const store = memoryStorage();
  const v = validateSettings(ok()).value;
  assert.deepEqual(save(v, store, true), { persisted: false, framed: true });
  assert.equal(loadSaved(store), null, 'nothing was written');
  assert.deepEqual(save(v, store, false), { persisted: false }, 'memory storage is not persistent, but it was written');
  assert.ok(loadSaved(store), 'a top-level page saves as before');
});

test('DCO-7: app.js refuses to save, to read saved settings, and to style anything "saved by you" in a frame', () => {
  const app = readFileSync(new URL('../js/app.js', import.meta.url), 'utf8');
  assert.match(app, /const FRAMED = isFramed\(\);/);
  // the submit handler never reaches save() when framed
  const submit = app.slice(app.indexOf('function submitForm('), app.indexOf('/** Put settings into the form.'));
  assert.ok(submit.indexOf('if (FRAMED)') >= 0 && submit.indexOf('if (FRAMED)') < submit.indexOf('save(value)'), 'framed branch comes before save()');
  assert.match(submit, /startConnect\(value, 'framed'\)/);
  assert.match(app, /if \(FRAMED\) return \[\]; \/\/ nothing is "saved by you" inside a frame/);
  assert.match(app, /const saved = FRAMED \? null : loadSaved\(\)/);
  assert.match(app, /Connect \(not saved: this page is framed\)/);
  assert.match(app, /code: 'FRAMED'/);
});
