// yield-reads.test.js - focused functional tests of the bond detail's exact vault reads: the ERC-4626 reads neededVaultReads asks
// for are made read-only, at the pinned block, on every endpoint, agree across endpoints, and anything short of that leaves
// `yieldReads` unset (UNKNOWN in the panel), never a guess and never a throw.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { selector } from '../js/abi.js';
import { REGISTRY_ABI } from '../js/registry-abi.js';
import { STATE } from '../js/metrics.js';
import { RegistryReader } from '../js/registry.js';
import { Sources } from '../js/sources.js';
import { shapeActions, ACTION_STATUS } from '../js/views-actions.js';
import { YIELD_VAULT_FNS, yieldLoadOpts, readYieldReads, agreeYieldReads, MAX_ROUNDS } from '../js/yield-reads.js';
import { fakeNode, word, strWord, REG, VAULT } from './helpers/fake-node.js';

const CONVERT = selector(YIELD_VAULT_FNS.convertToShares);
const PREVIEW = selector(YIELD_VAULT_FNS.previewWithdraw);
const slashableSel = selector(REGISTRY_ABI.find((f) => f.name === 'slashableAssets'));
const argOf = (data) => BigInt('0x' + data.slice(10, 74));
const OK = (hex) => ({ result: hex });
const REVERT = { error: { code: 3, message: 'execution reverted', data: '0x' } };
const TIMEOUT = { error: { code: -32000, message: 'upstream timeout' } };

// A vault whose shares are worth 1.01 assets: convertToShares rounds down, previewWithdraw rounds up (ERC-4626).
const sharesOf = (a) => (a * 100n) / 101n;
const sharesForWithdraw = (a) => (a * 100n + 100n) / 101n;

/** Wrap a fake node: answer the vault's two reads (and the registry's live value) and log every eth_call that reaches the vault. */
function vaultNode({ live = 1_100_000n, vault = {}, log = [], bond = {}, ...opts } = {}) {
  const rpc = fakeNode({
    decimals: word(6), symbol: strWord('mUSD'),
    bondOverrides: { shares: 2_000_000n, principalAssets: 900_000n, baselineAssets: 1_000_000n, ...bond },
    timestamp: 100 + 86400 * 10,
    ...opts,
  });
  const inner = rpc.fetch;
  rpc.fetch = async (url, init) => {
    const reqs = JSON.parse(init.body);
    const one = async (r) => {
      if (r.method === 'eth_call') {
        const { to, data } = r.params[0];
        const sel = data.slice(0, 10);
        if (to.toLowerCase() === VAULT && (sel === CONVERT || sel === PREVIEW)) {
          log.push({ method: sel === CONVERT ? 'convertToShares' : 'previewWithdraw', arg: argOf(data), tag: r.params[1] });
          const h = vault[sel === CONVERT ? 'convertToShares' : 'previewWithdraw'];
          if (h === 'revert') return { jsonrpc: '2.0', id: r.id, ...REVERT };
          if (h === 'timeout') return { jsonrpc: '2.0', id: r.id, ...TIMEOUT };
          if (h === 'garbage') return { jsonrpc: '2.0', id: r.id, ...OK('0x1234') };
          const f = typeof h === 'function' ? h : sel === CONVERT ? sharesOf : sharesForWithdraw;
          return { jsonrpc: '2.0', id: r.id, ...OK(word(f(argOf(data)))) };
        }
        if (live !== null && to.toLowerCase() === REG.toLowerCase() && sel === slashableSel) return { jsonrpc: '2.0', id: r.id, ...OK(word(1) + word(live).slice(2)) };
      }
      return (await inner(url, { ...init, body: JSON.stringify(r) })).json();
    };
    const out = Array.isArray(reqs) ? await Promise.all(reqs.map(one)) : await one(reqs);
    return new Response(JSON.stringify(out));
  };
  return rpc;
}

const reader = (rpc) => new RegistryReader(rpc, REG);
const ctx = { info: { chainId: 31337n, yieldFeeBps: 1000n }, settings: { chainId: 31337n, registry: REG } };
const OPTS = { yieldReads: { yieldFeeBps: 1000n } };
const byKey = (p) => Object.fromEntries(p.rows.map((r) => [r.key, r]));

// The fake chain: block time 100 + 10 days, lastSkimAt 100 -> 864000 s since the last skim (past the weekly keeper interval).
// live 1_100_000 vs baseline 1_000_000: the 100%/yr rate cap allows 27397, fee 10% = 2739 assets, newBase 1_024_658, recognised
// yield 124_658 over the 900_000 principal. The 1.01 vault: 2739 assets -> 2711 shares; reserve 891_090; 124_658 -> 123_423.
const EXPECT = { feeShares: 2711n, reservedShares: 891_090n, harvestShares: 123_423n };

test('ACTIVE bond with yield: the exact vault reads are made at the pinned block and the panel turns exact', async () => {
  const log = [];
  const rd = reader(vaultNode({ log }));
  const info = await rd.connect();
  const [v] = await rd.loadBonds([1n], OPTS);
  assert.deepEqual(v.yieldReads, EXPECT);
  // round 1: the fee in shares; round 2: the harvest reserve and the harvestable shares (arguments from actions.js, not re-derived)
  assert.deepEqual(log.map((c) => [c.method, c.arg]), [['convertToShares', 2739n], ['previewWithdraw', 900_000n], ['convertToShares', 124_658n]]);
  assert.ok(log.every((c) => c.tag === info.tag && c.tag !== 'latest'), 'every vault read is tagged with the pinned block');
  const p = shapeActions(v, { ...ctx, info: { ...ctx.info } });
  const r = byKey(p);
  assert.equal(r.skimYield.status, ACTION_STATUS.READY);
  assert.match(r.skimYield.reason, /Credits 2711 shares to FEE_SINK\.$/);
  assert.ok(!/Estimate/.test(r.skimYield.reason));
  assert.equal(r.harvestYield.status, ACTION_STATUS.CLAIMANT_ONLY);
  assert.match(r.harvestYield.reason, /moves 123423 shares to the claimant's share credit\.$/);
  assert.deepEqual(p.missingReads, []);
});

test('no vault read is made unless the loader asks for it (list pages, the badge): no yieldReads property at all', async () => {
  const log = [];
  const rd = reader(vaultNode({ log }));
  await rd.connect();
  const [v] = await rd.loadBonds([1n]);
  assert.equal(log.length, 0);
  assert.ok(!('yieldReads' in v));
  assert.deepEqual(yieldLoadOpts({ yieldFeeBps: null }), {}, 'no YIELD_FEE_BPS, no fee, no read');
  assert.deepEqual(yieldLoadOpts(null), {});
  assert.deepEqual(yieldLoadOpts({ yieldFeeBps: 1000n }), OPTS);
});

test('no yield above the high-water mark and nothing recognised: nothing to read, yieldReads is empty and the panel says so', async () => {
  const log = [];
  const rd = reader(vaultNode({ log, live: 900_000n, bond: { principalAssets: 1_000_000n } }));
  await rd.connect();
  const [v] = await rd.loadBonds([1n], OPTS);
  assert.equal(log.length, 0);
  assert.deepEqual(v.yieldReads, {});
  const r = byKey(shapeActions(v, ctx));
  assert.equal(r.skimYield.status, ACTION_STATUS.UNAVAILABLE);
  assert.equal(r.harvestYield.status, ACTION_STATUS.UNAVAILABLE);
});

test('no NEW yield but an already-recognised baseline above principal: only the two harvest reads are made', async () => {
  const log = [];
  const rd = reader(vaultNode({ log, live: 900_000n }));
  await rd.connect();
  const [v] = await rd.loadBonds([1n], OPTS);
  assert.deepEqual(log.map((c) => [c.method, c.arg]), [['previewWithdraw', 900_000n], ['convertToShares', 100_000n]]);
  assert.deepEqual(v.yieldReads, { reservedShares: 891_090n, harvestShares: 99_009n });
  assert.equal(byKey(shapeActions(v, ctx)).harvestYield.status, ACTION_STATUS.CLAIMANT_ONLY);
});

test('fee rounds to 0 shares: only the fee read is needed, harvest is decided from it (no reserve read)', async () => {
  const log = [];
  const rd = reader(vaultNode({ log, vault: { convertToShares: () => 0n }, bond: { principalAssets: 1_000_000n } }));
  await rd.connect();
  const [v] = await rd.loadBonds([1n], OPTS);
  assert.deepEqual(v.yieldReads, { feeShares: 0n });
  assert.deepEqual(log.map((c) => c.method), ['convertToShares']);
});

test('UNBONDING bond: the fee-share read is made, harvest reads are not (harvestYield needs ACTIVE)', async () => {
  const log = [];
  const rd = reader(vaultNode({ log, bond: { state: STATE.UNBONDING, unbondReadyAt: 10_000_000n } }));
  await rd.connect();
  const [v] = await rd.loadBonds([1n], OPTS);
  assert.deepEqual(v.yieldReads, { feeShares: 2711n });
  assert.deepEqual(log.map((c) => c.method), ['convertToShares']);
});

test('closed bond or unreadable live value: no vault read, yieldReads unset', async () => {
  for (const [bond, live] of [[{ state: STATE.FALSIFIED, closedAt: 150n }, 1_100_000n], [{ state: STATE.WITHDRAWN, closedAt: 150n }, 1_100_000n]]) {
    const log = [];
    const rd = reader(vaultNode({ log, bond, live }));
    await rd.connect();
    const [v] = await rd.loadBonds([1n], OPTS);
    assert.equal(log.length, 0);
    assert.ok(!('yieldReads' in v));
  }
  const log = [];
  const rd = reader(vaultNode({ log, failCalls: ['slashableAssets'], live: null }));
  await rd.connect();
  const [v] = await rd.loadBonds([1n], OPTS);
  assert.equal(v.slashable, null);
  assert.equal(log.length, 0);
  assert.ok(!('yieldReads' in v));
});

test('fail closed: a failed, reverted or malformed vault read leaves yieldReads unset and the panel UNKNOWN (never a throw)', async () => {
  for (const vault of [
    { convertToShares: 'timeout' }, { convertToShares: 'revert' }, { convertToShares: 'garbage' },
    { previewWithdraw: 'timeout' }, { previewWithdraw: 'revert' }, { previewWithdraw: 'garbage' },
  ]) {
    const rd = reader(vaultNode({ vault }));
    await rd.connect();
    const [v] = await rd.loadBonds([1n], OPTS);
    assert.ok(!('yieldReads' in v), JSON.stringify(vault) + ': nothing partial is kept');
    assert.equal(v.bond.state, STATE.ACTIVE, 'the bond itself still loads');
    const p = shapeActions(v, ctx);
    const r = byKey(p);
    assert.equal(r.harvestYield.status, ACTION_STATUS.UNKNOWN, JSON.stringify(vault));
    assert.match(r.skimYield.reason, /Estimate|Fee/);
  }
});

test('a read made on an unpinned load (endpoint cannot serve block-pinned reads) is refused', async () => {
  const log = [];
  const rd = reader(vaultNode({ log, latestOnly: true }));
  const info = await rd.connect();
  assert.equal(info.pinned, false);
  const [v] = await rd.loadBonds([1n], OPTS);
  assert.equal(log.length, 0);
  assert.ok(!('yieldReads' in v));
});

test('readYieldReads never throws on hostile input and never loops past MAX_ROUNDS', async () => {
  const rd = reader(vaultNode());
  await rd.connect();
  const [v] = await rd.loadBonds([1n]);
  assert.equal(await readYieldReads(rd, null, { yieldFeeBps: 1000n }), null);
  assert.equal(await readYieldReads(rd, { bond: { state: STATE.ACTIVE } }, { yieldFeeBps: 1000n }), null, 'malformed bond struct');
  assert.equal(await readYieldReads(rd, v, { yieldFeeBps: 'x' }), null);
  assert.equal(await readYieldReads(rd, v, undefined), null);
  assert.equal(await readYieldReads({ rpc: { ethCallBatch: async () => { throw new Error('boom'); } }, tag: '0x5', block: rd.block }, v, { yieldFeeBps: 1000n }), null);
  assert.equal(await readYieldReads({ rpc: { ethCallBatch: async () => [] }, tag: '0x5', block: rd.block }, v, { yieldFeeBps: 1000n }), null, 'wrong answer count');
  assert.deepEqual(await readYieldReads(rd, v, { yieldFeeBps: 1000n }), EXPECT);
  assert.equal(MAX_ROUNDS, 3);
});

/* ------------------------------------------------------------------ two endpoints: same block, same answers */

const twoSources = async (a = {}, b = {}) => {
  const s = new Sources([reader(vaultNode({ url: 'https://rpc-a.example', ...a })), reader(vaultNode({ url: 'https://rpc-b.example', ...b }))]);
  const info = await s.connect();
  return { s, info };
};

test('two endpoints that read the same values at the same block: yieldReads stand, on both endpoints', async () => {
  const la = [];
  const lb = [];
  const { s, info } = await twoSources({ log: la }, { log: lb });
  assert.equal(info.agreement.level, 'ok');
  const [v] = await s.loadBonds([1n], OPTS);
  assert.deepEqual(v.yieldReads, EXPECT);
  assert.equal(la.length, 3);
  assert.equal(lb.length, 3);
  assert.ok([...la, ...lb].every((c) => c.tag === s.tag), 'both endpoints read at the one common pinned block');
  assert.deepEqual(v.unchecked, []);
});

test('two endpoints that DISAGREE on a vault read: yieldReads dropped (UNKNOWN), no throw, the connection verdict is untouched', async () => {
  const { s } = await twoSources({}, { vault: { convertToShares: (a) => (a * 99n) / 101n } });
  const [v] = await s.loadBonds([1n], OPTS);
  assert.ok(!('yieldReads' in v));
  assert.notEqual(s.agreement.level, 'red');
  assert.deepEqual(v.unchecked, []);
  assert.equal(byKey(shapeActions(v, ctx)).harvestYield.status, ACTION_STATUS.UNKNOWN);
});

test('two endpoints, the second cannot make the vault read (transient): yieldReads dropped, the bond still loads', async () => {
  const { s } = await twoSources({}, { vault: { previewWithdraw: 'timeout' } });
  const [v] = await s.loadBonds([1n], OPTS);
  assert.ok(!('yieldReads' in v));
  assert.equal(v.bond.state, STATE.ACTIVE);
  assert.equal(s.agreement.level, 'ok');
});

test('two endpoints, the PRIMARY cannot make the read: nothing is shown even if the second could', async () => {
  const { s } = await twoSources({ vault: { convertToShares: 'revert' } }, {});
  const [v] = await s.loadBonds([1n], OPTS);
  assert.ok(!('yieldReads' in v));
});

test('a single configured source keeps its own reads (the page is single-source amber anyway)', async () => {
  const s = new Sources([reader(vaultNode())]);
  await s.connect();
  const [v] = await s.loadBonds([1n], OPTS);
  assert.deepEqual(v.yieldReads, EXPECT);
});

test('agreeYieldReads: identical on every endpoint keeps them; a missing, null or different answer drops them', () => {
  const same = () => ({ yieldReads: { feeShares: 1n, harvestShares: 2n } });
  const keep = { yieldReads: { harvestShares: 2n, feeShares: 1n } };
  agreeYieldReads(keep, [same(), same()]);
  assert.deepEqual(keep.yieldReads, { harvestShares: 2n, feeShares: 1n });
  for (const other of [null, {}, { yieldReads: { feeShares: 1n } }, { yieldReads: { feeShares: 1n, harvestShares: 3n } }, { yieldReads: { feeShares: 1n, harvestShares: 2n, reservedShares: 0n } }]) {
    const p = same();
    agreeYieldReads(p, [same(), other]);
    assert.ok(!('yieldReads' in p));
  }
  const none = {};
  agreeYieldReads(none, [same()]);
  assert.ok(!('yieldReads' in none), 'nothing to agree on stays nothing');
  agreeYieldReads(null, []);
});
