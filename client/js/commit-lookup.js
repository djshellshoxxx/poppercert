// commit-lookup.js - pure logic for the "Check existing on-chain commit" lookup in the hunt panel: input parsing, the
// evaluation of one registry commit record against the exact rules of PopperRegistry.revealAndFalsify / resolveCommit
// (what is possible NOW), the table rows that describe it, and the `cast` commands to act on it. No DOM, no network, no keys.
// The lookup itself takes a bond id (optional cross-check), a hunter address (EIP-55 enforced) and a commitHash: only these can reach an
// RPC. buildLookupCommands also accepts the proof, when this page computed the commitment, but only to count its bytes for the gas limit.
// The printed reveal command reads the proof and the salt from a user-local file at run time and never contains them. Licence: MIT.

import { isAddress, toChecksumAddress } from './address.js';
import { isHexN } from './bytes.js';
import { parseBondId, formatDuration, formatTimestamp, formatNative, rawUnits } from './format.js';
import { parseCommitLookupInput, classifyCommitStatus } from './commit.js';
import { stateName } from './metrics.js';
import { PLACEHOLDER_RPC, GAS_REVEAL, revealGasLimit, chainFlag } from './claimant.js';

/**
 * Base gas limit of a reveal, for claimParams of at most 32 bytes and a proof of at most 1 KiB. The registry needs about 315,000 gas
 * left at the verifier call (300k * 64/63 + 10k) and a verifier that burns its whole 300,000 cap needs about 465,000 in total, so
 * 500,000 (review 2 C2). Longer claims and proofs need more: claimant.js revealGasLimit, which every text and command here uses.
 */
export const REVEAL_GAS = GAS_REVEAL;

/** Chip level for each classification. */
export const COMMIT_STATUS_LEVEL = Object.freeze({
  NOT_FOUND: 'info',
  MATURING: 'info',
  REVEALABLE: 'ok',
  REFUNDABLE: 'amber',
  FORFEITABLE: 'red',
});

/** Wall-clock vs block-time gap (seconds) beyond which the status is flagged as possibly out of date. */
export const BLOCK_SKEW_WARN_SECONDS = 300n;

/**
 * Validate the lookup form (pure, no DOM). The bond id is OPTIONAL: when given it is cross-checked against the commit
 * record (resolveCommit reverts NoSuchCommit for a record that belongs to another bond); when blank the record's own bond id
 * is used. The hunter address is EIP-55 checked (a mixed-case address with a wrong checksum is rejected with no corrected
 * "did you mean" echo; an all-one-case address is accepted but flagged `unchecksummed`).
 * @param {{bond?: string, hunter: string, commitHash: string}} f raw field values
 * @returns {{ok: true, value: {bondId: bigint|null, hunter: string, hunterChecksum: string, unchecksummed: boolean, commitHash: string}} | {ok: false, error: string}}
 */
export function parseLookupInput(f) {
  const rawBond = String((f && f.bond) ?? '').trim();
  let bondId = null;
  if (rawBond !== '') {
    bondId = parseBondId(rawBond);
    if (bondId === null) return { ok: false, error: 'Bond id must be a positive integer (or leave it blank)' };
  }
  const r = parseCommitLookupInput({ hunter: f && f.hunter, commitHash: f && f.commitHash });
  if (!r.ok) return r;
  return { ok: true, value: { bondId, ...r.value } };
}

/**
 * Seconds of clock skew between the block the status was read at and the wall clock. Positive = the block is OLDER than
 * the wall clock (a stale pin, or a lagging node). Returns null when either time is unusable.
 */
export function blockSkewSeconds(blockTimestamp, wallClockSeconds) {
  if (typeof blockTimestamp !== 'bigint' || typeof wallClockSeconds !== 'bigint') return null;
  return wallClockSeconds - blockTimestamp;
}

const sub0 = (a, b) => (a > b ? a - b : 0n);

/**
 * Evaluate one commit record at `nowSeconds` (block time: the contract compares block.timestamp, so that is the clock).
 * Exact contract rules (src/PopperRegistry.sol), maturesAt = committedAt + COMMIT_MATURITY, deadline = maturesAt + REVEAL_WINDOW:
 *  - revealAndFalsify succeeds only while the bond is ACTIVE/UNBONDING, the verifier code is unchanged,
 *    maturesAt <= now <= deadline (both inclusive) and the proof is falsifying. Here: status REVEALABLE.
 *  - resolveCommit(bondId, hunter, commitHash) needs the record to exist for exactly this bond, then refunds when the bond
 *    closed at or before the deadline or the verifier code changed, burns when now > deadline, else reverts CommitStillLive.
 * `commit` is the registry getCommit record (committedAt 0 = no record). `bond` must carry closedAt / state when known.
 * @param {{commit: {bondId: bigint, deposit: bigint, committedAt: bigint}|null, bond?: {closedAt?: bigint, state?: bigint}|null,
 *          bondId?: bigint|null, commitMaturity: bigint, revealWindow: bigint, verifierChanged?: boolean, nowSeconds: bigint}} p
 */
export function evaluateCommit(p) {
  const nowSeconds = BigInt(p.nowSeconds);
  const cls = classifyCommitStatus({
    commit: p.commit, bond: p.bond || null, commitMaturity: p.commitMaturity, revealWindow: p.revealWindow,
    verifierChanged: !!p.verifierChanged, nowSeconds,
  });
  const exists = cls.status !== 'NOT_FOUND';
  const typed = p.bondId === undefined ? null : p.bondId;
  const bondMismatch = !!(exists && typed !== null && BigInt(typed) !== BigInt(p.commit.bondId));
  const res = {
    status: cls.status,
    summary: cls.summary,
    exists,
    nowSeconds,
    bondId: exists ? BigInt(p.commit.bondId) : null,
    typedBondId: typed === null ? null : BigInt(typed),
    bondMismatch,
    bondState: p.bond && p.bond.state !== undefined && p.bond.state !== null ? BigInt(p.bond.state) : null,
    closedAt: p.bond && p.bond.closedAt !== undefined && p.bond.closedAt !== null ? BigInt(p.bond.closedAt) : null,
    deposit: exists ? BigInt(p.commit.deposit) : null,
    committedAt: exists ? BigInt(p.commit.committedAt) : null,
    maturesAt: cls.maturesAt,
    deadline: cls.deadline,
    // Seconds until a boundary (0 once passed): a duration the person can act on, never negative.
    opensIn: cls.status === 'MATURING' ? sub0(cls.maturesAt, nowSeconds) : 0n,
    closesIn: cls.status === 'MATURING' || cls.status === 'REVEALABLE' ? sub0(cls.deadline, nowSeconds) : 0n,
    closedAgo: cls.status === 'FORFEITABLE' ? nowSeconds - cls.deadline : null,
    canReveal: !bondMismatch && cls.status === 'REVEALABLE',
    canResolve: !bondMismatch && cls.canResolve,
    resolveOutcome: null,
    revealNote: '',
    resolveNote: '',
  };
  if (cls.status === 'NOT_FOUND') {
    res.revealNote = 'Not possible: there is no commit record (revealAndFalsify would revert NoSuchCommit).';
    res.resolveNote = 'Not callable: there is no commit record (resolveCommit would revert NoSuchCommit). No record means one of: never committed (check the hunter, hash and registry), already revealed, or already resolved. This page does not read event logs, so it cannot tell which.';
  } else if (bondMismatch) {
    res.revealNote = 'Not possible with this bond id: the record belongs to bond #' + res.bondId + ' (revealAndFalsify and resolveCommit both revert NoSuchCommit for another bond).';
    res.resolveNote = res.revealNote;
  } else if (cls.status === 'MATURING') {
    res.revealNote = 'Not yet: opens at ' + formatTimestamp(cls.maturesAt) + ' (in ' + formatDuration(res.opensIn) + '); an earlier reveal reverts CommitNotMature.';
    res.resolveNote = 'Not callable yet: CommitStillLive until the reveal deadline has passed, unless the bond closes or its verifier code changes first.';
  } else if (cls.status === 'REVEALABLE') {
    res.revealNote = 'Possible now: ' + formatDuration(res.closesIn) + ' left (reveal deadline ' + formatTimestamp(cls.deadline) + ', inclusive). It still reverts without state change if the proof is not falsifying.';
    res.resolveNote = 'Not callable yet: CommitStillLive until the reveal deadline has passed, unless the bond closes or its verifier code changes first.';
  } else if (cls.status === 'REFUNDABLE') {
    res.resolveOutcome = 'refund';
    res.revealNote = 'Not possible: the bond is no longer slashable or its verifier code changed (revealAndFalsify reverts NotSlashable or VerifierCodeChanged).';
    res.resolveNote = 'Callable now by anyone: credits the ' + formatNative(res.deposit) + ' deposit back to the hunter (withdraw it afterwards with withdrawEth).';
  } else {
    res.resolveOutcome = 'forfeit';
    res.revealNote = 'Not possible: the reveal window closed ' + formatDuration(res.closedAgo) + ' ago (revealAndFalsify reverts RevealWindowClosed).';
    res.resolveNote = 'Callable now by anyone: burns the forfeited ' + formatNative(res.deposit) + ' deposit (nobody profits from a forfeit).';
  }
  return res;
}

/**
 * Table rows `[label, value]` describing an evaluation. Pure text; the renderer puts every value in with textContent.
 * @param {ReturnType<typeof evaluateCommit>} r
 * @returns {Array<[string, string]>}
 */
export function lookupRows(r) {
  const rows = [['Record', r.exists ? 'exists (active, unresolved)' : 'none found']];
  if (!r.exists) return rows;
  rows.push(['Bond', '#' + r.bondId + (r.bondState !== null ? ' (' + stateName(r.bondState) + (r.closedAt ? ', closed ' + formatTimestamp(r.closedAt) : '') + ')' : '')]);
  rows.push(['Deposit', formatNative(r.deposit) + ' (raw ' + rawUnits(r.deposit) + ' wei)']);
  rows.push(['Committed at', formatTimestamp(r.committedAt) + ' (raw ' + r.committedAt + ')']);
  rows.push(['Reveal opens (maturity)', formatTimestamp(r.maturesAt) + ' (raw ' + r.maturesAt + ')']);
  rows.push(['Reveal deadline (inclusive)', formatTimestamp(r.deadline) + ' (raw ' + r.deadline + ')']);
  rows.push(['Evaluated at block time', formatTimestamp(r.nowSeconds) + ' (raw ' + r.nowSeconds + ')']);
  rows.push(['Reveal (hunter)', r.revealNote]);
  rows.push(['Resolve (anyone can call)', r.resolveNote]);
  return rows;
}

const mustRegistry = (a) => {
  if (!isAddress(a)) throw new TypeError('registry must be an address');
  return toChecksumAddress(a);
};

/**
 * The `cast` command for a reveal. The proof and the salt are read at run time (jq) from the commitment backup file the hunt panel offers
 * to download, a path only the user knows, so neither appears in the page or in shell history. `--account <keystore>` is a foundry
 * keystore and the RPC URL a placeholder: signing happens outside this page. `gasLimit` comes from claimant.js revealGasLimit.
 */
export function buildRevealCommand({ registry, bondId, gasLimit, chainId = null }) {
  if (!Number.isSafeInteger(gasLimit) || gasLimit < REVEAL_GAS) throw new TypeError('gasLimit must be at least ' + REVEAL_GAS);
  return 'cast send ' + mustRegistry(registry) + ' "revealAndFalsify(uint256,bytes,bytes32)" ' + BigInt(bondId)
    + ' "$(jq -r .proofHex <path/to/your-commit-backup.json>)" "$(jq -r .salt <path/to/your-commit-backup.json>)"'
    + ' --gas-limit ' + gasLimit + ' --account <keystore> --rpc-url ' + PLACEHOLDER_RPC + chainFlag(chainId);
}

/**
 * The `cast` commands that act on an evaluation. Every interpolated value is validated first (address, bytes32, uint) so a
 * printed command can only contain hex digits, digits and the fixed placeholders. Nothing is sent by this client.
 * `reveal` is printed only while a reveal is possible NOW; `resolve` only while resolveCommit is callable.
 * `claimParams` (the bond's) and `proof` (only if this page computed the commitment itself) make the gas limit exact; without them it covers
 * the longest claim and a proof of up to 1 KiB.
 * @returns {{reveal: string|null, resolve: string|null}}
 */
export function buildLookupCommands({ registry, evaluation, hunter, commitHash, chainId = null, claimParams = null, proof = null }) {
  const reg = mustRegistry(registry);
  if (!isAddress(hunter)) throw new TypeError('hunter must be an address');
  if (!isHexN(commitHash, 32)) throw new TypeError('commitHash must be 32-byte hex');
  if (!evaluation || !evaluation.exists || evaluation.bondMismatch) return { reveal: null, resolve: null };
  const bondId = BigInt(evaluation.bondId);
  const resolve = evaluation.canResolve
    ? 'cast send ' + reg + ' "resolveCommit(uint256,address,bytes32)" ' + bondId + ' ' + toChecksumAddress(hunter) + ' ' + commitHash.toLowerCase()
      + ' --account <keystore> --rpc-url ' + PLACEHOLDER_RPC + chainFlag(chainId)
    : null;
  const reveal = evaluation.canReveal ? buildRevealCommand({ registry, bondId, gasLimit: revealGasLimit({ proof, claimParams }), chainId }) : null;
  return { reveal, resolve };
}
