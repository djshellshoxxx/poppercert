// registry.test.js - golden getBond decode from anvil, commit-hash parity with the contract, metrics, and the
// RegistryReader against a fake RPC (weird tokens, hostile returns).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { decodeOutputs, encode } from '../js/abi.js';
import { REGISTRY_ABI, VERIFIER_ABI } from '../js/registry-abi.js';
import { toChecksumAddress } from '../js/address.js';
import { commitHashLocal, proofDigestOf, crossCheckVector, COMMIT_DOMAIN_HASH } from '../js/commit.js';
import { utf8ToBytes, bytesToHex } from '../js/bytes.js';
import { keccak256Hex } from '../js/keccak.js';
import { computeMetrics, STATE, stateName } from '../js/metrics.js';
import { RegistryReader, BlockMismatchError, hashCode, verifierCodeProblem, describeFailure } from '../js/registry.js';
import { RpcError } from '../js/rpc.js';
import { decodeClaim } from '../js/claims.js';
import { RpcClient } from '../js/rpc.js';
import { selector, encodeCall } from '../js/abi.js';

const fx = JSON.parse(readFileSync(new URL('./fixtures/getbond-anvil.json', import.meta.url), 'utf8'));
const getBond = REGISTRY_ABI.find((f) => f.name === 'getBond');

test('verifierCodeProblem: exactly the code for which createBond reverts (PopperRegistry._isDelegated: 23 bytes that start with 0xef0100)', () => {
  const at = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
  const delegated = hashCode('0xef0100' + at.slice(2).toLowerCase());
  assert.equal(delegated.delegate, at.toLowerCase());
  assert.match(verifierCodeProblem(delegated), new RegExp(`delegates its code to ${at} \\(EIP-7702\\).*DelegatedVerifier`));
  assert.match(verifierCodeProblem(hashCode('0x')), /no contract code.*NotAContract/);
  for (const code of ['0x6001', '0xef0100', '0xef0100' + '11'.repeat(19), '0xef0100' + '11'.repeat(21), '0xef0101' + '11'.repeat(20), '0x' + '11'.repeat(23)]) {
    assert.equal(verifierCodeProblem(hashCode(code)), null, code);
    assert.deepEqual(Object.keys(hashCode(code)), ['hash', 'size'], code);
  }
});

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

// Known-answer vectors, computed INDEPENDENTLY of this client with Foundry's cast (cast keccak / cast abi-encode) and
// confirmed against registry.commitHashOf by the end-to-end run (e2e/e2e.mjs). The commit hash binds
// proofDigest = keccak256(salt ++ proof) (the 32 salt bytes first, then the raw proof bytes), NOT keccak256(proof):
//   DOM=$(cast keccak "POPPER/Commit/v1")
//   D=$(cast keccak "${SALT}${PROOF_HEX#0x}")                      # proofDigest
//   cast keccak $(cast abi-encode "f(bytes32,uint256,address,uint256,address,bytes32,bytes32)" $DOM $CHAIN $REG $BOND $HUNTER $D $SALT)
const REGISTRY_LC = '0x5FbDB2315678afecb367f032d93F642f64180aa3'.toLowerCase();
const HUNTER_LC = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8'.toLowerCase();
const hexOf = (s) => '0x' + Buffer.from(s).toString('hex');
const ramp = (n, mul, add) => Uint8Array.from({ length: n }, (_, i) => (i * mul + add) % 256);
const COMMIT_VECTORS = [
  {
    name: 'seed-local hunt: text proof "the black swan", anvil registry and hunter 1, bond 3',
    chainId: 31337n, registry: REGISTRY_LC, bondId: 3n, hunter: HUNTER_LC, proof: utf8ToBytes('the black swan'),
    salt: '0x82a6dbd1516d4933d956e63722d1b1223c2fe8b8578a952deac84211056d69ce',
    digest: '0x2fe0ad43c97397ddf6935dc136d354e0a6771d1f9f4a751078f3b2d9e0e930d6',
    commit: '0x97fc6c04933288f59f55a6474281ea30379feadda9424dfe68873f5fd7890b87',
  },
  {
    name: 'empty proof, zero salt (the digest is keccak256 of 32 zero bytes)',
    chainId: 31337n, registry: REGISTRY_LC, bondId: 1n, hunter: '0x' + '00'.repeat(19) + '01', proof: new Uint8Array(0),
    salt: '0x' + '00'.repeat(32),
    digest: '0x290decd9548b62a8d60345a988386fc84ba6bc95484008f6362f93160ef3e563',
    commit: '0x0a6e73a88ddf52fd0138f646eebd800e0a98e748a0f63aaf1346f5d5844fd3f9',
  },
  {
    name: '300-byte proof (several keccak blocks), chain 8453, bond 10',
    chainId: 8453n, registry: REGISTRY_LC, bondId: 10n, hunter: HUNTER_LC, proof: ramp(300, 7, 3),
    salt: '0x' + '11'.repeat(32),
    digest: '0x3003c17e73367268db99b27fff6f722c18ef1d122c9f4eec19088c00d7406dff',
    commit: '0x1c6bbd64311c128021e1f924de5987e242b2e9a70b4aecb7560aee96138473a5',
  },
  {
    name: '104-byte proof: salt ++ proof is exactly one keccak rate block (136 bytes), chain 1, bond 2',
    chainId: 1n, registry: REGISTRY_LC, bondId: 2n, hunter: HUNTER_LC, proof: ramp(104, 13, 5),
    salt: '0x' + 'ab'.repeat(32),
    digest: '0x7a047ef1916a0b749ff2b4275ed2b7128108d5d80f4cb2eaf751d671ceb04744',
    commit: '0x7fb783206d540746c9241fc63653c88fb0fc6ff90de239338d0b961563e56fad',
  },
];

test('C1: proofDigestOf = keccak256(salt ++ proof) and commitHashLocal match known-answer vectors computed with cast', () => {
  assert.equal(COMMIT_DOMAIN_HASH, '0xb09446441f778c04911c0e58b764cb03a1249a8e6a91b48f5073696039a0a550');
  for (const v of COMMIT_VECTORS) {
    const digest = proofDigestOf(v.proof, v.salt);
    assert.equal(digest, v.digest, v.name + ': proofDigest');
    const h = commitHashLocal({ chainId: v.chainId, registry: v.registry, bondId: v.bondId, hunter: v.hunter, proofDigest: digest, salt: v.salt });
    assert.equal(h, v.commit, v.name + ': commitHash');
  }
});

test('C1: the digest is BLINDED: it is not keccak256(proof) (the public claimParams word of a canary), depends on the salt, and on every proof byte', () => {
  const proof = utf8ToBytes('the black swan');
  const plain = keccak256Hex(proof);
  assert.equal(plain, '0xbba6b570a52ac3e1095228f9dfccf91312c0220eb24fb0651b5dfa19c60e2c34', 'the public canary-style hash, as before');
  const salt = '0x82a6dbd1516d4933d956e63722d1b1223c2fe8b8578a952deac84211056d69ce';
  const d = proofDigestOf(proof, salt);
  assert.notEqual(d, plain, 'someone who only knows keccak256(proof) can not compute the digest');
  assert.notEqual(proofDigestOf(proof, '0x' + '00'.repeat(32)), d, 'the salt is part of it');
  assert.notEqual(proofDigestOf(utf8ToBytes('the black swaN'), salt), d, 'so is every proof byte');
  // order matters: salt FIRST, then the proof (abi.encodePacked(salt, proof)), not proof ++ salt
  assert.notEqual(keccak256Hex(new Uint8Array([...proof, ...Buffer.from(salt.slice(2), 'hex')])), d);
  assert.equal(keccak256Hex(new Uint8Array([...Buffer.from(salt.slice(2), 'hex'), ...proof])), d);
  assert.throws(() => proofDigestOf('not bytes', salt), TypeError);
  assert.throws(() => proofDigestOf(proof, '0x12'), TypeError);
});

test('C1: a commit hash made with the OLD digest keccak256(proof) is not the commit hash (the old API is gone)', () => {
  const v = COMMIT_VECTORS[0];
  const old = commitHashLocal({ chainId: v.chainId, registry: v.registry, bondId: v.bondId, hunter: v.hunter, proofDigest: keccak256Hex(v.proof), salt: v.salt });
  assert.notEqual(old, v.commit);
  assert.throws(() => commitHashLocal({ chainId: 1n, registry: v.registry, bondId: 1n, hunter: v.hunter, proofHash: keccak256Hex(v.proof), salt: v.salt }), TypeError, 'proofHash is no longer an input');
});

test('commit hash binds every input', () => {
  const base = { chainId: 1n, registry: '0x' + '11'.repeat(20), bondId: 1n, hunter: '0x' + '22'.repeat(20), proofDigest: '0x' + '33'.repeat(32), salt: '0x' + '44'.repeat(32) };
  const h = commitHashLocal(base);
  for (const change of [{ chainId: 2n }, { registry: '0x' + '12'.repeat(20) }, { bondId: 2n }, { hunter: '0x' + '23'.repeat(20) }, { proofDigest: '0x' + '34'.repeat(32) }, { salt: '0x' + '45'.repeat(32) }]) {
    assert.notEqual(commitHashLocal({ ...base, ...change }), h);
  }
  assert.throws(() => commitHashLocal({ ...base, salt: '0x12' }), TypeError);
  assert.throws(() => commitHashLocal({ ...base, hunter: 'nope' }), TypeError);
  assert.throws(() => commitHashLocal({ ...base, proofDigest: '0x12' }), TypeError);
});

test('C1: the registry cross-check uses a THROWAWAY vector; the real proof, salt and digest never leave the page', () => {
  const a = crossCheckVector();
  const b = crossCheckVector();
  assert.equal(a.proof.length, 32);
  assert.match(a.salt, /^0x[0-9a-f]{64}$/);
  assert.notEqual(a.salt, b.salt, 'fresh randomness every call');
  assert.notDeepEqual([...a.proof], [...b.proof]);
  // injectable randomness: deterministic for tests
  const fixed = crossCheckVector((n) => new Uint8Array(n).fill(7));
  assert.equal(fixed.salt, '0x' + '07'.repeat(32));
  assert.deepEqual([...fixed.proof], new Array(32).fill(7));
});

test('C1: commitHashOnChain sends (bondId, hunter, digest, salt) and nothing else: the proof is not an argument', async () => {
  const seen = [];
  const fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    for (const r of Array.isArray(body) ? body : [body]) seen.push(r);
    const one = (r) => ({ jsonrpc: '2.0', id: r.id, result: r.method === 'eth_chainId' ? '0x7a69' : '0x' + '9'.repeat(64) });
    return new Response(JSON.stringify(Array.isArray(body) ? body.map(one) : one(body)));
  };
  const rd = new RegistryReader(new RpcClient('https://rpc.example', { fetch }), REGISTRY_LC);
  const v = COMMIT_VECTORS[0];
  const digest = proofDigestOf(v.proof, v.salt);
  await rd.commitHashOnChain(v.bondId, v.hunter, digest, v.salt);
  const call = seen.find((r) => r.method === 'eth_call');
  const data = call.params[0].data;
  assert.equal(data.slice(0, 10), selector(REGISTRY_ABI.find((f) => f.name === 'commitHashOf')));
  assert.equal(data.length, 10 + 4 * 64, 'four 32-byte words: bondId, hunter, proofDigest, salt');
  assert.ok(data.includes(digest.slice(2)) && data.includes(v.salt.slice(2)));
  assert.ok(!data.includes(Buffer.from(v.proof).toString('hex')), 'the proof itself is never in the call');
  assert.equal(REGISTRY_ABI.find((f) => f.name === 'commitHashOf').inputs[2].name, 'proofDigest');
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

test('DCO-3/C4: settleReady is STRICT like the contract (settle needs now > unbondReadyAt AND now > holdUntil): false at ==, true at +1', () => {
  const base = { state: STATE.UNBONDING, createdAt: 1000n, unbondingPeriod: 86400n * 14n, unbondReadyAt: 1000n + 86400n * 20n, holdUntil: 0n, closedAt: 0n, principalAssets: 1_000_000n };
  const ready = (b, now) => computeMetrics(b, now, true, 1_000_000n).settleReady;
  // the timelock alone
  assert.equal(ready(base, base.unbondReadyAt - 1n), false);
  assert.equal(ready(base, base.unbondReadyAt), false, 'at exactly unbondReadyAt the contract still reverts NotYetWithdrawable');
  assert.equal(ready(base, base.unbondReadyAt + 1n), true);
  // a hold-back (holdUntil) later than the timelock: it is the binding one
  const held = { ...base, holdUntil: base.unbondReadyAt + 5n };
  assert.equal(ready(held, held.holdUntil - 1n), false);
  assert.equal(ready(held, held.holdUntil), false, 'at exactly holdUntil a reveal is still valid and settle still reverts');
  assert.equal(ready(held, held.holdUntil + 1n), true);
  // a hold-back that has already passed does not delay anything: only the timelock boundary matters
  const old = { ...base, holdUntil: base.unbondReadyAt - 100n };
  assert.equal(ready(old, old.unbondReadyAt), false);
  assert.equal(ready(old, old.unbondReadyAt + 1n), true);
  // both equal: still strict on the one instant
  const same = { ...base, holdUntil: base.unbondReadyAt };
  assert.equal(ready(same, same.holdUntil), false);
  assert.equal(ready(same, same.holdUntil + 1n), true);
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
