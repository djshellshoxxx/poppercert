// trust-gate-read.js - read model for the PopperTrustGate extension: the failure bits, a strict policy check, warnings about
// policies that are legal but probably a mistake, and the evaluate view at one pinned block through one or two endpoints.
// Read-only. A failed or disagreeing read is an error, never a verdict. The code at the gate address is not verified here
// (tools/verify-extension.mjs does that): a look-alike can pass every bond.
// In no audit wave: needs an owner decision before real use. Licence: MIT.

import { parseAddress, ZERO_ADDRESS } from './address.js';
import { isHexN } from './bytes.js';
import { readAll, readAtOneBlock, readCode, requireAddress } from './copool-read.js';
import { TRUST_GATE_ABI } from './extensions-abi.js';
import { ExtReadError } from './ext-read.js';
import { extFunction } from './ext-tx-export.js';

/** Show this next to every verdict. */
export const GATE_VERDICT_LIMIT = 'A gate verdict is a statement about a bond at one block by an unaudited contract. It says nothing about whether the claim is true.';

/** Bit position -> constant name, for every FAIL_ constant of the contract. */
export const GATE_FAIL_BITS = Object.freeze([
  'FAIL_NOT_ACTIVE', 'FAIL_NOT_OPEN', 'FAIL_VAULT_MISMATCH', 'FAIL_VERIFIER_CODEHASH', 'FAIL_VERIFIER_CHANGED', 'FAIL_PRINCIPAL_LOW',
  'FAIL_LIVE_UNAVAILABLE', 'FAIL_LIVE_LOW', 'FAIL_SCD_LOW', 'FAIL_UNBONDING_LOW', 'FAIL_TRANCHE_HIGH', 'FAIL_CHALLENGED', 'FAIL_CLAIM_HASH',
  'FAIL_SPEC_HASH', 'FAIL_CLAIMANT_MISMATCH', 'FAIL_COMMIT_DEPOSIT_HIGH', 'FAIL_VAULT_UNPINNED',
]);

/** The names in `mask`, in bit order. A mask with a bit this table does not know is refused, not shortened. */
export function decodeFailMask(mask) {
  if (typeof mask !== 'bigint' || mask < 0n) throw new ExtReadError('INPUT', 'The fail mask must be a non-negative BigInt');
  if (mask >> BigInt(GATE_FAIL_BITS.length)) throw new ExtReadError('UNKNOWN_FAIL_BIT', 'The fail mask has a bit that PopperTrustGate does not define: another version, or not a PopperTrustGate.');
  return GATE_FAIL_BITS.filter((_, i) => (mask >> BigInt(i)) & 1n);
}

/* ------------------------------------------------------------------ policy */

const EVALUATE = extFunction(TRUST_GATE_ABI, 'evaluate');
/** The members of the Policy struct in order, {name, type}, from the generated ABI. */
export const POLICY_FIELDS = Object.freeze(EVALUATE.inputs.find((i) => i.name === 'policy').components.map(({ name, type }) => Object.freeze({ name, type })));
const ZERO_HASH = '0x' + '00'.repeat(32);

function policyValue(v, { name, type }) {
  const bad = (what) => new ExtReadError('INPUT', `Policy ${name} ${what}`);
  if (type === 'bool') {
    if (typeof v !== 'boolean') throw bad('must be true or false');
    return v;
  }
  if (type === 'address') {
    const a = parseAddress(v);
    if (!a.ok) throw bad(a.error);
    return a.address;
  }
  if (type === 'bytes32') {
    if (!isHexN(v, 32)) throw bad('must be 32 bytes of hex (0x + 64 characters)');
    return v.toLowerCase();
  }
  const bits = /^uint([0-9]+)$/.exec(type)?.[1];
  if (!bits) throw new Error('unsupported type in the generated Policy ABI');
  const text = typeof v === 'bigint' ? v.toString() : typeof v === 'number' && Number.isSafeInteger(v) ? String(v) : typeof v === 'string' ? v : '';
  if (!/^(?:0|[1-9][0-9]{0,77})$/.test(text)) throw bad('must be a non-negative decimal integer');
  const n = BigInt(text);
  if (n >> BigInt(bits)) throw bad(`does not fit in ${type}`);
  return n;
}

/**
 * Check a policy against the Solidity struct. All fourteen members are required and nothing else is accepted: a member that is
 * missing or misspelled would silently drop a check. Integers may be BigInt, a safe number or a decimal string. The zero address
 * and the zero hash are legal and mean "any". Messages name the member, never its value.
 * @returns {object} a frozen copy: addresses and hashes lower case, integers BigInt
 */
export function validatePolicy(policy) {
  if (policy === null || typeof policy !== 'object' || Array.isArray(policy)) throw new ExtReadError('INPUT', 'The policy must be an object');
  const names = POLICY_FIELDS.map((f) => f.name);
  if (Reflect.ownKeys(policy).some((k) => !names.includes(k))) throw new ExtReadError('INPUT', `Unknown member in the policy (allowed: ${names.join(', ')})`);
  const missing = names.filter((n) => !Object.hasOwn(policy, n));
  if (missing.length) throw new ExtReadError('INPUT', `The policy lacks ${missing.join(', ')}`);
  return Object.freeze(Object.fromEntries(POLICY_FIELDS.map((f) => [f.name, policyValue(policy[f.name], f)])));
}

const hasMinimum = (p) => p.minPrincipalAssets > 0n || p.minLiveSlashableAssets > 0n || p.minSurvivalCapitalSeconds > 0n;
const failsUnpinned = (p) => p.requiredVault === ZERO_ADDRESS && hasMinimum(p);

/**
 * Things that are legal but probably a mistake, as {code, text}. Validates the policy first.
 */
export function policyWarnings(policy) {
  const p = validatePolicy(policy);
  const anyClaim = p.expectedClaimHash === ZERO_HASH;
  const anyVerifier = p.expectedVerifierCodehash === ZERO_HASH;
  const out = [];
  const warn = (when, code, text) => { if (when) out.push({ code, text }); };
  warn(failsUnpinned(p), 'VAULT_UNPINNED', 'A minimum principal, live value or survival is set without requiredVault. The gate fails every bond for this policy (FAIL_VAULT_UNPINNED): the minimum would count units of whatever token the claimant chose.');
  warn(p.requiredVault === ZERO_ADDRESS && !hasMinimum(p), 'ANY_VAULT', 'requiredVault is open and there is no economic minimum: the policy says nothing about how much is at stake, or in what.');
  warn(anyClaim && anyVerifier, 'ANY_CLAIM_ANY_VERIFIER', 'Neither the claim nor the verifier is pinned: a bond on any claim passes, including one that nobody can ever falsify.');
  warn(anyClaim && !anyVerifier, 'ANY_CLAIM', 'expectedClaimHash is open: any claim that uses this verifier passes, including one that nobody can ever falsify.');
  warn(!anyClaim && anyVerifier, 'ANY_VERIFIER', 'The claim is pinned but the verifier is not: the same claim bytes mean something else to another verifier.');
  warn(!p.requireVerifierIntact, 'VERIFIER_NOT_CHECKED', 'requireVerifierIntact is off: a bond whose verifier code changed passes, although it can no longer be falsified.');
  warn(!p.requireActive, 'UNBONDING_ALLOWED', 'requireActive is off: a bond that is already unbonding passes, and its stake may be gone soon.');
  warn(p.requireUnchallenged, 'GRIEFABLE', 'requireUnchallenged is on: anyone can hold this check failed by posting a random commit, for one commit deposit per reveal window. Do not use it on a path that must stay live.');
  warn(p.maxTrancheBps === 0n, 'NO_TRANCHE', 'maxTrancheBps is 0: only bonds without a burned tranche pass. Use 10000 for no limit.');
  const loose = POLICY_FIELDS.filter((f) => f.type === 'address' && parseAddress(policy[f.name]).unchecksummed).map((f) => f.name);
  warn(loose.length > 0, 'NO_CHECKSUM', `${loose.join(', ')}: no EIP-55 checksum, so a typo would not be noticed. Compare every character with your source.`);
  return out;
}

/* ------------------------------------------------------------------ evaluate */

function bondIdArg(raw) {
  const text = typeof raw === 'bigint' ? raw.toString() : typeof raw === 'string' ? raw : '';
  if (!/^[1-9][0-9]{0,77}$/.test(text) || BigInt(text) >> 256n) throw new ExtReadError('INPUT', 'The bond id must be a positive decimal integer');
  return BigInt(text);
}

/**
 * Ask a PopperTrustGate for its verdict on one bond, at one pinned block and from every endpoint of `source`.
 * @param {RegistryReader|Sources} source connected and pinned
 * @param {string} gate
 * @param {string} registry must be the registry `source` is connected to: that is the one whose code was looked at
 * @param {bigint|string} bondId
 * @param {object} policy see validatePolicy
 * @returns {Promise<{ok: boolean, failMask: bigint, failures: string[], block: {number: bigint, timestamp: bigint}, agreement: object, limit: string}>}
 */
export async function evaluateGate(source, gate, registry, bondId, policy) {
  const p = validatePolicy(policy);
  const [to, reg, id] = [requireAddress(gate, 'Gate'), requireAddress(registry, 'Registry'), bondIdArg(bondId)];
  const { value, context } = await readAtOneBlock(source, async (reader) => {
    const { size } = await readCode(reader, to);
    return size === 0 ? { size } : { size, ...(await readAll(reader, { evaluate: { to, fn: EVALUATE, args: [reg, id, p] } })) };
  }, 'trust gate verdict');
  if (reg !== context.registry) throw new ExtReadError('WRONG_REGISTRY', 'The registry is not the one this session is connected to: a verdict about it can not be checked here.');
  if (value.size === 0) throw new ExtReadError('NO_CODE', 'No contract code at the gate address on this chain: it is not a PopperTrustGate.');
  if (value.refused.evaluate) throw new ExtReadError('WRONG_CONTRACT', 'The evaluate call reverted or returned data that does not decode: not a PopperTrustGate, or the endpoint gave the call too little gas. There is no verdict.');
  const [ok, failMask] = value.values.evaluate;
  const failures = decodeFailMask(failMask);
  if (ok !== (failMask === 0n)) throw new ExtReadError('WRONG_CONTRACT', 'The gate contradicts itself (ok does not match the fail mask): it is not a PopperTrustGate.');
  if (failures.includes('FAIL_VAULT_UNPINNED') !== failsUnpinned(p)) throw new ExtReadError('WRONG_CONTRACT', 'FAIL_VAULT_UNPINNED does not follow from this policy: it is not the PopperTrustGate of this repository.');
  return { ok, failMask, failures, block: { number: context.block, timestamp: context.now }, agreement: context.agreement, limit: GATE_VERDICT_LIMIT };
}
