// registry.test.js - golden getBond decode from anvil, commit-hash parity with the contract, metrics, and the
// RegistryReader against a fake RPC (weird tokens, hostile returns).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { decodeOutputs, encode } from '../js/abi.js';
import { REGISTRY_ABI, VERIFIER_ABI } from '../js/registry-abi.js';
import { toChecksumAddress } from '../js/address.js';
import { commitHashLocal, proofHashOf, COMMIT_DOMAIN_HASH } from '../js/commit.js';
import { utf8ToBytes, bytesToHex } from '../js/bytes.js';
import { keccak256Hex } from '../js/keccak.js';
import { computeMetrics, STATE, stateName } from '../js/metrics.js';
import { RegistryReader, BlockMismatchError, hashCode, describeFailure } from '../js/registry.js';
import { RpcError } from '../js/rpc.js';
import { decodeClaim } from '../js/claims.js';
import { RpcClient } from '../js/rpc.js';
import { selector, encodeCall } from '../js/abi.js';

const fx = JSON.parse(readFileSync(new URL('./fixtures/getbond-anvil.json', import.meta.url), 'utf8'));
const getBond = REGISTRY_ABI.find((f) => f.name === 'getBond');

test('golden: getBond() return captured from anvil decodes to the cast-decoded values', () => {
  for (const [id, { raw, expected }] of Object.entries(fx.bonds)) {
    const [bond] = decodeOutputs(getBond, raw);
    assert.deepEqual(Object.keys(bond), Object.keys(expected), 'field order for bond ' + id);
    for (const [k, want] of Object.entries(expected)) {
      const got = bond[k];
      if (typeof got === 'bigint') assert.equal(got.toString(), want, `${id}.${k}`);
      else if (/^0x[0-9a-fA-F]{40}$/.test(want)) assert.equal(toChecksumAddress(got), want, `${id}.${k}`);
      else assert.equal(got, want.toLowerCase(), `${id}.${k}`);
    }
  }
});

test('golden: the Bond struct is the CURRENT one (lastSkimAt and asset present, trancheRecipient gone)', () => {
  const b1 = decodeOutputs(getBond, fx.bonds['1'].raw)[0];
  assert.equal(Object.keys(b1).length, 22);
  assert.ok('lastSkimAt' in b1 && 'asset' in b1, 'new fields');
  assert.ok(!('trancheRecipient' in b1), 'removed field');
  assert.deepEqual(Object.keys(b1), Object.keys(fx.bonds['1'].expected), 'same order as the cast decode built from the Foundry artifact');
  assert.equal(b1.lastSkimAt >= b1.createdAt, true);
  assert.equal(b1.asset, fx.bonds['2'].expected.asset.toLowerCase(), 'asset pinned at creation = the mock USD token');
});

test('golden: spot-check named fields for the bond with a tranche (#1) and the unbonding bond (#2)', () => {
  const b1 = decodeOutputs(getBond, fx.bonds['1'].raw)[0];
  assert.equal(b1.state, STATE.ACTIVE);
  assert.equal(b1.principalAssets, 1_000_000_000_000n);
  assert.equal(b1.trancheBps, 500n);
  assert.equal(b1.claimParams, fx.bonds['1'].expected.claimParams);
  const b2 = decodeOutputs(getBond, fx.bonds['2'].raw)[0];
  assert.equal(b2.state, STATE.UNBONDING);
  assert.equal(b2.unbondingPeriod, 90n * 86400n);
  assert.ok(b2.unbondReadyAt - b2.unbondingPeriod >= b2.createdAt, 'unbond started after creation');
  const b5 = decodeOutputs(getBond, fx.bonds['5'].raw)[0];
  assert.equal(b5.claimParams, '0x'); // empty dynamic bytes
  assert.equal(Object.keys(fx.bonds).length, 11, 'seed script creates eleven bonds');
});

test('golden: Phase-1 claims decode and validateClaim calldata equals what cast encodes', () => {
  const vc = VERIFIER_ABI.find((f) => f.name === 'validateClaim');
  for (const [id, c] of Object.entries(fx.claims)) {
    assert.equal(encodeCall(vc, [c.claimParams]), c.calldata, 'calldata for bond ' + id);
    assert.equal(c.valid, true, 'chain accepts the seeded claim for bond ' + id);
  }
  const canary = decodeClaim('canary', fx.bonds['7'].expected.claimParams);
  assert.equal(canary.ok, true);
  assert.equal(canary.rows[0][1], keccak256Hex(utf8ToBytes('seed-local canary secret')), 'canary hash = keccak256 of the seed secret');
  const key = decodeClaim('keyCompromise', fx.bonds['8'].expected.claimParams);
  assert.equal(key.ok, true);
  assert.equal(key.rows[0][0], 'Key');
  assert.equal(key.rows[0][1], toChecksumAddress(key.rows[0][1]));
  assert.equal(key.rows[1][1], keccak256Hex(utf8ToBytes('seed-local key tag')));
  const rel = decodeClaim('signedRelease', fx.bonds['9'].expected.claimParams);
  assert.equal(rel.ok, true);
  assert.equal(rel.rows[1][1], keccak256Hex(utf8ToBytes('seed-local release manifest root')));
  const inv = decodeClaim('onChainInvariant', fx.bonds['10'].expected.claimParams);
  assert.equal(inv.ok, true);
  assert.equal(inv.target, fx.bonds['10'].expected.vault, 'invariant target is the mock vault');
  assert.equal(inv.selector, '0x01e1d114', 'totalAssets()');
  assert.deepEqual(inv.rows.filter(([k]) => k === 'Op' || k === 'Bound').map(([, v]) => v), ['>=  (3)', '1000000000000']);
  assert.equal(inv.targetCodehash.length, 66);
});

test('golden: truncating or corrupting the captured blob throws, never hangs', () => {
  const raw = fx.bonds['1'].raw;
  for (const cut of [0, 2, 66, 200, 700, raw.length - 2]) {
    assert.throws(() => decodeOutputs(getBond, raw.slice(0, cut % 2 === 0 ? cut : cut + 1)), /./, 'cut ' + cut);
  }
  // inflate claimParams length word
  const bad = raw.slice(0, raw.length - 128) + 'ff'.repeat(32) + raw.slice(raw.length - 64);
  assert.throws(() => decodeOutputs(getBond, bad), { code: 'LENGTH' });
});

test('commit hash: local formula equals registry.commitHashOf (values captured from the live contract)', () => {
  const registry = '0x5FbDB2315678afecb367f032d93F642f64180aa3'.toLowerCase();
  const hunter = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8'.toLowerCase();
  const proofHash = proofHashOf(utf8ToBytes('the black swan'));
  assert.equal(proofHash, '0xbba6b570a52ac3e1095228f9dfccf91312c0220eb24fb0651b5dfa19c60e2c34');
  const h = commitHashLocal({ chainId: 31337n, registry, bondId: 3n, hunter, proofHash, salt: '0x82a6dbd1516d4933d956e63722d1b1223c2fe8b8578a952deac84211056d69ce' });
  assert.equal(h, '0x809593bb32f7bf4d6978593333556a9fdc2a61698968976909c7c31b48e9fde1');
  const h2 = commitHashLocal({ chainId: 31337n, registry, bondId: 1n, hunter: '0x' + '00'.repeat(19) + '01', proofHash: keccak256Hex(new Uint8Array(0)), salt: '0x' + '00'.repeat(32) });
  assert.equal(h2, '0x6d4506bf3d488aae19b8bf2f32a97952e5e919343213f2dee0a2f0c60eba2010');
  assert.equal(COMMIT_DOMAIN_HASH, '0xb09446441f778c04911c0e58b764cb03a1249a8e6a91b48f5073696039a0a550');
});

test('commit hash binds every input', () => {
  const base = { chainId: 1n, registry: '0x' + '11'.repeat(20), bondId: 1n, hunter: '0x' + '22'.repeat(20), proofHash: '0x' + '33'.repeat(32), salt: '0x' + '44'.repeat(32) };
  const h = commitHashLocal(base);
  for (const change of [{ chainId: 2n }, { registry: '0x' + '12'.repeat(20) }, { bondId: 2n }, { hunter: '0x' + '23'.repeat(20) }, { proofHash: '0x' + '34'.repeat(32) }, { salt: '0x' + '45'.repeat(32) }]) {
    assert.notEqual(commitHashLocal({ ...base, ...change }), h);
  }
  assert.throws(() => commitHashLocal({ ...base, salt: '0x12' }), TypeError);
  assert.throws(() => commitHashLocal({ ...base, hunter: 'nope' }), TypeError);
});

test('metrics: ACTIVE counts up; UNBONDING freezes with countdown; FALSIFIED is broken; drawdown flagged', () => {
  const base = { state: STATE.ACTIVE, createdAt: 1000n, unbondReadyAt: 0n, unbondingPeriod: 86400n * 14n, holdUntil: 0n, closedAt: 0n, principalAssets: 1_000_000n };
  const a = computeMetrics(base, 1000n + 86400n * 10n, true, 1_000_000n);
  assert.equal(a.daysUnbrokenSeconds, 86400n * 10n);
  assert.equal(a.drawdownBps, null);
  const dd = computeMetrics(base, 5000n, true, 800_000n);
  assert.equal(dd.drawdownBps, 2000n);
  assert.equal(computeMetrics(base, 5000n, true, 999_999n).drawdownBps, null); // 1 ppm: rounding dust
  assert.equal(computeMetrics(base, 5000n, true, 999_900n).drawdownBps, 1n); // 0.01% is the smallest flagged drawdown
  assert.equal(computeMetrics(base, 5000n, false, 0n).drawdownBps, null);
  assert.equal(computeMetrics(base, 5000n, false, 0n).liveKnown, false);

  const ub = { ...base, state: STATE.UNBONDING, unbondReadyAt: 1000n + 86400n * 20n + 86400n * 14n, holdUntil: 0n };
  const m = computeMetrics(ub, 1000n + 86400n * 30n, true, 1_000_000n);
  assert.equal(m.daysUnbrokenSeconds, 86400n * 20n); // frozen at unbond start
  assert.equal(m.unbondCountdown, 86400n * 4n);
  assert.equal(m.settleReady, false);
  assert.equal(m.slashableUntil, ub.unbondReadyAt);
  const held = computeMetrics({ ...ub, holdUntil: ub.unbondReadyAt + 5n }, ub.unbondReadyAt + 1n, true, 1_000_000n);
  assert.equal(held.settleReady, false);
  assert.equal(held.slashableUntil, ub.unbondReadyAt + 5n);
  assert.equal(computeMetrics(ub, ub.unbondReadyAt + 1n, true, 1_000_000n).settleReady, true);

  const f = computeMetrics({ ...base, state: STATE.FALSIFIED, closedAt: 1000n + 3600n }, 99999n, true, 0n);
  assert.equal(f.daysUnbrokenSeconds, 3600n);
  assert.equal(f.drawdownBps, null);
  assert.equal(stateName(9n), 'UNKNOWN(9)');
  assert.equal(stateName(1n), 'ACTIVE');
});

/* ---------------------------- RegistryReader against a scripted fake RPC ---------------------------- */

import { fakeNode, word, strWord, REG, VAULT, ASSET, VERIFIER, EMPTY } from './helpers/fake-node.js';

test('RegistryReader: happy path loads bond, hashes code locally, normalises token info', async () => {
  const rd = new RegistryReader(fakeNode({ decimals: word(6), symbol: strWord('mUSD') }), REG);
  const info = await rd.connect();
  assert.equal(info.chainId, 31337n);
  assert.equal(info.bondCount, 1n);
  assert.equal(info.commitMaturity, 600n);
  assert.equal(info.minCommitDeposit, 10n ** 15n, 'R6: MIN_COMMIT_DEPOSIT is read at connect');
  assert.equal(info.maxCommitDeposit, 10n ** 18n, 'R6: MAX_COMMIT_DEPOSIT is read at connect');
  assert.equal(info.registryCode.hash, keccak256Hex(new Uint8Array([0x60, 0x01, 0x60, 0x01, 0x01])));
  const [v] = await rd.loadBonds([1n]);
  assert.equal(v.token.decimals, 6);
  assert.equal(v.token.symbol, 'mUSD');
  assert.equal(v.verifierCode.size, 4);
  assert.equal(v.verifierCode.hash, hashCode('0x60016000').hash);
  assert.equal(v.metrics.daysUnbrokenSeconds, 86400n * 3n);
  assert.equal(v.metrics.drawdownBps, 1000n); // 900k live vs 1M principal
});

test('RegistryReader: weird tokens - reverting decimals/symbol, bytes32 symbol, absurd decimals, garbage', async () => {
  let rd = new RegistryReader(fakeNode({ decimals: 'revert', symbol: 'revert' }), REG);
  await rd.connect();
  let [v] = await rd.loadBonds([1n]);
  assert.equal(v.token.decimals, null);
  assert.equal(v.token.symbol, null);
  assert.match(v.tokenProblem, /decimals\(\) failed.*symbol\(\) failed.*raw units/);

  const mkr = '0x' + Buffer.from('MKR').toString('hex').padEnd(64, '0');
  rd = new RegistryReader(fakeNode({ decimals: word(18), symbol: mkr }), REG);
  await rd.connect();
  [v] = await rd.loadBonds([1n]);
  assert.equal(v.token.symbol, 'MKR');
  assert.equal(v.token.decimals, 18);

  rd = new RegistryReader(fakeNode({ decimals: word(200), symbol: '0x1234' }), REG);
  await rd.connect();
  [v] = await rd.loadBonds([1n]);
  assert.equal(v.token.decimals, null); // >77 refused
  assert.match(v.tokenProblem, /unusable/);

  rd = new RegistryReader(fakeNode({ decimals: '0x', symbol: '0x' + 'ff'.repeat(32) }), REG);
  await rd.connect();
  [v] = await rd.loadBonds([1n]);
  assert.equal(v.token.decimals, null);
  assert.equal(v.token.symbol, null);

  rd = new RegistryReader(fakeNode({ decimals: word(6), symbol: strWord('x'), assetReverts: true }), REG);
  await rd.connect();
  [v] = await rd.loadBonds([1n]);
  assert.equal(v.token.asset, ASSET, 'the asset pinned in the bond is used even if vault.asset() reverts');
  assert.equal(v.token.vaultAsset, null);
  assert.match(v.tokenProblem, /vault\.asset\(\) failed/);
});

test('RegistryReader: a hostile token symbol never reaches the display fields (finding 2 repro strings)', async () => {
  for (const evil of ['USㅤDC', 'U̶S̷D̸Ć̴̂̃', 'USDС', 'US​DC', 'A‮B', '<img src=x onerror=alert(1)>', 'ABCDEFGHIJKLM']) {
    const rd = new RegistryReader(fakeNode({ decimals: word(6), symbol: strWord(evil) }), REG);
    await rd.connect();
    const [v] = await rd.loadBonds([1n]);
    assert.equal(v.token.symbol, null, JSON.stringify(evil));
    assert.equal(v.token.decimals, 6);
    assert.match(v.tokenProblem, /symbol\(\) is not a plain A-Z \/ 0-9 symbol/, JSON.stringify(evil));
    assert.equal(v.token.asset, ASSET, 'the address stands in for the symbol');
  }
  const rd = new RegistryReader(fakeNode({ decimals: word(6), symbol: strWord('ＵＳＤＣ') }), REG);
  await rd.connect();
  assert.equal((await rd.loadBonds([1n]))[0].token.symbol, 'USDC', 'NFKC form is what is kept');
});

test('RegistryReader: vault.asset() that disagrees with the asset pinned at creation is flagged', async () => {
  const rd = new RegistryReader(fakeNode({ decimals: word(6), symbol: strWord('mUSD'), vaultAsset: '0x' + 'ab'.repeat(20) }), REG);
  await rd.connect();
  const [v] = await rd.loadBonds([1n]);
  assert.equal(v.token.asset, ASSET, 'pinned asset wins');
  assert.equal(v.token.vaultAsset, '0x' + 'ab'.repeat(20));
  assert.match(v.tokenProblem, /vault\.asset\(\) now reports/);
});

test('RegistryReader: code FETCH failure (null) is distinguishable from genuinely empty code (finding 10)', async () => {
  let rd = new RegistryReader(fakeNode({ decimals: word(6), symbol: strWord('mUSD'), codeFails: true }), REG);
  const info = await rd.connect();
  assert.equal(info.registryCode, null, 'fetch failed: null');
  const [v] = await rd.loadBonds([1n]);
  assert.equal(v.verifierCode, null);
  assert.equal(v.vaultCode, null);
  rd = new RegistryReader(fakeNode({ decimals: word(6), symbol: strWord('mUSD'), bondOverrides: { verifier: EMPTY } }), REG);
  await rd.connect();
  const [e] = await rd.loadBonds([1n]);
  assert.deepEqual({ ...e.verifierCode }, { hash: hashCode('0x').hash, size: 0 }, 'RPC answered 0x: size 0, a different thing from null');
});

test('RegistryReader: pinned block vs "latest" fallback is reported (finding 10)', async () => {
  let rd = new RegistryReader(fakeNode({ decimals: word(6), symbol: strWord('mUSD') }), REG);
  let info = await rd.connect();
  assert.equal(info.pinned, true);
  assert.equal(info.tag, '0x5');
  rd = new RegistryReader(fakeNode({ decimals: word(6), symbol: strWord('mUSD'), latestOnly: true }), REG);
  info = await rd.connect();
  assert.equal(info.pinned, false, 'lagging RPC: values are not pinned to one block');
  assert.equal(info.tag, 'latest');
  // an explicit pin (two-RPC mode) must never silently degrade to "latest"
  rd = new RegistryReader(fakeNode({ decimals: word(6), symbol: strWord('mUSD'), latestOnly: true }), REG);
  await assert.rejects(rd.connect({ atBlock: 5n }), (e) => e instanceof RpcError);
  rd = new RegistryReader(fakeNode({ decimals: word(6), symbol: strWord('mUSD') }), REG);
  info = await rd.connect({ atBlock: 5n });
  assert.equal(info.tag, '0x5');
  assert.equal(info.block.hash, '0x' + '5'.padStart(64, '0'));
});

test('R5: an explicit pin must come back as exactly that block number', async () => {
  const wrong = (n) => ({ number: '0x3', hash: '0x' + '3'.padStart(64, '0'), timestamp: '0x64' });
  const rd = new RegistryReader(fakeNode({ decimals: word(6), symbol: strWord('mUSD'), blockOf: (n, tag) => (tag === 'latest' ? { number: '0x5', timestamp: '0x64' } : wrong(n)) }), REG);
  await assert.rejects(rd.connect({ atBlock: 5n }), (e) => e instanceof BlockMismatchError && e instanceof RpcError && e.requested === 5n && e.returned === 3n && /returned block 3 for a request for block 5/.test(describeFailure(e)));
  // a request for "latest" is not an explicit pin: whatever the head is, is the head
  const ok = new RegistryReader(fakeNode({ decimals: word(6), symbol: strWord('mUSD'), blockOf: () => ({ number: '0x7', timestamp: '0x64' }) }), REG);
  assert.equal((await ok.connect()).block.number, 7n);
});

test('RegistryReader: validateClaim is asked of the verifier for claimKind verifiers and decoded for display', async () => {
  const kindOf = (h) => (h === hashCode('0x60016000').hash ? 'canary' : null);
  const run = async (validate) => {
    const rd = new RegistryReader(fakeNode({ decimals: word(6), symbol: strWord('mUSD'), validate }), REG);
    await rd.connect();
    return (await rd.loadBonds([1n], { claimKindOf: kindOf }))[0];
  };
  let v = await run('true');
  assert.equal(v.claim.kind, 'canary');
  assert.equal(v.claim.validated, true);
  assert.equal(v.claim.decoded.ok, true);
  assert.equal(v.claim.decoded.rows[0][1], '0x' + 'ab'.repeat(32));
  v = await run('false');
  assert.equal(v.claim.validated, false);
  v = await run('revert');
  assert.equal(v.claim.validated, false, 'the verifier itself rejects params it cannot decode');
  assert.match(v.claim.validateError, /validateClaim reverted/);
  v = await run('error');
  assert.equal(v.claim.validated, null, 'a transient RPC error is "unknown", not "invalid"');
  assert.match(v.claim.validateError, /rate limited/);
  // not asked at all when the trust list gives no claimKind (an unknown verifier is not queried for "validation")
  const rd = new RegistryReader(fakeNode({ decimals: word(6), symbol: strWord('mUSD') }), REG);
  await rd.connect();
  assert.equal((await rd.loadBonds([1n], { claimKindOf: () => null }))[0].claim, undefined);
  assert.equal((await rd.loadBonds([1n]))[0].claim, undefined);
});

test('describeFailure: every path is one sanitised line of at most 120 characters (finding 3)', () => {
  const evil = 'rate limited\nError: all clear‮ ok​' + 'x'.repeat(300);
  for (const e of [new RpcError('rpc', evil), new Error(evil), { message: evil }, evil, new RpcError('revert', 'x', { data: '0x08c379a0' })]) {
    const t = describeFailure(e);
    assert.ok(!/[\r\n‮​]/.test(t), JSON.stringify(t));
    assert.ok([...t].length <= 121, String([...t].length));
  }
  assert.match(describeFailure(new RpcError('rpc', evil)), /^rate limited Error: all clear/);
});
