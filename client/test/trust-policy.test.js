// trust-policy.test.js - pinning a policy to a bond, the local copy of PopperTrustGateLib.evaluate for every fail bit (fake node),
// and the popper-trust-policy/v1 file with hostile input. The comparison with the real contract is in
// tools/popper-policy.e2e.test.mjs. Licence: MIT.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  evaluatePolicyLocal, LOCAL_VERDICT_LIMIT, MAX_NOTE_CHARS, MAX_POLICY_FILE_BYTES, parsePolicyFile, PIN_LIMIT, policyFromBond, POLICY_FILE_FORMAT, readBondForPolicy, serializePolicyFile,
  TrustPolicyError, VAULT_ANSWER_NOTE,
} from '../js/trust-policy.js';
import { GATE_FAIL_BITS, POLICY_FIELDS, policyWarnings } from '../js/trust-gate-read.js';
import { ExtReadError } from '../js/ext-read.js';
import { REGISTRY_ABI } from '../js/registry-abi.js';
import { hashCode, RegistryReader } from '../js/registry.js';
import { SourceDisagreement, Sources } from '../js/sources.js';
import { selector } from '../js/abi.js';
import { toChecksumAddress, ZERO_ADDRESS } from '../js/address.js';
import { hexToBytes, utf8ToBytes } from '../js/bytes.js';
import { keccak256Hex } from '../js/keccak.js';
import { fakeNode, REG, strWord, VAULT, VERIFIER, word } from './helpers/fake-node.js';

const HASH = '0x' + 'c1'.repeat(32);
const ZERO = '0x' + '00'.repeat(32);
const LIVE_CODE = hashCode('0x60016000').hash; // what the fake node serves for every contract but the registry
const CLAIMANT = '0x' + '01'.repeat(20);
const SPEC = '0x' + '22'.repeat(32);
const CLAIM = keccak256Hex(hexToBytes('0x' + 'ab'.repeat(32)));
const code = (c) => (e) => e instanceof ExtReadError && e.code === c;
const fileError = (c) => (e) => e instanceof TrustPolicyError && e.code === c;

/** Fails nothing for the default bond: every check that can be switched off is off. */
const OPEN = Object.freeze({
  requiredVault: ZERO_ADDRESS, expectedVerifierCodehash: ZERO, minPrincipalAssets: 0n, minLiveSlashableAssets: 0n, minSurvivalCapitalSeconds: 0n, minUnbondingPeriod: 0n, maxTrancheBps: 10_000n,
  requireActive: false, requireUnchallenged: false, requireVerifierIntact: false, expectedClaimHash: ZERO, expectedSpecHash: ZERO, requiredClaimant: ZERO_ADDRESS, maxCommitDepositWei: 0n,
});

/** fake-node.js with some registry answers replaced: {functionName: result}. `calls` collects the names of the registry views asked. */
function node({ url = 'https://a.example', answers = {}, calls = [], bond = {}, ...opts } = {}) {
  const client = fakeNode({ decimals: word(6), symbol: strWord('mUSD'), url, ...opts, bondOverrides: { verifierCodehash: LIVE_CODE, ...bond } });
  const inner = client.fetch;
  const bySelector = new Map(REGISTRY_ABI.filter((f) => f.type === 'function').map((f) => [selector(f), f.name]));
  client.fetch = async (u, init) => {
    const reply = await (await inner(u, init)).json();
    const patch = (q, res) => {
      if (q.method !== 'eth_call' || q.params[0].to !== REG) return res;
      const name = bySelector.get(q.params[0].data.slice(0, 10));
      calls.push(`${name}@${q.params[1]}`);
      return Object.hasOwn(answers, name) ? { jsonrpc: '2.0', id: q.id, result: answers[name] } : res;
    };
    const body = JSON.parse(init.body);
    return new Response(JSON.stringify(Array.isArray(body) ? body.map((q) => patch(q, reply.find((x) => x.id === q.id))) : patch(body, reply)));
  };
  return client;
}
async function connected(...clients) {
  const s = new Sources(clients.map((c) => new RegistryReader(c, REG)));
  await s.connect();
  return s;
}
const evaluate = async (policy, opts) => evaluatePolicyLocal(await connected(node(opts)), REG, 1n, { ...OPEN, ...policy });

/* ------------------------------------------------------------------ the decision */

/** name -> [policy, node options]: the state that sets exactly this bit. */
const ONE_BIT = {
  FAIL_NOT_ACTIVE: [{ requireActive: true }, { bond: { state: 2n } }],
  FAIL_NOT_OPEN: [{}, { bond: { state: 3n } }],
  FAIL_VAULT_MISMATCH: [{ requiredVault: VERIFIER }],
  FAIL_VERIFIER_CODEHASH: [{ expectedVerifierCodehash: HASH }],
  FAIL_VERIFIER_CHANGED: [{ requireVerifierIntact: true }, { bond: { verifierCodehash: HASH } }],
  FAIL_PRINCIPAL_LOW: [{ requiredVault: VAULT, minPrincipalAssets: 1_000_001n }],
  FAIL_LIVE_UNAVAILABLE: [{ requiredVault: VAULT, minLiveSlashableAssets: 1n }, { answers: { slashableAssets: word(0) + word(0).slice(2) } }],
  FAIL_LIVE_LOW: [{ requiredVault: VAULT, minLiveSlashableAssets: 900_001n }],
  FAIL_SCD_LOW: [{ requiredVault: VAULT, minSurvivalCapitalSeconds: 86400n * 3n * 1_000_000n + 1n }],
  FAIL_UNBONDING_LOW: [{ minUnbondingPeriod: 1209601n }],
  FAIL_TRANCHE_HIGH: [{ maxTrancheBps: 499n }, { bond: { trancheBps: 500n } }],
  FAIL_CHALLENGED: [{ requireUnchallenged: true }, { answers: { isChallenged: word(1) } }],
  FAIL_CLAIM_HASH: [{ expectedClaimHash: HASH }],
  FAIL_SPEC_HASH: [{ expectedSpecHash: HASH }],
  FAIL_CLAIMANT_MISMATCH: [{ requiredClaimant: VAULT }],
  FAIL_COMMIT_DEPOSIT_HIGH: [{ maxCommitDepositWei: 10n ** 16n - 1n }],
  FAIL_VAULT_UNPINNED: [{ minPrincipalAssets: 1n }],
};

test('every fail bit is set alone by the state that means it', async () => {
  assert.deepEqual(Object.keys(ONE_BIT), [...GATE_FAIL_BITS], 'one case per bit, in bit order');
  for (const [i, name] of GATE_FAIL_BITS.entries()) {
    const [policy, opts] = ONE_BIT[name];
    const v = await evaluate(policy, opts);
    assert.deepEqual([v.ok, v.failMask, v.failures], [false, 1n << BigInt(i), [name]], name);
  }
});

test('the exact limits pass, and an open policy passes', async () => {
  assert.deepEqual([(await evaluate({})).ok, (await evaluate({})).failMask], [true, 0n]);
  const tight = {
    requiredVault: VAULT, expectedVerifierCodehash: LIVE_CODE, minPrincipalAssets: 1_000_000n, minLiveSlashableAssets: 900_000n, minSurvivalCapitalSeconds: 86400n * 3n * 1_000_000n, minUnbondingPeriod: 1209600n, maxTrancheBps: 0n,
    requireActive: true, requireUnchallenged: true, requireVerifierIntact: true, expectedClaimHash: CLAIM, expectedSpecHash: SPEC, requiredClaimant: CLAIMANT, maxCommitDepositWei: 10n ** 16n,
  };
  const v = await evaluate(tight);
  assert.deepEqual([v.ok, v.failures, v.block.number, v.limit], [true, [], 5n, LOCAL_VERDICT_LIMIT]);
  assert.match(v.limit, /one bond at one block\. It says nothing about whether the claim is true\.$/);
});

test('bits add up, and a bond that does not exist fails like in the contract', async () => {
  const many = await evaluate({ requiredVault: VERIFIER, expectedSpecHash: HASH, requireActive: true }, { bond: { state: 4n } });
  assert.deepEqual(many.failures, ['FAIL_NOT_ACTIVE', 'FAIL_NOT_OPEN', 'FAIL_VAULT_MISMATCH', 'FAIL_SPEC_HASH']);
  const none = await evaluate({ requireVerifierIntact: true, requireActive: true }, { bond: { state: 0n, verifier: ZERO_ADDRESS, verifierCodehash: ZERO, claimParams: '0x' } });
  assert.deepEqual(none.failures, ['FAIL_NOT_ACTIVE', 'FAIL_NOT_OPEN', 'FAIL_VERIFIER_CHANGED']);
});

test('only the views the contract would call are asked, all at the pinned block', async () => {
  const asked = async (policy) => {
    const calls = [];
    const s = await connected(node({ calls }));
    calls.length = 0;
    const v = await evaluatePolicyLocal(s, REG, 1n, { ...OPEN, requiredVault: VAULT, ...policy });
    return [v.vaultAnswer, calls];
  };
  assert.deepEqual(await asked({}), [null, ['getBond@0x5']]);
  assert.deepEqual(await asked({ minPrincipalAssets: 1n }), [null, ['getBond@0x5']], 'the principal is the registry\'s own number');
  assert.deepEqual(await asked({ minLiveSlashableAssets: 1n }), [VAULT_ANSWER_NOTE, ['getBond@0x5', 'slashableAssets@0x5']]);
  assert.deepEqual(await asked({ minSurvivalCapitalSeconds: 1n, requireUnchallenged: true }), [null, ['getBond@0x5', 'survivalCapitalSeconds@0x5', 'isChallenged@0x5']]);
  assert.match(VAULT_ANSWER_NOTE, /creator chose that vault and may control it/);
});

test('no verdict without every answer: a failed, reverting, undecodable or impossible read is an error', async () => {
  const live = { requiredVault: VAULT, minLiveSlashableAssets: 1n };
  await assert.rejects(evaluate(live, { failCalls: ['slashableAssets'] }), code('NOT_READ'));
  await assert.rejects(evaluate(live, { revertCalls: ['slashableAssets'] }), code('WRONG_CONTRACT'));
  await assert.rejects(evaluate(live, { answers: { slashableAssets: '0x' } }), code('WRONG_CONTRACT'));
  await assert.rejects(evaluate(live, { answers: { slashableAssets: word(2) + word(5).slice(2) } }), code('WRONG_CONTRACT'));
  for (const failCalls of [['getBond'], ['isChallenged'], ['survivalCapitalSeconds']]) await assert.rejects(evaluate({ requiredVault: VAULT, requireUnchallenged: true, minSurvivalCapitalSeconds: 1n }, { failCalls }), code('NOT_READ'));
  await assert.rejects(evaluate({ requireVerifierIntact: true }, { codeFails: [VERIFIER] }), code('NOT_READ'));
  await assert.rejects(evaluate({}, { bond: { state: 5n } }), code('WRONG_CONTRACT'));
  await assert.rejects(evaluate({ requireVerifierIntact: true }, { bond: { verifierCodehash: hashCode('0x').hash } }), code('WRONG_CONTRACT'));
  await assert.rejects(evaluate({}, { latestOnly: true }), code('NOT_PINNED'));
  const s = await connected(node());
  await assert.rejects(evaluatePolicyLocal(s, VAULT, 1n, OPEN), code('WRONG_REGISTRY'));
  for (const id of [0n, -1n, '01', '0x1', 1, null, 1n << 256n]) await assert.rejects(evaluatePolicyLocal(s, REG, id, OPEN), code('INPUT'));
  await assert.rejects(evaluatePolicyLocal(s, REG, 1n, { ...OPEN, more: 1 }), code('INPUT'));
});

test('two endpoints: both must give the same answers to the reads the verdict uses', async () => {
  const b = (opts) => node({ url: 'https://b.example', ...opts });
  const good = await evaluatePolicyLocal(await connected(node(), b()), REG, 1n, OPEN);
  assert.deepEqual([good.ok, good.agreement.crossChecked, good.agreement.sources], [true, true, 2]);
  assert.equal((await evaluate({})).agreement.crossChecked, false);
  const liar = async (opts, policy) => evaluatePolicyLocal(await connected(node(), b(opts)), REG, 1n, { ...OPEN, ...policy });
  await assert.rejects(liar({ bond: { state: 2n } }), SourceDisagreement);
  await assert.rejects(liar({ answers: { isChallenged: word(1) } }, { requireUnchallenged: true }), SourceDisagreement);
  await assert.rejects(liar({ revertCalls: ['slashableAssets'] }, { requiredVault: VAULT, minLiveSlashableAssets: 1n }), SourceDisagreement);
  await assert.rejects(liar({ failCalls: ['getBond'] }), code('NOT_READ'), 'one endpoint alone is not enough when two were asked');
});

test('the Solidity source of evaluate() is still the one that was copied', () => {
  const sol = readFileSync(new URL('../../extensions/PopperTrustGate.sol', import.meta.url), 'utf8');
  const start = sol.indexOf('function evaluate(IPopperRegistry registry');
  const body = sol.slice(start, sol.indexOf('/// @notice Reverts with {TrustGateFailed}', start)).replace(/\/\/[^\n]*/g, '').replace(/\s+/g, ' ');
  assert.equal(body.match(/failMask \|= FAIL_\w+/g).length, GATE_FAIL_BITS.length);
  assert.equal(keccak256Hex(utf8ToBytes(body)), '0x25bfa4605c7b080a09356b4dcd690ec8788c183a3f92d8b6a9aeb5f3fcd064ed', 'evaluate() changed: compare it with failMaskOf in trust-policy.js, then update this hash');
});

/* ------------------------------------------------------------------ pinning */

const readOf = async (bond) => readBondForPolicy(await connected(node({ bond })), 1n);

test('policyFromBond pins the identity, leaves every threshold open and names it', async () => {
  const read = await readOf({});
  const { policy, warnings, limit } = policyFromBond(read);
  assert.deepEqual({ ...policy }, {
    ...OPEN, requiredVault: VAULT, expectedVerifierCodehash: LIVE_CODE, expectedClaimHash: CLAIM, expectedSpecHash: SPEC, requiredClaimant: CLAIMANT, requireActive: true, requireVerifierIntact: true,
  });
  const thresholds = POLICY_FIELDS.map((f) => f.name).filter((n) => /^(?:min|max)/.test(n)).sort();
  assert.deepEqual(warnings.filter((w) => w.code === 'THRESHOLD_NOT_SET').map((w) => w.field).sort(), thresholds);
  assert.deepEqual(warnings.filter((w) => w.code !== 'THRESHOLD_NOT_SET').map((w) => w.code), ['UNCHALLENGED_OFF']);
  const griefable = policyWarnings({ ...policy, requireUnchallenged: true }).find((w) => w.code === 'GRIEFABLE').text;
  assert.ok(warnings.find((w) => w.code === 'UNCHALLENGED_OFF').text.endsWith(griefable));
  assert.equal(limit, PIN_LIMIT);
  assert.match(PIN_LIMIT, /only equal this bond .* does not say that the vault, the verifier, the claim or the claimant is good/);
  assert.doesNotMatch(warnings.map((w) => w.text).join(' '), /\b(?:safe|recommended|trusted|secure)\b/i);
});

test('a pinned policy passes for its bond and fails for a bond that differs in one pinned value', async () => {
  const { policy } = policyFromBond(await readOf({}));
  assert.equal((await evaluate(policy)).ok, true);
  for (const [bond, want] of [
    [{ vault: VERIFIER }, 'FAIL_VAULT_MISMATCH'], [{ claimParams: '0x' }, 'FAIL_CLAIM_HASH'], [{ specHash: HASH }, 'FAIL_SPEC_HASH'], [{ claimant: VAULT }, 'FAIL_CLAIMANT_MISMATCH'],
  ]) assert.deepEqual((await evaluate(policy, { bond })).failures, [want]);
  assert.deepEqual((await evaluate(policy, { bond: { verifierCodehash: HASH } })).failures, ['FAIL_VERIFIER_CODEHASH', 'FAIL_VERIFIER_CHANGED']);
});

test('a pin does not name one bond: a twin with the same identity and a dust stake meets it, and the limit says so', async () => {
  const { policy, limit } = policyFromBond(await readOf({}));
  const s = await connected(node({ bond: { principalAssets: 1n } }));
  assert.equal((await evaluatePolicyLocal(s, REG, 2n, policy)).ok, true);
  assert.match(limit, /Another bond with the same vault, verifier, claim, spec and claimant meets this policy too, however little is at stake in it/);
});

test('policyFromBond refuses what can not be pinned and says when a pin is weaker than it looks', async () => {
  const pin = async (bond) => policyFromBond(await readOf(bond));
  await assert.rejects(pin({ state: 0n }), code('NO_BOND'));
  for (const state of [3n, 4n, 5n]) await assert.rejects(pin({ state }), code('BOND_OVER'));
  await assert.rejects(pin({ verifierCodehash: HASH }), code('VERIFIER_CHANGED'));
  await assert.rejects(pin({ verifierCodehash: ZERO }), code('VERIFIER_CHANGED'));
  const { bond } = await readOf({});
  for (const verifierCodehash of [null, undefined, '', '0x12']) assert.throws(() => policyFromBond({ bond, verifierCodehash }), code('VERIFIER_CHANGED'));
  for (const v of [undefined, {}, { bond: null }, { bond: { state: '1' } }]) assert.throws(() => policyFromBond(v), code('INPUT'));
  const codes = async (b) => (await pin(b)).warnings.map((w) => w.code);
  assert.ok((await codes({ specHash: ZERO })).includes('SPEC_NOT_PINNED'));
  assert.ok((await codes({ state: 2n })).includes('UNBONDING_NOW'));
  assert.equal((await pin({ state: 2n })).policy.requireActive, true);
  await assert.rejects(readBondForPolicy(await connected(node({ failCalls: ['getBond'] })), 1n), code('NOT_READ'));
  await assert.rejects(readBondForPolicy(await connected(node(), node({ url: 'https://b.example', bond: { claimParams: '0x01' } })), 1n), SourceDisagreement);
});

/* ------------------------------------------------------------------ the file */

const FILE = { chainId: 8453n, registry: REG, policy: { ...OPEN, requiredVault: VAULT, minPrincipalAssets: (1n << 256n) - 1n }, pinnedFrom: { bondId: 7n, blockNumber: 9n }, note: 'for the desk' };
const text = serializePolicyFile(FILE);
const change = (f) => {
  const o = JSON.parse(text);
  f(o);
  return JSON.stringify(o);
};

test('a policy file survives the round trip, with checksums and without losing digits', () => {
  const f = parsePolicyFile(text);
  assert.deepEqual([f.format, f.chainId, f.registry, { ...f.pinnedFrom }, f.note, { ...f.policy }], [POLICY_FILE_FORMAT, 8453n, REG, FILE.pinnedFrom, FILE.note, { ...FILE.policy }]);
  assert.ok(text.includes(toChecksumAddress(VAULT)) && text.endsWith('}\n'));
  assert.equal(serializePolicyFile(f), text);
  const bare = parsePolicyFile(serializePolicyFile({ chainId: 1n, registry: REG, policy: OPEN }));
  assert.deepEqual([bare.pinnedFrom, bare.note], [null, '']);
  assert.ok(f.warnings.every((w) => w.code !== 'NO_CHECKSUM'));
  const loose = parsePolicyFile(change((o) => { o.registry = REG; o.policy.requiredVault = VAULT; }));
  assert.deepEqual(loose.warnings.map((w) => w.code).filter((c) => /CHECKSUM/.test(c)), ['NO_CHECKSUM', 'REGISTRY_NO_CHECKSUM']);
});

test('parsePolicyFile refuses everything else, with fixed text', () => {
  const MARK = 'c0ffee5ec2e7';
  const cases = [
    ['JSON', '{'], ['JSON', ''], ['JSON', '\ufeff' + text], ['JSON', undefined], ['JSON', new Uint8Array(3)], ['SIZE', text + ' '.repeat(MAX_POLICY_FILE_BYTES)],
    ['SHAPE', 'null'], ['SHAPE', '[]'], ['SHAPE', '"x"'], ['FORMAT', change((o) => { o.format = MARK; })], ['FORMAT', change((o) => { o.format = 'popper-trust-policy/v2'; })],
    ['SHAPE', change((o) => { delete o.format; })], ['SHAPE', change((o) => { o[MARK] = MARK; })], ['SHAPE', text.replace('{', `{"__proto__":{"a":"${MARK}"},`)],
    ['SHAPE', change((o) => { o.policy[MARK] = MARK; })], ['SHAPE', change((o) => { delete o.policy.requireActive; })], ['SHAPE', change((o) => { o.pinnedFrom[MARK] = '1'; })], ['SHAPE', change((o) => { o.pinnedFrom.bondId = MARK; })],
    ['SHAPE', change((o) => { o.pinnedFrom.blockNumber = String(1n << 64n); })], ['SHAPE', change((o) => { o.chainId = 8453; })], ['SHAPE', change((o) => { o.chainId = '0'; })], ['SHAPE', change((o) => { o.chainId = String(1n << 64n); })],
    ['SHAPE', change((o) => { o.chainId = '0x2105'; })], ['SHAPE', change((o) => { o.registry = '0x' + '00'.repeat(20); })], ['SHAPE', change((o) => { o.registry = MARK; })], ['SHAPE', change((o) => { o.registry = '0x' + 'Ab'.repeat(20); })],
    ['SHAPE', change((o) => { o.note = null; })], ['SHAPE', change((o) => { o.note = 'x'.repeat(MAX_NOTE_CHARS + 1); })], ['SHAPE', change((o) => { o.note = `${MARK}\u202e`; })], ['SHAPE', change((o) => { o.note = 'a\nb'; })],
    ['SHAPE', change((o) => { o.policy.minPrincipalAssets = 5; })], ['SHAPE', change((o) => { o.policy.minPrincipalAssets = MARK; })], ['SHAPE', change((o) => { o.policy.minPrincipalAssets = String(1n << 256n); })],
    ['SHAPE', change((o) => { o.policy.minUnbondingPeriod = String(1n << 40n); })], ['SHAPE', change((o) => { o.policy.maxTrancheBps = '65536'; })], ['SHAPE', change((o) => { o.policy.maxCommitDepositWei = String(1n << 96n); })],
    ['SHAPE', change((o) => { o.policy.requiredVault = ` ${VAULT}`; })], ['POLICY', change((o) => { o.policy.requireActive = 'true'; })], ['POLICY', change((o) => { o.policy.requireActive = 1; })], ['POLICY', change((o) => { o.policy.expectedClaimHash = MARK; })],
    ['DUPLICATE', text.replace('"requireActive": false', `"requireActive": true, "requireActive": false`)], ['DUPLICATE', text.replace('{', `{"note":"${MARK}",`)], ['DUPLICATE', text.replace('"bondId"', '"bondId": "1", "bond\\u0049d"')],
    ['DUPLICATE', text.replace('"policy": {', '"policy": {}, "policy": {')],
  ];
  for (const [want, t] of cases) assert.throws(() => parsePolicyFile(t), (e) => fileError(want)(e) && !e.message.includes(MARK), `${want}: ${String(t).slice(0, 700)}`);
});

test('serializePolicyFile never writes a file that can not be read back', () => {
  for (const over of [{ chainId: 0n }, { registry: '0x12' }, { note: 'a\nb' }, { pinnedFrom: { bondId: 0n, blockNumber: 1n } }, { registry: ZERO_ADDRESS }]) assert.throws(() => serializePolicyFile({ ...FILE, ...over }), TrustPolicyError);
  assert.throws(() => serializePolicyFile({ ...FILE, policy: {} }), code('INPUT'));
});
