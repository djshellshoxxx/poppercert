// sources.test.js - two independent RPC endpoints: same-block pinning, agreement, disagreement (red), single source
// (amber), data age, and the overall connection verdict (finding 4).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RegistryReader, hashCode, BlockMismatchError } from '../js/registry.js';
import { RpcClient, RpcError } from '../js/rpc.js';
import { Sources, SourceDisagreement, MAX_BLOCK_SKEW, describeAge, assessConnection, viewDigest, infoDigest, hostKey, STALE_SECONDS, RPC_FROM_LINK_TEXT, compareViews } from '../js/sources.js';
import { assessRegistry, assessBond } from '../js/assess.js';
import { parseTiers } from '../js/tiers.js';
import { encodeCall } from '../js/abi.js';
import { REGISTRY_ABI } from '../js/registry-abi.js';
import { toChecksumAddress } from '../js/address.js';
import { commitHashLocal, proofDigestOf } from '../js/commit.js';
import { main as popperCli } from '../../tools/popper-cli.mjs';
import { fakeNode, word, strWord, REG } from './helpers/fake-node.js';

const tokens = { decimals: word(6), symbol: strWord('mUSD') };
const reader = (opts = {}) => new RegistryReader(fakeNode({ ...tokens, ...opts }), REG);
const NOW = 100n + 86400n * 3n; // the fake chain's block time
// Provenance of the endpoints: both saved by the user (GREEN may rely on them) vs both from a link (it may not).
const SAVED2 = [{ url: 'a', restricted: false, listed: false, saved: true }, { url: 'b', restricted: false, listed: false, saved: true }];
const LINK2 = [{ url: 'a', restricted: false, listed: false, saved: false }, { url: 'b', restricted: false, listed: false, saved: false }];

test('single endpoint: connects, reports "single" and the amber verdict', async () => {
  const s = new Sources([reader()]);
  const info = await s.connect();
  assert.equal(info.sources, 1);
  assert.equal(info.agreement.level, 'single');
  assert.equal(s.agreement.level, 'single');
  const views = await s.loadBonds([1n]);
  assert.equal(views[0].sources, 1);
  assert.match(views[0].stateHash, /^0x[0-9a-f]{64}$/);
  const v = assessConnection({ info, settings: { chainId: 31337n }, regAssess: { known: true }, rpcClass: [], nowSeconds: NOW });
  assert.equal(v.level, 'amber');
  assert.match(v.reasons[0].text, /^SINGLE SOURCE/);
});

test('two endpoints: both are pinned to the SAME (lower) head block and agree -> green', async () => {
  const a = reader({ latest: 7n, url: 'https://rpc-a.example' });
  const b = reader({ latest: 5n, url: 'https://rpc-b.example' });
  const s = new Sources([a, b]);
  const info = await s.connect();
  assert.equal(info.sources, 2);
  assert.equal(info.agreement.level, 'ok');
  assert.equal(info.block.number, 5n, 'common block = the lower head');
  assert.equal(a.tag, '0x5');
  assert.equal(b.tag, '0x5');
  assert.match(info.stateHash, /^0x[0-9a-f]{64}$/);
  const [v] = await s.loadBonds([1n]);
  assert.equal(v.sources, 2);
  const verdict = assessConnection({ info, settings: { chainId: 31337n, rpc2: 'https://rpc-b.example' }, regAssess: { known: true }, rpcClass: SAVED2, nowSeconds: NOW + 5n });
  assert.equal(verdict.level, 'green');
  assert.deepEqual(verdict.reasons, []);
});

test('two endpoints: different bond state at the same block is RED and nothing is returned', async () => {
  // bond #1 differs, bond #2 (the LAST bond, compared at connect time) agrees: the disagreement shows when bond #1 is opened
  const mk = (url, over = {}) => reader({ url, consts: { bondCount: 2 }, ...over });
  const s = new Sources([mk('https://rpc-a.example'), mk('https://rpc-b.example', { bondOverridesById: { 1: { principalAssets: 9_999_999n } } })]);
  const info = await s.connect();
  assert.equal(info.agreement.level, 'ok', 'connection-level data and the last bond match; bond #1 does not');
  await assert.rejects(s.loadBonds([1n]), (e) => e instanceof SourceDisagreement && /different data for bond #1/.test(e.message) && /state hash 0x/.test(e.message));
  assert.equal(s.agreement.level, 'red');
  assert.equal(s.agreement.code, 'BOND_DISAGREE');
  await assert.rejects(s.loadBonds([1n]), SourceDisagreement, 'stays red: no data is served once the sources disagree');
  const v = assessConnection({ info: { ...info, agreement: s.agreement }, settings: { chainId: 31337n }, regAssess: { known: true }, rpcClass: SAVED2, nowSeconds: NOW });
  assert.equal(v.level, 'red');
});

test('two endpoints: the lying RPC answers a clean registry but the other endpoint disagrees (different code / hash / chain / head)', async () => {
  const run = async (b, a = {}) => {
    const s = new Sources([reader({ url: 'https://rpc-a.example', ...a }), reader({ url: 'https://rpc-b.example', ...b })]);
    const info = await s.connect();
    return { info, s };
  };
  let r = await run({ registryCode: '0x600260020202' });
  assert.equal(r.info.agreement.level, 'red');
  assert.equal(r.info.agreement.code, 'STATE_DISAGREE');
  assert.match(r.info.agreement.text, /registryCode/);
  r = await run({ hashOf: (n) => '0x' + 'f'.repeat(64) });
  assert.equal(r.info.agreement.code, 'STATE_DISAGREE');
  assert.match(r.info.agreement.text, /block hash/);
  r = await run({ chainIdHex: '0x1' });
  assert.equal(r.info.agreement.code, 'CHAIN_DISAGREE');
  r = await run({ latest: 5n + MAX_BLOCK_SKEW + 1n });
  assert.equal(r.info.agreement.code, 'HEAD_SKEW');
  assert.match(r.info.agreement.text, /one is stale or lying/);
  // at exactly the limit it is fine
  r = await run({ latest: 5n + MAX_BLOCK_SKEW });
  assert.equal(r.info.agreement.level, 'ok');
  await assert.rejects(new Sources([reader(), reader({ chainIdHex: '0x1' })]).loadBonds([1n]).catch((e) => { throw e; }), (e) => e !== undefined, 'loadBonds before connect is not served as agreed data');
});

test('a second endpoint that is down degrades to an AMBER single source; a failing primary is an error', async () => {
  const dead = new RegistryReader(new RpcClient('https://dead.example', { fetch: async () => { throw new Error('offline'); } }), REG);
  const s = new Sources([reader(), dead]);
  const info = await s.connect();
  assert.equal(info.sources, 1);
  assert.equal(info.agreement.level, 'amber');
  assert.equal(info.agreement.code, 'SECOND_RPC_FAILED');
  assert.match(info.agreement.text, /second RPC endpoint unusable/);
  const [v] = await s.loadBonds([1n]);
  assert.equal(v.sources, 1, 'only the primary is consulted after degrading');
  const verdict = assessConnection({ info, settings: { chainId: 31337n }, regAssess: { known: true }, rpcClass: [], nowSeconds: NOW });
  assert.equal(verdict.level, 'amber');
  await assert.rejects(new Sources([dead, reader()]).connect(), /./);
});

test('a second endpoint that answers a header or code read with a revert error has failed to answer: amber with its own words, never an answer that differs', async () => {
  for (const [method, code, shown] of [['eth_getBlockByNumber', 'SECOND_RPC_FAILED', /quota used up/], ['eth_getCode', 'PARTIAL_CHECK', /registry code could not be fetched from the second endpoint/]]) {
    const b = reader({ url: 'https://rpc-b.example' });
    const { fetch } = b.rpc;
    b.rpc.fetch = async (url, init) => {
      const one = (r) => (r.method === method ? { jsonrpc: '2.0', id: r.id, error: { code: 3, message: 'quota used up' } } : null);
      const req = JSON.parse(init.body);
      const answers = [].concat(await (await fetch(url, init)).json()).map((r, i) => one([].concat(req)[i]) ?? r);
      return new Response(JSON.stringify(Array.isArray(req) ? answers : answers[0]));
    };
    const { agreement } = await new Sources([reader(), b]).connect();
    assert.deepEqual([agreement.level, agreement.code], ['amber', code], agreement.text);
    assert.match(agreement.text, shown);
  }
});

test('commitHashOnChain requires both endpoints to agree', async () => {
  const mk = (h) => {
    const r = reader();
    r.commitHashOnChain = async () => h;
    return r;
  };
  const ok = new Sources([mk('0x' + '11'.repeat(32)), mk('0x' + '11'.repeat(32))]);
  assert.equal(await ok.commitHashOnChain(1n, '0x' + '22'.repeat(20), '0x' + '33'.repeat(32), '0x' + '44'.repeat(32)), '0x' + '11'.repeat(32));
  const bad = new Sources([mk('0x' + '11'.repeat(32)), mk('0x' + '12'.repeat(32))]);
  await assert.rejects(bad.commitHashOnChain(1n, '0x' + '22'.repeat(20), '0x' + '33'.repeat(32), '0x' + '44'.repeat(32)), SourceDisagreement);
  assert.equal(bad.agreement.level, 'red');
});

test('describeAge: fresh / stale after 5 minutes / block time in the future', () => {
  assert.equal(STALE_SECONDS, 300n);
  assert.equal(describeAge(1000n, 1004n).level, 'ok');
  assert.match(describeAge(1000n, 1004n).text, /^4s old$/);
  assert.equal(describeAge(1000n, 1300n).level, 'ok', 'exactly 5 minutes is still fine');
  const stale = describeAge(1000n, 1301n);
  assert.equal(stale.level, 'amber');
  assert.match(stale.text, /STALE DATA/);
  const old = describeAge(1000n, 1000n + 86400n * 15n);
  assert.match(old.text, /^15d 00h 00m old: STALE DATA/);
  assert.equal(describeAge(1000n, 990n).level, 'ok', 'a few seconds of clock skew is tolerated');
  const fut = describeAge(1000n + 86400n * 15n, 1000n);
  assert.equal(fut.level, 'amber');
  assert.match(fut.text, /AHEAD of your clock/);
});

test('assessConnection: every amber / red reason, and green only when there are none', async () => {
  const s = new Sources([reader({ url: 'https://rpc-a.example' }), reader({ url: 'https://rpc-b.example' })]);
  const info = await s.connect();
  const base = { info, settings: { chainId: 31337n, rpc2: 'https://rpc-b.example' }, regAssess: { known: true }, rpcClass: SAVED2, nowSeconds: NOW + 1n };
  assert.equal(assessConnection(base).level, 'green');
  const one = (over) => assessConnection({ ...base, ...over });
  assert.match(one({ nowSeconds: NOW + 1000n }).reasons[0].text, /DATA AGE.*STALE/);
  assert.equal(one({ nowSeconds: NOW + 1000n }).level, 'amber');
  assert.match(one({ nowSeconds: NOW - 5000n }).reasons[0].text, /AHEAD of your clock/);
  assert.equal(one({ info: { ...info, pinned: false } }).level, 'amber');
  assert.match(one({ info: { ...info, pinned: false } }).reasons[0].text, /NOT PINNED TO A BLOCK/);
  assert.equal(one({ rpcClass: [{ url: 'x', restricted: true, listed: false, saved: true }, SAVED2[1]] }).level, 'amber', 'a non-empty allow-list that does not name this RPC is still amber');
  assert.equal(one({ rpcClass: [{ url: 'x', restricted: true, listed: true }, { url: 'y', restricted: true, listed: true }] }).level, 'green', 'allow-listed in tiers.json rpcs[]');
  assert.equal(one({ rpcClass: SAVED2 }).level, 'green', 'no allow-list configured, endpoints saved by the user: nothing flagged');
  assert.equal(one({ sameHost: true }).level, 'amber');
  assert.equal(one({ tiersProblem: true }).level, 'amber');
  assert.equal(one({ regAssess: { known: false } }).level, 'red');
  assert.equal(one({ settings: { chainId: 1n } }).level, 'red');
  assert.equal(one({ info: { ...info, agreement: { level: 'red', text: 'x' } } }).level, 'red');
  assert.equal(one({ info: { ...info, agreement: { level: 'single' } } }).level, 'amber');
  assert.equal(one({ info: { ...info, agreement: { level: 'amber', text: 'second RPC endpoint unusable' } } }).level, 'amber');
});

test('state digests: stable, sensitive to every decoded field, blind to RPC error wording', async () => {
  const rd = reader();
  await rd.connect();
  const [v] = await rd.loadBonds([1n]);
  const d = viewDigest(v);
  assert.equal(viewDigest(JSON.parse(JSON.stringify(v, (k, x) => (typeof x === 'bigint' ? { __b: x.toString() } : x)), (k, x) => (x && x.__b ? BigInt(x.__b) : x))), d, 'round trip of the same data');
  assert.notEqual(viewDigest({ ...v, bond: { ...v.bond, shares: v.bond.shares + 1n } }), d);
  assert.notEqual(viewDigest({ ...v, scs: v.scs + 1n }), d);
  assert.notEqual(viewDigest({ ...v, verifierCode: { hash: '0x' + '9'.repeat(64), size: 4 } }), d);
  assert.notEqual(viewDigest({ ...v, token: { ...v.token, decimals: 7 } }), d);
  assert.equal(viewDigest({ ...v, errors: [] }), viewDigest({ ...v, errors: [] }));
  const a = await new RegistryReader(fakeNode({ ...tokens, symbol: 'revert' }), REG).connect();
  assert.equal(infoDigest(a), infoDigest({ ...a }));
  assert.notEqual(infoDigest(a), infoDigest({ ...a, bondCount: 2n }));
  assert.equal(hashCode('0x60016000').size, 4);
  assert.equal(hostKey('https://RPC.Example:8443/key'), 'rpc.example');
  assert.notEqual(hostKey('https://a.example'), hostKey('https://b.example'));
});

/* ------------------------------------------------------------------ R1: where the RPCs came from */

test('R1: two agreeing endpoints that arrived in a LINK are capped at AMBER, with the exact reason', async () => {
  // The attack repro: ?rpc=https://a&rpc2=https://b&registry=<pinned real>&chain=N, both attacker hosts returning identical
  // fabricated data. Everything agrees and the registry is pinned, yet nothing about these endpoints was chosen by the user.
  const s = new Sources([reader({ url: 'https://attacker-a.example' }), reader({ url: 'https://attacker-b.example' })]);
  const info = await s.connect();
  assert.equal(info.agreement.level, 'ok', 'the fabricated data is perfectly consistent');
  const base = { info, settings: { chainId: 31337n, rpc2: 'https://attacker-b.example' }, regAssess: { known: true }, nowSeconds: NOW + 1n };
  const v = assessConnection({ ...base, rpcClass: LINK2 });
  assert.equal(v.level, 'amber');
  assert.equal(v.reasons[0].text, 'RPCs come from the link: not verified by you; save them or add them to tiers.json rpcs[] to trust');
  assert.equal(v.reasons[0].text, RPC_FROM_LINK_TEXT);
  assert.equal(v.reasons[0].code, 'RPC_FROM_LINK');
  assert.equal(v.reasons.length, 1);
  // ONE saved endpoint is not enough: green needs BOTH
  assert.equal(assessConnection({ ...base, rpcClass: [SAVED2[0], LINK2[1]] }).level, 'amber');
  assert.equal(assessConnection({ ...base, rpcClass: [LINK2[0], SAVED2[1]] }).level, 'amber');
  // saved, or allow-listed in tiers.json rpcs[], or one of each: green
  assert.equal(assessConnection({ ...base, rpcClass: SAVED2 }).level, 'green');
  assert.equal(assessConnection({ ...base, rpcClass: [{ url: 'a', restricted: true, listed: true, saved: false }, { url: 'b', restricted: true, listed: true, saved: false }] }).level, 'green');
  assert.equal(assessConnection({ ...base, rpcClass: [SAVED2[0], { url: 'b', restricted: true, listed: true, saved: false }] }).level, 'green');
  // fail closed: no provenance information at all, or fewer entries than endpoints in use, is never green
  assert.equal(assessConnection({ ...base, rpcClass: [] }).level, 'amber');
  assert.equal(assessConnection({ ...base, rpcClass: undefined }).level, 'amber');
  assert.equal(assessConnection({ ...base, rpcClass: [SAVED2[0]] }).level, 'amber');
});

test('R1: a link cannot talk the verdict down from RED either: red reasons stay red, the link reason is added', async () => {
  const s = new Sources([reader({ url: 'https://a.example' }), reader({ url: 'https://b.example' })]);
  const info = await s.connect();
  const v = assessConnection({ info, settings: { chainId: 31337n, rpc2: 'https://b.example' }, regAssess: { known: false }, rpcClass: LINK2, nowSeconds: NOW + 1n });
  assert.equal(v.level, 'red');
  assert.ok(v.reasons.some((r) => r.code === 'RPC_FROM_LINK'));
});

/* ------------------------------------------------------------------ R3: code unavailable vs no code vs unknown */

test('R3: a failed registry code fetch is AMBER "CODE UNAVAILABLE, retry" (headline too); empty code and an unknown hash are RED', async () => {
  const tiers = parseTiers({ version: 1, registries: [], verifiers: [], vaults: [] });
  const A = '0x' + 'aa'.repeat(20);
  const run = async (code) => {
    const s = new Sources([reader({ url: 'https://rpc-a.example' })]);
    const info = { ...(await s.connect()), registryCode: code, agreement: { level: 'ok', text: '' } };
    const regAssess = assessRegistry(tiers, { chainId: 31337n, address: A, code });
    return assessConnection({ info, settings: { chainId: 31337n }, regAssess, rpcClass: [SAVED2[0]], nowSeconds: NOW + 1n });
  };
  const unavailable = await run(null);
  assert.equal(unavailable.level, 'amber');
  assert.match(unavailable.reasons[0].text, /^CODE UNAVAILABLE/);
  assert.match(unavailable.reasons[0].text, /retry/);
  assert.ok(!unavailable.reasons.some((r) => /not recognised|NO CODE|UNKNOWN REGISTRY/i.test(r.text)), JSON.stringify(unavailable.reasons));
  const none = await run({ hash: '0x' + 'c5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470', size: 0 });
  assert.equal(none.level, 'red');
  assert.match(none.reasons[0].text, /^NO CODE AT REGISTRY ADDRESS/);
  const unknown = await run({ hash: '0x' + '12'.repeat(32), size: 5 });
  assert.equal(unknown.level, 'red');
  assert.match(unknown.reasons[0].text, /^registry not recognised/);
  // callers that only pass `known: false` (no flags) are classified from info.registryCode the same way
  const s = new Sources([reader({ url: 'https://rpc-a.example' })]);
  const info = await s.connect();
  const bare = (registryCode) => assessConnection({ info: { ...info, registryCode, agreement: { level: 'ok', text: '' } }, settings: { chainId: 31337n }, regAssess: { known: false }, rpcClass: [SAVED2[0]], nowSeconds: NOW + 1n });
  assert.equal(bare(null).level, 'amber');
  assert.equal(bare({ hash: '0x00', size: 0 }).level, 'red');
  assert.equal(bare(info.registryCode).level, 'red');
});

test('R3: with two endpoints a failed code fetch on ONE of them is amber "not fully cross-checked", not a red disagreement', async () => {
  const s = new Sources([reader({ url: 'https://rpc-a.example' }), reader({ url: 'https://rpc-b.example', codeFails: [REG] })]);
  const info = await s.connect();
  assert.equal(info.agreement.level, 'amber');
  assert.equal(info.agreement.code, 'PARTIAL_CHECK');
  assert.deepEqual(info.agreement.caveats, ['CODE_UNAVAILABLE']);
  const v = assessConnection({ info, settings: { chainId: 31337n, rpc2: 'https://rpc-b.example' }, regAssess: { known: true }, rpcClass: SAVED2, nowSeconds: NOW + 1n });
  assert.equal(v.level, 'amber');
  assert.match(v.reasons[0].text, /^NOT FULLY CROSS-CHECKED: .*registry code could not be fetched from the second endpoint/);
  // but different code that BOTH returned is still red
  const r = new Sources([reader({ url: 'https://rpc-a.example' }), reader({ url: 'https://rpc-b.example', registryCode: '0x600260020202' })]);
  assert.equal((await r.connect()).agreement.code, 'STATE_DISAGREE');
});

/* ------------------------------------------------------------------ R5: block number and hash from BOTH endpoints */

const blockOnly = (number, { hash = true, timestamp = 100 + 86400 * 3 } = {}) => (n) => ({
  number: '0x' + (number ?? n).toString(16),
  ...(hash ? { hash: '0x' + (number ?? n).toString(16).padStart(64, '0') } : {}),
  timestamp: '0x' + BigInt(timestamp).toString(16),
});

test('R5: an endpoint that answers a request for block 5 with "number 0x3, no hash, same timestamp" is never green', async () => {
  const a = reader({ url: 'https://rpc-a.example', latest: 5n });
  const b = reader({ url: 'https://rpc-b.example', latest: 5n, blockOf: (n, tag) => (tag === 'latest' ? blockOnly(undefined)(n) : blockOnly(3n, { hash: false })(n)) });
  const s = new Sources([a, b]);
  const info = await s.connect();
  assert.equal(info.agreement.level, 'red');
  assert.equal(info.agreement.code, 'BLOCK_MISMATCH');
  assert.match(info.agreement.text, /answered a request for block 5 with block 3/);
  const verdict = assessConnection({ info, settings: { chainId: 31337n, rpc2: 'https://rpc-b.example' }, regAssess: { known: true }, rpcClass: SAVED2, nowSeconds: NOW + 1n });
  assert.equal(verdict.level, 'red');
  await assert.rejects(s.loadBonds([1n]), SourceDisagreement, 'nothing is served');
  // the same lie from the FIRST endpoint is caught too
  const s2 = new Sources([b, a]);
  assert.equal((await s2.connect()).agreement.code, 'BLOCK_MISMATCH');
  // and a reader never accepts a different block for an explicit pin
  await assert.rejects(reader({ latest: 5n, blockOf: blockOnly(3n) }).connect({ atBlock: 5n }), /returned block 3 for a request for block 5/);
});

test('R5: block numbers are compared across endpoints (a reader that skips its own check cannot slip a different block through)', async () => {
  const a = reader({ url: 'https://rpc-a.example', latest: 5n });
  const b = reader({ url: 'https://rpc-b.example', latest: 5n });
  const realConnect = b.connect.bind(b);
  b.connect = async (o) => {
    const info = await realConnect(o);
    return { ...info, block: { ...info.block, number: info.block.number - 2n } };
  };
  const info = await new Sources([a, b]).connect();
  assert.equal(info.agreement.code, 'STATE_DISAGREE');
  assert.match(info.agreement.text, /block number/);
});

test('R5: a missing block hash on either endpoint is amber at best, never green', async () => {
  const noHash = (tag) => blockOnly(undefined, { hash: false });
  const a = () => reader({ url: 'https://rpc-a.example', latest: 5n });
  const b = (extra = {}) => reader({ url: 'https://rpc-b.example', latest: 5n, ...extra });
  const check = async (s, which) => {
    const info = await s.connect();
    assert.equal(info.agreement.level, 'amber', which);
    assert.equal(info.agreement.code, 'PARTIAL_CHECK');
    assert.deepEqual(info.agreement.caveats, ['NO_BLOCK_HASH']);
    assert.match(info.agreement.text, /no block hash|neither endpoint returned a block hash/);
    const v = assessConnection({ info, settings: { chainId: 31337n, rpc2: 'https://rpc-b.example' }, regAssess: { known: true }, rpcClass: SAVED2, nowSeconds: NOW + 1n });
    assert.equal(v.level, 'amber', which);
    assert.match(v.reasons[0].text, /^NOT FULLY CROSS-CHECKED/);
  };
  await check(new Sources([a(), b({ blockOf: noHash() })]), 'second has no hash');
  await check(new Sources([reader({ url: 'https://rpc-a.example', latest: 5n, blockOf: noHash() }), b()]), 'first has no hash');
  await check(new Sources([reader({ url: 'https://rpc-a.example', latest: 5n, blockOf: noHash() }), b({ blockOf: noHash() })]), 'neither has a hash');
  // different hashes are still a red disagreement
  const r = await new Sources([a(), b({ hashOf: () => '0x' + 'f'.repeat(64) })]).connect();
  assert.equal(r.agreement.code, 'STATE_DISAGREE');
});

/* ------------------------------------------------------------------ R6: registry-level data is cross-checked at connect time */

test('R6: registry constants and the last bond are compared at connect time (no bond page needed): disagreement is RED', async () => {
  const mk = (url, o = {}) => reader({ url, consts: { bondCount: 3 }, ...o });
  const lying = async (o, label) => {
    const s = new Sources([mk('https://rpc-a.example'), mk('https://rpc-b.example', o)]);
    const info = await s.connect(); // connect only: nothing like #/bond/N is ever loaded (this is what #/hunt does)
    assert.equal(info.agreement.level, 'red', label);
    assert.equal(info.stateHash, null, label);
    return info.agreement;
  };
  let ag = await lying({ consts: { bondCount: 3, feeSink: 8 } }, 'FEE_SINK');
  assert.equal(ag.code, 'STATE_DISAGREE');
  assert.match(ag.text, /feeSink/);
  ag = await lying({ consts: { bondCount: 3, minDeposit: 1n } }, 'MIN_COMMIT_DEPOSIT');
  assert.match(ag.text, /minCommitDeposit/);
  ag = await lying({ consts: { bondCount: 3, maxDeposit: 1n } }, 'MAX_COMMIT_DEPOSIT');
  assert.match(ag.text, /maxCommitDeposit/);
  ag = await lying({ consts: { bondCount: 4 } }, 'bondCount');
  assert.match(ag.text, /bondCount/);
  ag = await lying({ bondOverridesById: { 3: { principalAssets: 1n } } }, 'last bond');
  assert.equal(ag.code, 'LAST_BOND_DISAGREE');
  assert.match(ag.text, /last bond \(#3\)/);
  // a bond that is NOT the last one is not compared at connect time: that is what the per-bond check is for
  const s = new Sources([mk('https://rpc-a.example'), mk('https://rpc-b.example', { bondOverridesById: { 2: { principalAssets: 1n } } })]);
  assert.equal((await s.connect()).agreement.level, 'ok');
  await assert.rejects(s.loadBonds([2n]), SourceDisagreement);
});

test('R6: the agreement text says what was compared, and an empty registry has no bond to compare', async () => {
  const s = new Sources([reader({ url: 'https://rpc-a.example', consts: { bondCount: 2 } }), reader({ url: 'https://rpc-b.example', consts: { bondCount: 2 } })]);
  const info = await s.connect();
  assert.equal(info.agreement.level, 'ok');
  assert.match(info.agreement.text, /headers, registry code and registry constants agree/);
  assert.match(info.agreement.text, /and so does the last bond \(#2\)/);
  assert.match(info.agreement.text, /bond data is checked per bond when opened/);
  assert.deepEqual({ id: info.lastBond.id }, { id: 2n });
  assert.match(info.lastBond.stateHash, /^0x[0-9a-f]{64}$/);
  const empty = new Sources([reader({ url: 'https://rpc-a.example', consts: { bondCount: 0 } }), reader({ url: 'https://rpc-b.example', consts: { bondCount: 0 } })]);
  const e = await empty.connect();
  assert.equal(e.agreement.level, 'ok');
  assert.equal(e.lastBond, null);
  assert.doesNotMatch(e.agreement.text, /last bond/);
  // the last bond is part of the registry state hash
  assert.notEqual(infoDigest({ ...info, lastBond: { id: 2n, stateHash: '0x' + '1'.repeat(64) } }), infoDigest(info));
  assert.notEqual(infoDigest({ ...info, minCommitDeposit: info.minCommitDeposit + 1n }), infoDigest(info));
  assert.notEqual(infoDigest({ ...info, maxCommitDeposit: info.maxCommitDeposit + 1n }), infoDigest(info));
});

test('R6: a second endpoint that cannot serve the last bond degrades to amber single source', async () => {
  const b = reader({ url: 'https://rpc-b.example', consts: { bondCount: 2 } });
  b.loadBonds = async () => {
    throw new RpcError('network', 'offline');
  };
  const s = new Sources([reader({ url: 'https://rpc-a.example', consts: { bondCount: 2 } }), b]);
  const info = await s.connect();
  assert.equal(info.agreement.code, 'SECOND_RPC_FAILED');
  assert.equal(info.agreement.level, 'amber');
  assert.equal(info.sources, 1);
});

test('M1: hostKey normalises trailing DNS dots, omits non-loopback ports, decodes IPv4-mapped IPv6, and collapses loopback aliases', () => {
  assert.equal(hostKey('https://rpc.example.com/a'), 'rpc.example.com');
  assert.equal(hostKey('https://rpc.example.com./b'), 'rpc.example.com');
  assert.equal(hostKey('https://rpc.example.com/a'), hostKey('https://rpc.example.com./b'));
  assert.equal(hostKey('https://RPC.Example.COM.:8443/a'), hostKey('https://rpc.example.com:8443/b'));
  assert.equal(hostKey('https://rpc.example.com/a'), hostKey('https://rpc.example.com:8443/b'));
  assert.equal(hostKey('https://rpc.example.com../a'), 'rpc.example.com');
  assert.equal(hostKey('http://[::1]:8545/x'), '127.0.0.1:8545');
  assert.equal(hostKey('http://[::1]/x'), '127.0.0.1:80');
  assert.equal(hostKey('http://localhost:8545/x'), '127.0.0.1:8545');
  assert.equal(hostKey('https://[::ffff:7f00:1]:8545/x'), '127.0.0.1:8545');
  assert.equal(hostKey('https://[::ffff:192.0.2.1]:8443/x'), '192.0.2.1');
  assert.equal(hostKey('http://[2001:db8::1]:443/rpc'), '[2001:db8::1]');
});

test('L7: connect() propagates BlockMismatchError from pinned[1] even when pinned[0] fails transiently, and does not degrade on non-transient lastBond error', async () => {
  const a = reader({ url: 'https://rpc-a.example', latest: 5n });
  const b = reader({ url: 'https://rpc-b.example', latest: 5n, blockOf: (n, tag) => (tag === 'latest' ? blockOnly(undefined)(n) : blockOnly(3n, { hash: false })(n)) });
  a.connect = async () => {
    throw new RpcError('network', 'primary hiccup');
  };
  await assert.rejects(new Sources([a, b]).connect(), (e) => e instanceof BlockMismatchError && e.returned === 3n);

  const b2 = reader({ url: 'https://rpc-b.example', consts: { bondCount: 2 } });
  b2.loadBonds = async () => {
    throw new Error('non-transient programming error');
  };
  await assert.rejects(new Sources([reader({ url: 'https://rpc-a.example', consts: { bondCount: 2 } }), b2]).connect(), /non-transient/);
});

test('L8: compareViews distinguishes non-transient revert vs decode failures as SourceDisagreement', () => {
  const base = { bond: null, scs: null, slashable: null, challenged: null, verifierCode: null, vaultCode: null, token: null, transient: [] };
  const rev = { ...base, errorKinds: { slashableAssets: 'revert' } };
  const dec = { ...base, errorKinds: { slashableAssets: 'decode' } };
  assert.deepEqual(compareViews(rev, dec).differing, ['slashable']);
  assert.deepEqual(compareViews(rev, { ...base, errorKinds: { slashableAssets: 'revert' } }).differing, []);
});


/* ------------------------------------------------------------------ Q5: the creator of a bond chooses the contracts that answer the token reads */

const HOSTILE = '0x' + '66'.repeat(20);
const SEL_DECIMALS = '0x313ce567';
/**
 * Two (or one) endpoints over a 3-bond registry in which bond `at` (the newest) is denominated in HOSTILE. `answers[i]` says how that token
 * answers decimals() and symbol() on endpoint i: 'huge' (more than an RpcClient reads), 'never', [decimals word, symbol], an Error (the message
 * of a node-side error), or a function of the call object that returns one of the last two.
 */
function hostilePair(answers, extra = [], at = 3) {
  return answers.map((answer, i) => {
    const node = fakeNode({ ...tokens, url: `https://rpc-${i}.example`, consts: { bondCount: 3 }, bondOverridesById: { [at]: { asset: HOSTILE } }, ...extra[i] });
    const { fetch } = node;
    if (answer === 'never') node.timeoutMs = 30;
    node.fetch = async (url, init) => {
      const calls = [].concat(JSON.parse(init.body));
      if (!calls.some((c) => c.method === 'eth_call' && c.params[0].to === HOSTILE)) return fetch(url, init);
      if (answer === 'never') return new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(new Error('aborted'))));
      const reply = (c) => {
        const a = answer === 'huge' ? ['0x' + '00'.repeat(1_100_000), '0x' + '00'.repeat(1_100_000)] : typeof answer === 'function' ? answer(c.params[0]) : answer;
        return a instanceof Error ? { error: { code: -32000, message: a.message } } : { result: c.params[0].data === SEL_DECIMALS ? a[0] : a[1] };
      };
      return new Response(JSON.stringify(calls.map((c) => ({ jsonrpc: '2.0', id: c.id, ...reply(c) }))));
    };
    return new RegistryReader(node, REG);
  });
}

const verdictOf = (info) => assessConnection({ info, settings: { chainId: 31337n, rpc2: 'x' }, regAssess: { known: true }, rpcClass: SAVED2, nowSeconds: NOW + 1n });

test('Q5: a token that answers with too much data, never, or not at all affects its own bond only (two endpoints)', async () => {
  for (const [answer, why] of [['huge', /too large/], ['never', /did not answer/], [new Error('EVM error OutOfGas'), /decimals\(\) failed; symbol\(\) failed/]]) {
    const s = new Sources(hostilePair([answer, answer]));
    const info = await s.connect();
    // connected to BOTH endpoints; the newest bond was compared as far as it can be, and the text says what was not
    assert.equal(info.sources, 2, String(answer));
    assert.equal(s.active.length, 2, String(answer));
    // everything the registry answers agrees, and neither endpoint can read that token: a fact about bond #3, not about this connection
    assert.deepEqual([info.agreement.level, info.agreement.code, info.agreement.caveats], ['ok', 'AGREE', ['LAST_BOND_UNAVAILABLE']], info.agreement.text);
    assert.match(info.agreement.text, /the last bond \(#3\) could not be fully cross-checked: token could not be read from either endpoint/);
    assert.match(info.agreement.text, /contract that the creator of that bond chose/);
    assert.equal(info.lastBond, null);
    assert.doesNotMatch(info.agreement.text, /so does the last bond/);
    assert.deepEqual([verdictOf(info).level, verdictOf(info).reasons], ['green', []]);
    // a list page that contains it: the other bonds are complete and fully compared, and the bad one says what is missing
    const [one, two, bad] = await s.loadBonds([1n, 2n, 3n]);
    for (const x of [one, two]) assert.deepEqual([x.unchecked, x.token.symbol, x.token.decimals, x.tokenProblem], [[], 'mUSD', 6, null]);
    assert.equal(bad.bond.principalAssets, 1_000_000n);
    assert.deepEqual(bad.unchecked, ['token']);
    assert.deepEqual([bad.token.asset, bad.token.symbol, bad.token.decimals], [HOSTILE, null, null]);
    assert.match(bad.tokenProblem, /^Token metadata problem: .* - amounts shown in raw units$/);
    assert.match(bad.tokenProblem, why);
    assert.equal(s.agreement.level, 'ok', 'loading it does not turn the session red');
  }
});

test('Q5: with one endpoint a page that contains such a bond still loads', async () => {
  for (const answer of ['huge', 'never']) {
    const s = new Sources(hostilePair([answer]));
    assert.equal((await s.connect()).agreement.level, 'single');
    const views = await s.loadBonds([1n, 2n, 3n]);
    assert.deepEqual(views.map((v) => v.token.symbol), ['mUSD', 'mUSD', null], answer);
    assert.match(views[2].tokenProblem, /amounts shown in raw units/);
  }
});

test('Q5: a token that neither endpoint can read lowers the verdict when the nodes, and not the contract, are the reason', async () => {
  // how geth and revm word a call that its contract ended; a node-side failure or a mix of both stays amber
  const halts = ['out of gas', 'err: out of gas (supplied gas 530000)', 'EVM error MemoryOOG', 'invalid opcode: INVALID', 'EVM error InvalidFEOpcode', 'invalid jump destination', 'EVM error StackUnderflow', 'stack limit reached 1024 (1023)', 'return data out of bounds'];
  for (const m of halts) assert.equal((await new Sources(hostilePair([new Error(m), 'huge'])).connect()).agreement.level, 'ok', m);
  for (const m of ['upstream timeout', 'rate limited', 'header not found', 'missing trie node', 'internal error']) {
    for (const pair of [[new Error(m), new Error(m)], [new Error(m), 'huge'], ['never', new Error(m)]]) {
      const info = await new Sources(hostilePair(pair)).connect();
      assert.deepEqual([info.agreement.level, info.agreement.caveats, verdictOf(info).level], ['amber', ['LAST_BOND_UNAVAILABLE'], 'amber'], m);
      assert.match(info.agreement.text, /from either endpoint \(network or RPC error\); retry/);
      assert.doesNotMatch(info.agreement.text, /creator/);
    }
  }
  // the token is not the only thing that was not compared
  const info = await new Sources(hostilePair(['huge', 'huge'], [{ failCalls: ['isChallenged'] }, {}])).connect();
  assert.deepEqual([info.agreement.level, info.agreement.caveats], ['amber', ['LAST_BOND_UNAVAILABLE']]);
  assert.match(info.agreement.text, /challenged, token could not be read from either endpoint \(network or RPC error\); retry/);
});

test('Q5: every token read asks for the same gas on both endpoints, so a token cannot answer by the gas cap of a node', async () => {
  const caps = [50_000_000, 10_000_000];
  const by = (limit) => caps.map((cap) => ({ gas }) => (Math.min(gas === undefined ? cap : Number(gas), cap) > limit ? [word(6), strWord('AAA')] : [word(18), strWord('BBB')]));
  for (const limit of [20_000_000, 100_000]) {
    const readers = hostilePair(by(limit));
    const seen = [];
    for (const { rpc } of readers) {
      const { fetch } = rpc;
      rpc.fetch = (url, init) => (seen.push(...[].concat(JSON.parse(init.body)).filter((c) => c.method === 'eth_call').map((c) => c.params[0])), fetch(url, init));
    }
    const s = new Sources(readers);
    const info = await s.connect();
    assert.deepEqual([info.agreement.level, info.agreement.caveats, info.lastBond.id], ['ok', [], 3n], info.agreement.text);
    assert.deepEqual((await s.loadBonds([1n, 2n, 3n])).map((v) => [v.unchecked, v.disputed]), [[[], []], [[], []], [[], []]]);
    const token = seen.filter((c) => c.to !== REG); // vault.asset(), decimals(), symbol()
    assert.ok(token.length >= 6);
    assert.deepEqual([...new Set(token.map((c) => c.gas))], ['0x81650']);
    assert.ok(seen.filter((c) => c.to === REG).every((c) => c.gas === undefined), 'the registry is read as before');
  }
});

test('Q5: a difference in the newest bond is still found: in what the registry says, whatever its token does', async () => {
  const lie = { consts: { bondCount: 3 }, bondOverridesById: { 3: { asset: HOSTILE, principalAssets: 1n } } };
  for (const answers of [['huge', 'huge'], [[word(6), strWord('AAA')], [word(6), strWord('BBB')]]]) {
    for (const extra of [[{}, lie], [lie, {}]]) {
      const s = new Sources(hostilePair(answers, extra));
      const info = await s.connect();
      assert.deepEqual([info.agreement.level, info.agreement.code, info.stateHash], ['red', 'LAST_BOND_DISAGREE', null]);
      assert.match(info.agreement.text, /: bond(, token)? differ .* nothing is shown/);
      await assert.rejects(s.loadBonds([1n]), SourceDisagreement);
    }
  }
  assert.equal((await new Sources(hostilePair([[word(6), strWord('AAA')], [word(6), strWord('AAA')]])).connect()).agreement.level, 'ok');
});

test('Q5: an endpoint that alone cannot read a token is not believed, not called a liar, and the creator of the bond is not blamed', async () => {
  const good = [word(6), strWord('AAA')];
  for (const [answers, side] of [[[good, 'huge'], 'second'], [['huge', good], 'first'], [[good, 'never'], 'second'], [[new Error('out of gas'), good], 'first']]) {
    const s = new Sources(hostilePair(answers));
    const info = await s.connect();
    assert.deepEqual([info.agreement.level, info.agreement.caveats, info.sources], ['amber', ['LAST_BOND_UNAVAILABLE'], 2]);
    assert.match(info.agreement.text, new RegExp(`token could not be read from the ${side} endpoint \\(network or RPC error\\); retry`));
    assert.doesNotMatch(info.agreement.text, /creator/);
    const [v] = await s.loadBonds([3n]);
    assert.deepEqual([v.unchecked, v.disputed], [['token'], []]);
  }
});

test('Q5: a token that answers each endpoint differently is disputed for its own bond, reported, and costs nobody another bond', async () => {
  const cases = [
    [[word(6), strWord('AAA')], [word(6), strWord('BBB')], 'symbol()'],
    [[word(6), strWord('AAA')], [word(18), strWord('AAA')], 'decimals()'],
    [[word(6), strWord('AAA')], [word(18), strWord('BBB')], 'decimals(), symbol()'],
  ];
  for (const [first, second, names] of cases) {
    // newest bond: seen at connect. The connection says so, keeps both endpoints and is not red
    const s = new Sources(hostilePair([first, second]));
    const info = await s.connect();
    assert.deepEqual([info.agreement.level, info.agreement.code, info.agreement.caveats, info.sources], ['amber', 'PARTIAL_CHECK', ['LAST_BOND_DISPUTED'], 2]);
    assert.match(info.agreement.text, /they differ about the last bond \(#3\): token \(.*one endpoint is wrong or lying\).* other bonds are not affected/);
    assert.equal(info.lastBond, null);
    assert.equal(verdictOf(info).level, 'amber');
    // older bond: nothing to see at connect, found when the page is loaded
    const old = new Sources(hostilePair([first, second], [], 2));
    assert.equal((await old.connect()).agreement.level, 'ok');
    for (const [src, at] of [[s, 3], [old, 2]]) {
      const views = await src.loadBonds([1n, 2n, 3n]);
      for (const v of views.filter((x) => x.id !== BigInt(at))) assert.deepEqual([v.unchecked, v.disputed, v.token.symbol, v.token.decimals, v.tokenProblem], [[], [], 'mUSD', 6, null]);
      const bad = views[at - 1];
      assert.deepEqual([bad.unchecked, bad.disputed], [['token'], ['token']]);
      assert.equal(bad.bond.principalAssets, 1_000_000n);
      assert.equal(bad.slashable.assets, 900_000n);
      // the value of neither endpoint is shown, only the asset pinned in the bond, and the text says that they differ
      assert.deepEqual([bad.token.asset, bad.token.vaultAsset, bad.token.decimals, bad.token.symbol, bad.token.symbolRaw], [HOSTILE, null, null, null, null]);
      assert.equal(bad.tokenProblem, bad.token.problem);
      assert.ok(bad.tokenProblem.startsWith(`Token metadata problem: the two RPC endpoints differ about ${names} (`), bad.tokenProblem);
      assert.match(bad.tokenProblem, /one endpoint is wrong or lying\) - amounts shown in raw units$/);
      assert.equal(bad.stateHash, viewDigest(bad), 'the hash is of what is shown');
      const flags = assessBond(parseTiers({ version: 1, registries: [], verifiers: [], vaults: [] }), 31337n, bad).flags.map((f) => f.code);
      assert.ok(flags.includes('TOKEN_METADATA'), flags.join());
      assert.notEqual(src.agreement.level, 'red');
      assert.equal((await src.loadBonds([1n]))[0].token.symbol, 'mUSD');
    }
  }
  // vault.asset() likewise
  const [a, b] = hostilePair([cases[0][0], cases[0][0]], [{}, { vaultAsset: '0x' + '77'.repeat(20) }]);
  const s = new Sources([a, b]);
  await s.connect();
  assert.match((await s.loadBonds([1n]))[0].tokenProblem, /differ about vault\.asset\(\) \(/);
});

/** Two endpoints whose node shows a contract another base fee: the vault of bond `at` reports `values[i]` through slashableAssets on endpoint i. */
function vaultPair(values, at, extra = []) {
  return values.map((value, i) => {
    const node = fakeNode({ ...tokens, url: `https://rpc-${i}.example`, consts: { bondCount: 3 }, ...extra[i] });
    const { fetch } = node;
    const call = encodeCall(REGISTRY_ABI.find((f) => f.name === 'slashableAssets'), [BigInt(at)]);
    node.fetch = async (url, init) => {
      const calls = JSON.parse(init.body);
      const replies = await (await fetch(url, init)).json();
      if (!Array.isArray(calls)) return new Response(JSON.stringify(replies));
      return new Response(JSON.stringify(replies.map((r, k) => (calls[k].method === 'eth_call' && calls[k].params[0].data === call && r.result ? { ...r, result: value } : r))));
    };
    return new RegistryReader(node, REG);
  });
}

test('Q5: a vault that reports another value to each endpoint is disputed for its own bond too: its live value is unknown, never a guess', async () => {
  const value = (ok, assets) => word(ok) + word(assets).slice(2);
  for (const values of [[value(1, 900_000), value(1, 2)], [value(1, 900_000), value(0, 0)], [value(0, 0), value(1, 900_000)]]) {
    for (const at of [3, 2]) {
      const s = new Sources(vaultPair(values, at));
      const info = await s.connect();
      assert.deepEqual([info.agreement.level, info.agreement.caveats], at === 3 ? ['amber', ['LAST_BOND_DISPUTED']] : ['ok', []]);
      const views = await s.loadBonds([1n, 2n, 3n], { yieldReads: { yieldFeeBps: 1000n } });
      for (const v of views.filter((x) => x.id !== BigInt(at))) assert.deepEqual([v.unchecked, v.slashable, v.metrics.liveKnown], [[], { ok: true, assets: 900_000n }, true]);
      const bad = views[at - 1];
      assert.deepEqual([bad.unchecked, bad.disputed, bad.slashable, bad.metrics.liveKnown, bad.metrics.drawdownBps, 'yieldReads' in bad], [['slashable'], ['slashable'], null, false, null, false]);
      assert.match(bad.errors.join(), /^slashableAssets: the two RPC endpoints differ \(.*one endpoint is wrong or lying\)$/);
      assert.equal(bad.token.symbol, 'mUSD');
      const flags = assessBond(parseTiers({ version: 1, registries: [], verifiers: [], vaults: [] }), 31337n, bad).flags;
      assert.equal(flags.find((f) => f.code === 'VAULT_VIEW_FAILED').level, 'red');
      assert.notEqual(s.agreement.level, 'red');
    }
  }
  // the registry itself never answers differently: a revert on one endpoint only, or a difference in any other part, is red as before
  for (const bad of [{ revertCalls: ['slashableAssets'] }, { revertCalls: ['survivalCapitalSeconds'] }, { bondOverridesById: { 3: { shares: 6n } } }]) {
    const info = await new Sources(vaultPair([value(1, 900_000), value(1, 2)], bad.bondOverridesById ? 3 : 2, [{}, bad])).connect();
    assert.deepEqual([info.agreement.level, info.agreement.code], ['red', 'LAST_BOND_DISAGREE']);
  }
});

test('Q5: popper-cli with --rpc2: a reveal of another bond, and of the disputed bond itself, still works; a difference in a bond does not pass', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'popper-creator-parts-'));
  try {
    const proof = new TextEncoder().encode('proof bytes');
    writeFileSync(join(dir, 'proof'), proof);
    const [hunter, salt] = [toChecksumAddress('0x' + '12'.repeat(20)), '0x' + '34'.repeat(32)];
    const run = async (bondId, answers, bad = {}) => {
      const hash = commitHashLocal({ chainId: 31337n, registry: REG, bondId, hunter, proofDigest: proofDigestOf(proof, salt), salt });
      const chain = { commits: { [hash]: { bondId, deposit: 1n, committedAt: NOW - 700n } }, bondOverrides: { verifierCodehash: hashCode('0x60016000').hash } };
      const nodes = hostilePair(answers, [chain, { ...chain, ...bad }]).map((r) => r.rpc);
      const [out, err] = [[], []];
      const argv = ['hunter', 'reveal', '--bond', String(bondId), '--hunter', hunter, '--proof-file', join(dir, 'proof'), '--salt', salt, '--registry', REG, '--rpc', 'https://rpc-0.example', '--rpc2', 'https://rpc-1.example'];
      const code = await popperCli(argv, { writeOut: (l) => out.push(l), writeErr: (l) => err.push(l), now: () => Number(NOW) * 1000, mkClient: (u) => nodes[u.includes('rpc-0') ? 0 : 1] });
      return { code, out: out.join('\n'), err: err.join('\n') };
    };
    const [aaa, bbb] = [[word(6), strWord('AAA')], [word(18), strWord('BBB')]];
    for (const answers of [[aaa, aaa], [aaa, bbb], ['huge', 'huge']]) {
      for (const bondId of [1n, 3n]) {
        const r = await run(bondId, answers);
        assert.deepEqual([r.code, r.err], [0, ''], bondId + ' ' + r.err);
        assert.match(r.out, /revealAndFalsify/);
      }
    }
    assert.match((await run(1n, [aaa, bbb])).out, /they differ about the last bond \(#3\): token/);
    const lie = await run(1n, [aaa, bbb], { bondOverridesById: { 3: { asset: HOSTILE, principalAssets: 1n } } });
    assert.equal(lie.code, 1);
    assert.match(lie.err, /different data for the last bond \(#3\)/);
    assert.doesNotMatch(lie.out, /revealAndFalsify/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Q5: only the token reads are kept apart: a registry read that is too large, or a programming error, still fails the load', async () => {
  const [a] = hostilePair(['huge']);
  const s = new Sources([a]);
  await s.connect();
  const { fetch } = a.rpc;
  a.rpc.fetch = async (url, init) => ([].concat(JSON.parse(init.body)).some((c) => c.params[0].to === REG) ? new Response('['.padEnd(3 << 20)) : fetch(url, init));
  await assert.rejects(s.loadBonds([1n]), (e) => e instanceof RpcError && e.kind === 'size');
  a.rpc.fetch = fetch;
  assert.equal((await s.loadBonds([1n]))[0].token.symbol, 'mUSD');
  a.tokenInfo = async () => {
    throw new TypeError('bug');
  };
  await assert.rejects(s.loadBonds([1n]), TypeError);
});
