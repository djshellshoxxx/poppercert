// registry.test.js - golden getBond decode from anvil, commit-hash parity with the contract, metrics, and the
// RegistryReader against a fake RPC (weird tokens, hostile returns).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { decodeOutputs, encode } from '../js/abi.js';
import { REGISTRY_ABI } from '../js/registry-abi.js';
import { toChecksumAddress } from '../js/address.js';
import { commitHashLocal, proofHashOf, COMMIT_DOMAIN_HASH } from '../js/commit.js';
import { utf8ToBytes, bytesToHex } from '../js/bytes.js';
import { keccak256Hex } from '../js/keccak.js';
import { computeMetrics, STATE, stateName } from '../js/metrics.js';
import { RegistryReader, hashCode } from '../js/registry.js';
import { RpcClient } from '../js/rpc.js';
import { selector } from '../js/abi.js';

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

test('golden: spot-check named fields for the yield bond (#1) and the unbonding bond (#2)', () => {
  const b1 = decodeOutputs(getBond, fx.bonds['1'].raw)[0];
  assert.equal(b1.state, STATE.ACTIVE);
  assert.equal(b1.principalAssets, 1_000_000_000_000n);
  assert.equal(b1.baselineAssets, 1_045_000_000_000n); // 1,050,000 minus the 10% fee on 50,000 yield
  assert.equal(b1.trancheBps, 500n);
  assert.equal(b1.claimParams, '0x24d7d04b7262a310cfd544b10f55eb5e1e29a5cbf0674626aa92f40d348df9de');
  const b2 = decodeOutputs(getBond, fx.bonds['2'].raw)[0];
  assert.equal(b2.state, STATE.UNBONDING);
  assert.equal(b2.unbondReadyAt - b2.createdAt, 90n * 86400n);
  const b5 = decodeOutputs(getBond, fx.bonds['5'].raw)[0];
  assert.equal(b5.claimParams, '0x'); // empty dynamic bytes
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

const REG = '0x' + 'aa'.repeat(20);
const VAULT = '0x' + 'bb'.repeat(20);
const ASSET = '0x' + 'cc'.repeat(20);
const VERIFIER = '0x' + 'dd'.repeat(20);

function word(v) {
  return bytesToHex(encode([{ type: 'uint256' }], [BigInt(v)]));
}

/** Fake node: answers by (to, selector). `tokens` controls how the asset misbehaves. */
function fakeNode({ decimals, symbol, assetReverts = false }) {
  const bondBlob = bytesToHex(encode(getBond.outputs, [{
    claimant: '0x' + '01'.repeat(20), state: 1n, createdAt: 100n, unbondReadyAt: 0n, unbondingPeriod: 1209600n, holdUntil: 0n,
    challengeDeadline: 0n, scdCheckpoint: 100n, closedAt: 0n, trancheBps: 0n, vault: VAULT, verifier: VERIFIER,
    trancheRecipient: '0x' + '00'.repeat(20), commitDepositWei: 10n ** 16n, verifierCodehash: '0x' + '11'.repeat(32),
    specHash: '0x' + '22'.repeat(32), shares: 5n, principalAssets: 1_000_000n, baselineAssets: 1_000_000n, scdAccum: 0n, claimParams: '0x',
  }]));
  const sel = (name, abi = REGISTRY_ABI) => abi.find((f) => f.name === name);
  const fetch = async (url, init) => {
    const reqs = JSON.parse(init.body);
    const handle = (r) => {
      const ok = (result) => ({ jsonrpc: '2.0', id: r.id, result });
      const err = (message) => ({ jsonrpc: '2.0', id: r.id, error: { code: 3, message, data: '0x' } });
      if (r.method === 'eth_chainId') return ok('0x7a69');
      if (r.method === 'eth_getBlockByNumber') return ok({ number: '0x5', timestamp: '0x' + (100 + 86400 * 3).toString(16) });
      if (r.method === 'eth_getCode') return ok(r.params[0] === REG ? '0x6001600101' : '0x60016000');
      const { to, data } = r.params[0];
      const s = data.slice(0, 10);
      if (to === REG) {
        if (s === encodeSel(sel('bondCount'))) return ok(word(1));
        if (s === encodeSel(sel('getBond'))) return ok(bondBlob);
        if (s === encodeSel(sel('survivalCapitalSeconds'))) return ok(word(86400 * 3 * 1_000_000));
        if (s === encodeSel(sel('slashableAssets'))) return ok(word(1) + word(900_000).slice(2));
        if (s === encodeSel(sel('isChallenged'))) return ok(word(0));
        if (s === encodeSel(sel('COMMIT_MATURITY'))) return ok(word(600));
        if (s === encodeSel(sel('REVEAL_WINDOW'))) return ok(word(86400));
        if (s === encodeSel(sel('FEE_SINK'))) return ok(word(7));
      }
      if (to === VAULT && s === '0x38d52e0f') return assetReverts ? err('execution reverted') : ok(word(BigInt(ASSET)));
      if (to === ASSET && s === '0x313ce567') return decimals === 'revert' ? err('execution reverted') : ok(decimals);
      if (to === ASSET && s === '0x95d89b41') return symbol === 'revert' ? err('execution reverted') : ok(symbol);
      return err('execution reverted');
    };
    const out = Array.isArray(reqs) ? reqs.map(handle) : handle(reqs);
    return new Response(JSON.stringify(out));
  };
  return new RpcClient('https://rpc.example', { fetch });
}
const encodeSel = (f) => selector(f);

const strWord = (s) => bytesToHex(encode([{ type: 'string' }], [s]));

test('RegistryReader: happy path loads bond, hashes code locally, normalises token info', async () => {
  const rd = new RegistryReader(fakeNode({ decimals: word(6), symbol: strWord('mUSD') }), REG);
  const info = await rd.connect();
  assert.equal(info.chainId, 31337n);
  assert.equal(info.bondCount, 1n);
  assert.equal(info.commitMaturity, 600n);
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
  assert.equal(v.token.asset, null);
  assert.match(v.tokenProblem, /vault\.asset\(\) failed/);
});
