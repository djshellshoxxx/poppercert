// discover.test.js - bounded newest-first scan (coverage, cap, merge, staleness, fail closed) and the pure filters.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_SCAN_CAP, SCAN_CHUNK, scanBonds, mergeScans, filterBonds, verifierKindOf, verifierKindOptions, isIncomplete,
  DISCOVER_FLAG_FILTERS, DISCOVER_SORTS,
} from '../js/discover.js';
import { toChecksumAddress } from '../js/address.js';

/** Records the ids it was asked for and answers with bare views. */
function fakeSources(fail) {
  const calls = [];
  return {
    calls,
    async loadBonds(ids, opts) {
      calls.push({ ids: [...ids], opts });
      if (fail && fail(calls.length)) throw new Error('boom');
      return ids.map((id) => ({ id }));
    },
  };
}

test('cap and chunk: newest first, in tens, stopping at the cap with honest coverage', async () => {
  assert.equal(DEFAULT_SCAN_CAP, 200);
  assert.equal(SCAN_CHUNK, 10);
  const s = fakeSources();
  const r = await scanBonds(s, 240n, { loadOpts: { x: 1 } });
  assert.deepEqual([r.scannedFrom, r.scannedTo, r.total, r.complete], [41n, 240n, 240n, false]);
  assert.equal(r.views.length, 200);
  assert.equal(r.views[0].id, 240n);
  assert.equal(r.views.at(-1).id, 41n);
  assert.equal(s.calls.length, 20);
  assert.ok(s.calls.every((c) => c.ids.length === 10 && c.opts.x === 1));
});

test('exactly at the cap is complete; fewer bonds than a chunk; zero bonds reads nothing', async () => {
  const at = await scanBonds(fakeSources(), 200n);
  assert.deepEqual([at.scannedFrom, at.complete], [1n, true]);
  const s = fakeSources();
  const few = await scanBonds(s, 3n);
  assert.deepEqual(s.calls[0].ids, [3n, 2n, 1n]);
  assert.equal(few.complete, true);
  const none = fakeSources();
  assert.deepEqual(await scanBonds(none, 0n), { views: [], scannedFrom: null, scannedTo: null, total: 0n, complete: true });
  assert.equal(none.calls.length, 0);
});

test('the caller cannot raise the cap or the chunk size', async () => {
  const s = fakeSources();
  const r = await scanBonds(s, 1000n, { max: 100000, chunk: 500 });
  assert.equal(r.views.length, DEFAULT_SCAN_CAP);
  assert.ok(s.calls.every((c) => c.ids.length <= SCAN_CHUNK));
});

test('scan older joins up with the previous pass and completes', async () => {
  const s = fakeSources();
  const first = await scanBonds(s, 240n);
  const older = await scanBonds(s, 240n, { from: first.scannedFrom - 1n });
  assert.deepEqual([older.scannedFrom, older.scannedTo, older.complete], [1n, 40n, false]);
  const all = mergeScans(first, older);
  assert.deepEqual([all.scannedFrom, all.scannedTo, all.total, all.complete, all.views.length], [1n, 240n, 240n, true, 240]);
  assert.throws(() => mergeScans(first, first), /join up/);
  assert.throws(() => mergeScans(first, { ...older, total: 241n }), /join up/);
});

test('fails closed: unknown count, bad arguments, a failed chunk or a wrong answer give no result', async () => {
  await assert.rejects(scanBonds(fakeSources(), null), /unknown/);
  await assert.rejects(scanBonds(fakeSources(), 5), /unknown/);
  await assert.rejects(scanBonds(fakeSources(), 5n, { from: 6n }), RangeError);
  await assert.rejects(scanBonds(fakeSources(), 5n, { from: 0n }), RangeError);
  await assert.rejects(scanBonds(fakeSources(), 5n, { max: 0 }), RangeError);
  await assert.rejects(scanBonds(fakeSources(), 5n, { chunk: 1.5 }), RangeError);
  await assert.rejects(scanBonds(fakeSources((n) => n === 3), 100n), /boom/);
  await assert.rejects(scanBonds({ loadBonds: async () => [] }, 5n), /did not return/);
  await assert.rejects(scanBonds({ loadBonds: async (ids) => ids.map(() => ({ id: 999n })) }, 5n), /did not return/);
});

test('a stale scan stops reading and returns null', async () => {
  const s = fakeSources();
  const r = await scanBonds(s, 100n, { isStale: () => s.calls.length >= 2 });
  assert.equal(r, null);
  assert.equal(s.calls.length, 2);
});

const A = '0x' + 'a1'.repeat(20);
const B = '0x' + 'b2'.repeat(20);
const view = (id, over = {}, bond = {}) => ({
  id,
  bond: { state: 1n, claimant: A, verifier: A, vault: A, specHash: '0x' + '22'.repeat(32), principalAssets: id, ...bond },
  verifierCode: { size: 1, hash: '0x' + '11'.repeat(32) },
  assess: { flags: [], verifier: { entry: null }, vault: { entry: null } },
  errors: [],
  ...over,
});
const tiers = { verifiers: [{ codehash: '0x' + '33'.repeat(32), claimKind: 'canary' }] };
const ids = (r) => r.views.map((v) => v.id);
const flagged = (code, level = 'red') => ({ assess: { flags: [{ code, level }], verifier: {}, vault: {} } });

const set = [
  view(1n),
  view(2n, {}, { state: 3n, claimant: B }),
  view(3n, { verifierCode: { size: 1, hash: '0x' + '33'.repeat(32) }, ...flagged('INSIDER_PROVABLE', 'amber') }, { vault: B }),
  view(4n, flagged('FLIP_CONTESTABLE', 'amber'), { verifier: B, state: 2n }),
  view(5n, flagged('CLAIM_INVALID'), { state: 4n }),
  view(6n, { verifierCode: { size: 0, hash: '0x' }, challenged: true }),
  view(7n, { verifierCode: null }),
];

test('state, flag and free text filters', () => {
  assert.deepEqual(ids(filterBonds(set, { state: 'falsified' })), [2n]);
  assert.deepEqual(ids(filterBonds(set, { state: 'unbonding' })), [4n]);
  assert.deepEqual(ids(filterBonds(set, { state: 'withdrawn' })), [5n]);
  assert.deepEqual(ids(filterBonds(set, { flag: 'insider' })), [3n]);
  assert.deepEqual(ids(filterBonds(set, { flag: 'flip' })), [4n]);
  assert.deepEqual(ids(filterBonds(set, { flag: 'claim-invalid' })), [5n]);
  assert.deepEqual(ids(filterBonds(set, { flag: 'challenged' })), [6n]);
  assert.deepEqual(ids(filterBonds(set, { flag: 'flagged' })), [5n, 4n, 3n]);
  assert.deepEqual(ids(filterBonds(set, { query: '#2' })), [2n]);
  assert.equal(ids(filterBonds(set, { flag: 'unbonding-soon' })).length, 0);
  assert.ok(DISCOVER_FLAG_FILTERS.every(([v]) => filterBonds(set, { flag: v }).errors.length === 0));
});

test('verifier kind filter uses the code hash computed here', () => {
  assert.equal(verifierKindOf(set[2], tiers), 'canary');
  assert.equal(verifierKindOf(set[0], tiers), 'unlisted');
  assert.equal(verifierKindOf({ id: 9n, bond: null }, tiers), null);
  assert.deepEqual(ids(filterBonds(set, { verifierKind: 'canary', tiers })), [3n]);
  assert.deepEqual(ids(filterBonds(set, { verifierKind: 'nocode', tiers })), [6n]);
  assert.deepEqual(ids(filterBonds(set, { verifierKind: 'unreadable', tiers })), [7n]);
  assert.ok(verifierKindOptions(tiers).some(([v]) => v === 'signedRelease'));
});

test('exact address filters for claimant, verifier and vault', () => {
  assert.deepEqual(ids(filterBonds(set, { claimant: B })), [2n]);
  assert.deepEqual(ids(filterBonds(set, { verifier: toChecksumAddress(B) })), [4n]);
  assert.deepEqual(ids(filterBonds(set, { vault: ' ' + B + ' ' })), [3n]);
  assert.deepEqual(ids(filterBonds(set, { claimant: B, vault: B })), []);
});

test('a partial or mistyped address shows nothing and says why, without echoing it', () => {
  for (const bad of [B.slice(0, 20), 'zzz', toChecksumAddress(A).replace(/[A-F]/, (c) => c.toLowerCase())]) {
    const r = filterBonds(set, { claimant: bad });
    assert.equal(r.views.length, 0, bad);
    assert.equal(r.errors.length, 1);
    assert.ok(!r.errors[0].includes(bad));
  }
});

test('sorting: newest first by default, every listed sort works, unreadable bonds sort last', () => {
  assert.deepEqual(ids(filterBonds(set)), [7n, 6n, 5n, 4n, 3n, 2n, 1n]);
  assert.equal(DISCOVER_SORTS[0][0], 'id-desc');
  assert.deepEqual(ids(filterBonds(set, { sort: 'id-asc' })), [1n, 2n, 3n, 4n, 5n, 6n, 7n]);
  assert.deepEqual(ids(filterBonds(set, { sort: 'principal-desc' })), [7n, 6n, 5n, 4n, 3n, 2n, 1n]);
  const broken = { id: 8n, bond: null, errors: ['getBond: x'] };
  for (const [sort] of DISCOVER_SORTS.filter(([s]) => !s.startsWith('id-'))) assert.equal(filterBonds([broken, ...set], { sort }).views.at(-1).id === 1n, false, sort);
  assert.equal(filterBonds([broken, ...set], { sort: 'principal-asc' }).views.at(-1), broken);
  assert.equal(isIncomplete(broken), true);
  assert.equal(isIncomplete(set[0]), false);
  assert.equal(isIncomplete({ ...set[0], unchecked: ['token'] }), true);
});

test('the "no kind" filter label does not call a tiers.json entry without a claimKind unlisted', () => {
  const label = verifierKindOptions(tiers).find(([v]) => v === 'unlisted')[1];
  assert.equal(label, 'No known verifier kind');
});

test('a scan that goes stale during its last chunk returns null, not the views', async () => {
  const s = fakeSources();
  assert.equal(await scanBonds(s, 5n, { isStale: () => s.calls.length >= 1 }), null);
  assert.equal(s.calls.length, 1);
});
