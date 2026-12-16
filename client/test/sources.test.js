// sources.test.js - two independent RPC endpoints: same-block pinning, agreement, disagreement (red), single source
// (amber), data age, and the overall connection verdict (finding 4).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RegistryReader, hashCode } from '../js/registry.js';
import { RpcClient } from '../js/rpc.js';
import { Sources, SourceDisagreement, MAX_BLOCK_SKEW, describeAge, assessConnection, viewDigest, infoDigest, hostKey, STALE_SECONDS } from '../js/sources.js';
import { fakeNode, word, strWord, REG } from './helpers/fake-node.js';

const tokens = { decimals: word(6), symbol: strWord('mUSD') };
const reader = (opts = {}) => new RegistryReader(fakeNode({ ...tokens, ...opts }), REG);
const NOW = 100n + 86400n * 3n; // the fake chain's block time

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
  const verdict = assessConnection({ info, settings: { chainId: 31337n }, regAssess: { known: true }, rpcClass: [{ url: 'a', restricted: false, listed: false }], nowSeconds: NOW + 5n });
  assert.equal(verdict.level, 'green');
  assert.deepEqual(verdict.reasons, []);
});

test('two endpoints: different bond state at the same block is RED and nothing is returned', async () => {
  const s = new Sources([reader({ url: 'https://rpc-a.example' }), reader({ url: 'https://rpc-b.example', bondOverrides: { principalAssets: 9_999_999n } })]);
  const info = await s.connect();
  assert.equal(info.agreement.level, 'ok', 'connection-level data matches; the bond data does not');
  await assert.rejects(s.loadBonds([1n]), (e) => e instanceof SourceDisagreement && /different data for bond #1/.test(e.message) && /state hash 0x/.test(e.message));
  assert.equal(s.agreement.level, 'red');
  assert.equal(s.agreement.code, 'BOND_DISAGREE');
  await assert.rejects(s.loadBonds([1n]), SourceDisagreement, 'stays red: no data is served once the sources disagree');
  const v = assessConnection({ info: { ...info, agreement: s.agreement }, settings: { chainId: 31337n }, regAssess: { known: true }, rpcClass: [], nowSeconds: NOW });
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
  const base = { info, settings: { chainId: 31337n }, regAssess: { known: true }, rpcClass: [], nowSeconds: NOW + 1n };
  assert.equal(assessConnection(base).level, 'green');
  const one = (over) => assessConnection({ ...base, ...over });
  assert.match(one({ nowSeconds: NOW + 1000n }).reasons[0].text, /DATA AGE.*STALE/);
  assert.equal(one({ nowSeconds: NOW + 1000n }).level, 'amber');
  assert.match(one({ nowSeconds: NOW - 5000n }).reasons[0].text, /AHEAD of your clock/);
  assert.equal(one({ info: { ...info, pinned: false } }).level, 'amber');
  assert.match(one({ info: { ...info, pinned: false } }).reasons[0].text, /NOT PINNED TO A BLOCK/);
  assert.equal(one({ rpcClass: [{ url: 'x', restricted: true, listed: false }] }).level, 'amber');
  assert.equal(one({ rpcClass: [{ url: 'x', restricted: true, listed: true }] }).level, 'green');
  assert.equal(one({ rpcClass: [{ url: 'x', restricted: false, listed: false }] }).level, 'green', 'no allow-list configured: nothing flagged');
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
  assert.equal(hostKey('https://RPC.Example:8443/key'), 'rpc.example:8443');
  assert.notEqual(hostKey('https://a.example'), hostKey('https://b.example'));
});
