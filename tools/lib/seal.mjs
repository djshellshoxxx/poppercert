// seal.mjs - opt-in authenticated encryption library for Popper secret backup files (popper-sealed-backup/v1).
// Zero third-party dependencies: uses Node's node:crypto (scrypt + AES-256-GCM) and the repo's client/js validators.
//
// Security invariants:
//   - Strict JSON parsing via parseStrictJson on both plaintext backups and sealed envelopes (rejects duplicate keys).
//   - Plaintext backups must pass full schema and cryptographic integrity validation BEFORE sealing and AFTER unsealing:
//     popper-commit-backup/v1 (parseCommitBackup), popper-canary-secret/v1 (parseCanaryBackup), and
//     popper-hunt-backup/v1 (required fields + CREATE2 escrow, proofDigest, and commitHash recomputation).
//   - Every non-ciphertext/non-tag envelope field (schema, innerSchema, kdf parameters including saltHex, cipher, ivHex)
//     is bound into AES-256-GCM AAD as canonical JSON bytes; unknown keys are refused.
//   - Derived key Buffers, passphrase Buffers, and temporary plaintext/secret buffers are always zeroized in finally blocks.
//   - Error messages are fixed sentences that never echo passphrases, secrets, proofs, salts, or raw file content.
// In no audit wave: needs an owner decision before real use. Licence: MIT.

import { createCipheriv, createDecipheriv, randomBytes as nodeRandomBytes, scryptSync } from 'node:crypto';
import { encode } from '../../client/js/abi.js';
import { parseAddress, toChecksumAddress } from '../../client/js/address.js';
import { bytesToHex, concatBytes, hexToBytes, isHex, isHexN } from '../../client/js/bytes.js';
import { CANARY_BACKUP_SCHEMA, ClaimBuildError, parseCanaryBackup } from '../../client/js/claim-build.js';
import { commitHashLocal, proofDigestOf } from '../../client/js/commit.js';
import { CommitBackupError, MAX_PROOF_BYTES, parseCommitBackup } from '../../client/js/commit-backup.js';
import { HUNT_COMMIT_ESCROW_CREATION_CODE } from '../../client/js/extensions-abi.js';
import { parseBondId } from '../../client/js/format.js';
import { keccak256 } from '../../client/js/keccak.js';
import { parseStrictJson, StrictJsonError } from '../../client/js/strict-json.js';

export const SEALED_SCHEMA = 'popper-sealed-backup/v1';
export const SEALED_CIPHER = 'aes-256-gcm';
export const COMMIT_BACKUP_SCHEMA = 'popper-commit-backup/v1';
export const HUNT_BACKUP_SCHEMA = 'popper-hunt-backup/v1';

export const RECOGNIZED_BACKUP_SCHEMAS = Object.freeze([
  COMMIT_BACKUP_SCHEMA,
  CANARY_BACKUP_SCHEMA,
  HUNT_BACKUP_SCHEMA,
]);

/** Maximum plaintext backup size accepted (3 MiB). */
export const MAX_PLAINTEXT_BYTES = 3 * 1024 * 1024;
/** Maximum sealed envelope size accepted (8 MiB). */
export const MAX_SEALED_BYTES = 8 * 1024 * 1024;
/** Maximum passphrase length in bytes (64 KiB) to prevent memory abuse. */
export const MAX_PASSPHRASE_BYTES = 64 * 1024;

export const MIN_SCRYPT_N = 16384; // 2^14
export const MAX_SCRYPT_N = 1048576; // 2^20
export const MAX_SCRYPT_R = 16;
export const MAX_SCRYPT_P = 8;
/** Cap on total scrypt work factor N * r * p to bound CPU DoS on untrusted sealed files. */
export const MAX_SCRYPT_WORK = 8 * 1024 * 1024;

/** Default scrypt parameters: N=131072 (2^17), r=8, p=1, keylen=32, maxmem=256 MiB (~128 MiB working set). */
export const DEFAULT_SCRYPT = Object.freeze({
  name: 'scrypt',
  N: 131072,
  r: 8,
  p: 1,
  keylen: 32,
  maxmem: 256 * 1024 * 1024,
});

const SALT_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const KEY_BYTES = 32;

const ENVELOPE_KEYS = Object.freeze(['schema', 'innerSchema', 'kdf', 'cipher', 'ivHex', 'tagHex', 'ciphertext']);
const KDF_KEYS = Object.freeze(['name', 'N', 'r', 'p', 'keylen', 'saltHex']);

const HUNT_REQUIRED_KEYS = Object.freeze([
  'schema', 'chainId', 'registry', 'bondId', 'hunter', 'proofHex', 'salt', 'proofDigest', 'commitHash',
  'pool', 'committer', 'commitNonce',
]);
const HUNT_ALLOWED_KEYS = new Set([...HUNT_REQUIRED_KEYS, 'warning']);

const HEX32_LOWER = /^0x[0-9a-f]{64}$/;
const HEX12_LOWER = /^0x[0-9a-f]{24}$/;
const HEX16_LOWER = /^0x[0-9a-f]{32}$/;
const STRICT_BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

const UTF8_STRICT = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export class SealError extends Error {
  /**
   * @param {string} message fixed safe description (never quotes secrets or untrusted file content)
   * @param {string} [code]
   */
  constructor(message, code = 'SEAL_ERROR') {
    super(message);
    this.name = 'SealError';
    this.code = code;
  }
}

/* ------------------------------------------------------------------ helpers */

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function hasExactKeys(obj, expectedKeys) {
  const keys = Object.keys(obj);
  return keys.length === expectedKeys.length && expectedKeys.every((k) => Object.hasOwn(obj, k));
}

function toUtf8Bytes(input, maxBytes, label) {
  if (typeof input === 'string') {
    const byteLen = Buffer.byteLength(input, 'utf8');
    if (byteLen > maxBytes) throw new SealError(`${label} exceeds maximum size of ${maxBytes} bytes`, 'TOO_LARGE');
    return Buffer.from(input, 'utf8');
  }
  if (input instanceof Uint8Array) {
    if (input.byteLength > maxBytes) throw new SealError(`${label} exceeds maximum size of ${maxBytes} bytes`, 'TOO_LARGE');
    return Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  }
  throw new SealError(`${label} must be a UTF-8 string or byte array`, 'INVALID_INPUT');
}

function decodeStrictUtf8(buf, label) {
  try {
    return UTF8_STRICT.decode(buf);
  } catch (_) {
    throw new SealError(`${label} is not valid UTF-8`, 'INVALID_UTF8');
  }
}

function copyPassphraseBuffer(passphrase) {
  let buf;
  if (typeof passphrase === 'string') {
    const byteLen = Buffer.byteLength(passphrase, 'utf8');
    if (byteLen === 0) throw new SealError('passphrase must not be empty', 'EMPTY_PASSPHRASE');
    if (byteLen > MAX_PASSPHRASE_BYTES) throw new SealError(`passphrase exceeds maximum size of ${MAX_PASSPHRASE_BYTES} bytes`, 'INVALID_PASSPHRASE');
    buf = Buffer.from(passphrase, 'utf8');
  } else if (passphrase instanceof Uint8Array) {
    if (passphrase.byteLength === 0) throw new SealError('passphrase must not be empty', 'EMPTY_PASSPHRASE');
    if (passphrase.byteLength > MAX_PASSPHRASE_BYTES) throw new SealError(`passphrase exceeds maximum size of ${MAX_PASSPHRASE_BYTES} bytes`, 'INVALID_PASSPHRASE');
    // Always copy so zeroizing our local buffer never mutates a caller-owned buffer unexpectedly.
    buf = Buffer.allocUnsafe(passphrase.byteLength);
    buf.set(passphrase);
  } else {
    throw new SealError('passphrase must be a Buffer, Uint8Array, or string', 'INVALID_PASSPHRASE');
  }
  return buf;
}

function validateScryptParams(params, maxmem = DEFAULT_SCRYPT.maxmem) {
  const { name, N, r, p, keylen } = params;
  if (name !== 'scrypt') throw new SealError('unsupported KDF; expected scrypt', 'INVALID_KDF');
  if (typeof maxmem !== 'number' || !Number.isSafeInteger(maxmem) || maxmem <= 0) {
    throw new SealError('invalid scrypt maxmem option', 'INVALID_KDF');
  }
  if (typeof N !== 'number' || !Number.isSafeInteger(N) || N < MIN_SCRYPT_N || N > MAX_SCRYPT_N || (N & (N - 1)) !== 0) {
    throw new SealError(`invalid scrypt N; must be a power of 2 in [${MIN_SCRYPT_N}..${MAX_SCRYPT_N}]`, 'INVALID_KDF');
  }
  if (typeof r !== 'number' || !Number.isSafeInteger(r) || r < 1 || r > MAX_SCRYPT_R) {
    throw new SealError(`invalid scrypt r; must be an integer in [1..${MAX_SCRYPT_R}]`, 'INVALID_KDF');
  }
  if (typeof p !== 'number' || !Number.isSafeInteger(p) || p < 1 || p > MAX_SCRYPT_P) {
    throw new SealError(`invalid scrypt p; must be an integer in [1..${MAX_SCRYPT_P}]`, 'INVALID_KDF');
  }
  if (keylen !== KEY_BYTES) {
    throw new SealError(`invalid scrypt keylen; expected ${KEY_BYTES}`, 'INVALID_KDF');
  }
  // OpenSSL requires roughly 128 * r * (N + p + 2) bytes. Reject up front to avoid DoS/OOM.
  const requiredMem = 128 * r * (N + p + 2);
  if (requiredMem > maxmem) {
    throw new SealError('scrypt parameters exceed allowed memory limit', 'INVALID_KDF');
  }
  if (N * r * p > MAX_SCRYPT_WORK) {
    throw new SealError('scrypt parameters exceed allowed work factor', 'INVALID_KDF');
  }
  return { name: 'scrypt', N, r, p, keylen: KEY_BYTES, maxmem };
}

/**
 * Canonical JSON bytes bound as AES-256-GCM AAD.
 * Binds schema, innerSchema, all KDF fields including saltHex, cipher, and ivHex in fixed key order.
 */
function buildAad(header) {
  return Buffer.from(
    JSON.stringify({
      schema: header.schema,
      innerSchema: header.innerSchema,
      kdf: {
        name: header.kdf.name,
        N: header.kdf.N,
        r: header.kdf.r,
        p: header.kdf.p,
        keylen: header.kdf.keylen,
        saltHex: header.kdf.saltHex,
      },
      cipher: header.cipher,
      ivHex: header.ivHex,
    }),
    'utf8',
  );
}

function decodeStrictBase64(str, maxDecodedBytes) {
  if (typeof str !== 'string' || str.length === 0 || str.length % 4 !== 0 || !STRICT_BASE64_RE.test(str)) {
    throw new SealError('sealed ciphertext is not valid canonical base64', 'INVALID_ENVELOPE');
  }
  const buf = Buffer.from(str, 'base64');
  // Re-encode check rejects non-canonical trailing padding bits.
  if (buf.length < 2 || buf.length > maxDecodedBytes || buf.toString('base64') !== str) {
    throw new SealError('sealed ciphertext has invalid length or non-canonical base64 padding', 'INVALID_ENVELOPE');
  }
  return buf;
}

/* ------------------------------------------------------------------ hunt backup validation */

/** HuntPool.predictCommitter, computed locally: CREATE2 over (pool, keccak256(abi.encode(owner, nonce)), init code hash). */
function predictHuntEscrow({ pool, registry, bondId, owner, nonce }) {
  const salt = keccak256(encode([{ type: 'address' }, { type: 'bytes32' }], [owner, nonce]));
  const init = concatBytes(
    hexToBytes(HUNT_COMMIT_ESCROW_CREATION_CODE, 1 << 16),
    encode([{ type: 'address' }, { type: 'uint256' }, { type: 'address' }], [registry, bondId, owner]),
  );
  const hash = keccak256(concatBytes(Uint8Array.of(0xff), hexToBytes(pool.toLowerCase()), salt, keccak256(init)));
  return toChecksumAddress(bytesToHex(hash.subarray(12)));
}

function validateHuntBackupObject(o) {
  const bad = (why) => new SealError(`not a valid ${HUNT_BACKUP_SCHEMA} file (${why})`, 'INVALID_BACKUP');
  if (Object.values(o).some((v) => typeof v !== 'string')) throw bad('every field must be a string');
  if (HUNT_REQUIRED_KEYS.some((k) => !Object.hasOwn(o, k))) throw bad('a required field is missing');
  if (Object.keys(o).some((k) => !HUNT_ALLOWED_KEYS.has(k))) throw bad('unknown field');
  const [pool, registry, hunter, committer] = [o.pool, o.registry, o.hunter, o.committer].map((a) => parseAddress(a));
  if (![pool, registry, hunter, committer].every((p) => p.ok)) throw bad('invalid address field');
  if (!/^[1-9][0-9]{0,19}$/.test(o.chainId)) throw bad('chainId');
  const bondId = parseBondId(o.bondId);
  if (bondId === null || bondId >> 256n !== 0n) throw bad('bondId');
  if (!isHexN(o.salt, 32) || !isHex(o.proofHex) || !isHexN(o.proofDigest, 32) || !isHexN(o.commitHash, 32) || !isHexN(o.commitNonce, 32)) {
    throw bad('hex fields');
  }
  if (o.proofHex.length > 2 + 2 * MAX_PROOF_BYTES) throw bad('proof is larger than 1 MiB');
  let proof;
  try {
    proof = hexToBytes(o.proofHex, MAX_PROOF_BYTES);
    const salt = o.salt.toLowerCase();
    const chainId = BigInt(o.chainId);
    const nonce = o.commitNonce.toLowerCase();
    const escrow = predictHuntEscrow({ pool: pool.checksum, registry: registry.checksum, bondId, owner: committer.checksum, nonce });
    const proofDigest = proofDigestOf(proof, salt);
    const commitHash = commitHashLocal({ chainId, registry: registry.address, bondId, hunter: escrow, proofDigest, salt });
    if (escrow !== hunter.checksum || proofDigest !== o.proofDigest.toLowerCase() || commitHash !== o.commitHash.toLowerCase()) {
      throw bad('stored escrow, proofDigest, or commitHash does not match its own fields: corrupted or edited');
    }
    return {
      chainId: chainId.toString(),
      pool: pool.checksum,
      registry: registry.checksum,
      bondId: bondId.toString(),
      committer: committer.checksum,
      hunter: escrow,
      commitNonce: nonce,
      commitHash,
    };
  } finally {
    if (proof) proof.fill(0);
  }
}

/* ------------------------------------------------------------------ public validation API */

/**
 * Strictly parse and validate a plaintext Popper backup (commit, canary, or hunt backup).
 * Recomputes internal cryptographic commitments/hashes so damaged or forged backups are refused before sealing
 * and after unsealing. Returns ONLY public metadata (never proof, secret, salt, or proofDigest).
 *
 * @param {string | Uint8Array} input UTF-8 JSON text or UTF-8 bytes
 * @returns {{ schema: string, bytesLength: number, publicMeta: Record<string, string> }}
 * @throws {SealError}
 */
export function validatePlainBackup(input) {
  const bytes = toUtf8Bytes(input, MAX_PLAINTEXT_BYTES, 'backup');
  const text = decodeStrictUtf8(bytes, 'backup');
  let obj;
  try {
    obj = parseStrictJson(text);
  } catch (e) {
    if (e instanceof StrictJsonError && e.code === 'DUPLICATE') {
      throw new SealError('backup contains a duplicate JSON key', 'DUPLICATE_KEY');
    }
    if (e instanceof StrictJsonError && e.code === 'DEPTH') {
      throw new SealError('backup JSON is nested too deeply', 'INVALID_BACKUP');
    }
    throw new SealError('backup is not valid JSON', 'INVALID_BACKUP');
  }
  if (!isPlainObject(obj)) throw new SealError('backup must be a JSON object', 'INVALID_BACKUP');
  if (typeof obj.schema !== 'string') throw new SealError('backup is missing a schema field', 'INVALID_BACKUP');

  if (obj.schema === COMMIT_BACKUP_SCHEMA) {
    let parsed;
    try {
      parsed = parseCommitBackup(text);
      return {
        schema: COMMIT_BACKUP_SCHEMA,
        bytesLength: bytes.byteLength,
        publicMeta: {
          chainId: parsed.chainId.toString(),
          registry: parsed.registry,
          bondId: parsed.bondId.toString(),
          hunter: parsed.hunter,
          commitHash: parsed.commitHash,
        },
      };
    } catch (e) {
      if (e instanceof CommitBackupError) throw new SealError(e.message, 'INVALID_BACKUP');
      throw new SealError('invalid commit backup', 'INVALID_BACKUP');
    } finally {
      if (parsed && parsed.proof instanceof Uint8Array) parsed.proof.fill(0);
    }
  }

  if (obj.schema === CANARY_BACKUP_SCHEMA) {
    let secret;
    try {
      secret = parseCanaryBackup(text);
      return {
        schema: CANARY_BACKUP_SCHEMA,
        bytesLength: bytes.byteLength,
        publicMeta: {
          canaryHash: String(obj.canaryHash),
        },
      };
    } catch (e) {
      if (e instanceof ClaimBuildError) throw new SealError(e.message, 'INVALID_BACKUP');
      throw new SealError('invalid canary secret backup', 'INVALID_BACKUP');
    } finally {
      if (secret instanceof Uint8Array) secret.fill(0);
    }
  }

  if (obj.schema === HUNT_BACKUP_SCHEMA) {
    const publicMeta = validateHuntBackupObject(obj);
    return {
      schema: HUNT_BACKUP_SCHEMA,
      bytesLength: bytes.byteLength,
      publicMeta,
    };
  }

  if (obj.schema === SEALED_SCHEMA) {
    throw new SealError(`input is already a sealed backup (${SEALED_SCHEMA})`, 'ALREADY_SEALED');
  }

  throw new SealError(
    `unrecognized backup schema; expected one of ${RECOGNIZED_BACKUP_SCHEMAS.join(', ')}`,
    'UNKNOWN_SCHEMA',
  );
}

/* ------------------------------------------------------------------ envelope parsing & inspect */

function parseSealedEnvelope(input, { maxmem = DEFAULT_SCRYPT.maxmem } = {}) {
  const bytes = toUtf8Bytes(input, MAX_SEALED_BYTES, 'sealed backup');
  const text = decodeStrictUtf8(bytes, 'sealed backup');
  let obj;
  try {
    obj = parseStrictJson(text);
  } catch (e) {
    if (e instanceof StrictJsonError && e.code === 'DUPLICATE') {
      throw new SealError('sealed backup contains a duplicate JSON key', 'DUPLICATE_KEY');
    }
    if (e instanceof StrictJsonError && e.code === 'DEPTH') {
      throw new SealError('sealed backup JSON is nested too deeply', 'INVALID_ENVELOPE');
    }
    throw new SealError('sealed backup is not valid JSON', 'INVALID_ENVELOPE');
  }
  if (!isPlainObject(obj)) throw new SealError('sealed backup must be a JSON object', 'INVALID_ENVELOPE');
  if (!hasExactKeys(obj, ENVELOPE_KEYS)) {
    throw new SealError('sealed backup has missing or unexpected fields', 'INVALID_ENVELOPE');
  }
  if (obj.schema !== SEALED_SCHEMA) {
    throw new SealError(`unexpected sealed backup schema; expected ${SEALED_SCHEMA}`, 'INVALID_SCHEMA');
  }
  if (typeof obj.innerSchema !== 'string' || !RECOGNIZED_BACKUP_SCHEMAS.includes(obj.innerSchema)) {
    throw new SealError(
      `unrecognized innerSchema; expected one of ${RECOGNIZED_BACKUP_SCHEMAS.join(', ')}`,
      'INVALID_ENVELOPE',
    );
  }
  if (obj.cipher !== SEALED_CIPHER) {
    throw new SealError(`unsupported cipher; expected ${SEALED_CIPHER}`, 'INVALID_ENVELOPE');
  }
  if (!isPlainObject(obj.kdf) || !hasExactKeys(obj.kdf, KDF_KEYS)) {
    throw new SealError('sealed backup kdf object has missing or unexpected fields', 'INVALID_KDF');
  }
  const kdfChecked = validateScryptParams(obj.kdf, maxmem);
  if (typeof obj.kdf.saltHex !== 'string' || !HEX32_LOWER.test(obj.kdf.saltHex)) {
    throw new SealError('sealed backup kdf.saltHex must be 32 bytes of lowercase 0x hex', 'INVALID_KDF');
  }
  if (typeof obj.ivHex !== 'string' || !HEX12_LOWER.test(obj.ivHex)) {
    throw new SealError('sealed backup ivHex must be 12 bytes of lowercase 0x hex', 'INVALID_ENVELOPE');
  }
  if (typeof obj.tagHex !== 'string' || !HEX16_LOWER.test(obj.tagHex)) {
    throw new SealError('sealed backup tagHex must be 16 bytes of lowercase 0x hex', 'INVALID_ENVELOPE');
  }
  const ciphertextBytes = decodeStrictBase64(obj.ciphertext, MAX_PLAINTEXT_BYTES);
  const saltBuf = Buffer.from(obj.kdf.saltHex.slice(2), 'hex');
  const ivBuf = Buffer.from(obj.ivHex.slice(2), 'hex');
  const tagBuf = Buffer.from(obj.tagHex.slice(2), 'hex');
  return {
    envelope: obj,
    kdf: kdfChecked,
    saltBuf,
    ivBuf,
    tagBuf,
    ciphertextBytes,
  };
}

/**
 * Offline structural inspection of a sealed backup envelope without decrypting or needing a passphrase.
 * Checks strict JSON (no duplicate keys), schema, innerSchema, KDF bounds, cipher, IV/tag/salt sizes,
 * and canonical base64 ciphertext. Returns safe metadata only.
 *
 * @param {string | Uint8Array} sealedInput
 * @param {{ maxmem?: number }} [opts]
 */
export function inspectSealed(sealedInput, opts = {}) {
  const { envelope, kdf, ciphertextBytes } = parseSealedEnvelope(sealedInput, opts);
  return {
    schema: envelope.schema,
    innerSchema: envelope.innerSchema,
    cipher: envelope.cipher,
    kdf: {
      name: kdf.name,
      N: kdf.N,
      r: kdf.r,
      p: kdf.p,
      keylen: kdf.keylen,
      saltBytes: SALT_BYTES,
    },
    ivBytes: IV_BYTES,
    tagBytes: TAG_BYTES,
    ciphertextBytes: ciphertextBytes.length,
  };
}

/* ------------------------------------------------------------------ seal & unseal */

/**
 * Validate a plaintext Popper backup and encrypt its exact UTF-8 bytes into a popper-sealed-backup/v1 envelope.
 * Zeroizes the local passphrase copy, derived key, and plaintext copy in a finally block.
 *
 * @param {string | Uint8Array} plaintextInput UTF-8 JSON text or bytes of a recognized Popper backup
 * @param {Buffer | Uint8Array | string} passphrase non-empty passphrase
 * @param {{ kdf?: { N?: number, r?: number, p?: number, maxmem?: number }, randomBytes?: (n: number) => Buffer | Uint8Array }} [opts]
 * @returns {{ envelope: object, json: string, innerSchema: string, cipher: string, kdf: { name: string, N: number, r: number, p: number, keylen: number }, ciphertextBytes: number }}
 * @throws {SealError}
 */
export function sealBackup(plaintextInput, passphrase, opts = {}) {
  const passBuf = copyPassphraseBuffer(passphrase);
  let plainBuf = null;
  let keyBuf = null;
  try {
    const rawView = toUtf8Bytes(plaintextInput, MAX_PLAINTEXT_BYTES, 'backup');
    // Copy so zeroizing plainBuf never mutates a caller-owned buffer.
    plainBuf = Buffer.allocUnsafe(rawView.byteLength);
    plainBuf.set(rawView);

    const validated = validatePlainBackup(plainBuf);

    const kdfOpt = opts.kdf ?? {};
    const maxmem = kdfOpt.maxmem ?? DEFAULT_SCRYPT.maxmem;
    const kdf = validateScryptParams(
      {
        name: kdfOpt.name ?? DEFAULT_SCRYPT.name,
        N: kdfOpt.N ?? DEFAULT_SCRYPT.N,
        r: kdfOpt.r ?? DEFAULT_SCRYPT.r,
        p: kdfOpt.p ?? DEFAULT_SCRYPT.p,
        keylen: kdfOpt.keylen ?? DEFAULT_SCRYPT.keylen,
      },
      maxmem,
    );

    const rng = opts.randomBytes ?? nodeRandomBytes;
    const saltBuf = Buffer.from(rng(SALT_BYTES));
    const ivBuf = Buffer.from(rng(IV_BYTES));
    if (saltBuf.length !== SALT_BYTES || ivBuf.length !== IV_BYTES) {
      throw new SealError('randomBytes provider returned wrong byte length', 'RNG_ERROR');
    }

    const saltHex = '0x' + saltBuf.toString('hex');
    const ivHex = '0x' + ivBuf.toString('hex');

    const header = {
      schema: SEALED_SCHEMA,
      innerSchema: validated.schema,
      kdf: {
        name: kdf.name,
        N: kdf.N,
        r: kdf.r,
        p: kdf.p,
        keylen: kdf.keylen,
        saltHex,
      },
      cipher: SEALED_CIPHER,
      ivHex,
    };

    const aad = buildAad(header);
    keyBuf = scryptSync(passBuf, saltBuf, kdf.keylen, { N: kdf.N, r: kdf.r, p: kdf.p, maxmem: kdf.maxmem });

    const cipher = createCipheriv(SEALED_CIPHER, keyBuf, ivBuf, { authTagLength: TAG_BYTES });
    cipher.setAAD(aad);
    const ctBuf = Buffer.concat([cipher.update(plainBuf), cipher.final()]);
    const tagBuf = cipher.getAuthTag();

    const envelope = {
      schema: header.schema,
      innerSchema: header.innerSchema,
      kdf: header.kdf,
      cipher: header.cipher,
      ivHex: header.ivHex,
      tagHex: '0x' + tagBuf.toString('hex'),
      ciphertext: ctBuf.toString('base64'),
    };
    const json = JSON.stringify(envelope, null, 2) + '\n';
    if (Buffer.byteLength(json, 'utf8') > MAX_SEALED_BYTES) {
      throw new SealError(`sealed envelope exceeds maximum size of ${MAX_SEALED_BYTES} bytes`, 'TOO_LARGE');
    }
    return {
      envelope,
      json,
      innerSchema: validated.schema,
      cipher: SEALED_CIPHER,
      kdf: { name: kdf.name, N: kdf.N, r: kdf.r, p: kdf.p, keylen: kdf.keylen },
      ciphertextBytes: ctBuf.length,
    };
  } finally {
    passBuf.fill(0);
    if (plainBuf) plainBuf.fill(0);
    if (keyBuf) keyBuf.fill(0);
  }
}

/**
 * Authenticate, decrypt, and validate a popper-sealed-backup/v1 envelope back to its exact original plaintext bytes.
 * Zeroizes the local passphrase copy and derived key in a finally block (and zeroizes decrypted bytes on failure).
 *
 * @param {string | Uint8Array} sealedInput UTF-8 JSON text or bytes of a sealed backup
 * @param {Buffer | Uint8Array | string} passphrase non-empty passphrase
 * @param {{ maxmem?: number }} [opts]
 * @returns {{ plaintext: Buffer, innerSchema: string, bytesLength: number, kdf: { name: string, N: number, r: number, p: number, keylen: number } }}
 * @throws {SealError}
 */
export function unsealBackup(sealedInput, passphrase, opts = {}) {
  const passBuf = copyPassphraseBuffer(passphrase);
  let keyBuf = null;
  let plainBuf = null;
  let returned = false;
  try {
    const parsed = parseSealedEnvelope(sealedInput, opts);
    const { envelope, kdf, saltBuf, ivBuf, tagBuf, ciphertextBytes } = parsed;
    const aad = buildAad(envelope);

    keyBuf = scryptSync(passBuf, saltBuf, kdf.keylen, { N: kdf.N, r: kdf.r, p: kdf.p, maxmem: kdf.maxmem });

    let part1 = null;
    let part2 = null;
    try {
      const decipher = createDecipheriv(SEALED_CIPHER, keyBuf, ivBuf, { authTagLength: TAG_BYTES });
      decipher.setAAD(aad);
      decipher.setAuthTag(tagBuf);
      part1 = decipher.update(ciphertextBytes);
      part2 = decipher.final();
      plainBuf = Buffer.concat([part1, part2]);
    } catch (_) {
      throw new SealError('unseal failed: wrong passphrase or tampered sealed backup', 'AUTH_FAILED');
    } finally {
      if (part1) part1.fill(0);
      if (part2) part2.fill(0);
    }

    const validated = validatePlainBackup(plainBuf);
    if (validated.schema !== envelope.innerSchema) {
      throw new SealError('decrypted backup schema does not match sealed innerSchema', 'SCHEMA_MISMATCH');
    }

    returned = true;
    return {
      plaintext: plainBuf,
      innerSchema: validated.schema,
      bytesLength: plainBuf.length,
      kdf: { name: kdf.name, N: kdf.N, r: kdf.r, p: kdf.p, keylen: kdf.keylen },
    };
  } finally {
    passBuf.fill(0);
    if (keyBuf) keyBuf.fill(0);
    if (!returned && plainBuf) plainBuf.fill(0);
  }
}
