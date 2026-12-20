// list-controls.test.js - unit tests for pure bond list search, state/flag filtering, and exact BigInt sorting.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { filterAndSortViews, STATE_FILTERS, FLAG_FILTERS, LIST_SORTS } from '../js/list-controls.js';
import { STATE } from '../js/metrics.js';

function mkView(id, overrides = {}) {
  const { bond: bOver, assess: aOver, token: tOver, metrics: mOver, slashable: sOver, ...rest } = overrides;
  return {
    id: BigInt(id),
    bond: {
      state: STATE.ACTIVE,
      claimant: '0x1111111111111111111111111111111111111111',
      verifier: '0x2222222222222222222222222222222222222222',
      vault: '0x3333333333333333333333333333333333333333',
      asset: '0x4444444444444444444444444444444444444444',
      specHash: '0x' + 'aa'.repeat(32),
      principalAssets: 100n,
      ...bOver,
    },
    slashable: sOver !== undefined ? sOver : { ok: true, assets: 100n },
    scs: 1000n,
    challenged: false,
    metrics: { daysUnbrokenSeconds: 86400n, ...mOver },
    token: { asset: '0x4444444444444444444444444444444444444444', decimals: 6, symbol: 'USDC', ...tOver },
    assess: {
      flags: [],
      verifier: { known: true, entry: { name: 'CanaryPreimageFalsifier' } },
      vault: { known: true, entry: { name: 'SafeVault' } },
      ...aOver,
    },
    ...rest,
  };
}

test('option lists expose expected keys', () => {
  assert.ok(STATE_FILTERS.some(([k]) => k === 'active'));
  assert.ok(FLAG_FILTERS.some(([k]) => k === 'unbonding-soon'));
  assert.ok(LIST_SORTS.some(([k]) => k === 'scs-desc'));
});

test('filterAndSortViews filters by state', () => {
  const views = [
    mkView(1, { bond: { state: STATE.ACTIVE } }),
    mkView(2, { bond: { state: STATE.UNBONDING } }),
    mkView(3, { bond: { state: STATE.FALSIFIED } }),
    mkView(4, { bond: { state: STATE.WITHDRAWN } }),
  ];
  assert.deepEqual(filterAndSortViews(views, { state: 'active' }).map((v) => v.id), [1n]);
  assert.deepEqual(filterAndSortViews(views, { state: 'unbonding' }).map((v) => v.id), [2n]);
  assert.deepEqual(filterAndSortViews(views, { state: 'falsified' }).map((v) => v.id), [3n]);
  assert.deepEqual(filterAndSortViews(views, { state: 'withdrawn' }).map((v) => v.id), [4n]);
  assert.deepEqual(filterAndSortViews(views, { state: 'all' }).map((v) => v.id), [1n, 2n, 3n, 4n]);
});

test('filterAndSortViews filters by flags (challenged, unbonding-soon, any red/amber)', () => {
  const views = [
    mkView(1, { challenged: true, assess: { flags: [{ code: 'CHALLENGED', level: 'info' }] } }),
    mkView(2, { assess: { flags: [{ code: 'UNBONDING_SOON', level: 'amber' }] } }),
    mkView(3, { assess: { flags: [{ code: 'UNAUDITED_VERIFIER', level: 'red' }] } }),
    mkView(4, { assess: { flags: [] } }),
  ];
  assert.deepEqual(filterAndSortViews(views, { flag: 'challenged' }).map((v) => v.id), [1n]);
  assert.deepEqual(filterAndSortViews(views, { flag: 'unbonding-soon' }).map((v) => v.id), [2n]);
  assert.deepEqual(filterAndSortViews(views, { flag: 'flagged' }).map((v) => v.id), [2n, 3n]);
});

test('filterAndSortViews matches case-insensitive query across ID, addresses, specHash, tier names, and symbol', () => {
  const views = [
    mkView(1, { bond: { claimant: '0xAbCd000000000000000000000000000000000001', specHash: '0xdeadbeef' + '00'.repeat(28) }, token: { symbol: 'mUSD' } }),
    mkView(2, { assess: { verifier: { known: true, entry: { name: 'SignedReleaseFalsifier' } }, vault: { known: true, entry: { name: 'PrimeVault' } } } }),
  ];
  assert.deepEqual(filterAndSortViews(views, { query: '#1' }).map((v) => v.id), [1n]);
  assert.deepEqual(filterAndSortViews(views, { query: 'abcd0000' }).map((v) => v.id), [1n]);
  assert.deepEqual(filterAndSortViews(views, { query: 'DEADBEEF' }).map((v) => v.id), [1n]);
  assert.deepEqual(filterAndSortViews(views, { query: 'musd' }).map((v) => v.id), [1n]);
  assert.deepEqual(filterAndSortViews(views, { query: 'signedrelease' }).map((v) => v.id), [2n]);
  assert.deepEqual(filterAndSortViews(views, { query: 'primevault' }).map((v) => v.id), [2n]);
  assert.deepEqual(filterAndSortViews(views, { query: 'no-match-xyz' }), []);
});

test('filterAndSortViews sorts with exact BigInt precision (>2^53) and puts null/unavailable last', () => {
  const big1 = (1n << 80n) + 1n;
  const big2 = (1n << 80n) + 2n;
  const views = [
    mkView(1, { bond: { principalAssets: big1 }, slashable: { ok: false, assets: 0n }, scs: null }),
    mkView(2, { bond: { principalAssets: big2 }, slashable: { ok: true, assets: big2 }, scs: big2 }),
    mkView(3, { bond: { state: STATE.WITHDRAWN, principalAssets: 50n }, slashable: { ok: true, assets: 50n }, scs: big1 }),
  ];
  assert.deepEqual(filterAndSortViews(views, { sort: 'principal-desc' }).map((v) => v.id), [2n, 1n, 3n]);
  assert.deepEqual(filterAndSortViews(views, { sort: 'principal-asc' }).map((v) => v.id), [3n, 1n, 2n]);
  assert.deepEqual(filterAndSortViews(views, { sort: 'id-desc' }).map((v) => v.id), [3n, 2n, 1n]);
  assert.deepEqual(filterAndSortViews(views, { sort: 'live-desc' }).map((v) => v.id), [2n, 1n, 3n]);
  assert.deepEqual(filterAndSortViews(views, { sort: 'live-asc' }).map((v) => v.id), [2n, 1n, 3n]);
  assert.deepEqual(filterAndSortViews(views, { sort: 'scs-desc' }).map((v) => v.id), [2n, 3n, 1n]);
  assert.deepEqual(filterAndSortViews(views, { sort: 'scs-asc' }).map((v) => v.id), [3n, 2n, 1n]);
});

test('filterAndSortViews does not mutate input array and breaks ties by id ascending', () => {
  const views = [mkView(5), mkView(2), mkView(9)];
  const copy = views.slice();
  const sorted = filterAndSortViews(views, { sort: 'principal-desc' });
  assert.deepEqual(sorted.map((v) => v.id), [2n, 5n, 9n]);
  assert.deepEqual(views, copy);
});
