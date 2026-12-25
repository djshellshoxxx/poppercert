// trust-policy.js - policies for PopperTrustGate as files, and the gate's decision computed here instead of asked for:
//   policyFromBond       pins what identifies a bond that was read (vault, verifier code, claim, spec, claimant)
//   evaluatePolicyLocal  the same (ok, failMask) as PopperTrustGateLib.evaluate, from registry reads at one pinned block
//   parsePolicyFile / serializePolicyFile  the popper-trust-policy/v1 file
// Browser-safe, read-only and without network code of its own: reads go through a connected RegistryReader or Sources. The policy
// struct, its strict check, its warnings and the names of the fail bits belong to trust-gate-read.js.
//
// What this can not say: that a pinned value is good (it only equals one bond), that the registry is the PopperRegistry of this
// repository (tools/verify-deployment.mjs checks that), or that a claim is true.
// In no audit wave: needs an owner decision before real use. Licence: MIT.

import { parseAddress, toChecksumAddress, ZERO_ADDRESS } from './address.js';
import { bytesToHex, hexToBytes, isHexN, utf8ToBytes } from './bytes.js';
import { countJsonKeys } from './claim-doc.js';
import { parseChainId } from './config.js';
import { readAll, readAtOneBlock, readCode, requireAddress } from './copool-read.js';
import { ExtReadError } from './ext-read.js';
import { extFunction } from './ext-tx-export.js';
import { keccak256 } from './keccak.js';
import { STATE } from './metrics.js';
import { REGISTRY_ABI } from './registry-abi.js';
import { decodeFailMask, GATE_FAIL_BITS, POLICY_FIELDS, policyWarnings, validatePolicy } from './trust-gate-read.js';

const ZERO_HASH = '0x' + '00'.repeat(32);
const EMPTY_CODE_HASH = bytesToHex(keccak256(new Uint8Array(0)));
/** Far above what the registry accepts: longer bytes are a lie of the node and are not hashed. */
const MAX_CLAIM_BYTES = 1 << 16;

/** Show this next to every pinned policy. */
export const PIN_LIMIT = 'The pinned values only equal this bond at the block that was read. That does not say that the vault, the verifier, the claim or the claimant is good. Another bond with the same vault, verifier, claim, spec and claimant meets this policy too, however little is at stake in it, until you set thresholds.';
/** Show this next to every local verdict. */
export const LOCAL_VERDICT_LIMIT = 'This is a statement about one bond at one block. It says nothing about whether the claim is true.';
/** Part of a verdict that used slashableAssets. */
export const VAULT_ANSWER_NOTE = 'The live value is whatever the bond\'s vault answered, and the bond\'s creator chose that vault and may control it. A vault can answer differently at another block or to another caller, so the contract can get another result than this one.';

/* ------------------------------------------------------------------ reading a bond */

const view = (name) => extFunction(REGISTRY_ABI, name);

function bondIdArg(raw) {
  const text = typeof raw === 'bigint' ? raw.toString() : typeof raw === 'string' ? raw : '';
  if (!/^[1-9][0-9]{0,77}$/.test(text) || BigInt(text) >> 256n) throw new ExtReadError('INPUT', 'The bond id must be a positive decimal integer');
  return BigInt(text);
}

/** getBond, the extra views asked for, and the code of the verifier: every endpoint, one block, or an error. */
async function readBond(source, id, { extra = [], code = true }) {
  const { value, context } = await readAtOneBlock(source, async (reader) => {
    const specs = Object.fromEntries(['getBond', ...extra].map((n) => [n, { to: reader.registry, fn: view(n), args: [id] }]));
    const got = await readAll(reader, specs);
    const b = got.values.getBond;
    // A bond without a recorded code hash fails the verifier check whatever the code is.
    const verifierCode = code && b && b.verifierCodehash !== ZERO_HASH ? await readCode(reader, b.verifier) : null;
    return { ...got, verifierCode };
  }, 'bond');
  const refused = Object.keys(value.refused);
  if (refused.length) throw new ExtReadError('WRONG_CONTRACT', `The registry call ${refused.join(', ')} reverted or returned data that does not decode: not a PopperRegistry, or the endpoint gave the call too little gas. There is no verdict.`);
  return { ...value, context };
}

/**
 * What policyFromBond needs, read at one pinned block from every endpoint of `source`.
 * @returns {Promise<{bond: object, verifierCodehash: string|null, block: {number: bigint, timestamp: bigint}, registry: string, agreement: object}>}
 */
export async function readBondForPolicy(source, bondId) {
  const { values, verifierCode, context } = await readBond(source, bondIdArg(bondId), {});
  return {
    bond: values.getBond, verifierCodehash: verifierCode && verifierCode.size > 0 ? verifierCode.hash : null,
    block: { number: context.block, timestamp: context.now }, registry: context.registry, agreement: context.agreement,
  };
}

/* ------------------------------------------------------------------ a policy from a bond */

/** The thresholds a pin leaves open: neutral value and what that means. */
const THRESHOLDS = Object.freeze([
  ['minPrincipalAssets', 0n, 'any principal passes, however small. A minimum counts raw units of the vault asset'],
  ['minLiveSlashableAssets', 0n, 'the live value of the stake is not looked at, so a vault that lost everything passes'],
  ['minSurvivalCapitalSeconds', 0n, 'a bond passes from the moment it is created'],
  ['minUnbondingPeriod', 0n, 'the length of the unbonding period is not looked at'],
  ['maxTrancheBps', 10_000n, 'any burned tranche passes'],
  ['maxCommitDepositWei', 0n, 'any commit deposit passes, also one that is high enough to keep hunters away'],
]);

const keccakHex = (hex) => bytesToHex(keccak256(hexToBytes(hex, MAX_CLAIM_BYTES)));

function claimHashOf(bond) {
  if (typeof bond.claimParams !== 'string' || bond.claimParams.length > 2 + 2 * MAX_CLAIM_BYTES) throw new ExtReadError('WRONG_CONTRACT', 'The claim of this bond is longer than a PopperRegistry accepts');
  return keccakHex(bond.claimParams);
}

/**
 * Pure: a policy that pins what identifies this bond. Thresholds are never guessed: each stays at its neutral value and is named in
 * the warnings. requireActive and requireVerifierIntact are on, requireUnchallenged is off (see its warning).
 * @param {{bond: object, verifierCodehash: string|null}} read the bond as getBond returned it and the hash of the code its verifier
 *        has now, from the same block (readBondForPolicy)
 * @returns {{policy: object, warnings: Array<{code: string, text: string, field?: string}>, limit: string}}
 * @throws {ExtReadError} for a bond that does not exist or is over, or whose verifier code is not the recorded one
 */
export function policyFromBond({ bond, verifierCodehash } = {}) {
  if (!bond || typeof bond.state !== 'bigint') throw new ExtReadError('INPUT', 'A bond as getBond returns it is required');
  if (bond.state === STATE.NONE) throw new ExtReadError('NO_BOND', 'This bond does not exist: there is nothing to pin.');
  if (bond.state !== STATE.ACTIVE && bond.state !== STATE.UNBONDING) throw new ExtReadError('BOND_OVER', 'This bond is over (falsified or withdrawn): no policy can pass for it again.');
  if (!isHexN(verifierCodehash, 32) || verifierCodehash.toLowerCase() !== bond.verifierCodehash) {
    throw new ExtReadError('VERIFIER_CHANGED', 'The verifier does not have the code this bond recorded: the bond can no longer be falsified, so nothing is pinned.');
  }
  const policy = validatePolicy({
    requiredVault: bond.vault, expectedVerifierCodehash: bond.verifierCodehash,
    ...Object.fromEntries(THRESHOLDS.map(([name, neutral]) => [name, neutral])),
    requireActive: true, requireUnchallenged: false, requireVerifierIntact: true,
    expectedClaimHash: claimHashOf(bond), expectedSpecHash: bond.specHash, requiredClaimant: bond.claimant,
  });
  const warnings = policyWarnings(withChecksums(policy));
  for (const [field, neutral, meaning] of THRESHOLDS) {
    warnings.push({ code: 'THRESHOLD_NOT_SET', field, text: `${field} is ${neutral}: ${meaning}. No value was chosen for you.` });
  }
  const griefable = policyWarnings({ ...withChecksums(policy), requireUnchallenged: true }).find((w) => w.code === 'GRIEFABLE');
  if (!griefable) throw new Error('trust-gate-read.js no longer warns about requireUnchallenged');
  warnings.push({ code: 'UNCHALLENGED_OFF', field: 'requireUnchallenged', text: `requireUnchallenged is off: a bond with an open challenge passes. Before you turn it on: ${griefable.text}` });
  if (policy.expectedSpecHash === ZERO_HASH) warnings.push({ code: 'SPEC_NOT_PINNED', field: 'expectedSpecHash', text: 'The spec hash of this bond is zero, and zero means "any" in a policy: the spec is not pinned.' });
  if (bond.state === STATE.UNBONDING) warnings.push({ code: 'UNBONDING_NOW', field: 'requireActive', text: 'This bond is already unbonding, so it fails its own policy (FAIL_NOT_ACTIVE) while requireActive is on.' });
  return { policy, warnings, limit: PIN_LIMIT };
}

/* ------------------------------------------------------------------ the decision of the gate */

const BIT = Object.freeze(Object.fromEntries(GATE_FAIL_BITS.map((name, i) => [name, 1n << BigInt(i)])));

/** The registry views PopperTrustGateLib.evaluate calls for this policy besides getBond. */
const viewsFor = (p) => [
  ...(p.minLiveSlashableAssets !== 0n ? ['slashableAssets'] : []),
  ...(p.minSurvivalCapitalSeconds !== 0n ? ['survivalCapitalSeconds'] : []),
  ...(p.requireUnchallenged ? ['isChallenged'] : []),
];

/** PopperTrustGateLib.evaluate line by line, in the order of the contract. `p` comes from validatePolicy. */
function failMaskOf(p, { getBond: b, slashableAssets, survivalCapitalSeconds, isChallenged }, verifierCode) {
  let mask = 0n;
  const fail = (name, when) => { if (when) mask |= BIT[name]; };
  const isActive = b.state === STATE.ACTIVE;
  fail('FAIL_NOT_OPEN', !isActive && b.state !== STATE.UNBONDING);
  fail('FAIL_NOT_ACTIVE', p.requireActive && !isActive);
  const anyVault = p.requiredVault === ZERO_ADDRESS;
  fail('FAIL_VAULT_MISMATCH', !anyVault && b.vault !== p.requiredVault);
  fail('FAIL_VAULT_UNPINNED', anyVault && (p.minPrincipalAssets !== 0n || p.minLiveSlashableAssets !== 0n || p.minSurvivalCapitalSeconds !== 0n));
  fail('FAIL_VERIFIER_CODEHASH', p.expectedVerifierCodehash !== ZERO_HASH && b.verifierCodehash !== p.expectedVerifierCodehash);
  fail('FAIL_VERIFIER_CHANGED', p.requireVerifierIntact && (b.verifierCodehash === ZERO_HASH || verifierCode.hash !== b.verifierCodehash));
  fail('FAIL_PRINCIPAL_LOW', b.principalAssets < p.minPrincipalAssets);
  if (p.minLiveSlashableAssets !== 0n) {
    const [liveOk, live] = slashableAssets;
    fail('FAIL_LIVE_UNAVAILABLE', !liveOk);
    fail('FAIL_LIVE_LOW', liveOk && live < p.minLiveSlashableAssets);
  }
  fail('FAIL_SCD_LOW', p.minSurvivalCapitalSeconds !== 0n && survivalCapitalSeconds < p.minSurvivalCapitalSeconds);
  fail('FAIL_UNBONDING_LOW', b.unbondingPeriod < p.minUnbondingPeriod);
  fail('FAIL_TRANCHE_HIGH', b.trancheBps > p.maxTrancheBps);
  fail('FAIL_CHALLENGED', p.requireUnchallenged && isChallenged);
  fail('FAIL_CLAIM_HASH', p.expectedClaimHash !== ZERO_HASH && claimHashOf(b) !== p.expectedClaimHash);
  fail('FAIL_SPEC_HASH', p.expectedSpecHash !== ZERO_HASH && b.specHash !== p.expectedSpecHash);
  fail('FAIL_CLAIMANT_MISMATCH', p.requiredClaimant !== ZERO_ADDRESS && b.claimant !== p.requiredClaimant);
  fail('FAIL_COMMIT_DEPOSIT_HIGH', p.maxCommitDepositWei !== 0n && b.commitDepositWei > p.maxCommitDepositWei);
  return mask;
}

/**
 * Decide here whether a bond meets a policy, with the same result as PopperTrustGate.evaluate at the same block. No gate contract is
 * asked. The arguments and the main fields of the result are those of evaluateGate (trust-gate-read.js).
 * @param {RegistryReader|Sources} source connected and pinned
 * @param {string} registry must be the registry `source` is connected to
 * @param {bigint|string} bondId
 * @param {object} policy see validatePolicy
 * @returns {Promise<{ok: boolean, failMask: bigint, failures: string[], block: {number: bigint, timestamp: bigint}, agreement: object,
 *          vaultAnswer: string|null, limit: string}>} `vaultAnswer` is VAULT_ANSWER_NOTE when the result used an answer of the vault
 * @throws {ExtReadError|SourceDisagreement} when a read failed, did not agree or did not decode: then there is no verdict
 */
export async function evaluatePolicyLocal(source, registry, bondId, policy) {
  const p = validatePolicy(policy);
  const [reg, id] = [requireAddress(registry, 'Registry'), bondIdArg(bondId)];
  const { values, verifierCode, context } = await readBond(source, id, { extra: viewsFor(p), code: p.requireVerifierIntact });
  if (reg !== context.registry) throw new ExtReadError('WRONG_REGISTRY', 'The registry is not the one this session is connected to: a verdict about it can not be computed here.');
  const b = values.getBond;
  if (b.state > STATE.WITHDRAWN) throw new ExtReadError('WRONG_CONTRACT', 'The registry reports a bond state that PopperRegistry does not have. There is no verdict.');
  // EXTCODEHASH tells an empty account from a missing one and eth_getCode does not. No PopperRegistry records this hash.
  if (p.requireVerifierIntact && b.verifierCodehash === EMPTY_CODE_HASH) throw new ExtReadError('WRONG_CONTRACT', 'The bond records the hash of empty code for its verifier, which PopperRegistry never does. There is no verdict.');
  const failMask = failMaskOf(p, values, verifierCode);
  return {
    ok: failMask === 0n, failMask, failures: decodeFailMask(failMask), block: { number: context.block, timestamp: context.now },
    agreement: context.agreement, vaultAnswer: p.minLiveSlashableAssets !== 0n ? VAULT_ANSWER_NOTE : null, limit: LOCAL_VERDICT_LIMIT,
  };
}

/* ------------------------------------------------------------------ the file */

export const POLICY_FILE_FORMAT = 'popper-trust-policy/v1';
export const MAX_POLICY_FILE_BYTES = 16 * 1024;
export const MAX_NOTE_CHARS = 500;
const FILE_MEMBERS = Object.freeze(['format', 'chainId', 'registry', 'pinnedFrom', 'note', 'policy']);
const PIN_MEMBERS = Object.freeze(['bondId', 'blockNumber']);

/** Bad policy file. `code`: SIZE | JSON | SHAPE | FORMAT | POLICY | DUPLICATE. Messages are fixed text: never a value or an unknown key. */
export class TrustPolicyError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'TrustPolicyError';
    this.code = code;
  }
}

const bad = (message, code = 'SHAPE') => new TrustPolicyError(code, message);

const withChecksums = (p) => Object.fromEntries(POLICY_FIELDS.map(({ name, type }) => [name, type === 'address' ? toChecksumAddress(p[name]) : p[name]]));

function exactMembers(o, names, what) {
  if (o === null || typeof o !== 'object' || Array.isArray(o)) throw bad(`${what} must be a JSON object`);
  if (Reflect.ownKeys(o).some((k) => !names.includes(k))) throw bad(`${what} has an unknown member (allowed: ${names.join(', ')})`);
  const missing = names.filter((n) => !Object.hasOwn(o, n));
  if (missing.length) throw bad(`${what} lacks ${missing.join(', ')}`);
}

function decimal(v, bits, what, min = 0n) {
  if (typeof v !== 'string' || !/^(?:0|[1-9][0-9]{0,77})$/.test(v)) throw bad(`${what} must be a decimal integer written as a string`);
  if (BigInt(v) >> BigInt(bits) || BigInt(v) < min) throw bad(`${what} is out of range`);
  return BigInt(v);
}

function plainAddress(v, what) {
  const a = typeof v === 'string' && isHexN(v, 20) ? parseAddress(v) : { ok: false, error: 'must be a 0x address (40 hex characters)' };
  if (!a.ok) throw bad(`${what} ${a.error}`);
  return a;
}

/** Strict check of a decoded document. In a file every integer is a decimal string: a JSON number would lose digits. */
function readDocument(o) {
  if (o !== null && typeof o === 'object' && !Array.isArray(o) && Object.hasOwn(o, 'format') && o.format !== POLICY_FILE_FORMAT) throw bad(`format must be "${POLICY_FILE_FORMAT}"`, 'FORMAT');
  exactMembers(o, FILE_MEMBERS, 'the policy file');
  const chainId = decimal(o.chainId, 64, 'chainId', 1n);
  if (parseChainId(o.chainId) !== chainId) throw bad('chainId is out of range');
  const registry = plainAddress(o.registry, 'registry');
  if (registry.address === ZERO_ADDRESS) throw bad('registry must not be the zero address');
  let pinnedFrom = null;
  if (o.pinnedFrom !== null) {
    exactMembers(o.pinnedFrom, PIN_MEMBERS, 'pinnedFrom');
    pinnedFrom = Object.freeze({ bondId: decimal(o.pinnedFrom.bondId, 256, 'pinnedFrom.bondId', 1n), blockNumber: decimal(o.pinnedFrom.blockNumber, 64, 'pinnedFrom.blockNumber') });
  }
  if (typeof o.note !== 'string' || [...o.note].length > MAX_NOTE_CHARS || /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/.test(o.note)) {
    throw bad(`note must be one line of at most ${MAX_NOTE_CHARS} characters without control or invisible characters`);
  }
  exactMembers(o.policy, POLICY_FIELDS.map((f) => f.name), 'the policy');
  for (const { name, type } of POLICY_FIELDS) {
    if (type === 'address') plainAddress(o.policy[name], `policy ${name}`);
    else if (type.startsWith('uint')) decimal(o.policy[name], Number(type.slice(4)), `policy ${name}`);
  }
  let policy;
  let warnings;
  try {
    policy = validatePolicy(o.policy);
    warnings = policyWarnings(o.policy);
  } catch (e) {
    if (e instanceof ExtReadError) throw bad(e.message, 'POLICY');
    throw e;
  }
  if (registry.unchecksummed) warnings.push({ code: 'REGISTRY_NO_CHECKSUM', text: 'registry: no EIP-55 checksum, so a typo would not be noticed. Compare every character with your source.' });
  return Object.freeze({ format: POLICY_FILE_FORMAT, chainId, registry: registry.address, pinnedFrom, note: o.note, policy, warnings });
}

/**
 * Read a policy file (untrusted text). `pinnedFrom` and `note` are the file's own words and are not checked against anything.
 * @returns {{format: string, chainId: bigint, registry: string, pinnedFrom: {bondId: bigint, blockNumber: bigint}|null, note: string,
 *           policy: object, warnings: Array<{code: string, text: string}>}} frozen; addresses and hashes lower case
 * @throws {TrustPolicyError}
 */
export function parsePolicyFile(text) {
  if (typeof text !== 'string') throw bad('a policy file must be text', 'JSON');
  if (text.length > MAX_POLICY_FILE_BYTES || utf8ToBytes(text).length > MAX_POLICY_FILE_BYTES) throw bad(`the policy file is larger than ${MAX_POLICY_FILE_BYTES} bytes`, 'SIZE');
  let o;
  try {
    o = JSON.parse(text);
  } catch (_) {
    throw bad('the policy file is not valid JSON', 'JSON');
  }
  const file = readDocument(o);
  // The members are exact by now, so there is exactly one written key for each of them.
  const keys = FILE_MEMBERS.length + POLICY_FIELDS.length + (file.pinnedFrom ? PIN_MEMBERS.length : 0);
  if (countJsonKeys(text) !== keys) throw bad('the policy file has a duplicate JSON key', 'DUPLICATE');
  return file;
}

/** The text of a policy file: two-space JSON with a trailing newline. What parsePolicyFile would refuse is refused here too. */
export function serializePolicyFile({ chainId, registry, policy, pinnedFrom = null, note = '' }) {
  const p = withChecksums(validatePolicy(policy));
  const reg = parseAddress(registry);
  if (!reg.ok) throw bad(`registry ${reg.error}`);
  const doc = {
    format: POLICY_FILE_FORMAT, chainId: String(chainId), registry: reg.checksum,
    pinnedFrom: pinnedFrom && { bondId: String(pinnedFrom.bondId), blockNumber: String(pinnedFrom.blockNumber) },
    note, policy: Object.fromEntries(Object.entries(p).map(([k, v]) => [k, typeof v === 'bigint' ? v.toString() : v])),
  };
  const text = JSON.stringify(doc, null, 2) + '\n';
  parsePolicyFile(text);
  return text;
}
