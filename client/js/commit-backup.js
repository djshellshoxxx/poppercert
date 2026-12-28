// commit-backup.js - strict, pure reader for a popper-commit-backup/v1 file (written by popper-cli and by the hunt panel).
// The format itself belongs to commit.js (buildCommitBackup): this module rebuilds the backup from its own proof, salt and
// addresses and compares, it never re-implements a hash. The input holds a PROOF and a SALT, so errors here are fixed
// sentences that never quote the file, and publicView() is the only thing meant to travel further. No I/O. Licence: MIT.

import { buildCommitBackup } from './commit.js';
import { parseAddress } from './address.js';
import { isHex, isHexN, hexToBytes, utf8ToBytes } from './bytes.js';
import { parseBondId } from './format.js';

/** Largest proof popper-cli accepts. Mirrored from tools/popper-cli.mjs; commit-backup.test.js fails if that one changes. */
export const MAX_PROOF_BYTES = 1 << 20;
/** Largest backup file accepted, in UTF-8 bytes: the proof as hex (two characters per byte) plus room for the other fields. */
export const MAX_BACKUP_BYTES = 2 * MAX_PROOF_BYTES + 64 * 1024;
export const TOO_LARGE = `larger than ${MAX_BACKUP_BYTES / 1024} KiB, more than a backup of the largest proof popper-cli accepts (1 MiB) needs`;

const SCHEMA = 'popper-commit-backup/v1';
/** The fields a backup cannot do without. Anything else must be a field buildCommitBackup itself writes. */
const REQUIRED = ['schema', 'chainId', 'registry', 'bondId', 'hunter', 'proofHex', 'salt', 'proofDigest', 'commitHash'];
// Every JSON string token, and whether a colon follows it (then it is a key). Unrolled so a long value cannot blow the stack.
const STRING_TOKEN = /"[^"\\]*(?:\\.[^"\\]*)*"(\s*:)?/g;

export class CommitBackupError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CommitBackupError';
  }
}

const bad = (why) => new CommitBackupError(`not a valid ${SCHEMA} file (${why})`);

/**
 * @param {string} text the whole file
 * @returns {{chainId: bigint, registry: string, bondId: bigint, hunter: string, commitHash: string, proof: Uint8Array,
 *            salt: string, proofDigest: string}} addresses EIP-55 checksummed. SECRET: pass publicView() on, not this.
 * @throws {CommitBackupError}
 */
export function parseCommitBackup(text) {
  if (typeof text !== 'string') throw bad('not text');
  if (text.length > MAX_BACKUP_BYTES || utf8ToBytes(text).length > MAX_BACKUP_BYTES) throw bad(TOO_LARGE);
  let o;
  try {
    o = JSON.parse(text);
  } catch (_) {
    throw bad('not JSON'); // the parser's own message quotes the input: never pass it on
  }
  if (!o || typeof o !== 'object' || Array.isArray(o)) throw bad('not an object');
  if (Object.values(o).some((v) => typeof v !== 'string')) throw bad('every field must be a string');
  // The object is flat now, so a key written twice (which JSON.parse silently resolves) shows as one key token too many.
  const keyTokens = [...text.matchAll(STRING_TOKEN)].filter((m) => m[1] !== undefined).length;
  if (keyTokens !== Object.keys(o).length) throw bad('duplicate JSON key');
  if (REQUIRED.some((k) => !Object.hasOwn(o, k))) throw bad('a field is missing');
  if (o.schema !== SCHEMA) throw bad('schema');

  const registry = parseAddress(o.registry);
  const hunter = parseAddress(o.hunter);
  if (!registry.ok || !hunter.ok) throw bad('registry or hunter address');
  if (!/^[1-9][0-9]{0,19}$/.test(o.chainId)) throw bad('chainId');
  const bondId = parseBondId(o.bondId);
  if (bondId === null || bondId >> 256n !== 0n) throw bad('bondId');
  if (!isHexN(o.salt, 32) || !isHex(o.proofHex) || !isHexN(o.proofDigest, 32) || !isHexN(o.commitHash, 32)) throw bad('hex fields');

  // The file cap leaves room for more than the limit: popper-cli would refuse such a proof at reveal, so say it now.
  if (o.proofHex.length > 2 + 2 * MAX_PROOF_BYTES) throw bad('its proof is larger than 1 MiB, the most popper-cli accepts');
  const proof = hexToBytes(o.proofHex, MAX_PROOF_BYTES);
  const salt = o.salt.toLowerCase();
  const rebuilt = buildCommitBackup({ chainId: BigInt(o.chainId), registry: registry.address, bondId, hunter: hunter.address, proof, salt });
  if (Object.keys(o).some((k) => !Object.hasOwn(rebuilt, k))) throw bad('unknown field');
  if (rebuilt.proofDigest !== o.proofDigest.toLowerCase() || rebuilt.commitHash !== o.commitHash.toLowerCase()) {
    throw bad('the stored digest or commit hash does not match its own proof, salt and addresses: corrupted or edited');
  }
  return {
    chainId: BigInt(rebuilt.chainId),
    registry: rebuilt.registry,
    bondId,
    hunter: rebuilt.hunter,
    commitHash: rebuilt.commitHash,
    proof,
    salt,
    proofDigest: rebuilt.proofDigest,
  };
}

/** The part of a backup that is public once the commit is mined. No proof, no salt, no proof digest. */
export function publicView(backup) {
  return Object.freeze({
    chainId: backup.chainId,
    registry: backup.registry,
    bondId: backup.bondId,
    hunter: backup.hunter,
    commitHash: backup.commitHash,
  });
}
