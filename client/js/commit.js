// commit.js - local computation of the registry's hunter commitment (design D8, D23), mirroring
//   keccak256(abi.encode(keccak256("POPPER/Commit/v1"), chainid, registry, bondId, hunter, proofDigest, salt))
//   proofDigest = keccak256(salt ++ proof)           (salt: exactly 32 bytes first, then the raw proof bytes)
// exactly. Used by the "How to hunt" panel; cross-checked against registry.commitHashOf via eth_call.
//
// The digest is BLINDED by the salt: it can not be computed without the proof, so someone who only knows a public claim
// (for a canary, keccak256(proof) is the claimParams word) can not pre-commit it. Everything here runs in the page: the
// proof is never sent to an RPC. Only the already-blinded digest ever goes into an eth_call (the cross-check) and only
// the commit hash goes on chain at step 1. Licence: MIT.

import { encode } from './abi.js';
import { keccak256 } from './keccak.js';
import { bytesToHex, utf8ToBytes, isHexN, isHex, hexToBytes, concatBytes } from './bytes.js';
import { isAddress, parseAddress, toChecksumAddress } from './address.js';
import { parseBondId, formatDuration, formatTimestamp } from './format.js';
import { STATE, stateName } from './metrics.js';

/** keccak256 of the domain string; a constant of the protocol. */
export const COMMIT_DOMAIN_HASH = bytesToHex(keccak256(utf8ToBytes('POPPER/Commit/v1')));

/** Warning embedded in local JSON commitment backup files (SPEC 8.2). */
export const COMMIT_BACKUP_WARNING = 'KEEP SECRET UNTIL REVEAL - never upload or send to an RPC';

/** Said wherever a reveal is handed over: exported files, printed commands and --help. The two times are COMMIT_MATURITY and REVEAL_WINDOW. */
export const REVEAL_RISK = 'The registry accepts a reveal only from 600 s after the commit was mined (maturity) until 24 h later (the reveal window). '
  + 'A reveal that reverts (too early, too late, bond closed, proof not accepted, too little gas) still publishes the proof and the salt.';

/**
 * The salt-blinded proof digest the registry's commit hash binds: keccak256(salt ++ proof), i.e.
 * keccak256(abi.encodePacked(salt, proof)) with `salt` a fixed 32 bytes first, so the packing is unambiguous. Pure and
 * local: the proof never leaves this function.
 * @param {Uint8Array} proof the raw proof bytes
 * @param {string} salt 32-byte 0x hex
 * @returns {string} 0x-prefixed 32-byte digest
 */
export function proofDigestOf(proof, salt) {
  if (!(proof instanceof Uint8Array)) throw new TypeError('proof must be a Uint8Array');
  if (!isHexN(salt, 32)) throw new TypeError('salt must be 32-byte hex');
  return bytesToHex(keccak256(concatBytes(hexToBytes(salt), proof)));
}

/**
 * @param {{chainId: bigint, registry: string, bondId: bigint, hunter: string, proofDigest: string, salt: string}} p
 *        `proofDigest` = proofDigestOf(proof, salt)
 * @returns {string} 0x-prefixed 32-byte commit hash
 */
export function commitHashLocal(p) {
  if (!isAddress(p.registry) || !isAddress(p.hunter)) throw new TypeError('registry and hunter must be addresses');
  if (!isHexN(p.proofDigest, 32) || !isHexN(p.salt, 32)) throw new TypeError('proofDigest and salt must be 32-byte hex');
  const words = encode(
    ['bytes32', 'uint256', 'address', 'uint256', 'address', 'bytes32', 'bytes32'].map((type) => ({ type })),
    [COMMIT_DOMAIN_HASH, p.chainId, p.registry, p.bondId, p.hunter, p.proofDigest, p.salt],
  );
  return bytesToHex(keccak256(words));
}

/**
 * A throwaway test vector for the registry cross-check: a random salt and a random proof. The cross-check asks the registry
 * for commitHashOf(bond, hunter, digest, salt); with the REAL digest and salt that call would hand whoever reads the RPC log
 * everything needed to pre-commit under its own address (the digest is blinded only while the salt is secret) and race the
 * reveal. With a throwaway vector the same formula, registry address and chain id are checked and nothing about the real
 * proof, salt or digest leaves the page. `random(n)` returns n random bytes (injectable for tests).
 * @returns {{proof: Uint8Array, salt: string}}
 */
export function crossCheckVector(random = (n) => globalThis.crypto.getRandomValues(new Uint8Array(n))) {
  return { proof: random(32), salt: bytesToHex(random(32)) };
}

/**
 * Validate the "How to hunt" form fields (pure, no DOM). The hunter address is bound into the commit hash, so a
 * mistyped address silently produces a hash that can never be revealed: mixed-case input must carry a valid EIP-55
 * checksum, and an all-lowercase / all-uppercase address is accepted but flagged `unchecksummed` so the UI can warn and
 * echo the checksummed form before it prints any command.
 * @param {{bond: string, hunter: string, salt: string, proof: string, fmt: 'utf8'|'hex'}} f raw field values
 * @returns {{ok: true, value: {bondId: bigint, hunter: string, hunterChecksum: string, unchecksummed: boolean, salt: string, proof: Uint8Array}} | {ok: false, error: string}}
 */
export function parseHuntInput(f) {
  const bondId = parseBondId(String(f.bond ?? '').trim());
  if (bondId === null) return { ok: false, error: 'Bond id must be a positive integer' };
  const ha = parseAddress(String(f.hunter ?? ''));
  if (!ha.ok) return { ok: false, error: 'Hunter address: ' + ha.error };
  const salt = String(f.salt ?? '').trim().toLowerCase();
  if (!isHexN(salt, 32)) return { ok: false, error: 'Salt must be 32 bytes of hex (0x + 64 chars)' };
  let proof;
  if (f.fmt === 'hex') {
    const h = String(f.proof ?? '').trim();
    if (!isHex(h)) return { ok: false, error: 'Proof hex must be 0x followed by an even number of hex digits' };
    proof = hexToBytes(h);
  } else {
    proof = utf8ToBytes(String(f.proof ?? ''));
  }
  return { ok: true, value: { bondId, hunter: ha.address, hunterChecksum: ha.checksum, unchecksummed: ha.unchecksummed, salt, proof } };
}

/**
 * Validate the "Check existing on-chain commit" inputs (pure, no DOM). Accepts ONLY hunter address + commitHash
 * (never proof or salt).
 * @param {{hunter: string, commitHash: string}} f
 * @returns {{ok: true, value: {hunter: string, hunterChecksum: string, unchecksummed: boolean, commitHash: string}} | {ok: false, error: string}}
 */
export function parseCommitLookupInput(f) {
  const ha = parseAddress(String(f.hunter ?? ''));
  if (!ha.ok) return { ok: false, error: 'Hunter address: ' + ha.error };
  const commitHash = String(f.commitHash ?? '').trim().toLowerCase();
  if (!isHexN(commitHash, 32)) return { ok: false, error: 'Commit hash must be 32 bytes of hex (0x + 64 chars)' };
  return { ok: true, value: { hunter: ha.address, hunterChecksum: ha.checksum, unchecksummed: ha.unchecksummed, commitHash } };
}

/**
 * Build a deterministic, JSON-serialisable local commitment backup (SPEC 8.2). Pure and local: never leaves the browser.
 * BigInts are stringified and `proof` is encoded as `0x` hex (`proofHex`).
 * @param {{chainId: bigint|number|string, registry: string, bondId: bigint|number|string, hunter: string, proof: Uint8Array, salt: string, proofDigest?: string, commitHash?: string}} p
 */
export function buildCommitBackup(p) {
  if (!(p.proof instanceof Uint8Array)) throw new TypeError('proof must be a Uint8Array');
  if (!isAddress(p.registry) || !isAddress(p.hunter)) throw new TypeError('registry and hunter must be addresses');
  const salt = String(p.salt).toLowerCase();
  if (!isHexN(salt, 32)) throw new TypeError('salt must be 32-byte hex');
  const chainId = BigInt(p.chainId);
  const bondId = BigInt(p.bondId);
  const proofDigest = p.proofDigest !== undefined ? String(p.proofDigest).toLowerCase() : proofDigestOf(p.proof, salt);
  if (!isHexN(proofDigest, 32)) throw new TypeError('proofDigest must be 32-byte hex');
  const commitHash = p.commitHash !== undefined
    ? String(p.commitHash).toLowerCase()
    : commitHashLocal({ chainId, registry: p.registry, bondId, hunter: p.hunter, proofDigest, salt });
  if (!isHexN(commitHash, 32)) throw new TypeError('commitHash must be 32-byte hex');
  return {
    schema: 'popper-commit-backup/v1',
    warning: COMMIT_BACKUP_WARNING,
    chainId: chainId.toString(),
    registry: toChecksumAddress(p.registry),
    bondId: bondId.toString(),
    hunter: toChecksumAddress(p.hunter),
    proofHex: bytesToHex(p.proof),
    salt,
    proofDigest,
    commitHash,
  };
}

/**
 * Classify an on-chain Commit record against PopperRegistry.revealAndFalsify & resolveCommit exact boundaries (SPEC 8.2):
 *  - `committedAt == 0` -> NOT_FOUND
 *  - `maturesAt = committedAt + commitMaturity`, `deadline = maturesAt + revealWindow`
 *  - `(closedAt != 0 && closedAt <= deadline) || verifierChanged` -> REFUNDABLE (canResolve: true)
 *  - `nowSeconds > deadline` (strict `>`) -> FORFEITABLE (canResolve: true)
 *  - `nowSeconds < maturesAt` (strict `<`) -> MATURING (canResolve: false)
 *  - `maturesAt <= nowSeconds && nowSeconds <= deadline` (both inclusive) -> REVEALABLE (canResolve: false)
 * @param {{commit: {bondId: bigint, deposit: bigint, committedAt: bigint}|null, bond?: {closedAt?: bigint}|null, commitMaturity: bigint, revealWindow: bigint, verifierChanged?: boolean, nowSeconds: bigint}} p
 * @returns {{status: 'NOT_FOUND'|'MATURING'|'REVEALABLE'|'REFUNDABLE'|'FORFEITABLE', maturesAt: bigint|null, deadline: bigint|null, canResolve: boolean, summary: string}}
 */
export function classifyCommitStatus({ commit, bond = null, commitMaturity, revealWindow, verifierChanged = false, nowSeconds }) {
  if (!commit || BigInt(commit.committedAt) === 0n) {
    return {
      status: 'NOT_FOUND',
      maturesAt: null,
      deadline: null,
      canResolve: false,
      summary: 'No active on-chain commit found for this hunter and commitHash (never committed, already revealed, or already resolved).',
    };
  }
  const committedAt = BigInt(commit.committedAt);
  const maturity = BigInt(commitMaturity);
  const window_ = BigInt(revealWindow);
  const now = BigInt(nowSeconds);
  const maturesAt = committedAt + maturity;
  const deadline = maturesAt + window_;
  const closedAt = bond && bond.closedAt !== undefined && bond.closedAt !== null ? BigInt(bond.closedAt) : 0n;
  const closedInWindow = closedAt !== 0n && closedAt <= deadline;
  const verifierBroken = !!verifierChanged;
  if (closedInWindow || verifierBroken) {
    const why = verifierBroken
      ? 'the bond verifier code changed since creation'
      : 'the bond closed inside the reveal window';
    return {
      status: 'REFUNDABLE',
      maturesAt,
      deadline,
      canResolve: true,
      summary: `Refundable (${why}): anyone can call resolveCommit() to credit the deposit back to the hunter.`,
    };
  }
  if (now > deadline) {
    return {
      status: 'FORFEITABLE',
      maturesAt,
      deadline,
      canResolve: true,
      summary: `Reveal window closed at ${formatTimestamp(deadline)} (${formatDuration(now - deadline)} ago): anyone can call resolveCommit() to burn the forfeited deposit.`,
    };
  }
  if (now < maturesAt) {
    return {
      status: 'MATURING',
      maturesAt,
      deadline,
      canResolve: false,
      summary: `Commit is maturing (${formatDuration(maturesAt - now)} left until ${formatTimestamp(maturesAt)}). Wait until maturity before revealing.`,
    };
  }
  return {
    status: 'REVEALABLE',
    maturesAt,
    deadline,
    canResolve: false,
    summary: `Reveal window is open (${formatDuration(deadline - now)} left until ${formatTimestamp(deadline)}). Reveal promptly through a private relay or private mempool where available.`,
  };
}

/**
 * CJ-5: may a commit be placed on this bond? commitChallenge reverts unless the bond is ACTIVE or UNBONDING (NotSlashable) and its verifier
 * still has the pinned code (VerifierCodeChanged). commitHashOf does not look at the bond at all, so a MATCH of the cross-check says
 * nothing about it. Pure. `view` is a loaded bond view, or null when it could not be read.
 * `at` names the block the view was read at (" as of block N (time, age)"): a bond can be made, and a state can change, after it.
 * `newestFailed` says why the newest block could not be read; a bond that is missing at an older one may then exist by now.
 * @returns {{level: 'red'|'amber', text: string}|null} red: no commit is possible; amber: not known; null: nothing against it
 */
export function commitProblem(view, bondId, { at = '', newestFailed = null } = {}) {
  const name = 'Bond #' + bondId;
  if (!view || !view.bond) return { level: 'amber', text: `${name} could not be read, so its state is not known. A commit reverts unless the bond is ACTIVE or UNBONDING with an unchanged verifier: check that before you send.` };
  const { state, verifierCodehash } = view.bond;
  if (state === STATE.NONE && newestFailed !== null) {
    return { level: 'amber', text: `${name} does not exist${at}, and the newest block could not be read (${newestFailed}), so a bond made since then is not ruled out. Compute again to ask once more. A commit on a bond that does not exist reverts.` };
  }
  if (state === STATE.NONE) return { level: 'red', text: `${name} does not exist in this registry${at}. No command is printed. If it was made just now, wait for the receipt of that transaction and compute again.` };
  if (state !== STATE.ACTIVE && state !== STATE.UNBONDING) return { level: 'red', text: `${name} is ${stateName(state)}${at}: it can no longer be challenged (commitChallenge reverts NotSlashable). No command is printed.` };
  if (!view.verifierCode) return { level: 'amber', text: `The verifier code of bond #${bondId} could not be read${at}. A commit reverts if that code has changed: check it before you send.` };
  if (view.verifierCode.hash !== String(verifierCodehash).toLowerCase()) return { level: 'red', text: `The verifier code of bond #${bondId} has changed since the bond was made: it can no longer be challenged (commitChallenge reverts VerifierCodeChanged). No command is printed.${at && ` Read${at}.`}` };
  return null;
}
