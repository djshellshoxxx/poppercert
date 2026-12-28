// checkpoint.mjs - durable watcher checkpoint persistence, pure state transitions, multi-RPC reorg reconciliation,
// and fail-closed health evaluation for tools/watch-resume.mjs.
//
// Strictly read-only with respect to chain state: queries only eth_chainId and eth_getBlockByNumber via Sources.same
// so any disagreement between independent RPC endpoints fails closed with DisagreementError. Never persists RPC URLs
// or secrets; validates every loaded file with strict JSON parsing (rejecting duplicate keys and deep nesting),
// regular-file / O_NOFOLLOW / size-capped reads, and atomic temp-file + fsync + rename writes (mode 0600).
// In no audit wave: needs an owner decision before real use. Licence: MIT.

import { randomBytes } from 'node:crypto';
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { parseAddress, toChecksumAddress } from '../../client/js/address.js';
import { isHexN } from '../../client/js/bytes.js';
import { sanitizeLine } from '../../client/js/format.js';
import { RpcError } from '../../client/js/rpc.js';
import { MAX_BLOCK_SKEW } from '../../client/js/sources.js';
import { parseStrictJson, StrictJsonError } from '../../client/js/strict-json.js';
import { DEFAULTS, DisagreementError } from '../watch-bonds.mjs';
import { Sources } from './pinned-source.mjs';

export const CHECKPOINT_SCHEMA = 'popper-watcher-checkpoint/v1';
export const MAX_CHECKPOINT_BYTES = 4 * 1024 * 1024;
export const DEFAULT_MAX_HASH_HISTORY = DEFAULTS.maxHashHistory; // 512
export const MAX_STORED_HASHES = 4096;
export const MAX_OMITTED_BLOCKS = 10_000;
export const DEFAULT_MAX_AGE_SECONDS = 300;
export const DEFAULT_MAX_LAG_BLOCKS = 64n;
export const FUTURE_HEARTBEAT_TOLERANCE_MS = 120_000;

const MAX_UINT64 = (1n << 64n) - 1n;
const DEC_RE = /^(?:0|[1-9][0-9]{0,77})$/;
const HASH_RE = /^0x[0-9a-f]{64}$/;
const ISO_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

const CHECKPOINT_KEYS = Object.freeze([
  'schema',
  'chainId',
  'registry',
  'originFromBlock',
  'coversDeployment',
  'lastProcessed',
  'resumeFromBlock',
  'blockHashes',
  'unbondingSeeded',
  'omittedBlocks',
  'reorgOverflow',
  'reorgsSeen',
  'lastHeartbeatAt',
  'lastHeartbeatBlock',
  'lastError',
  'updatedAt',
]);
const CHECKPOINT_KEY_SET = new Set(CHECKPOINT_KEYS);
const LAST_PROCESSED_KEY_SET = new Set(['number', 'hash', 'timestamp']);
const BLOCK_HASH_KEY_SET = new Set(['number', 'hash']);

export class CheckpointError extends Error {
  constructor(message, code = 'CHECKPOINT_ERROR') {
    super(message);
    this.name = 'CheckpointError';
    this.code = code;
  }
}

/* ------------------------------------------------------------------ internal validators & helpers */

function isPlainObject(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function assertExactKeys(obj, allowedSet, label) {
  if (!isPlainObject(obj)) throw new CheckpointError(`${label} must be a JSON object`, 'SCHEMA');
  const keys = Object.keys(obj);
  for (const k of keys) {
    if (!allowedSet.has(k)) throw new CheckpointError(`${label} has unexpected field: ${k}`, 'SCHEMA');
  }
  for (const k of allowedSet) {
    if (!Object.prototype.hasOwnProperty.call(obj, k)) {
      throw new CheckpointError(`${label} is missing required field: ${k}`, 'SCHEMA');
    }
  }
}

function assertDecString(v, label, { max = null } = {}) {
  if (typeof v !== 'string' || !DEC_RE.test(v)) {
    throw new CheckpointError(`${label} must be a non-negative decimal string`, 'SCHEMA');
  }
  const n = BigInt(v);
  if (max !== null && n > max) {
    throw new CheckpointError(`${label} exceeds maximum allowed value`, 'SCHEMA');
  }
  return v;
}

function toDecString(v, label, { max = null } = {}) {
  let n;
  if (typeof v === 'bigint') {
    if (v < 0n) throw new CheckpointError(`${label} must be non-negative`, 'SCHEMA');
    n = v;
  } else if (typeof v === 'number') {
    if (!Number.isSafeInteger(v) || v < 0) throw new CheckpointError(`${label} must be a non-negative integer`, 'SCHEMA');
    n = BigInt(v);
  } else if (typeof v === 'string' && DEC_RE.test(v)) {
    n = BigInt(v);
  } else {
    throw new CheckpointError(`${label} must be a non-negative integer`, 'SCHEMA');
  }
  if (max !== null && n > max) throw new CheckpointError(`${label} exceeds maximum allowed value`, 'SCHEMA');
  return n.toString();
}

function assertIsoTimestamp(v, label) {
  if (typeof v !== 'string' || !ISO_UTC_RE.test(v) || !Number.isFinite(Date.parse(v))) {
    throw new CheckpointError(`${label} must be a valid UTC ISO-8601 timestamp`, 'SCHEMA');
  }
  return v;
}

function parseHeartbeatMs(v) {
  if (v === null) return null;
  if (typeof v === 'number') {
    if (!Number.isSafeInteger(v) || v < 0) return null;
    return v;
  }
  if (typeof v === 'string' && ISO_UTC_RE.test(v)) {
    const ms = Date.parse(v);
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

function toIsoNow(nowMs) {
  const ms = typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : Date.now();
  return new Date(ms).toISOString();
}

function compareDecAsc(a, b) {
  const na = BigInt(a);
  const nb = BigInt(b);
  return na < nb ? -1 : na > nb ? 1 : 0;
}

function upsertBlockHash(blockHashes, numberDec, hash, maxHashHistory) {
  if (typeof hash !== 'string' || !isHexN(hash, 32)) return blockHashes.map((e) => ({ ...e }));
  const lower = hash.toLowerCase();
  const next = blockHashes.filter((e) => e.number !== numberDec).map((e) => ({ ...e }));
  next.push({ number: numberDec, hash: lower });
  next.sort((a, b) => compareDecAsc(a.number, b.number));
  const cap = Math.max(1, Math.min(MAX_STORED_HASHES, Number(maxHashHistory) || DEFAULT_MAX_HASH_HISTORY));
  return next.length > cap ? next.slice(next.length - cap) : next;
}

function addOmittedBlock(omittedBlocks, numberDec) {
  if (omittedBlocks.includes(numberDec)) return [...omittedBlocks];
  const next = [...omittedBlocks, numberDec];
  next.sort(compareDecAsc);
  return next;
}

function computeSafeResume(progressBlock, originNum, maxReorgDepth, omittedBlocks) {
  const depth = typeof maxReorgDepth === 'bigint' ? maxReorgDepth : BigInt(maxReorgDepth);
  let candidate = depth === 0n ? progressBlock + 1n : (progressBlock > depth ? progressBlock - depth : 0n);
  if (candidate < originNum) candidate = originNum;
  if (omittedBlocks.length > 0) {
    const earliest = BigInt(omittedBlocks[0]);
    if (earliest >= originNum && earliest < candidate) candidate = earliest;
  }
  return candidate.toString();
}

/* ------------------------------------------------------------------ create & validate */

/**
 * Create a clean initial watcher checkpoint object before any blocks have been processed.
 */
export function createCheckpoint({
  chainId,
  registry,
  originFromBlock,
  coversDeployment = null,
  nowMs = Date.now(),
}) {
  const chainStr = toDecString(chainId, 'chainId');
  const parsedAddr = parseAddress(registry);
  if (!parsedAddr.ok) throw new CheckpointError(`invalid registry address: ${parsedAddr.error}`, 'SCHEMA');
  const originStr = toDecString(originFromBlock, 'originFromBlock', { max: MAX_UINT64 });
  if (coversDeployment !== true && coversDeployment !== false && coversDeployment !== null) {
    throw new CheckpointError('coversDeployment must be true, false, or null', 'SCHEMA');
  }
  return {
    schema: CHECKPOINT_SCHEMA,
    chainId: chainStr,
    registry: parsedAddr.checksum,
    originFromBlock: originStr,
    coversDeployment,
    lastProcessed: null,
    resumeFromBlock: originStr,
    blockHashes: [],
    unbondingSeeded: false,
    omittedBlocks: [],
    reorgOverflow: false,
    reorgsSeen: 0,
    lastHeartbeatAt: null,
    lastHeartbeatBlock: null,
    lastError: null,
    updatedAt: toIsoNow(nowMs),
  };
}

/**
 * Strictly validate every field, type, hex string, address checksum, ordering invariant, and optional
 * expected chainId/registry match. Returns a normalized deep copy or throws CheckpointError.
 */
export function validateCheckpoint(raw, expected = {}) {
  assertExactKeys(raw, CHECKPOINT_KEY_SET, 'checkpoint');

  if (raw.schema !== CHECKPOINT_SCHEMA) {
    throw new CheckpointError(`unsupported checkpoint schema (expected ${CHECKPOINT_SCHEMA})`, 'SCHEMA');
  }
  const chainId = assertDecString(raw.chainId, 'chainId');

  if (typeof raw.registry !== 'string' || !isHexN(raw.registry, 20)) {
    throw new CheckpointError('registry must be a 20-byte checksummed address', 'SCHEMA');
  }
  const checksummed = toChecksumAddress(raw.registry);
  if (raw.registry !== checksummed) {
    throw new CheckpointError('registry address must be EIP-55 checksummed', 'SCHEMA');
  }

  const originFromBlock = assertDecString(raw.originFromBlock, 'originFromBlock', { max: MAX_UINT64 });
  if (raw.coversDeployment !== true && raw.coversDeployment !== false && raw.coversDeployment !== null) {
    throw new CheckpointError('coversDeployment must be boolean or null', 'SCHEMA');
  }

  let lastProcessed = null;
  if (raw.lastProcessed !== null) {
    assertExactKeys(raw.lastProcessed, LAST_PROCESSED_KEY_SET, 'lastProcessed');
    const number = assertDecString(raw.lastProcessed.number, 'lastProcessed.number', { max: MAX_UINT64 });
    const timestamp = assertDecString(raw.lastProcessed.timestamp, 'lastProcessed.timestamp', { max: MAX_UINT64 });
    const hash = raw.lastProcessed.hash;
    if (hash !== null && (typeof hash !== 'string' || !HASH_RE.test(hash))) {
      throw new CheckpointError('lastProcessed.hash must be a lowercase 32-byte hex string or null', 'SCHEMA');
    }
    lastProcessed = { number, hash, timestamp };
  }

  const resumeFromBlock = assertDecString(raw.resumeFromBlock, 'resumeFromBlock', { max: MAX_UINT64 });

  if (!Array.isArray(raw.blockHashes)) {
    throw new CheckpointError('blockHashes must be an array', 'SCHEMA');
  }
  if (raw.blockHashes.length > MAX_STORED_HASHES) {
    throw new CheckpointError(`blockHashes exceeds limit (${MAX_STORED_HASHES})`, 'SCHEMA');
  }
  const blockHashes = [];
  let prevHashNum = null;
  for (let i = 0; i < raw.blockHashes.length; i++) {
    const entry = raw.blockHashes[i];
    assertExactKeys(entry, BLOCK_HASH_KEY_SET, `blockHashes[${i}]`);
    const number = assertDecString(entry.number, `blockHashes[${i}].number`, { max: MAX_UINT64 });
    if (typeof entry.hash !== 'string' || !HASH_RE.test(entry.hash)) {
      throw new CheckpointError(`blockHashes[${i}].hash must be a lowercase 32-byte hex string`, 'SCHEMA');
    }
    const n = BigInt(number);
    if (prevHashNum !== null && n <= prevHashNum) {
      throw new CheckpointError('blockHashes must be strictly sorted ascending by block number', 'SCHEMA');
    }
    prevHashNum = n;
    blockHashes.push({ number, hash: entry.hash });
  }

  if (typeof raw.unbondingSeeded !== 'boolean') {
    throw new CheckpointError('unbondingSeeded must be a boolean', 'SCHEMA');
  }

  if (!Array.isArray(raw.omittedBlocks)) {
    throw new CheckpointError('omittedBlocks must be an array', 'SCHEMA');
  }
  if (raw.omittedBlocks.length > MAX_OMITTED_BLOCKS) {
    throw new CheckpointError(`omittedBlocks exceeds limit (${MAX_OMITTED_BLOCKS})`, 'SCHEMA');
  }
  const omittedBlocks = [];
  let prevOmitted = null;
  for (let i = 0; i < raw.omittedBlocks.length; i++) {
    const numStr = assertDecString(raw.omittedBlocks[i], `omittedBlocks[${i}]`, { max: MAX_UINT64 });
    const n = BigInt(numStr);
    if (prevOmitted !== null && n <= prevOmitted) {
      throw new CheckpointError('omittedBlocks must be strictly sorted ascending without duplicates', 'SCHEMA');
    }
    prevOmitted = n;
    omittedBlocks.push(numStr);
  }

  if (typeof raw.reorgOverflow !== 'boolean') {
    throw new CheckpointError('reorgOverflow must be a boolean', 'SCHEMA');
  }
  if (typeof raw.reorgsSeen !== 'number' || !Number.isSafeInteger(raw.reorgsSeen) || raw.reorgsSeen < 0) {
    throw new CheckpointError('reorgsSeen must be a non-negative integer', 'SCHEMA');
  }

  let lastHeartbeatAt = null;
  if (raw.lastHeartbeatAt !== null) {
    if (parseHeartbeatMs(raw.lastHeartbeatAt) === null) {
      throw new CheckpointError('lastHeartbeatAt must be a UTC ISO-8601 string, non-negative unix ms integer, or null', 'SCHEMA');
    }
    lastHeartbeatAt = raw.lastHeartbeatAt;
  }

  let lastHeartbeatBlock = null;
  if (raw.lastHeartbeatBlock !== null) {
    lastHeartbeatBlock = assertDecString(raw.lastHeartbeatBlock, 'lastHeartbeatBlock', { max: MAX_UINT64 });
    if (lastProcessed === null) {
      throw new CheckpointError('lastHeartbeatBlock cannot be set when lastProcessed is null', 'SCHEMA');
    }
  }

  let lastError = null;
  if (raw.lastError !== null) {
    if (typeof raw.lastError !== 'string' || raw.lastError.length > 1024) {
      throw new CheckpointError('lastError must be a string (<= 1024 chars) or null', 'SCHEMA');
    }
    lastError = raw.lastError;
  }

  const updatedAt = assertIsoTimestamp(raw.updatedAt, 'updatedAt');

  // Cross-field consistency: if blockHashes contains lastProcessed.number, hashes must match.
  if (lastProcessed !== null && lastProcessed.hash !== null) {
    const match = blockHashes.find((h) => h.number === lastProcessed.number);
    if (match && match.hash !== lastProcessed.hash) {
      throw new CheckpointError('lastProcessed.hash disagrees with blockHashes entry for the same block', 'CORRUPT');
    }
  }

  // Optional expected chainId and registry checks.
  if (expected.chainId !== undefined && expected.chainId !== null) {
    const wantChain = toDecString(expected.chainId, 'expected.chainId');
    if (chainId !== wantChain) {
      throw new CheckpointError(`checkpoint chainId ${chainId} does not match expected ${wantChain}`, 'MISMATCH');
    }
  }
  if (expected.registry !== undefined && expected.registry !== null) {
    const wantReg = parseAddress(expected.registry);
    if (!wantReg.ok) throw new CheckpointError(`invalid expected registry: ${wantReg.error}`, 'MISMATCH');
    if (checksummed.toLowerCase() !== wantReg.address) {
      throw new CheckpointError(`checkpoint registry ${checksummed} does not match expected ${wantReg.checksum}`, 'MISMATCH');
    }
  }

  return {
    schema: CHECKPOINT_SCHEMA,
    chainId,
    registry: checksummed,
    originFromBlock,
    coversDeployment: raw.coversDeployment,
    lastProcessed,
    resumeFromBlock,
    blockHashes,
    unbondingSeeded: raw.unbondingSeeded,
    omittedBlocks,
    reorgOverflow: raw.reorgOverflow,
    reorgsSeen: raw.reorgsSeen,
    lastHeartbeatAt,
    lastHeartbeatBlock,
    lastError,
    updatedAt,
  };
}

/* ------------------------------------------------------------------ strict load & atomic save */

/**
 * Load and validate a checkpoint file using O_NOFOLLOW + O_NONBLOCK + regular-file check + 4 MiB size cap + strict JSON.
 * Returns `null` ONLY when the file does not exist (ENOENT). Throws CheckpointError on any corruption, symlink,
 * non-regular file, size cap breach, schema violation, or expected chainId/registry mismatch.
 */
export function loadCheckpoint(filePath, expected = {}) {
  if (typeof filePath !== 'string' || filePath.trim() === '') {
    throw new CheckpointError('checkpoint path must be a non-empty string', 'IO');
  }
  let fd;
  try {
    fd = openSync(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0));
  } catch (e) {
    if (e && e.code === 'ENOENT') return null;
    if (e && e.code === 'ELOOP') throw new CheckpointError('checkpoint path must not be a symlink', 'SYMLINK');
    throw new CheckpointError(`cannot open checkpoint (${sanitizeLine(String(e?.code || 'error'), 24)})`, 'IO');
  }

  let text;
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new CheckpointError('checkpoint path is not a regular file', 'NOT_FILE');
    if (st.size > MAX_CHECKPOINT_BYTES) {
      throw new CheckpointError(`checkpoint file exceeds ${MAX_CHECKPOINT_BYTES} byte limit`, 'TOO_LARGE');
    }
    const buf = Buffer.alloc(Math.min(st.size + 1, MAX_CHECKPOINT_BYTES + 1));
    let total = 0;
    for (;;) {
      const got = readSync(fd, buf, total, buf.length - total, null);
      if (got === 0) break;
      total += got;
      if (total > MAX_CHECKPOINT_BYTES) {
        throw new CheckpointError(`checkpoint file exceeds ${MAX_CHECKPOINT_BYTES} byte limit`, 'TOO_LARGE');
      }
      if (total === buf.length) {
        // File grew during read beyond initial stat size: probe one more byte.
        const probe = Buffer.alloc(1);
        const extra = readSync(fd, probe, 0, 1, null);
        if (extra > 0) throw new CheckpointError('checkpoint file changed while being read', 'IO');
        break;
      }
    }
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(buf.subarray(0, total));
    } catch (_) {
      throw new CheckpointError('checkpoint file is not valid UTF-8', 'CORRUPT');
    }
  } catch (e) {
    if (e instanceof CheckpointError) throw e;
    throw new CheckpointError(`cannot read checkpoint (${sanitizeLine(String(e?.code || 'error'), 24)})`, 'IO');
  } finally {
    closeSync(fd);
  }

  let parsed;
  try {
    parsed = parseStrictJson(text);
  } catch (e) {
    if (e instanceof StrictJsonError) {
      throw new CheckpointError(`invalid checkpoint JSON: ${e.message}`, 'CORRUPT');
    }
    throw new CheckpointError('invalid checkpoint JSON', 'CORRUPT');
  }

  return validateCheckpoint(parsed, expected);
}

/**
 * Atomically persist a validated checkpoint: unique temp file in same directory (mode 0o600),
 * write, fsyncSync(fd), closeSync(fd), renameSync(tmp, filePath). Refuses symlinks and directories.
 */
export function saveCheckpoint(filePath, state) {
  if (typeof filePath !== 'string' || filePath.trim() === '') {
    throw new CheckpointError('checkpoint path must be a non-empty string', 'IO');
  }
  const validated = validateCheckpoint(state);

  try {
    const existing = lstatSync(filePath);
    if (existing.isSymbolicLink()) throw new CheckpointError('checkpoint path must not be a symlink', 'SYMLINK');
    if (!existing.isFile()) throw new CheckpointError('checkpoint path is not a regular file', 'NOT_FILE');
  } catch (e) {
    if (e instanceof CheckpointError) throw e;
    if (!e || e.code !== 'ENOENT') {
      throw new CheckpointError(`cannot stat checkpoint (${sanitizeLine(String(e?.code || 'error'), 24)})`, 'IO');
    }
  }

  const dir = dirname(filePath);
  const base = basename(filePath);
  const tmp = join(dir, `.${base}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`);
  const payload = JSON.stringify(validated, null, 2) + '\n';

  let fd = null;
  try {
    fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW || 0), 0o600);
    fchmodSync(fd, 0o600);
    writeFileSync(fd, payload, 'utf8');
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    renameSync(tmp, filePath);
  } catch (e) {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch (_) {
        /* ignore close failure */
      }
    }
    try {
      unlinkSync(tmp);
    } catch (_) {
      /* ignore cleanup failure */
    }
    if (e instanceof CheckpointError) throw e;
    throw new CheckpointError(`cannot save checkpoint (${sanitizeLine(String(e?.code || 'error'), 24)})`, 'IO');
  }

  return validated;
}

/* ------------------------------------------------------------------ pure state transition */

/**
 * Pure state transition from a single watcher record emitted by watchBonds / watch-resume.
 * Never mutates `state`; returns a new checkpoint object.
 */
export function applyWatcherRecord(state, record, opts = {}) {
  const {
    maxHashHistory = DEFAULT_MAX_HASH_HISTORY,
    maxReorgDepth = DEFAULTS.maxReorgDepth,
    nowMs = Date.now(),
    omittedInRun = null,
    initialScanFrom = null,
    fullRescanComplete = false,
    extraBlockHashes = null,
  } = opts;

  if (!record || typeof record !== 'object') {
    throw new CheckpointError('watcher record must be an object', 'SCHEMA');
  }

  const nowIso = toIsoNow(nowMs);
  const originNum = BigInt(state.originFromBlock);
  const next = {
    ...state,
    lastProcessed: state.lastProcessed ? { ...state.lastProcessed } : null,
    blockHashes: state.blockHashes.map((h) => ({ ...h })),
    omittedBlocks: [...state.omittedBlocks],
    updatedAt: nowIso,
  };

  switch (record.type) {
    case 'startup': {
      if (record.chainId !== undefined && record.chainId !== null) {
        const recChain = toDecString(record.chainId, 'startup.chainId');
        if (recChain !== state.chainId) {
          throw new CheckpointError(`startup chainId ${recChain} does not match checkpoint ${state.chainId}`, 'MISMATCH');
        }
      }
      if (record.registry !== undefined && record.registry !== null) {
        const pa = parseAddress(record.registry);
        if (!pa.ok || pa.address !== state.registry.toLowerCase()) {
          throw new CheckpointError('startup registry does not match checkpoint registry', 'MISMATCH');
        }
      }
      return next;
    }

    case 'seed': {
      next.unbondingSeeded = true;
      return next;
    }

    case 'alert': {
      switch (record.alert) {
        case 'REORG_DETECTED':
        case 'RESTART_REORG': {
          next.reorgsSeen = state.reorgsSeen + 1;
          if (record.rewindToBlock !== undefined && record.rewindToBlock !== null) {
            const rawRewind = BigInt(record.rewindToBlock);
            const clamped = rawRewind < originNum ? originNum : rawRewind;
            next.blockHashes = next.blockHashes.filter((h) => BigInt(h.number) < clamped);
            const curResume = BigInt(state.resumeFromBlock);
            next.resumeFromBlock = (clamped < curResume ? clamped : curResume).toString();
            if (next.omittedBlocks.length > 0) {
              next.omittedBlocks = next.omittedBlocks.filter((b) => BigInt(b) < clamped);
            }
          }
          return next;
        }

        case 'REORG_DEEPER_THAN_HISTORY': {
          next.reorgOverflow = true;
          if (record.rewindToBlock !== undefined && record.rewindToBlock !== null) {
            const rawRewind = BigInt(record.rewindToBlock);
            const clamped = rawRewind < originNum ? originNum : rawRewind;
            const curResume = BigInt(state.resumeFromBlock);
            next.resumeFromBlock = (clamped < curResume ? clamped : curResume).toString();
          }
          return next;
        }

        case 'BLOCK_DATA_OMITTED': {
          if (record.blockNumber !== undefined && record.blockNumber !== null) {
            const bn = toDecString(record.blockNumber, 'alert.blockNumber', { max: MAX_UINT64 });
            next.omittedBlocks = addOmittedBlock(next.omittedBlocks, bn);
            const earliest = BigInt(next.omittedBlocks[0]);
            const curResume = BigInt(next.resumeFromBlock);
            if (earliest >= originNum && earliest < curResume) {
              next.resumeFromBlock = earliest.toString();
            }
          }
          return next;
        }

        case 'UNBONDING_SEED_FAILED': {
          next.unbondingSeeded = false;
          return next;
        }

        default:
          return next;
      }
    }

    case 'heartbeat':
    case 'summary': {
      const blockNumber = toDecString(record.blockNumber, `${record.type}.blockNumber`, { max: MAX_UINT64 });
      const blockTimestamp = toDecString(record.blockTimestamp, `${record.type}.blockTimestamp`, { max: MAX_UINT64 });
      const blockHash =
        typeof record.blockHash === 'string' && isHexN(record.blockHash, 32)
          ? record.blockHash.toLowerCase()
          : null;

      next.lastProcessed = {
        number: blockNumber,
        hash: blockHash,
        timestamp: blockTimestamp,
      };
      if (extraBlockHashes) {
        const capNum = BigInt(blockNumber);
        for (const [num, hash] of extraBlockHashes) {
          const n = BigInt(num);
          if (n <= capNum) {
            next.blockHashes = upsertBlockHash(next.blockHashes, n.toString(), hash, maxHashHistory);
          }
        }
      }
      if (blockHash !== null) {
        next.blockHashes = upsertBlockHash(next.blockHashes, blockNumber, blockHash, maxHashHistory);
      }

      next.lastHeartbeatAt = nowIso;
      next.lastHeartbeatBlock = blockNumber;
      next.lastError = null;

      const recFrom =
        record.scannedFrom !== undefined && record.scannedFrom !== null ? BigInt(record.scannedFrom) : null;
      const recTo =
        record.scannedTo !== undefined && record.scannedTo !== null ? BigInt(record.scannedTo) : null;
      let effFrom = recFrom;
      let effTo = recTo;
      if (initialScanFrom !== undefined && initialScanFrom !== null) {
        const initFrom = BigInt(initialScanFrom);
        effFrom = effFrom === null ? initFrom : (initFrom < effFrom ? initFrom : effFrom);
        effTo = effTo === null ? BigInt(blockNumber) : effTo;
      }

      // Clear previously omitted blocks if rescanned cleanly without omission.
      if (effFrom !== null && effTo !== null && next.omittedBlocks.length > 0) {
        if (omittedInRun instanceof Set) {
          next.omittedBlocks = next.omittedBlocks.filter((b) => {
            const n = BigInt(b);
            return n < effFrom || n > effTo || omittedInRun.has(b);
          });
        } else {
          // Pure standalone call: clear omitted blocks that pre-date or equal the previous confirmed heartbeat
          // (so an omission reported earlier in the same poll is never cleared by that same poll's heartbeat).
          const prevHb = state.lastHeartbeatBlock !== null ? BigInt(state.lastHeartbeatBlock) : null;
          next.omittedBlocks = next.omittedBlocks.filter((b) => {
            const n = BigInt(b);
            if (n < effFrom || n > effTo) return true;
            return prevHb === null || n > prevHb;
          });
        }
      }

      // Clear reorgOverflow only once a full rescan from originFromBlock completes cleanly.
      if (next.reorgOverflow && ((effFrom !== null && effTo !== null && effFrom <= originNum) || fullRescanComplete)) {
        next.reorgOverflow = false;
      }

      // For bounded --once summaries covering deployment from originFromBlock, every UnbondingStarted since
      // deployment was scanned cleanly (watchBonds skips seedUnbonding in --once mode).
      if (
        record.type === 'summary' &&
        next.coversDeployment === true &&
        effFrom !== null &&
        effTo !== null &&
        effFrom <= originNum
      ) {
        next.unbondingSeeded = true;
      }

      const headNum = BigInt(blockNumber);
      const progressNum = effTo !== null && effTo < headNum ? effTo : headNum;
      next.resumeFromBlock = computeSafeResume(progressNum, originNum, maxReorgDepth, next.omittedBlocks);
      return next;
    }

    case 'error': {
      const codePrefix = record.code ? `${sanitizeLine(String(record.code), 40)}: ` : '';
      const rawMsg = sanitizeLine(String(record.message || 'unknown error'), 200);
      next.lastError = sanitizeLine(`${codePrefix}${rawMsg}`, 240);
      if (record.resumeFromBlock !== undefined && record.resumeFromBlock !== null) {
        const rf = BigInt(record.resumeFromBlock);
        next.resumeFromBlock = (rf < originNum ? originNum : rf).toString();
      }
      return next;
    }

    case 'shutdown': {
      if (record.resumeFromBlock !== undefined && record.resumeFromBlock !== null) {
        const rf = BigInt(record.resumeFromBlock);
        let target = rf < originNum ? originNum : rf;
        if (next.omittedBlocks.length > 0) {
          const earliest = BigInt(next.omittedBlocks[0]);
          if (earliest >= originNum && earliest < target) target = earliest;
        }
        next.resumeFromBlock = target.toString();
      }
      return next;
    }

    default:
      return next;
  }
}

/* ------------------------------------------------------------------ multi-RPC canonical reads & reorg reconciliation */

/**
 * Read a canonical block header at `blockNumber` from ALL endpoints via Sources.same.
 * Returns `null` when ALL endpoints report the block does not exist (e.g. tip regression during a reorg).
 * Throws DisagreementError if endpoints disagree on block existence, number, or hash.
 */
export async function readCanonicalBlock(src, blockNumber) {
  const num = typeof blockNumber === 'bigint' ? blockNumber : BigInt(blockNumber);
  const tag = '0x' + num.toString(16);
  return src.same(
    `canonical block ${num}`,
    async (c) => {
      try {
        const b = await c.blockAt(tag);
        if (b.number !== num) {
          throw new RpcError('shape', `RPC returned block ${b.number} instead of requested block ${num}`);
        }
        if (b.hash === null) {
          throw new RpcError('shape', `RPC omitted block hash at block ${num}`);
        }
        return b;
      } catch (e) {
        if (e instanceof RpcError && e.kind === 'shape' && /does not have the requested block/i.test(e.message)) {
          return null;
        }
        throw e;
      }
    },
    (b) => (b === null ? 'null' : `${b.number}:${b.hash}`),
  );
}

/**
 * Query canonical chainId and pinned head block across ALL endpoints via Sources.same,
 * failing closed with DisagreementError on chainId mismatch, head skew > MAX_BLOCK_SKEW, or block hash disagreement.
 */
export async function readCanonicalHead(clients, { maxBlockSkew = MAX_BLOCK_SKEW } = {}) {
  const src = new Sources(clients);
  const chainId = await src.same('the chain id', (c) => c.chainId());
  const heads = await Promise.all(src.clients.map((c) => c.latestBlock()));
  const minHead = heads.reduce((m, h) => (h.number < m ? h.number : m), heads[0].number);
  const maxHead = heads.reduce((m, h) => (h.number > m ? h.number : m), heads[0].number);
  if (maxHead - minHead > maxBlockSkew) {
    throw new DisagreementError(
      'head_skew',
      `RPC head skew ${maxHead - minHead} blocks exceeds limit ${maxBlockSkew}`,
      { heads: heads.map((h) => h.number), skew: maxHead - minHead, limit: maxBlockSkew },
    );
  }
  const head = await readCanonicalBlock(src, minHead);
  if (!head) throw new RpcError('shape', `RPC could not serve pinned head block ${minHead}`);
  return { src, chainId, head };
}

/**
 * Reconcile a persisted checkpoint against the canonical chain across ALL RPC endpoints.
 * Any disagreement between endpoints throws DisagreementError immediately (fail closed).
 *
 * Walks saved blockHashes newest-first:
 *  - If newest lastProcessed.hash matches canonical chain -> { status: 'ok', reorged: false, resumeFromBlock }
 *  - If an older hash matches canonical chain -> { status: 'reorg', reorged: true, forkPoint, resumeFromBlock: max(originFromBlock, forkPoint + 1n), trimmedHashes }
 *  - If no saved hash matches canonical chain -> { status: 'deep_reorg', reorged: true, forkPoint: null, resumeFromBlock: BigInt(originFromBlock), trimmedHashes: [] }
 */
export async function reconcileCheckpoint(state, clients, { maxReorgDepth = DEFAULTS.maxReorgDepth } = {}) {
  const validated = validateCheckpoint(state);
  const { src, chainId, head } = await readCanonicalHead(clients);
  if (chainId !== BigInt(validated.chainId)) {
    throw new CheckpointError(
      `checkpoint chainId ${validated.chainId} does not match RPC chainId ${chainId}`,
      'MISMATCH',
    );
  }

  const originNum = BigInt(validated.originFromBlock);
  const depth = typeof maxReorgDepth === 'bigint' ? maxReorgDepth : BigInt(maxReorgDepth);

  // Fresh checkpoint with no processed blocks yet: no reorg possible.
  if (validated.lastProcessed === null && validated.blockHashes.length === 0) {
    return {
      status: 'ok',
      reorged: false,
      forkPoint: null,
      resumeFromBlock: BigInt(validated.resumeFromBlock),
      trimmedHashes: [],
      head,
    };
  }

  // Build deduplicated newest-first list of saved (number, hash) anchors.
  const byNum = new Map();
  for (const entry of validated.blockHashes) {
    byNum.set(BigInt(entry.number), entry.hash.toLowerCase());
  }
  if (validated.lastProcessed !== null && validated.lastProcessed.hash !== null) {
    byNum.set(BigInt(validated.lastProcessed.number), validated.lastProcessed.hash.toLowerCase());
  }
  const newestFirst = [...byNum.entries()]
    .sort((a, b) => (a[0] > b[0] ? -1 : a[0] < b[0] ? 1 : 0))
    .map(([number, hash]) => ({ number, hash }));

  // No saved hashes at all despite lastProcessed !== null -> fail closed as deep_reorg.
  if (newestFirst.length === 0) {
    return {
      status: 'deep_reorg',
      reorged: true,
      forkPoint: null,
      resumeFromBlock: originNum,
      trimmedHashes: [],
      previousBlock: BigInt(validated.lastProcessed.number),
      previousHash: null,
      observedBlock: head.number,
      observedHash: head.hash,
      head,
    };
  }

  const anchorNum =
    validated.lastProcessed !== null ? BigInt(validated.lastProcessed.number) : newestFirst[0].number;
  const anchorHash =
    validated.lastProcessed !== null
      ? (validated.lastProcessed.hash !== null ? validated.lastProcessed.hash.toLowerCase() : null)
      : newestFirst[0].hash;

  // Check newest anchor first.
  const anchorBlock = await readCanonicalBlock(src, anchorNum);
  if (anchorHash !== null && anchorBlock !== null && anchorBlock.hash.toLowerCase() === anchorHash) {
    const safeWindow = depth === 0n ? anchorNum + 1n : (anchorNum > depth ? anchorNum - depth : 0n);
    const savedResume = BigInt(validated.resumeFromBlock);
    let resumeFromBlock = savedResume < safeWindow ? savedResume : safeWindow;
    if (resumeFromBlock < originNum) resumeFromBlock = originNum;
    if (validated.omittedBlocks.length > 0) {
      const earliest = BigInt(validated.omittedBlocks[0]);
      if (earliest >= originNum && earliest < resumeFromBlock) resumeFromBlock = earliest;
    }
    return {
      status: 'ok',
      reorged: false,
      forkPoint: { number: anchorBlock.number, hash: anchorBlock.hash, timestamp: anchorBlock.timestamp },
      resumeFromBlock,
      trimmedHashes: validated.blockHashes.map((h) => ({ ...h })),
      head,
    };
  }

  // Anchor diverged (either hash changed or chain tip regressed below anchorNum): walk older saved hashes newest-first.
  const observedBlock = anchorBlock ? anchorBlock.number : head.number;
  const observedHash = anchorBlock ? anchorBlock.hash : head.hash;

  for (const candidate of newestFirst) {
    if (candidate.number >= anchorNum) continue;
    const live = await readCanonicalBlock(src, candidate.number);
    if (live !== null && live.hash.toLowerCase() === candidate.hash) {
      const forkNum = live.number;
      const resumeFromBlock = forkNum + 1n > originNum ? forkNum + 1n : originNum;
      const trimmedHashes = validated.blockHashes
        .filter((h) => BigInt(h.number) <= forkNum)
        .map((h) => ({ ...h }));
      return {
        status: 'reorg',
        reorged: true,
        forkPoint: { number: forkNum, hash: live.hash, timestamp: live.timestamp },
        resumeFromBlock,
        trimmedHashes,
        previousBlock: anchorNum,
        previousHash: anchorHash,
        observedBlock,
        observedHash,
        head,
      };
    }
  }

  // No saved block hash matched the canonical chain -> deep reorg beyond tracked history.
  return {
    status: 'deep_reorg',
    reorged: true,
    forkPoint: null,
    resumeFromBlock: originNum,
    trimmedHashes: [],
    previousBlock: anchorNum,
    previousHash: anchorHash,
    observedBlock,
    observedHash,
    head,
  };
}

/**
 * Pure helper applying a `reconcileCheckpoint` result onto a checkpoint state before restarting watchBonds.
 */
export function applyReconciliation(state, rec, { nowMs = Date.now() } = {}) {
  const nowIso = toIsoNow(nowMs);
  if (!rec.reorged) {
    return {
      ...state,
      lastProcessed: state.lastProcessed ? { ...state.lastProcessed } : null,
      blockHashes: state.blockHashes.map((h) => ({ ...h })),
      omittedBlocks: [...state.omittedBlocks],
      resumeFromBlock: rec.resumeFromBlock.toString(),
      updatedAt: nowIso,
    };
  }
  if (rec.status === 'reorg') {
    const resumeNum = BigInt(rec.resumeFromBlock);
    return {
      ...state,
      lastProcessed: rec.forkPoint
        ? {
            number: rec.forkPoint.number.toString(),
            hash: rec.forkPoint.hash.toLowerCase(),
            timestamp: rec.forkPoint.timestamp.toString(),
          }
        : null,
      resumeFromBlock: resumeNum.toString(),
      blockHashes: rec.trimmedHashes.map((h) => ({ ...h })),
      omittedBlocks: state.omittedBlocks.filter((b) => BigInt(b) < resumeNum),
      reorgsSeen: state.reorgsSeen + 1,
      updatedAt: nowIso,
    };
  }
  // deep_reorg
  return {
    ...state,
    lastProcessed: null,
    resumeFromBlock: state.originFromBlock,
    blockHashes: [],
    unbondingSeeded: false,
    omittedBlocks: [],
    reorgOverflow: true,
    reorgsSeen: state.reorgsSeen + 1,
    lastHeartbeatBlock: null,
    updatedAt: nowIso,
  };
}

/**
 * Populate missing block hashes in `[max(originFromBlock, lastProcessed.number - maxReorgDepth) .. lastProcessed.number]`
 * via Sources.same across ALL endpoints so a subsequent offline reorg within the reorg window can locate the exact forkPoint.
 * DisagreementError fails closed; transient RPC failures are best-effort skipped.
 */
export async function fillCheckpointHashes(
  state,
  clients,
  { maxReorgDepth = DEFAULTS.maxReorgDepth, maxHashHistory = DEFAULT_MAX_HASH_HISTORY, nowMs = Date.now() } = {},
) {
  if (!state.lastProcessed) return state;
  const src = new Sources(clients);
  const headNum = BigInt(state.lastProcessed.number);
  const originNum = BigInt(state.originFromBlock);
  const depth = typeof maxReorgDepth === 'bigint' ? maxReorgDepth : BigInt(maxReorgDepth);
  let low = headNum > depth ? headNum - depth : 0n;
  if (low < originNum) low = originNum;

  const existing = new Set(state.blockHashes.map((h) => h.number));
  let hashes = state.blockHashes.map((h) => ({ ...h }));
  let changed = false;

  for (let n = low; n <= headNum; n++) {
    const key = n.toString();
    if (existing.has(key)) continue;
    try {
      const b = await readCanonicalBlock(src, n);
      if (b && b.hash) {
        hashes = upsertBlockHash(hashes, key, b.hash, maxHashHistory);
        existing.add(key);
        changed = true;
      }
    } catch (e) {
      if (e instanceof DisagreementError) throw e;
      // Best-effort on transient read failures (e.g. pruned node).
    }
  }

  if (!changed) return state;
  return {
    ...state,
    lastProcessed: { ...state.lastProcessed },
    blockHashes: hashes,
    omittedBlocks: [...state.omittedBlocks],
    updatedAt: toIsoNow(nowMs),
  };
}

/* ------------------------------------------------------------------ pure health evaluator */

/**
 * Pure fail-closed health evaluator for a watcher checkpoint.
 * `healthy` is `true` ONLY when EVERY condition holds:
 *  1. Valid checkpoint matching expected chainId and registry.
 *  2. coversDeployment === true (unless allowPartialHistory === true; default false).
 *  3. unbondingSeeded === true (unless requireUnbondingSeeded === false; default true),
 *     omittedBlocks.length === 0, reorgOverflow === false, lastError === null.
 *  4. lastProcessed !== null AND lastHeartbeatAt !== null.
 *  5. Freshness: wall-clock age <= maxAgeSeconds * 1000 (default 300s) and not implausibly in the future,
 *     AND (when liveHead is provided) head lag <= maxLagBlocks (default 64n) and head >= lastProcessed,
 *     AND (when liveHashAtLastProcessed is provided) canonical hash matches lastProcessed.hash.
 */
export function evaluateHealth(state, opts = {}) {
  const {
    expectedChainId = opts.chainId ?? null,
    expectedRegistry = opts.registry ?? null,
    allowPartialHistory = false,
    requireUnbondingSeeded = true,
    nowMs = Date.now(),
    maxAgeSeconds = DEFAULT_MAX_AGE_SECONDS,
    maxLagBlocks = DEFAULT_MAX_LAG_BLOCKS,
    liveHead = opts.head ?? null,
    liveHashAtLastProcessed = undefined,
  } = opts;

  const maxAgeSecNum = Number(maxAgeSeconds);
  const maxLagBig = typeof maxLagBlocks === 'bigint' ? maxLagBlocks : BigInt(maxLagBlocks);

  let validated;
  try {
    validated = validateCheckpoint(state);
  } catch (e) {
    const msg = e instanceof CheckpointError ? e.message : 'checkpoint is invalid';
    return {
      ok: false,
      healthy: false,
      reasons: [`INVALID_CHECKPOINT: ${msg}`],
      coverage: {
        originFromBlock: null,
        coversDeployment: null,
        unbondingSeeded: false,
        omittedBlocks: [],
        reorgOverflow: false,
        reorgsSeen: 0,
      },
      freshness: {
        lastHeartbeatAt: null,
        lastHeartbeatBlock: null,
        ageMs: null,
        ageSeconds: null,
        maxAgeSeconds: maxAgeSecNum,
        headBlock: liveHead ? BigInt(liveHead.number).toString() : null,
        lagBlocks: null,
        maxLagBlocks: maxLagBig.toString(),
        canonicalHashMatch: null,
      },
      lastProcessed: null,
      resumeFromBlock: null,
    };
  }

  const reasons = [];

  // 1. Expected chainId and registry.
  if (expectedChainId !== null && expectedChainId !== undefined) {
    try {
      const wantChain = toDecString(expectedChainId, 'expectedChainId');
      if (validated.chainId !== wantChain) {
        reasons.push(`CHAIN_MISMATCH: checkpoint chainId ${validated.chainId} does not match expected ${wantChain}`);
      }
    } catch (_) {
      reasons.push('CHAIN_MISMATCH: invalid expected chainId');
    }
  }
  if (expectedRegistry !== null && expectedRegistry !== undefined) {
    const pa = parseAddress(expectedRegistry);
    if (!pa.ok) {
      reasons.push('REGISTRY_MISMATCH: invalid expected registry address');
    } else if (validated.registry.toLowerCase() !== pa.address) {
      reasons.push(`REGISTRY_MISMATCH: checkpoint registry ${validated.registry} does not match expected ${pa.checksum}`);
    }
  }

  // 2. Deployment coverage.
  if (!allowPartialHistory && validated.coversDeployment !== true) {
    if (validated.coversDeployment === false) {
      reasons.push(
        `DEPLOYMENT_NOT_COVERED: originFromBlock ${validated.originFromBlock} starts after registry deployment`,
      );
    } else {
      reasons.push(
        `DEPLOYMENT_COVERAGE_UNKNOWN: could not confirm originFromBlock ${validated.originFromBlock} covers registry deployment`,
      );
    }
  }

  // 3. Seeding, omitted blocks, reorg overflow, lastError.
  if (requireUnbondingSeeded && validated.unbondingSeeded !== true) {
    reasons.push('UNBONDING_NOT_SEEDED: pre-existing unbonding bonds are not confirmed seeded');
  }
  if (validated.omittedBlocks.length > 0) {
    const sample = validated.omittedBlocks.slice(0, 5).join(', ');
    const more = validated.omittedBlocks.length > 5 ? ` (+${validated.omittedBlocks.length - 5} more)` : '';
    reasons.push(`OMITTED_BLOCKS: ${validated.omittedBlocks.length} block(s) omitted BondMetadata (${sample}${more})`);
  }
  if (validated.reorgOverflow) {
    reasons.push('REORG_OVERFLOW: deep reorg beyond history has not been resolved by a full rescan from originFromBlock');
  }
  if (validated.lastError !== null) {
    reasons.push(`LAST_ERROR: ${validated.lastError}`);
  }

  // 4. Progress & heartbeat presence.
  if (validated.lastProcessed === null) {
    reasons.push('NO_BLOCKS_PROCESSED: watcher has not completed processing any block yet');
  }
  if (validated.lastHeartbeatAt === null) {
    reasons.push('NO_HEARTBEAT: watcher has not recorded a confirmed heartbeat yet');
  }

  // 5. Freshness: wall-clock age, head lag, canonical hash check.
  let ageMs = null;
  if (validated.lastHeartbeatAt !== null) {
    const hbMs = parseHeartbeatMs(validated.lastHeartbeatAt);
    ageMs = nowMs - hbMs;
    if (ageMs < -FUTURE_HEARTBEAT_TOLERANCE_MS) {
      reasons.push(
        `HEARTBEAT_IN_FUTURE: lastHeartbeatAt is ${Math.round(-ageMs / 1000)}s ahead of local clock`,
      );
    } else if (ageMs > maxAgeSecNum * 1000) {
      reasons.push(
        `STALE_HEARTBEAT: last heartbeat was ${Math.max(0, Math.round(ageMs / 1000))}s ago (limit ${maxAgeSecNum}s)`,
      );
    }
  }

  let headBlock = null;
  let lagBlocks = null;
  if (liveHead !== null && liveHead !== undefined) {
    const headNum = BigInt(liveHead.number);
    headBlock = headNum.toString();
    if (validated.lastProcessed !== null) {
      const lastNum = BigInt(validated.lastProcessed.number);
      if (headNum < lastNum) {
        lagBlocks = '0';
        reasons.push(
          `HEAD_REGRESSED: live chain head ${headNum} is behind checkpoint block ${lastNum} (possible reorg or stale RPC)`,
        );
      } else {
        const lag = headNum - lastNum;
        lagBlocks = lag.toString();
        if (lag > maxLagBig) {
          reasons.push(
            `HEAD_LAG_EXCEEDED: checkpoint block ${lastNum} is ${lag} blocks behind head ${headNum} (limit ${maxLagBig})`,
          );
        }
      }
    }
  }

  let canonicalHashMatch = null;
  if (liveHashAtLastProcessed !== undefined && validated.lastProcessed !== null) {
    if (validated.lastProcessed.hash === null) {
      canonicalHashMatch = false;
      reasons.push('MISSING_LAST_BLOCK_HASH: checkpoint lastProcessed has no block hash to verify');
    } else if (liveHashAtLastProcessed === null) {
      canonicalHashMatch = false;
      reasons.push(
        `CANONICAL_HASH_MISMATCH: canonical chain has no block at checkpoint height ${validated.lastProcessed.number}`,
      );
    } else if (
      typeof liveHashAtLastProcessed !== 'string' ||
      liveHashAtLastProcessed.toLowerCase() !== validated.lastProcessed.hash.toLowerCase()
    ) {
      canonicalHashMatch = false;
      reasons.push(
        `CANONICAL_HASH_MISMATCH: checkpoint hash at block ${validated.lastProcessed.number} differs from canonical chain`,
      );
    } else {
      canonicalHashMatch = true;
    }
  }

  const healthy = reasons.length === 0;
  return {
    ok: healthy,
    healthy,
    reasons,
    coverage: {
      originFromBlock: validated.originFromBlock,
      coversDeployment: validated.coversDeployment,
      unbondingSeeded: validated.unbondingSeeded,
      omittedBlocks: [...validated.omittedBlocks],
      reorgOverflow: validated.reorgOverflow,
      reorgsSeen: validated.reorgsSeen,
    },
    freshness: {
      lastHeartbeatAt: validated.lastHeartbeatAt,
      lastHeartbeatBlock: validated.lastHeartbeatBlock,
      ageMs,
      ageSeconds: ageMs !== null ? Math.max(0, Math.round(ageMs / 1000)) : null,
      maxAgeSeconds: maxAgeSecNum,
      headBlock,
      lagBlocks,
      maxLagBlocks: maxLagBig.toString(),
      canonicalHashMatch,
    },
    lastProcessed: validated.lastProcessed ? { ...validated.lastProcessed } : null,
    resumeFromBlock: validated.resumeFromBlock,
  };
}
