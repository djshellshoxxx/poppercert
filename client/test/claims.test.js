// claims.test.js - claimParams decoding for the four Phase-1 verifiers (finding 5), including every malformed shape.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { decodeClaim, OP_SYMBOLS, claimCaveat, MAX_INVARIANT_CALLDATA } from '../js/claims.js';
import { encode } from '../js/abi.js';
import { bytesToHex, utf8ToBytes } from '../js/bytes.js';
import { keccak256Hex } from '../js/keccak.js';

const H = '0x' + 'cd'.repeat(32);
const KEY = '0x5FbDB2315678afecb367f032d93F642f64180aa3';
const T = (type) => ({ type });
const enc = (types, vals) => bytesToHex(encode(types.map(T), vals));
const rows = (r) => Object.fromEntries(r.rows);

test('canary: exactly one bytes32', () => {
  const r = decodeClaim('canary', H);
  assert.equal(r.ok, true);
  assert.deepEqual(r.rows, [['Canary hash', H]]);
  for (const bad of ['0x', '0x' + 'cd'.repeat(31), '0x' + 'cd'.repeat(33), 'zz', null, undefined, '0x1']) {
    const x = decodeClaim('canary', bad);
    assert.equal(x.ok, false, String(bad));
    assert.equal(typeof x.error, 'string');
  }
});

test('keyCompromise and signedRelease: address + bytes32 (checksummed output), exactly 64 bytes', () => {
  const cp = enc(['address', 'bytes32'], [KEY.toLowerCase(), H]);
  const k = decodeClaim('keyCompromise', cp);
  assert.deepEqual(rows(k), { Key: KEY, Tag: H });
  const s = decodeClaim('signedRelease', cp);
  assert.deepEqual(rows(s), { 'Release key': KEY, 'Manifest root': H });
  for (const kind of ['keyCompromise', 'signedRelease']) {
    assert.equal(decodeClaim(kind, '0x').ok, false);
    assert.equal(decodeClaim(kind, cp + '00').ok, false);
    assert.equal(decodeClaim(kind, cp.slice(0, -2)).ok, false);
    assert.match(decodeClaim(kind, '0x' + '00'.repeat(63)).error, /exactly 64 bytes/);
  }
});

test('onChainInvariant: decodes target, codehash, selector, op, bound and rejects non-canonical / out-of-range claims', () => {
  const callData = '0x01e1d114' + '00'.repeat(0);
  const types = ['address', 'bytes32', 'bytes', 'uint8', 'uint256'];
  const cp = enc(types, [KEY.toLowerCase(), H, callData, 3n, 1_000_000n * 10n ** 6n]);
  const r = decodeClaim('onChainInvariant', cp);
  assert.equal(r.ok, true);
  const m = rows(r);
  assert.equal(m.Target, KEY);
  assert.equal(m['Target codehash'], H);
  assert.equal(m.Selector, '0x01e1d114');
  assert.equal(m['Call data'], callData);
  assert.equal(m.Op, '>=  (3)');
  assert.equal(m.Bound, '1000000000000');
  assert.match(m.Predicate, />= 1000000000000 must hold/);
  assert.equal(r.target, KEY);
  assert.equal(r.targetCodehash, H);
  assert.equal(r.selector, '0x01e1d114');
  assert.deepEqual(OP_SYMBOLS, ['<', '<=', '>', '>=', '==', '!=']);
  // op out of range
  const badOp = decodeClaim('onChainInvariant', enc(types, [KEY.toLowerCase(), H, callData, 6n, 1n]));
  assert.equal(badOp.ok, false);
  assert.match(badOp.error, /op must be 0\.\.5/);
  // call data shorter than a selector / longer than the cap
  assert.match(decodeClaim('onChainInvariant', enc(types, [KEY.toLowerCase(), H, '0x010203', 0n, 1n])).error, /call data must be 4\.\./);
  assert.match(decodeClaim('onChainInvariant', enc(types, [KEY.toLowerCase(), H, '0x' + '11'.repeat(MAX_INVARIANT_CALLDATA + 1), 0n, 1n])).error, /call data must be/);
  assert.equal(decodeClaim('onChainInvariant', enc(types, [KEY.toLowerCase(), H, '0x' + '11'.repeat(MAX_INVARIANT_CALLDATA), 0n, 1n])).ok, true);
  // non-canonical: dirty padding byte inside the address word
  const dirty = '0x' + 'ff' + cp.slice(4);
  assert.equal(decodeClaim('onChainInvariant', dirty).ok, false);
  // truncated / trailing garbage
  assert.equal(decodeClaim('onChainInvariant', cp.slice(0, -64)).ok, false);
  assert.equal(decodeClaim('onChainInvariant', cp + '00').ok, false);
  assert.equal(decodeClaim('onChainInvariant', '0x').ok, false);
});

test('unknown kind and garbage never throw', () => {
  assert.equal(decodeClaim('nope', H).ok, false);
  assert.equal(decodeClaim(undefined, H).ok, false);
  assert.equal(decodeClaim('canary', 12345).ok, false);
  assert.equal(decodeClaim('onChainInvariant', '0x' + 'ff'.repeat(300)).ok, false);
  for (const k of ['canary', 'keyCompromise', 'signedRelease', 'onChainInvariant']) assert.ok(claimCaveat(k).length > 20);
  assert.equal(claimCaveat('zzz'), '');
});

test('decoding agrees with the claimParams captured from a real anvil seed run', () => {
  const fx = JSON.parse(readFileSync(new URL('./fixtures/getbond-anvil.json', import.meta.url), 'utf8'));
  const kinds = { 7: 'canary', 8: 'keyCompromise', 9: 'signedRelease', 10: 'onChainInvariant' };
  for (const [id, kind] of Object.entries(kinds)) {
    const r = decodeClaim(kind, fx.claims[id].claimParams);
    assert.equal(r.ok, true, `bond ${id}: ${r.error}`);
  }
  const inv = rows(decodeClaim('onChainInvariant', fx.claims[10].claimParams));
  assert.equal(inv.Op, '>=  (3)');
  assert.equal(inv.Bound, (1_000_000n * 10n ** 6n).toString());
  // The seed script derives these from fixed strings; the client's own keccak must reproduce them.
  const h = (str) => keccak256Hex(utf8ToBytes(str));
  assert.equal(h('seed-local canary secret'), rows(decodeClaim('canary', fx.claims[7].claimParams))['Canary hash']);
  assert.equal(h('seed-local key tag'), rows(decodeClaim('keyCompromise', fx.claims[8].claimParams)).Tag);
  assert.equal(h('seed-local release manifest root'), rows(decodeClaim('signedRelease', fx.claims[9].claimParams))['Manifest root']);
  assert.match(inv['Target codehash'], /^0x[0-9a-f]{64}$/);
});
