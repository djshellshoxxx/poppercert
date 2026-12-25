// cert-compare.js - what changed in one bond between two PROVEN certificate verdicts. Pure, no I/O.
//
// Input is the `proven` object of two verdicts from certificate.js (verdict.status === PROVEN), never `claimed`: this module cannot
// tell the two apart, so passing only `proven` is the caller's job. `proven` does not carry a chain id (a header cannot prove one),
// so checking that both certificates belong to the same chain is the caller's job too (expectedChainId in verifyCertificate).
//
// What can change, from every write to a bond in src/PopperRegistry.sol (line numbers are of that file):
//   - set once in createBond (122-137) and never written again: claimant, createdAt, asset, unbondingPeriod, trancheBps, vault,
//     verifier, commitDepositWei, verifierCodehash, specHash, claimParams.
//   - set once later, 0 to a value: unbondReadyAt (229, initiateUnbond), closedAt (249 settle, 330 _slash).
//   - only grow: principalAssets (548 and 555, _deposit adds), scdAccum and scdCheckpoint (481-482), lastSkimAt (128, 592),
//     challengeDeadline (285) and holdUntil (288, both written only when larger), bondCount (122).
//   - move both ways: shares (210, 247, 333, 554, 590) and baselineAssets (211, 556, 591).
//   - state: ACTIVE (125), UNBONDING from ACTIVE (228), WITHDRAWN from UNBONDING (248), FALSIFIED from either (329).
//     Two snapshots can be far apart, so ACTIVE to WITHDRAWN (through UNBONDING) is possible too.
//   - a closed bond (FALSIFIED or WITHDRAWN) has no writes left: every state check refuses it, resolveCommit (351) only reads it.
//     While UNBONDING nothing accrues or tops up (topUp needs ACTIVE, 153; _accrueScd is a no-op outside ACTIVE, 480).
//
// Anything outside those rules means the two objects do not describe one honest history, so the answer is IMPOSSIBLE.
// The result says what a contract stored, never whether the claim is true: a bond that was not falsified is not proven right.
// Licence: MIT.

import { BOND_LAYOUT, BOND_STATES } from './storage-layout.js';
import { STATE } from './metrics.js';

export const COMPARE_STATUS = Object.freeze({
  SAME_STATE: 'SAME_STATE', // the stored bond is identical and still open
  CHANGED: 'CHANGED', // still open, something stored differs
  CLOSED: 'CLOSED', // the newer snapshot is FALSIFIED or WITHDRAWN
  IMPOSSIBLE: 'IMPOSSIBLE', // the two cannot both be true of one chain
});

/** Every Bond member, sorted into the rule it follows. The test checks these cover BOND_LAYOUT exactly. */
export const BOND_RULES = Object.freeze({
  fixed: Object.freeze(['claimant', 'createdAt', 'asset', 'unbondingPeriod', 'trancheBps', 'vault', 'verifier', 'commitDepositWei', 'verifierCodehash', 'specHash', 'claimParams']),
  setOnce: Object.freeze(['unbondReadyAt', 'closedAt']),
  growing: Object.freeze(['principalAssets', 'scdAccum', 'scdCheckpoint', 'lastSkimAt', 'challengeDeadline', 'holdUntil']),
  free: Object.freeze(['shares', 'baselineAssets']),
  state: Object.freeze(['state']),
});

const NEXT = new Map([
  [STATE.ACTIVE, new Set([STATE.ACTIVE, STATE.UNBONDING, STATE.FALSIFIED, STATE.WITHDRAWN])],
  [STATE.UNBONDING, new Set([STATE.UNBONDING, STATE.FALSIFIED, STATE.WITHDRAWN])],
  [STATE.FALSIFIED, new Set([STATE.FALSIFIED])],
  [STATE.WITHDRAWN, new Set([STATE.WITHDRAWN])],
]);
const CLOSED = new Set([STATE.FALSIFIED, STATE.WITHDRAWN]);

export class CompareError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CompareError';
    this.code = 'COMPARE';
  }
}

const refuse = (message) => {
  throw new CompareError(message);
};
const isObj = (o) => o !== null && typeof o === 'object' && !Array.isArray(o);
const isUint = (v) => typeof v === 'bigint' && v >= 0n;
const isHexString = (v, bytes) => typeof v === 'string' && v.length === 2 + 2 * bytes && /^0x[0-9a-f]+$/.test(v);

/** Refuse anything that is not shaped like verdict.proven (a whole verdict, null, a parsed certificate, half an object). */
function checkProven(p, which) {
  const bad = () => refuse(`the ${which} input is not the proven part of a PROVEN verdict`);
  if (!isObj(p) || !isObj(p.block) || !isObj(p.registry) || !isObj(p.bond) || !isObj(p.verifier)) bad();
  if (!isUint(p.block.number) || !isUint(p.block.timestamp) || !isHexString(p.block.hash, 32)) bad();
  if (!isHexString(p.registry.address, 20) || !isHexString(p.registry.codeHash, 32)) bad();
  if (!isUint(p.bondId) || !isUint(p.bondCount) || !isUint(p.survivalCapitalSeconds)) bad();
  if (!isHexString(p.verifier.codeHash, 32)) bad();
  if (p.vault !== null && !(isObj(p.vault) && isHexString(p.vault.codeHash, 32))) bad();
  for (const m of BOND_LAYOUT.members) {
    const v = p.bond[m.name];
    if (m.kind === 'address' || m.kind === 'bytes32' || m.kind === 'bytes') {
      if (typeof v !== 'string' || !/^0x(?:[0-9a-f]{2})*$/.test(v)) bad();
    } else if (!isUint(v)) bad();
  }
  if (!NEXT.has(p.bond.state)) bad();
}

/** Why the pair cannot be two honest snapshots of one bond, or null. */
function impossibility(a, b) {
  const x = a.bond;
  const y = b.bond;
  if (a.block.number > b.block.number) return 'the older snapshot is from a higher block number than the newer one';
  if (a.block.number === b.block.number && a.block.hash !== b.block.hash) return 'two different blocks with the same number: a fork or a forged header';
  if (a.block.hash === b.block.hash && a.block.number !== b.block.number) return 'one block hash with two block numbers';
  if (b.block.timestamp < a.block.timestamp) return 'the newer block has an earlier timestamp';
  if (a.registry.codeHash !== b.registry.codeHash) return 'the registry code changed, which its bytecode cannot do';
  for (const k of BOND_RULES.fixed) if (x[k] !== y[k]) return `${k} is fixed at creation but differs`;
  if (!NEXT.get(x.state).has(y.state)) return `state cannot go from ${BOND_STATES[Number(x.state)]} to ${BOND_STATES[Number(y.state)]}`;
  for (const k of BOND_RULES.setOnce) if (x[k] !== 0n && x[k] !== y[k]) return `${k} is written once but differs`;
  for (const k of BOND_RULES.growing) if (y[k] < x[k]) return `${k} can only grow but went down`;
  if (b.bondCount < a.bondCount) return 'bondCount can only grow but went down';
  if (b.survivalCapitalSeconds < a.survivalCapitalSeconds) return 'survival capital-seconds can only grow but went down';
  if (a.block.hash === b.block.hash && (differences(a, b).length > 0 || a.bondCount !== b.bondCount || a.survivalCapitalSeconds !== b.survivalCapitalSeconds)) {
    return 'the same block holds two different states';
  }
  for (const s of [x, y]) {
    // initiateUnbond and _slash / settle write the state and its time together; FALSIFIED can come from either open state
    if (s.state !== STATE.FALSIFIED && (s.unbondReadyAt !== 0n) !== (s.state !== STATE.ACTIVE)) return `unbondReadyAt does not fit the state ${BOND_STATES[Number(s.state)]}`;
    if ((s.closedAt !== 0n) !== CLOSED.has(s.state)) return `closedAt does not fit the state ${BOND_STATES[Number(s.state)]}`;
  }
  if (CLOSED.has(x.state)) {
    const moved = BOND_LAYOUT.members.find((m) => x[m.name] !== y[m.name]);
    if (moved) return `the bond was already closed, yet ${moved.name} differs`;
  }
  if (x.state === STATE.UNBONDING) {
    for (const k of ['principalAssets', 'scdAccum', 'scdCheckpoint']) if (x[k] !== y[k]) return `${k} cannot change once unbonding has started`;
  }
  return null;
}

/** Names of everything stored that differs: Bond members, then the live code hashes of the verifier and (if both have it) vault. */
function differences(a, b) {
  const changed = BOND_LAYOUT.members.map((m) => m.name).filter((k) => a.bond[k] !== b.bond[k]);
  if (a.verifier.codeHash !== b.verifier.codeHash) changed.push('verifierCodeHash');
  if (a.vault !== null && b.vault !== null && a.vault.codeHash !== b.vault.codeHash) changed.push('vaultCodeHash');
  return changed;
}

/**
 * Compare two proven snapshots of one bond.
 * @param {object} older verdict.proven of the earlier certificate
 * @param {object} newer verdict.proven of the later certificate
 * @returns {{status: string, changed: string[], reason: string}} status is one of COMPARE_STATUS
 * @throws {CompareError} when either input is not a proven object, or they are for different registries or bonds
 */
export function compareProven(older, newer) {
  checkProven(older, 'older');
  checkProven(newer, 'newer');
  if (older.registry.address !== newer.registry.address) refuse('the two snapshots are for different registries');
  if (older.bondId !== newer.bondId) refuse('the two snapshots are for different bonds');

  const why = impossibility(older, newer);
  if (why !== null) return { status: COMPARE_STATUS.IMPOSSIBLE, changed: differences(older, newer), reason: why };

  const changed = differences(older, newer);
  if (CLOSED.has(newer.bond.state)) {
    const name = BOND_STATES[Number(newer.bond.state)];
    const reason = CLOSED.has(older.bond.state) ? `the bond was already ${name} at the older block` : `the bond is now ${name}`;
    return { status: COMPARE_STATUS.CLOSED, changed, reason };
  }
  if (changed.length > 0) return { status: COMPARE_STATUS.CHANGED, changed, reason: 'the bond is still open, but what is stored differs' };
  return {
    status: COMPARE_STATUS.SAME_STATE,
    changed,
    reason: 'the stored bond is identical at both blocks (time still passes: a reveal window or unbonding period may have ended)',
  };
}
