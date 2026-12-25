#!/usr/bin/env node
// watch-bonds.mjs - zero-dependency, read-only open-source Hunter Watcher CLI for PopperRegistry (SPEC §7.3).
//
// Streams or scans all 7 key PopperRegistry lifecycle events from 1 or 2 independent JSON-RPC endpoints,
// verifies startup constants and multi-RPC agreement, enriches active bond events with live A10 hunter
// net payout, A11 dinner-bell UNBONDING_SOON alerts, verifier codehash integrity checks, and Phase-1
// verifier classification, and outputs either sanitized human-readable lines or compact NDJSON (--json).
//
// Follow mode also watches bonds that are already UNBONDING at startup (read from bondCount/getBond) and prints only their
// number; each one is named when its UNBONDING_SOON alert fires. Events are emitted chunk by chunk.
// A single block whose logs keep failing to load (too large, timeout, server error) but load without BondMetadata is
// reported as BLOCK_DATA_OMITTED: only BondMetadata is left out for that block, every other lifecycle event is shown.
//
// Two endpoints: nothing is printed or acted on until both gave the same answer. Near the head two honest endpoints can
// differ for a moment (a backend one block behind, a reorg one of them has not seen, a node answering eth_call at block N
// from the state of N+1), so follow mode reports the difference (ENDPOINTS_DIFFER) and asks BOTH again: at most 5 times and
// 60 seconds, an allowance that only a poll good enough for a heartbeat restores. A difference that outlasts it exits 1 with
// DISAGREEMENT. A different chain id, registry code or protocol constant, two headers for one block hash, and a chain split
// below the reorg window (16 blocks) exit at once; so does any difference with --once.
// One difference never ends the watch: the live value that the vault of a bond reports. The creator of the bond chose that contract,
// and it can answer two honest nodes differently, so anyone could stop every watcher with it. Neither value is then shown, and the
// record carries LIVE_VALUE_DISPUTED.
//
// "No logs" is no proof that an endpoint had the block, so follow mode reads the logs of the newest 16 blocks again in every
// poll, with one endpoint too, and prints what an earlier answer left out. --once reads each block one time: end it 16
// blocks below the head (--to-block) when the newest blocks matter.
//
// A heartbeat means that everything in that poll was read within 60 seconds, and confirmed by both endpoints when there are
// two, except BondMetadata of a block reported as BLOCK_DATA_OMITTED. A poll that takes longer is reported as POLL_SLOW every
// 60 seconds, goes on, and gets no heartbeat. So an event is printed at most 60 s + --poll-ms + 60 s after both endpoints have
// its block (the poll it just missed, the pause, its own poll), or an error, a HEAD_BEHIND alert or the exit says otherwise.
//
// Strictly read-only: eth_chainId, eth_getBlockByNumber, eth_getCode, eth_call, eth_getLogs only.
// Zero private keys, zero signing, zero external npm dependencies.
//
// Exit codes: 0 = clean pass / clean shutdown, 1 = runtime / RPC / disagreement error, 2 = CLI usage error.
// Licence: MIT.

import { isMain } from './lib/is-main.mjs';
import { ignoreClosedOutput, stopOnClosedOutput } from './lib/closed-output.mjs';
import { RpcClient, RpcError, validateRpcUrl, parseQuantity } from '../client/js/rpc.js';
import { REGISTRY_ABI } from '../client/js/registry-abi.js';
import { encodeCall, decodeOutputs, decode, topic0, AbiError } from '../client/js/abi.js';
import { hashCode, describeFailure } from '../client/js/registry.js';
import {
  BPS,
  STATE,
  stateName,
  computeHunterPayout,
  DEFAULT_UNBOND_WARN_SECONDS,
  unbondWarnThreshold,
  unbondingProximity,
} from '../client/js/metrics.js';
import { PHASE1_BY_CODEHASH } from '../client/js/phase1.js';
import { parseAddress, toChecksumAddress, shortAddress } from '../client/js/address.js';
import { isHex, isHexN } from '../client/js/bytes.js';
import { sanitizeLine, formatDuration, shortHex } from '../client/js/format.js';
import { MAX_BLOCK_SKEW, hostKey } from '../client/js/sources.js';

const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

/* ------------------------------------------------------------------ constants & ABIs */

export const DEFAULTS = Object.freeze({
  fromBlock: 'latest',
  pollMs: 12_000,
  minPollMs: 250,
  maxPollMs: 86_400_000,
  maxRange: 2_000,
  minMaxRange: 1,
  maxMaxRange: 100_000,
  forcedInclusionSeconds: null, // omitted => unbondWarnThreshold(null) === 86400n (24h, matching client/js/metrics.js)
  unbondWarnWindowSeconds: DEFAULT_UNBOND_WARN_SECONDS,
  maxReorgDepth: 16n, // blocks below the head that may still be replaced, or be missing on one backend: read again
  maxBlockSkew: MAX_BLOCK_SKEW, // 12n
  maxLogsPerChunk: 50_000,
  maxUriLength: 256,
  maxSeenEvents: 4_096,
  maxTrackedUnbonding: 8_192, // above maxSeedBonds, so the seed itself never evicts anything
  unbondRefreshSlice: 50,
  // eth_getLogs only: LOG data costs 8 gas per byte and is hex-doubled on the wire, so 16 MiB covers about 60M gas of logs.
  maxLogResponseBytes: 16 * 1024 * 1024,
  maxSeedBonds: 5_000,
  seedSlice: 100,
  maxHashHistory: 512,
  retryAttempts: 5,
  retryBaseMs: 500,
  retryMaxMs: 8_000,
  escalateAfterPolls: 3, // failed polls in a row before a failing log range is narrowed down to single blocks
  abortGraceMs: 1_000, // time an in-flight eth_getLogs gets to finish after a shutdown signal
  // Two endpoints that differ (follow mode): waits before each re-read, and the limit on waits and requests together.
  rereadDelaysMs: Object.freeze([1_000, 2_000, 4_000, 8_000, 15_000]),
  maxRereadMs: 60_000,
  slowPollMs: 60_000, // a poll that takes longer is reported each time this has passed, and gets no heartbeat
});

/** Expected PopperRegistry protocol constants checked on startup (src/PopperRegistry.sol). */
export const EXPECTED_CONSTANTS = Object.freeze({
  SLASH_FEE_BPS: 300n,
  YIELD_FEE_BPS: 1000n,
  MAX_TRANCHE_BPS: 1500n,
  COMMIT_MATURITY: 600n,
  REVEAL_WINDOW: 86400n,
});

const STARTUP_CONSTANT_NAMES = Object.freeze(Object.keys(EXPECTED_CONSTANTS));

const fnOf = (name) => {
  const fn = REGISTRY_ABI.find((item) => item.type === 'function' && item.name === name);
  if (!fn) throw new Error(`REGISTRY_ABI missing function: ${name}`);
  return fn;
};

const FN_GET_BOND = fnOf('getBond');
const FN_SLASHABLE_ASSETS = fnOf('slashableAssets');
const FN_BOND_COUNT = fnOf('bondCount');
const STARTUP_CONSTANT_FNS = Object.freeze(
  STARTUP_CONSTANT_NAMES.map((name) => Object.freeze({ name, fn: fnOf(name) })),
);

/**
 * Exact Solidity event ABIs for the 7 key PopperRegistry lifecycle events (src/interfaces/IPopperRegistry.sol).
 * Topic0 hashes are derived at module load via `client/js/abi.js` `topic0()`.
 */
export const WATCHED_EVENTS = Object.freeze([
  Object.freeze({
    type: 'event',
    name: 'BondCreated',
    anonymous: false,
    inputs: Object.freeze([
      Object.freeze({ name: 'bondId', type: 'uint256', indexed: true }),
      Object.freeze({ name: 'claimant', type: 'address', indexed: true }),
      Object.freeze({ name: 'vault', type: 'address', indexed: true }),
      Object.freeze({ name: 'verifier', type: 'address', indexed: false }),
      Object.freeze({ name: 'verifierCodehash', type: 'bytes32', indexed: false }),
      Object.freeze({ name: 'specHash', type: 'bytes32', indexed: false }),
      Object.freeze({ name: 'unbondingPeriod', type: 'uint40', indexed: false }),
      Object.freeze({ name: 'trancheBps', type: 'uint16', indexed: false }),
      Object.freeze({ name: 'commitDepositWei', type: 'uint96', indexed: false }),
      Object.freeze({ name: 'asset', type: 'address', indexed: false }),
      Object.freeze({ name: 'assets', type: 'uint256', indexed: false }),
      Object.freeze({ name: 'shares', type: 'uint256', indexed: false }),
    ]),
  }),
  Object.freeze({
    type: 'event',
    name: 'BondMetadata',
    anonymous: false,
    inputs: Object.freeze([
      Object.freeze({ name: 'bondId', type: 'uint256', indexed: true }),
      Object.freeze({ name: 'claimParams', type: 'bytes', indexed: false }),
      Object.freeze({ name: 'uri', type: 'string', indexed: false }),
    ]),
  }),
  Object.freeze({
    type: 'event',
    name: 'ToppedUp',
    anonymous: false,
    inputs: Object.freeze([
      Object.freeze({ name: 'bondId', type: 'uint256', indexed: true }),
      Object.freeze({ name: 'payer', type: 'address', indexed: true }),
      Object.freeze({ name: 'assets', type: 'uint256', indexed: false }),
      Object.freeze({ name: 'shares', type: 'uint256', indexed: false }),
    ]),
  }),
  Object.freeze({
    type: 'event',
    name: 'UnbondingStarted',
    anonymous: false,
    inputs: Object.freeze([
      Object.freeze({ name: 'bondId', type: 'uint256', indexed: true }),
      Object.freeze({ name: 'readyAt', type: 'uint40', indexed: false }),
    ]),
  }),
  Object.freeze({
    type: 'event',
    name: 'ChallengeCommitted',
    anonymous: false,
    inputs: Object.freeze([
      Object.freeze({ name: 'bondId', type: 'uint256', indexed: true }),
      Object.freeze({ name: 'hunter', type: 'address', indexed: true }),
      Object.freeze({ name: 'commitHash', type: 'bytes32', indexed: false }),
      Object.freeze({ name: 'revealDeadline', type: 'uint40', indexed: false }),
    ]),
  }),
  Object.freeze({
    type: 'event',
    name: 'BondFalsified',
    anonymous: false,
    inputs: Object.freeze([
      Object.freeze({ name: 'bondId', type: 'uint256', indexed: true }),
      Object.freeze({ name: 'hunter', type: 'address', indexed: true }),
      Object.freeze({ name: 'hunterShares', type: 'uint256', indexed: false }),
      Object.freeze({ name: 'feeShares', type: 'uint256', indexed: false }),
      Object.freeze({ name: 'trancheShares', type: 'uint256', indexed: false }),
    ]),
  }),
  Object.freeze({
    type: 'event',
    name: 'BondWithdrawn',
    anonymous: false,
    inputs: Object.freeze([
      Object.freeze({ name: 'bondId', type: 'uint256', indexed: true }),
      Object.freeze({ name: 'claimantShares', type: 'uint256', indexed: false }),
    ]),
  }),
]);

/** Map from event name -> 32-byte topic0 hex string. */
export const EVENT_TOPICS = Object.freeze(
  Object.fromEntries(WATCHED_EVENTS.map((ev) => [ev.name, topic0(ev)])),
);

/** Map from lower-case topic0 hex string -> event ABI item. */
export const EVENT_BY_TOPIC0 = Object.freeze(
  Object.fromEntries(WATCHED_EVENTS.map((ev) => [topic0(ev).toLowerCase(), ev])),
);

/** All 7 watched topic0 hashes (used as `topics: [ALL_TOPIC0S]` in eth_getLogs). */
export const ALL_TOPIC0S = Object.freeze(WATCHED_EVENTS.map((ev) => topic0(ev)));

const ENRICHED_EVENT_NAMES = new Set(['BondCreated', 'ToppedUp', 'UnbondingStarted', 'ChallengeCommitted']);

const MAX_UINT64 = (1n << 64n) - 1n;
const MAX_UINT40 = (1n << 40n) - 1n;

/* ------------------------------------------------------------------ error types */

/** Facts that cannot change from one moment to the next: a difference in one of them is never worth a second look. */
const IMMUTABLE_KINDS = new Set(['chain_id', 'registry_code', 'constant']);
const HEADER_KINDS = new Set(['block_number', 'block_timestamp', 'block_hash']);

/** Structured error thrown when two independent RPC endpoints disagree on chain state or logs. */
export class DisagreementError extends Error {
  constructor(kind, message, detail = {}) {
    super(message);
    this.name = 'DisagreementError';
    this.code = 'DISAGREEMENT';
    this.kind = kind;
    this.detail = detail;
  }
}

/* ------------------------------------------------------------------ pure helpers & parsers */

/** Canonical host key of an RPC URL for same-operator / same-host detection (delegates to sources.js hostKey). */
export function normalizedHostKey(url) {
  return hostKey(url);
}

/**
 * Strip ANSI/VT100 terminal escape sequences — 7-bit OSC/DCS/SOS/PM/APC, 8-bit C1 string sequences
 * (0x90/0x98/0x9d/0x9e/0x9f .. ST/BEL), 7-bit & 8-bit CSI, and 2-byte ESC — then pass through
 * `sanitizeLine` so untrusted on-chain or RPC text can never inject terminal control codes, fake
 * newlines, bidi overrides, or invisible characters into human OR NDJSON output.
 */
// eslint-disable-next-line no-control-regex
const ANSI_ESCAPE_RE = /\x1b\][^\x07\x1b\x9c]*(?:\x07|\x1b\\|\x9c)|\x1b[PX^_][^\x1b\x9c]*(?:\x1b\\|\x9c)|[\x90\x98\x9d\x9e\x9f][^\x07\x1b\x9c]*(?:\x07|\x1b\\|\x9c)|\x1b\[[0-?]*[ -/]*[@-~]|\x9b[0-?]*[ -/]*[@-~]|\x1b[@-Z\\-_]/g;

export function sanitizeUntrustedString(raw, maxLen = DEFAULTS.maxUriLength) {
  const original = typeof raw === 'string' ? raw : '';
  const bounded = original.length > maxLen * 8 ? original.slice(0, maxLen * 8) : original;
  const stripped = bounded.replace(ANSI_ESCAPE_RE, '');
  const value = sanitizeLine(stripped, maxLen, { ascii: true });
  return { value, modified: value !== original };
}

function sanitizeErrorMessage(err, maxLen = 240) {
  const raw = err instanceof DisagreementError ? err.message : describeFailure(err);
  return sanitizeUntrustedString(raw, maxLen).value;
}

/**
 * What an error may say about an argument the parser does not know. It can be a pasted secret, so its text is never repeated: only its
 * position and, for a flag, a short lower-case name (the part before "=").
 */
function redactUnknownToken(token, position) {
  const name = /^--([a-z][a-z-]{0,19})(?:=|$)/.exec(String(token ?? ''));
  return name ? `: --${name[1]} (position ${position})` : ` at position ${position}`;
}

function parseDecimalNonNegInt(raw, label, { min = 0n, max = MAX_UINT64, allowHex = false } = {}) {
  const s = typeof raw === 'string' ? raw.trim() : String(raw ?? '').trim();
  const re = allowHex ? /^(?:0x[0-9a-fA-F]+|0|[1-9][0-9]*)$/ : /^(?:0|[1-9][0-9]*)$/;
  if (!re.test(s)) {
    throw new Error(`${label} must be a non-negative integer`);
  }
  const v = BigInt(s);
  if (v < min || v > max) {
    throw new Error(`${label} must be between ${min} and ${max}`);
  }
  return v;
}

/**
 * Parse CLI arguments strictly:
 *  - trims all flag values and rejects empty values;
 *  - rejects unknown flags, positional arguments, missing values, and duplicate flags;
 *  - an error about an unknown argument never repeats it (redactUnknownToken), so `--rpc=https://.../SECRET` never leaks.
 */
export function parseArgs(argv) {
  const valueFlags = new Set([
    'rpc',
    'rpc2',
    'registry',
    'from-block',
    'to-block',
    'poll-ms',
    'max-range',
    'forced-inclusion-s',
  ]);
  const boolFlags = new Set(['once', 'json', 'quiet-heartbeats', 'help']);
  const seen = new Set();
  const out = {
    once: false,
    json: false,
    'quiet-heartbeats': false,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === '-h') {
      if (seen.has('help')) throw new Error('duplicate flag: --help');
      seen.add('help');
      out.help = true;
      continue;
    }
    if (!token.startsWith('--')) {
      throw new Error(`unknown argument${redactUnknownToken(token, i + 1)}`);
    }
    const key = token.slice(2);
    if (boolFlags.has(key)) {
      if (seen.has(key)) throw new Error(`duplicate flag: --${key}`);
      seen.add(key);
      out[key] = true;
      continue;
    }
    if (!valueFlags.has(key)) {
      throw new Error(`unknown argument${redactUnknownToken(token, i + 1)}`);
    }
    if (seen.has(key)) {
      throw new Error(`duplicate flag: --${key}`);
    }
    if (i + 1 >= argv.length) {
      throw new Error(`missing value for ${token}`);
    }
    const rawVal = argv[++i];
    const trimmed = typeof rawVal === 'string' ? rawVal.trim() : '';
    if (trimmed === '') {
      throw new Error(`empty value for ${token}`);
    }
    seen.add(key);
    out[key] = trimmed;
  }

  return out;
}

/**
 * Validate parsed CLI arguments or library options into a normalized watcher configuration.
 * Throws a descriptive Error on any invalid value.
 */
export function validateConfig(raw) {
  if (!raw || typeof raw !== 'object') throw new Error('configuration object is required');

  const rpcRaw =
    typeof raw.rpc === 'string'
      ? raw.rpc.trim()
      : Array.isArray(raw.rpcs) && typeof raw.rpcs[0] === 'string'
        ? raw.rpcs[0].trim()
        : '';
  if (!rpcRaw) throw new Error('--rpc is required');
  const rpc1 = validateRpcUrl(rpcRaw).toString();
  const rpcs = [rpc1];
  const rpcHosts = [normalizedHostKey(rpc1)];

  const rpc2Candidate =
    raw.rpc2 !== undefined && raw.rpc2 !== null
      ? raw.rpc2
      : Array.isArray(raw.rpcs) && raw.rpcs.length > 1
        ? raw.rpcs[1]
        : '';
  if (Array.isArray(raw.rpcs) && raw.rpcs.length > 2) {
    throw new Error('at most 2 RPC endpoints are supported');
  }
  const rpc2Raw = rpc2Candidate !== undefined && rpc2Candidate !== null ? String(rpc2Candidate).trim() : '';
  if (rpc2Raw !== '') {
    const rpc2 = validateRpcUrl(rpc2Raw).toString();
    const host2 = normalizedHostKey(rpc2);
    if (rpc2 === rpc1 || host2 === rpcHosts[0]) {
      // the host is not named: some providers put the key into it
      throw new Error('--rpc2 shares the same host as --rpc: two URLs on the same host are one source, not two independent endpoints');
    }
    rpcs.push(rpc2);
    rpcHosts.push(host2);
  }

  const regRaw = typeof raw.registry === 'string' ? raw.registry.trim() : '';
  if (!regRaw) throw new Error('--registry is required');
  const pa = parseAddress(regRaw);
  if (!pa.ok) throw new Error(`--registry: ${pa.error}`);

  const once = Boolean(raw.once);
  const json = Boolean(raw.json);
  const quietHeartbeats = Boolean(raw['quiet-heartbeats'] ?? raw.quietHeartbeats);

  const fromBlockInput = raw['from-block'] ?? raw.fromBlock ?? DEFAULTS.fromBlock;
  let fromBlock;
  if (typeof fromBlockInput === 'bigint') {
    if (fromBlockInput < 0n || fromBlockInput > MAX_UINT64) {
      throw new Error(`--from-block must be between 0 and ${MAX_UINT64}`);
    }
    fromBlock = fromBlockInput;
  } else {
    const fb = String(fromBlockInput).trim();
    if (fb.toLowerCase() === 'latest') {
      fromBlock = 'latest';
    } else {
      fromBlock = parseDecimalNonNegInt(fb, '--from-block', { min: 0n, max: MAX_UINT64, allowHex: true });
    }
  }

  const toBlockInput = raw['to-block'] ?? raw.toBlock;
  let toBlock = null;
  if (toBlockInput !== undefined && toBlockInput !== null && String(toBlockInput).trim() !== '') {
    if (typeof toBlockInput === 'bigint') {
      if (toBlockInput < 0n || toBlockInput > MAX_UINT64) {
        throw new Error(`--to-block must be between 0 and ${MAX_UINT64}`);
      }
      toBlock = toBlockInput;
    } else {
      toBlock = parseDecimalNonNegInt(String(toBlockInput), '--to-block', {
        min: 0n,
        max: MAX_UINT64,
        allowHex: true,
      });
    }
    if (!once) {
      throw new Error('--to-block can only be used with --once');
    }
    if (fromBlock === 'latest') {
      throw new Error('--to-block requires an explicit numeric --from-block');
    }
    if (toBlock < fromBlock) {
      throw new Error(`--to-block (${toBlock}) must be >= --from-block (${fromBlock})`);
    }
  }

  const pollMsInput = raw['poll-ms'] ?? raw.pollMs;
  const pollMs =
    pollMsInput !== undefined && pollMsInput !== null
      ? Number(
          parseDecimalNonNegInt(String(pollMsInput), '--poll-ms', {
            min: BigInt(DEFAULTS.minPollMs),
            max: BigInt(DEFAULTS.maxPollMs),
          }),
        )
      : DEFAULTS.pollMs;

  const maxRangeInput = raw['max-range'] ?? raw.maxRange;
  const maxRange =
    maxRangeInput !== undefined && maxRangeInput !== null
      ? Number(
          parseDecimalNonNegInt(String(maxRangeInput), '--max-range', {
            min: BigInt(DEFAULTS.minMaxRange),
            max: BigInt(DEFAULTS.maxMaxRange),
          }),
        )
      : DEFAULTS.maxRange;

  const fiInput = raw['forced-inclusion-s'] ?? raw.forcedInclusionSeconds;
  const forcedInclusionSeconds =
    fiInput !== undefined && fiInput !== null
      ? typeof fiInput === 'bigint'
        ? (() => {
            if (fiInput < 0n || fiInput > MAX_UINT40) {
              throw new Error(`--forced-inclusion-s must be between 0 and ${MAX_UINT40}`);
            }
            return fiInput;
          })()
        : parseDecimalNonNegInt(String(fiInput), '--forced-inclusion-s', { min: 0n, max: MAX_UINT40 })
      : null;
  const unbondWarnWindowSeconds = unbondWarnThreshold(forcedInclusionSeconds);

  return {
    rpcs,
    rpcHosts,
    registry: pa.address,
    registryChecksum: pa.checksum,
    fromBlock,
    toBlock,
    once,
    pollMs,
    maxRange,
    forcedInclusionSeconds,
    unbondWarnWindowSeconds,
    json,
    quietHeartbeats,
  };
}

/* ------------------------------------------------------------------ range chunking */

/**
 * Split an inclusive `[fromBlock, toBlock]` range into disjoint inclusive chunks each spanning at most `maxRange`
 * blocks (`end - start + 1 <= maxRange`). Returns `[]` when `toBlock < fromBlock`.
 * @param {bigint|number} fromBlock
 * @param {bigint|number} toBlock
 * @param {bigint|number} maxRange
 * @returns {Array<{fromBlock: bigint, toBlock: bigint}>}
 */
export function splitBlockRanges(fromBlock, toBlock, maxRange = DEFAULTS.maxRange) {
  const start = typeof fromBlock === 'bigint' ? fromBlock : BigInt(fromBlock);
  const end = typeof toBlock === 'bigint' ? toBlock : BigInt(toBlock);
  const step = typeof maxRange === 'bigint' ? maxRange : BigInt(maxRange);
  if (start < 0n) throw new RangeError('fromBlock must be >= 0');
  if (end < 0n) throw new RangeError('toBlock must be >= 0');
  if (step < 1n) throw new RangeError('maxRange must be >= 1');
  if (end < start) return [];

  const chunks = [];
  let cur = start;
  while (cur <= end) {
    const hi = cur + step - 1n < end ? cur + step - 1n : end;
    chunks.push({ fromBlock: cur, toBlock: hi });
    cur = hi + 1n;
  }
  return chunks;
}

/* ------------------------------------------------------------------ verifier & alert pure logic */

/**
 * Identify a known Phase-1 verifier from its runtime codehash using the hardcoded table in `client/js/phase1.js`.
 * @param {string|null|undefined} codehash
 */
export function identifyVerifier(codehash) {
  if (typeof codehash !== 'string' || !isHexN(codehash, 32)) {
    return {
      isPhase1: false,
      name: null,
      shortName: null,
      claimKind: null,
      claimClass: null,
      needsPublicData: false,
      insiderProvable: false,
      flipContestable: false,
    };
  }
  const key = codehash.toLowerCase();
  if (!hasOwn(PHASE1_BY_CODEHASH, key)) {
    return {
      isPhase1: false,
      name: null,
      shortName: null,
      claimKind: null,
      claimClass: null,
      needsPublicData: false,
      insiderProvable: false,
      flipContestable: false,
    };
  }
  const entry = PHASE1_BY_CODEHASH[key];
  return {
    isPhase1: true,
    name: entry.name,
    shortName: entry.name.replace(/Falsifier$/, ''),
    claimKind: entry.claimKind,
    claimClass: entry.claimClass,
    needsPublicData: entry.needsPublicData,
    insiderProvable: entry.insiderProvable,
    flipContestable: entry.flipContestable,
  };
}

/**
 * Evaluate A11 dinner-bell `UNBONDING_SOON` proximity for an UNBONDING bond using `client/js/metrics.js`
 * (`unbondWarnThreshold` + `unbondingProximity`) for exact client parity:
 *  - `forcedInclusionSeconds == null` -> 86400s (24h) default window;
 *  - `forcedInclusionSeconds > 0` -> `forcedInclusionSeconds + 3600s` safety margin;
 *  - `soon = !settleReady && remainingSeconds <= thresholdSeconds` (so `now === unbondReadyAt` and active
 *    `holdUntil >= now` still raise `UNBONDING_SOON` because `PopperRegistry.settle()` requires strict `>`).
 * @param {{state: bigint, unbondReadyAt: bigint, holdUntil?: bigint, blockTimestamp: bigint, forcedInclusionSeconds?: bigint|null}} p
 * @returns {{soon: boolean, remainingSeconds: bigint, settleReady: boolean, thresholdSeconds: bigint}}
 */
export function checkUnbondingSoon({
  state,
  unbondReadyAt,
  holdUntil = 0n,
  blockTimestamp,
  forcedInclusionSeconds = null,
}) {
  const thresholdSeconds = unbondWarnThreshold(forcedInclusionSeconds);
  const prox = unbondingProximity({ state, unbondReadyAt, holdUntil }, blockTimestamp, thresholdSeconds);
  const settleReady = state === STATE.UNBONDING && blockTimestamp > unbondReadyAt && blockTimestamp > holdUntil;
  return {
    soon: prox.soon,
    remainingSeconds: prox.remainingSeconds,
    settleReady,
    thresholdSeconds: prox.thresholdSeconds,
  };
}

/**
 * Compute live bond enrichment (A10 net hunter payout, A11 UNBONDING_SOON alert, verifier codehash integrity,
 * and Phase-1 verifier classification) from decoded on-chain state at a pinned block.
 * Guards hostile `trancheBps` / `slashFeeBps` (sum > 10000 or out of bounds) by setting payout fields to null
 * and emitting `INVALID_PAYOUT_BPS` instead of throwing.
 */
export function computeBondEnrichment({
  bond,
  slashable,
  verifierCode,
  slashFeeBps = EXPECTED_CONSTANTS.SLASH_FEE_BPS,
  blockTimestamp,
  forcedInclusionSeconds = null,
}) {
  const alerts = [];

  const validBps =
    typeof slashFeeBps === 'bigint' &&
    typeof bond.trancheBps === 'bigint' &&
    slashFeeBps >= 0n &&
    bond.trancheBps >= 0n &&
    slashFeeBps + bond.trancheBps <= BPS;
  const validShares = typeof bond.shares === 'bigint' && bond.shares >= 0n;
  const slashableOk = Boolean(slashable && slashable.ok);
  if (slashable && slashable.disputed) alerts.push('LIVE_VALUE_DISPUTED'); // see fetchEnrichmentBatch
  const validLiveAssets = slashableOk && typeof slashable.assets === 'bigint' && slashable.assets >= 0n;

  let sharePayout = null;
  let assetPayout = null;
  if (validBps) {
    if (validShares) {
      sharePayout = computeHunterPayout(bond.shares, slashFeeBps, bond.trancheBps);
    }
    if (validLiveAssets) {
      assetPayout = computeHunterPayout(slashable.assets, slashFeeBps, bond.trancheBps);
    }
  } else {
    alerts.push('INVALID_PAYOUT_BPS');
  }

  const expectedCodehash = String(bond.verifierCodehash).toLowerCase();
  const currentCodehash = verifierCode ? verifierCode.hash.toLowerCase() : null;
  const verifierCodeMatch = Boolean(
    verifierCode && verifierCode.size > 0 && currentCodehash === expectedCodehash,
  );
  if (!verifierCodeMatch) {
    alerts.push('VERIFIER_CODE_CHANGED');
  }

  const verifierInfo = verifierCodeMatch ? identifyVerifier(currentCodehash) : identifyVerifier(null);

  const unbond = checkUnbondingSoon({
    state: bond.state,
    unbondReadyAt: bond.unbondReadyAt,
    holdUntil: bond.holdUntil ?? 0n,
    blockTimestamp,
    forcedInclusionSeconds,
  });
  if (unbond.soon) {
    alerts.push('UNBONDING_SOON');
  }

  const enrichment = {
    state: stateName(bond.state),
    trancheBps: bond.trancheBps,
    slashFeeBps,
    hunterBps: sharePayout ? sharePayout.hunterBps : null,
    depthMultiplierBps: sharePayout ? sharePayout.depthMultiplierBps : null,
    shares: bond.shares,
    principalAssets: bond.principalAssets,
    hunterNetShares: sharePayout ? sharePayout.hunter : null,
    feeShares: sharePayout ? sharePayout.fee : null,
    trancheShares: sharePayout ? sharePayout.tranche : null,
    slashableAssetsOk: slashableOk,
    slashableAssets: slashableOk ? slashable.assets : null,
    hunterNetAssets: assetPayout ? assetPayout.hunter : null,
    feeAssets: assetPayout ? assetPayout.fee : null,
    trancheAssets: assetPayout ? assetPayout.tranche : null,
    verifier: toChecksumAddress(bond.verifier),
    verifierCodehash: expectedCodehash,
    currentVerifierCodehash: currentCodehash,
    verifierCodeMatch,
    verifierInfo,
  };

  if (bond.state === STATE.UNBONDING || bond.unbondReadyAt > 0n) {
    enrichment.unbondReadyAt = bond.unbondReadyAt;
    enrichment.holdUntil = bond.holdUntil ?? 0n;
    enrichment.unbondRemainingSeconds = unbond.remainingSeconds;
    enrichment.unbondWarnWindowSeconds = unbond.thresholdSeconds;
    enrichment.settleReady = unbond.settleReady;
  }

  return { enrichment, alerts };
}

/* ------------------------------------------------------------------ reorg detection */

/**
 * Pure reorg check comparing the previously processed `(blockNumber, blockHash)` against the newly observed chain head
 * and the current canonical block at `lastProcessed.number`.
 * Checks tip height regression even when `lastProcessed.hash` is null.
 *
 * `knownHashAtHead` is the hash remembered for `currentBlock.number`: a lower head with that same hash is a lagging node
 * (`headBehind`), not a reorg.
 *
 * Returns `{ reorg: false }` when the chain extended cleanly, or `{ reorg: true, reason, previousBlock, previousHash,
 * observedBlock, observedHash, rewindToBlock, depth }` when the tip regressed or the block hash changed.
 */
export function checkReorg({
  lastProcessed,
  currentBlock,
  fetchedLastBlock = null,
  maxReorgDepth = DEFAULTS.maxReorgDepth,
  knownHashAtHead = null,
}) {
  if (!lastProcessed) {
    return { reorg: false };
  }
  const bound = typeof maxReorgDepth === 'bigint' ? maxReorgDepth : BigInt(maxReorgDepth);
  const clampRewind = (anchor) => {
    if (anchor <= bound) return 0n;
    return anchor - bound;
  };

  // Case 1: Chain tip regressed below last processed height (detectable even without block hashes).
  if (currentBlock.number < lastProcessed.number) {
    if (knownHashAtHead && currentBlock.hash && currentBlock.hash.toLowerCase() === knownHashAtHead.toLowerCase()) {
      return { reorg: false, headBehind: true };
    }
    const rewindToBlock = clampRewind(currentBlock.number);
    const depth = currentBlock.number - rewindToBlock;
    return {
      reorg: true,
      reason: 'tip_height_regressed',
      previousBlock: lastProcessed.number,
      previousHash: lastProcessed.hash ?? null,
      observedBlock: currentBlock.number,
      observedHash: currentBlock.hash ?? null,
      rewindToBlock,
      depth,
    };
  }

  if (!lastProcessed.hash) {
    return { reorg: false };
  }

  // Case 2: Same height, different block hash.
  if (currentBlock.number === lastProcessed.number) {
    if (currentBlock.hash && currentBlock.hash.toLowerCase() !== lastProcessed.hash.toLowerCase()) {
      const rewindToBlock = clampRewind(currentBlock.number);
      const depth = currentBlock.number - rewindToBlock;
      return {
        reorg: true,
        reason: 'head_hash_changed',
        previousBlock: lastProcessed.number,
        previousHash: lastProcessed.hash,
        observedBlock: currentBlock.number,
        observedHash: currentBlock.hash,
        rewindToBlock,
        depth,
      };
    }
    return { reorg: false };
  }

  // Case 3: Chain advanced; verify the previously processed block still has the same canonical hash.
  if (
    fetchedLastBlock &&
    fetchedLastBlock.hash &&
    fetchedLastBlock.hash.toLowerCase() !== lastProcessed.hash.toLowerCase()
  ) {
    const rewindToBlock = clampRewind(lastProcessed.number);
    const depth = lastProcessed.number - rewindToBlock;
    return {
      reorg: true,
      reason: 'ancestor_hash_changed',
      previousBlock: lastProcessed.number,
      previousHash: lastProcessed.hash,
      observedBlock: fetchedLastBlock.number,
      observedHash: fetchedLastBlock.hash,
      rewindToBlock,
      depth,
    };
  }

  return { reorg: false };
}

/* ------------------------------------------------------------------ event log validation & decoding */

function validateRawLog(log, expectedRegistryLower, range = null) {
  if (!log || typeof log !== 'object' || Array.isArray(log)) {
    throw new RpcError('shape', 'malformed log entry from eth_getLogs');
  }
  if (typeof log.address !== 'string' || !isHexN(log.address, 20)) {
    throw new RpcError('shape', 'log entry has invalid address');
  }
  if (expectedRegistryLower && log.address.toLowerCase() !== expectedRegistryLower) {
    throw new RpcError('shape', `log address ${log.address} does not match registry ${expectedRegistryLower}`);
  }
  if (!Array.isArray(log.topics) || log.topics.length === 0 || log.topics.length > 4) {
    throw new RpcError('shape', 'log entry has invalid topics array');
  }
  const topics = log.topics.map((t) => {
    if (!isHexN(t, 32)) throw new RpcError('shape', 'log topic is not a 32-byte hex string');
    return t.toLowerCase();
  });
  if (!isHex(log.data)) {
    throw new RpcError('shape', 'log data is not valid hex');
  }
  if (log.removed !== undefined && typeof log.removed !== 'boolean') {
    throw new RpcError('shape', 'log removed flag is not boolean');
  }
  const blockNumber = parseQuantity(log.blockNumber, 'log blockNumber');
  if (range && (blockNumber < range.fromBlock || blockNumber > range.toBlock)) {
    throw new RpcError(
      'shape',
      `log blockNumber ${blockNumber} outside requested range [${range.fromBlock}, ${range.toBlock}]`,
    );
  }
  if (!isHexN(log.blockHash, 32)) throw new RpcError('shape', 'log blockHash is not a 32-byte hex string');
  if (!isHexN(log.transactionHash, 32)) throw new RpcError('shape', 'log transactionHash is not a 32-byte hex string');
  const transactionIndex = parseQuantity(log.transactionIndex, 'log transactionIndex');
  const logIndex = parseQuantity(log.logIndex, 'log logIndex');

  return {
    address: log.address.toLowerCase(),
    topics,
    data: log.data.toLowerCase(),
    blockNumber,
    blockHash: log.blockHash.toLowerCase(),
    transactionHash: log.transactionHash.toLowerCase(),
    transactionIndex,
    logIndex,
    removed: Boolean(log.removed),
  };
}

function compareLogOrder(a, b) {
  if (a.blockNumber !== b.blockNumber) return a.blockNumber < b.blockNumber ? -1 : 1;
  if (a.transactionIndex !== b.transactionIndex) return a.transactionIndex < b.transactionIndex ? -1 : 1;
  if (a.logIndex !== b.logIndex) return a.logIndex < b.logIndex ? -1 : 1;
  return 0;
}

/**
 * Validate, filter active (`!removed`) logs, reject duplicate `(blockNumber, logIndex)` entries within a single
 * RPC response, sort deterministically by `(blockNumber, transactionIndex, logIndex)`, and return canonicalized
 * logs + fingerprint keys for exact multi-RPC comparison.
 */
export function canonicalizeLogs(rawLogs, expectedRegistryLower, range = null) {
  if (!Array.isArray(rawLogs)) {
    throw new RpcError('shape', 'eth_getLogs result is not an array');
  }
  if (rawLogs.length > DEFAULTS.maxLogsPerChunk) {
    throw new RpcError('size', `eth_getLogs returned ${rawLogs.length} logs (exceeds limit ${DEFAULTS.maxLogsPerChunk})`);
  }
  const active = [];
  const seenPositions = new Set();
  for (const raw of rawLogs) {
    const norm = validateRawLog(raw, expectedRegistryLower, range);
    if (norm.removed) continue;
    const posKey = `${norm.blockNumber}:${norm.logIndex}`;
    if (seenPositions.has(posKey)) {
      throw new RpcError('shape', `duplicate log entry at block ${norm.blockNumber} logIndex ${norm.logIndex}`);
    }
    seenPositions.add(posKey);
    active.push(norm);
  }
  active.sort(compareLogOrder);
  const keys = active.map(
    (l) =>
      `${l.blockNumber}|${l.blockHash}|${l.transactionHash}|${l.transactionIndex}|${l.logIndex}|${l.address}|${l.topics.join(',')}|${l.data}`,
  );
  return { logs: active, keys };
}

/**
 * Decode a single validated or raw Ethereum log into a structured PopperRegistry lifecycle event.
 * Returns `null` if `topics[0]` is not one of the 7 watched events or if `removed === true`.
 * Throws `AbiError` / `RpcError` on malformed topics or ABI data.
 */
export function decodeEventLog(rawLog, expectedRegistryLower = null) {
  const log =
    rawLog && typeof rawLog.blockNumber === 'bigint'
      ? rawLog
      : validateRawLog(rawLog, expectedRegistryLower);

  if (log.removed) return null;

  const t0 = log.topics[0].toLowerCase();
  if (!hasOwn(EVENT_BY_TOPIC0, t0)) return null;

  const ev = EVENT_BY_TOPIC0[t0];
  const indexedInputs = ev.inputs.filter((p) => p.indexed);
  const dataInputs = ev.inputs.filter((p) => !p.indexed);

  if (log.topics.length !== 1 + indexedInputs.length) {
    throw new AbiError(
      'LENGTH',
      `${ev.name}: expected ${1 + indexedInputs.length} topics, got ${log.topics.length}`,
    );
  }

  const args = {};
  for (let i = 0; i < indexedInputs.length; i++) {
    const inp = indexedInputs[i];
    const [val] = decode([inp], log.topics[i + 1]);
    args[inp.name] = inp.type === 'address' ? toChecksumAddress(val) : val;
  }

  const decodedData = dataInputs.length > 0 ? decode(dataInputs, log.data) : [];
  for (let i = 0; i < dataInputs.length; i++) {
    const inp = dataInputs[i];
    const val = decodedData[i];
    if (inp.type === 'address') {
      args[inp.name] = toChecksumAddress(val);
    } else if (ev.name === 'BondMetadata' && inp.name === 'uri') {
      const sanitized = sanitizeUntrustedString(val, DEFAULTS.maxUriLength);
      args.uri = sanitized.value;
      args.uriSanitized = sanitized.modified;
    } else if (ev.name === 'BondMetadata' && inp.name === 'claimParams') {
      args.claimParams = val;
      args.claimParamsBytes = (val.length - 2) / 2;
    } else {
      args[inp.name] = val;
    }
  }

  const out = {
    type: 'event',
    event: ev.name,
    bondId: args.bondId,
    blockNumber: log.blockNumber,
    blockHash: log.blockHash,
    transactionHash: log.transactionHash,
    transactionIndex: log.transactionIndex,
    logIndex: log.logIndex,
    args,
    alerts: [],
  };

  if (ev.name === 'BondCreated') {
    out.verifierInfo = identifyVerifier(args.verifierCodehash);
  }

  return out;
}

/* ------------------------------------------------------------------ multi-RPC reads */

async function probeAndPin(clients, { maxBlockSkew = DEFAULTS.maxBlockSkew, expectedChainId = null } = {}) {
  const probes = await Promise.all(
    clients.map(async (c) => ({ chainId: await c.chainId(), block: await c.latestBlock() })),
  );
  const chainId = probes[0].chainId;
  if (probes.some((p) => p.chainId !== chainId)) {
    throw new DisagreementError(
      'chain_id',
      `RPC endpoints report different chainIds: ${probes.map((p) => p.chainId.toString()).join(' vs ')}`,
      { chainIds: probes.map((p) => p.chainId) },
    );
  }
  if (expectedChainId !== null && chainId !== expectedChainId) {
    throw new DisagreementError(
      'chain_id',
      `RPC chainId changed from ${expectedChainId} to ${chainId}`,
      { expected: expectedChainId, actual: chainId },
    );
  }

  const lo = probes.reduce((m, p) => (p.block.number < m ? p.block.number : m), probes[0].block.number);
  const hi = probes.reduce((m, p) => (p.block.number > m ? p.block.number : m), probes[0].block.number);
  if (hi - lo > maxBlockSkew) {
    throw new DisagreementError(
      'head_skew',
      `RPC head skew ${hi - lo} blocks exceeds limit ${maxBlockSkew} (${probes.map((p) => p.block.number).join(' vs ')})`,
      { heads: probes.map((p) => p.block.number), skew: hi - lo, limit: maxBlockSkew },
    );
  }

  const pinnedBlock = await fetchVerifiedBlock(clients, lo);
  return { chainId, block: pinnedBlock };
}

async function fetchVerifiedBlock(clients, blockNumber) {
  const tag = '0x' + blockNumber.toString(16);
  const read = (c) => c.blockAt(tag).catch((e) => {
    e.missingBlock = e.kind === 'shape'; // no usable header: most likely a backend that has not got this block yet
    throw e;
  });
  const blocks = await Promise.all(clients.map(read));
  if (blocks.some((b) => b.number !== blockNumber)) {
    throw new DisagreementError(
      'block_number',
      `RPC returned wrong block number for requested block ${blockNumber}: ${blocks.map((b) => b.number).join(' vs ')}`,
      { requested: blockNumber, returned: blocks.map((b) => b.number) },
    );
  }
  const ts = blocks[0].timestamp;
  const hashes = blocks.map((b) => b.hash);
  if (blocks.some((b) => b.timestamp !== ts)) {
    const err = new DisagreementError(
      'block_timestamp',
      `RPC endpoints disagree on timestamp at block ${blockNumber}: ${blocks.map((b) => b.timestamp).join(' vs ')}`,
      { blockNumber, timestamps: blocks.map((b) => b.timestamp) },
    );
    err.immutable = hashes[0] !== null && hashes.every((h) => h === hashes[0]); // one hash has one timestamp
    throw err;
  }
  if (clients.length > 1) {
    if (hashes.some((h) => h === null)) {
      throw new DisagreementError(
        'block_hash',
        `RPC endpoint omitted block.hash at block ${blockNumber}; cannot verify multi-RPC agreement`,
        { blockNumber, hashes },
      );
    }
    if (hashes.some((h) => h !== hashes[0])) {
      throw new DisagreementError(
        'block_hash',
        `RPC endpoints disagree on block hash at block ${blockNumber}: ${hashes.join(' vs ')}`,
        { blockNumber, hashes },
      );
    }
  }
  return blocks[0];
}

/** After reads by block number: both endpoints must still have the pinned block, or the answers belong to another one. */
async function confirmPinned(clients, pinned) {
  if (clients.length < 2) return;
  const { hash } = await fetchVerifiedBlock(clients, pinned.number);
  if (hash === pinned.hash) return;
  const err = new RpcError('shape', `block ${pinned.number} was replaced while it was read (${pinned.hash} -> ${hash})`);
  err.recoverable = true; // both endpoints moved to another fork: start over from a new head
  throw err;
}

/**
 * True for a difference that no reorg in progress explains: an immutable fact, or a chain split that is still there
 * `depth` blocks further down.
 */
async function isLastingDifference(clients, err, depth) {
  if (err.immutable || IMMUTABLE_KINDS.has(err.kind)) return true;
  if (!HEADER_KINDS.has(err.kind)) return false;
  const at = err.detail.blockNumber ?? err.detail.requested;
  try {
    await fetchVerifiedBlock(clients, at > depth ? at - depth : 0n);
    return false;
  } catch (deeper) {
    return deeper instanceof DisagreementError;
  }
}

/**
 * Startup verification against 1 or 2 independent RPCs:
 *  - verifies chainId agreement & head skew within MAX_BLOCK_SKEW & block hash/timestamp agreement;
 *  - verifies non-empty registry runtime bytecode (and byte-for-byte agreement across RPCs);
 *  - verifies SLASH_FEE_BPS, YIELD_FEE_BPS, MAX_TRANCHE_BPS, COMMIT_MATURITY, REVEAL_WINDOW
 *    against EXPECTED_CONSTANTS and across both RPCs.
 */
export async function verifyStartup(clients, registry, opts = {}) {
  const registryLower = registry.toLowerCase();
  const { chainId, block } = await probeAndPin(clients, opts);
  const tag = block.numberHex;

  // 1. Registry code non-empty + exact multi-RPC match (check disagreement before empty-code so a lying '0x' triggers DISAGREEMENT).
  const codes = await Promise.all(clients.map((c) => c.getCode(registryLower, tag)));
  if (codes.length > 1 && codes.some((c) => c !== codes[0])) {
    throw new DisagreementError(
      'registry_code',
      `RPC endpoints return DIFFERENT bytecode for registry ${toChecksumAddress(registryLower)}`,
      { codehashes: codes.map((c) => hashCode(c).hash) },
    );
  }
  if (codes.some((c) => c === '0x')) {
    throw new Error(`no contract code at registry ${toChecksumAddress(registryLower)} on chain ${chainId} at block ${block.number}`);
  }
  const registryCodehash = hashCode(codes[0]).hash;

  // 2. Protocol constants across all endpoints.
  const calls = STARTUP_CONSTANT_FNS.map(({ fn }) => ({ to: registryLower, data: encodeCall(fn, []) }));
  const perRpcRaw = await Promise.all(clients.map((c) => c.ethCallBatch(calls, tag)));

  const constants = {};
  for (let i = 0; i < STARTUP_CONSTANT_FNS.length; i++) {
    const { name, fn } = STARTUP_CONSTANT_FNS[i];
    const items = perRpcRaw.map((rs) => rs[i]);
    const transientErr = items.find((x) => !x.ok && x.error instanceof RpcError && x.error.kind !== 'revert');
    if (transientErr) {
      throw transientErr.error;
    }
    const okCount = items.filter((x) => x.ok).length;
    if (items.length > 1 && okCount > 0 && okCount < items.length) {
      throw new DisagreementError(
        'constant',
        `RPC endpoints disagree on ${name}(): one returned a value while the other reverted`,
        { constant: name },
      );
    }
    const firstFailed = items.find((x) => !x.ok);
    if (firstFailed) {
      throw new Error(`${name}() failed: ${sanitizeErrorMessage(firstFailed.error)}`);
    }
    // Compare raw eth_call bytes across endpoints BEFORE ABI decoding so malformed/padded hex on --rpc2 fails closed as DISAGREEMENT.
    if (items.length > 1 && items.some((x) => x.data !== items[0].data)) {
      throw new DisagreementError(
        'constant',
        `RPC endpoints disagree on raw ${name}() return data`,
        {
          constant: name,
          rawData: items.map((x) => sanitizeUntrustedString(x.data, 132).value),
        },
      );
    }
    let value;
    try {
      value = decodeOutputs(fn, items[0].data)[0];
    } catch (e) {
      throw new Error(`${name}() decode failed: ${sanitizeErrorMessage(e)}`);
    }
    const expected = EXPECTED_CONSTANTS[name];
    if (value !== expected) {
      throw new Error(`registry constant ${name} is ${value}, expected ${expected}`);
    }
    constants[name] = value;
  }

  return {
    chainId,
    block,
    registry: toChecksumAddress(registryLower),
    registryCodehash,
    constants,
    sources: clients.length,
  };
}

/** True when an eth_getLogs error indicates provider result-count, payload-size, or block-range limits suitable for chunk bisection. */
function isSplittableLogError(err) {
  if (!(err instanceof RpcError)) return false;
  if (err.kind === 'size') return true;
  if (err.kind === 'http') return /HTTP 413$/.test(err.message);
  if (err.kind !== 'rpc') return false;
  const msg = String(err.message || '').toLowerCase();
  if (RATE_OR_QUOTA.test(msg)) return false;
  if (err.code === -32005 || err.code === -32008) return true;
  return /(more than \d+ results|query returned more than|exceed|too many|log response size|block range|max range|range is too large|response too large|response is too big|payload too large)/.test(
    msg,
  );
}

/** Errors worth trying again: transport, HTTP and provider errors (rate limits included), never disagreement or bad data. */
function isTransientError(err) {
  if (!(err instanceof RpcError)) return false;
  if (err.recoverable || err.missingBlock) return true;
  return ['network', 'timeout', 'http', 'rpc'].includes(err.kind) && !isSplittableLogError(err);
}

const RATE_OR_QUOTA = /(rate\s*limit|request (rate|limit|count)|daily|too many requests|compute units|throughput|quota)/;

/** Failures that one oversized block can also cause, so narrowing the range is worth trying once they persist. */
function isNarrowableLogError(err) {
  if (!(err instanceof RpcError)) return false;
  if (err.kind === 'timeout' || err.kind === 'network') return true;
  if (err.kind === 'http') return /HTTP 5\d\d$/.test(err.message);
  return err.kind === 'rpc' && !RATE_OR_QUOTA.test(String(err.message || '').toLowerCase());
}

/** Say which blocks a failed log query covered. */
function nameBlocks(err, chunk) {
  if (err instanceof RpcError) {
    const range = chunk.fromBlock === chunk.toBlock ? `block ${chunk.fromBlock}` : `blocks ${chunk.fromBlock}..${chunk.toBlock}`;
    err.message = `${range}: ${err.message}`;
  }
  return err;
}

const askOnce = (fn) => fn(); // the default for `retry` and `agree`

/** Fetch & cross-check `eth_getLogs` for one chunk across 1 or 2 RPCs. */
async function fetchChunkLogs(clients, registryLower, chunk, topic0s = ALL_TOPIC0S, signal = null) {
  const filter = {
    address: registryLower,
    fromBlock: '0x' + chunk.fromBlock.toString(16),
    toBlock: '0x' + chunk.toBlock.toString(16),
    topics: [topic0s],
  };
  const perRpc = await Promise.all(
    clients.map(async (c) => {
      const raw = await c.request('eth_getLogs', [filter], { maxResponseBytes: DEFAULTS.maxLogResponseBytes, signal });
      return canonicalizeLogs(raw, registryLower, chunk);
    }),
  );

  if (perRpc.length > 1) {
    const a = perRpc[0];
    const b = perRpc[1];
    if (a.keys.length !== b.keys.length) {
      throw new DisagreementError(
        'logs',
        `RPC endpoints returned different log counts for blocks ${chunk.fromBlock}..${chunk.toBlock}: ${a.keys.length} vs ${b.keys.length}`,
        { fromBlock: chunk.fromBlock, toBlock: chunk.toBlock, counts: [a.keys.length, b.keys.length] },
      );
    }
    for (let i = 0; i < a.keys.length; i++) {
      if (a.keys[i] !== b.keys[i]) {
        throw new DisagreementError(
          'logs',
          `RPC endpoints returned mismatched log at index ${i} in blocks ${chunk.fromBlock}..${chunk.toBlock}`,
          {
            fromBlock: chunk.fromBlock,
            toBlock: chunk.toBlock,
            index: i,
            rpc1Tx: a.logs[i].transactionHash,
            rpc2Tx: b.logs[i].transactionHash,
          },
        );
      }
    }
  }

  return perRpc[0].logs;
}

/**
 * Last resort for ONE block whose logs cannot be read in one response: query each topic separately and leave out
 * BondMetadata (its `uri` has no on-chain length limit). Any other topic that still fails throws, so a falsification,
 * unbonding or challenge event is never skipped. Returns null when there is nothing to leave out.
 */
async function fetchBlockWithoutMetadata(topic0s, query) {
  const metadata = EVENT_TOPICS.BondMetadata.toLowerCase();
  const rest = topic0s.filter((t) => t.toLowerCase() !== metadata);
  if (rest.length === topic0s.length) return null;
  const logs = [];
  for (const t of rest) {
    for (const l of await query([t])) logs.push(l);
  }
  return logs.sort(compareLogOrder);
}

/** A signal that fires `abortGraceMs` after `signal`, so a quick in-flight answer is kept and a slow one is cut. */
function graceSignal(signal) {
  if (!signal) return { signal: null, dispose: () => {} };
  const ctl = new AbortController();
  let timer = null;
  const arm = () => void (timer = setTimeout(() => ctl.abort(), DEFAULTS.abortGraceMs));
  if (signal.aborted) arm();
  else signal.addEventListener('abort', arm, { once: true });
  return {
    signal: ctl.signal,
    dispose: () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', arm);
    },
  };
}

/**
 * Walk `[fromBlock, toBlock]` in `<= maxRange` chunks, adaptively bisecting any chunk down to single-block granularity
 * when an RPC rejects it for log-count, response-size, or block-range limits, or, with `narrow`, when it keeps failing
 * in a way an oversized block can cause. Yields one result per answered query, in chain order, so callers hold only one
 * response at a time. Stops early once `signal` is aborted.
 */
async function* iterateRangeLogs(clients, registryLower, start, end, step, topic0s, { signal = null, retry = askOnce, agree = askOnce, narrow = false } = {}) {
  const stack = []; // holds only bisected sub-chunks of the current top-level chunk
  let cursor = start;
  const cancel = graceSignal(signal);

  try {
    while (stack.length > 0 || cursor <= end) {
      if (signal && signal.aborted) return;
      let chunk;
      if (stack.length > 0) {
        chunk = stack.pop();
      } else {
        const hi = cursor + step - 1n < end ? cursor + step - 1n : end;
        chunk = { fromBlock: cursor, toBlock: hi, narrowing: false };
        cursor = hi + 1n;
      }
      const { fromBlock, toBlock, narrowing } = chunk;
      const attempt = (topics = topic0s) =>
        agree(() => fetchChunkLogs(clients, registryLower, chunk, topics, cancel.signal)).catch((e) => {
          throw nameBlocks(e, chunk);
        });
      let logs;
      let omittedBlock = null;
      let omittedReason = null;
      try {
        try {
          // A range that already failed all its retries is not retried again at every bisection step.
          logs = narrowing ? await attempt() : await retry(() => attempt());
        } catch (e) {
          if (e instanceof DisagreementError) throw e;
          const tooLarge = isSplittableLogError(e);
          if (!tooLarge && !(narrow && isNarrowableLogError(e))) {
            if (!narrowing) throw e;
            logs = await retry(() => attempt());
          } else if (fromBlock < toBlock) {
            const mid = fromBlock + (toBlock - fromBlock) / 2n;
            const next = narrowing || !tooLarge;
            stack.push({ fromBlock: mid + 1n, toBlock, narrowing: next });
            stack.push({ fromBlock, toBlock: mid, narrowing: next });
            continue;
          } else {
            try {
              logs = await attempt(); // one more full read before anything is left out
            } catch (again) {
              if (!isSplittableLogError(again) && !isNarrowableLogError(again)) throw again;
              logs = await fetchBlockWithoutMetadata(topic0s, (topics) => retry(() => attempt(topics)));
              if (!logs) throw again;
              omittedBlock = fromBlock;
              omittedReason = isSplittableLogError(again) ? 'too large to read' : sanitizeErrorMessage(again, 80).replace(/^block \d+: /, '');
            }
          }
        }
      } catch (e) {
        if (signal && signal.aborted && e instanceof RpcError) return;
        throw e;
      }
      yield { fromBlock, toBlock, logs, omittedBlock, omittedReason };
    }
  } finally {
    cancel.dispose();
  }
}

/** Fetch & cross-check all logs of `[fromBlock, toBlock]`. `omittedBlocks` lists blocks read without BondMetadata. */
export async function fetchRangeLogs(clients, registryLower, fromBlock, toBlock, maxRange, topic0s = ALL_TOPIC0S) {
  const start = typeof fromBlock === 'bigint' ? fromBlock : BigInt(fromBlock);
  const end = typeof toBlock === 'bigint' ? toBlock : BigInt(toBlock);
  const step = typeof maxRange === 'bigint' ? maxRange : BigInt(maxRange);
  if (start < 0n) throw new RangeError('fromBlock must be >= 0');
  if (end < 0n) throw new RangeError('toBlock must be >= 0');
  if (step < 1n) throw new RangeError('maxRange must be >= 1');

  const logs = [];
  const omittedBlocks = [];
  let chunksScanned = 0;
  for await (const part of iterateRangeLogs(clients, registryLower, start, end, step, topic0s)) {
    chunksScanned++;
    for (const l of part.logs) logs.push(l);
    if (part.omittedBlock !== null) omittedBlocks.push(part.omittedBlock);
  }

  return { logs, chunksScanned, omittedBlocks };
}

/**
 * Fetch and cross-check live bond state (`getBond`, `slashableAssets`, verifier `eth_getCode`) for a deduplicated set
 * of bondIds at the pinned `block.numberHex` tag.
 */
async function fetchEnrichmentBatch(clients, registryLower, bondIds, block, slashFeeBps, forcedInclusionSeconds) {
  const uniqIds = [...new Set(bondIds.map((id) => BigInt(id)))];
  if (uniqIds.length === 0) return new Map();

  const tag = block.numberHex;
  const calls = [];
  for (const id of uniqIds) {
    calls.push({ to: registryLower, data: encodeCall(FN_GET_BOND, [id]) });
    calls.push({ to: registryLower, data: encodeCall(FN_SLASHABLE_ASSETS, [id]) });
  }
  const perRpcRaw = await Promise.all(clients.map((c) => c.ethCallBatch(calls, tag)));

  const bondStateById = new Map();
  const verifierAddrs = new Set();

  for (let i = 0; i < uniqIds.length; i++) {
    const id = uniqIds[i];
    const bondIdx = i * 2;
    const slashIdx = i * 2 + 1;

    // Cross-check getBond raw bytes across all RPCs.
    const bondItems = perRpcRaw.map((rs) => rs[bondIdx]);
    const bondTransient = bondItems.find((x) => !x.ok && x.error instanceof RpcError && x.error.kind !== 'revert');
    if (bondTransient) throw bondTransient.error;
    const bondOkCount = bondItems.filter((x) => x.ok).length;
    if (bondItems.length > 1 && bondOkCount > 0 && bondOkCount < bondItems.length) {
      throw new DisagreementError(
        'bond_state',
        `RPC endpoints disagree on getBond(${id}) availability at block ${block.number}`,
        { bondId: id, blockNumber: block.number },
      );
    }
    const bondFailed = bondItems.find((x) => !x.ok);
    if (bondFailed) {
      throw new Error(`getBond(${id}) failed: ${sanitizeErrorMessage(bondFailed.error)}`);
    }
    if (bondItems.length > 1 && bondItems.some((x) => x.data !== bondItems[0].data)) {
      throw new DisagreementError(
        'bond_state',
        `RPC endpoints disagree on getBond(${id}) at block ${block.number}`,
        { bondId: id, blockNumber: block.number },
      );
    }
    const bond = decodeOutputs(FN_GET_BOND, bondItems[0].data)[0];

    // Cross-check slashableAssets across all RPCs (that the registry reverts must also agree; transient errors propagate as RpcError).
    const slashItems = perRpcRaw.map((rs) => rs[slashIdx]);
    const slashTransient = slashItems.find((x) => !x.ok && x.error instanceof RpcError && x.error.kind !== 'revert');
    if (slashTransient) throw slashTransient.error;
    const slashOkStates = slashItems.map((x) => x.ok);
    if (slashOkStates.length > 1 && slashOkStates.some((ok) => ok !== slashOkStates[0])) {
      throw new DisagreementError(
        'bond_state',
        `RPC endpoints disagree on slashableAssets(${id}) availability at block ${block.number}`,
        { bondId: id, blockNumber: block.number },
      );
    }
    let slashable = { ok: false, assets: 0n };
    if (slashItems[0].ok) {
      if (slashItems.length > 1 && slashItems.some((x) => x.data !== slashItems[0].data)) {
        // The registry passes on what the vault reports, and a vault can tell nodes apart (by the base fee they show in an eth_call, for
        // one). That is no reason to stop watching the other bonds: keep neither value and say so. The bond itself was compared above.
        slashable = { ok: false, assets: 0n, disputed: true };
      } else {
        const [ok, assets] = decodeOutputs(FN_SLASHABLE_ASSETS, slashItems[0].data);
        slashable = { ok, assets };
      }
    }

    bondStateById.set(id, { bond, slashable });
    verifierAddrs.add(bond.verifier.toLowerCase());
  }

  // Deduplicated eth_getCode for every distinct verifier address, cross-checked across all RPCs.
  const uniqVerifiers = [...verifierAddrs];
  const codeCalls = uniqVerifiers.map((addr) => ({ method: 'eth_getCode', params: [addr, tag] }));
  const perRpcCodes = await Promise.all(clients.map((c) => c.batch(codeCalls)));

  const verifierCodeByAddr = new Map();
  for (let i = 0; i < uniqVerifiers.length; i++) {
    const addr = uniqVerifiers[i];
    const items = perRpcCodes.map((rs) => rs[i]);
    const failed = items.find((x) => !x.ok);
    if (failed) {
      if (failed.error instanceof RpcError) throw failed.error;
      throw new Error(`eth_getCode(${addr}) failed: ${sanitizeErrorMessage(failed.error)}`);
    }
    const normalizedCodes = items.map((x) => {
      if (!isHex(x.result)) throw new RpcError('shape', `eth_getCode(${addr}) returned non-hex`);
      return x.result.toLowerCase();
    });
    if (normalizedCodes.length > 1 && normalizedCodes.some((c) => c !== normalizedCodes[0])) {
      throw new DisagreementError(
        'verifier_code',
        `RPC endpoints disagree on eth_getCode for verifier ${toChecksumAddress(addr)} at block ${block.number}`,
        { verifier: toChecksumAddress(addr), codehashes: normalizedCodes.map((c) => hashCode(c).hash) },
      );
    }
    verifierCodeByAddr.set(addr, hashCode(normalizedCodes[0]));
  }

  const out = new Map();
  for (const [id, { bond, slashable }] of bondStateById.entries()) {
    const verifierCode = verifierCodeByAddr.get(bond.verifier.toLowerCase());
    out.set(
      id,
      computeBondEnrichment({
        bond,
        slashable,
        verifierCode,
        slashFeeBps,
        blockTimestamp: block.timestamp,
        forcedInclusionSeconds,
      }),
    );
  }
  return out;
}

/**
 * Scan `[fromBlock, toBlock]` in `<= maxRange` chunks (with adaptive bisection on size/limit errors),
 * verify pinned block hash consistency on tip logs, decode all 7 lifecycle events, and enrich qualifying
 * events with live bond state at `pinnedBlock`. With `onChunk`, each chunk's `{fromBlock, toBlock, events,
 * omittedBlock, omittedReason}` is handed over as soon as it is ready and nothing is accumulated.
 * `agree(read, pinnedBlock)` may run a cross-checked read again when the endpoints differ (see watchBonds). Events for which
 * `skip(event)` is true were handled before and are left out, together with the reads behind their enrichment.
 */
export async function scanRange({
  clients,
  registry,
  fromBlock,
  toBlock,
  maxRange = DEFAULTS.maxRange,
  pinnedBlock,
  slashFeeBps = EXPECTED_CONSTANTS.SLASH_FEE_BPS,
  forcedInclusionSeconds = null,
  enrich = true,
  onChunk = null,
  signal = null,
  retry = askOnce,
  agree = askOnce,
  narrow = false,
  skip = () => false,
}) {
  const registryLower = registry.toLowerCase();
  const pinnedHashLower = pinnedBlock && pinnedBlock.hash ? pinnedBlock.hash.toLowerCase() : null;
  const all = [];
  let chunksScanned = 0;
  const parts = iterateRangeLogs(clients, registryLower, BigInt(fromBlock), BigInt(toBlock), BigInt(maxRange), ALL_TOPIC0S, { signal, retry, agree, narrow });

  for await (const part of parts) {
    const events = [];
    for (const log of part.logs) {
      if (pinnedHashLower && log.blockNumber === pinnedBlock.number && log.blockHash !== pinnedHashLower) {
        const err = new RpcError(
          'shape',
          `log blockHash mismatch with pinned block ${pinnedBlock.number} (${log.blockHash} !== ${pinnedHashLower})`,
        );
        err.recoverable = true; // most likely a reorg of the tip while scanning
        throw err;
      }
      const ev = decodeEventLog(log, registryLower);
      if (ev && !skip(ev)) events.push(ev);
    }

    if (enrich) {
      const ids = [...new Set(events.filter((e) => ENRICHED_EVENT_NAMES.has(e.event)).map((e) => e.bondId))];
      const enrichById = new Map();
      for (let i = 0; i < ids.length; i += DEFAULTS.seedSlice) {
        if (signal && signal.aborted) return { events: all, chunksScanned };
        const slice = ids.slice(i, i + DEFAULTS.seedSlice);
        const read = () => fetchEnrichmentBatch(clients, registryLower, slice, pinnedBlock, slashFeeBps, forcedInclusionSeconds);
        const got = await retry(() => agree(read, pinnedBlock));
        for (const [id, v] of got) enrichById.set(id, v);
      }
      for (const ev of events) {
        if (!ENRICHED_EVENT_NAMES.has(ev.event)) continue;
        const e = enrichById.get(ev.bondId);
        if (!e) continue;
        ev.enrichment = e.enrichment;
        ev.alerts = [...e.alerts];
        ev.scanBlockNumber = pinnedBlock.number;
        ev.scanBlockTimestamp = pinnedBlock.timestamp;
        if (ev.event === 'BondCreated') {
          ev.verifierInfo = e.enrichment.verifierInfo;
        }
      }
    } else {
    // Even without RPC live enrichment, UnbondingStarted can still evaluate readyAt vs pinnedBlock.timestamp.
    for (const ev of events) {
      if (ev.event === 'UnbondingStarted' && pinnedBlock) {
        const prox = checkUnbondingSoon({
          state: STATE.UNBONDING,
          unbondReadyAt: ev.args.readyAt,
          blockTimestamp: pinnedBlock.timestamp,
          forcedInclusionSeconds,
        });
        ev.unbondRemainingSeconds = prox.remainingSeconds;
        ev.unbondWarnWindowSeconds = prox.thresholdSeconds;
        if (prox.soon) ev.alerts.push('UNBONDING_SOON');
      }
    }
    }

    chunksScanned++;
    if (onChunk) onChunk({ fromBlock: part.fromBlock, toBlock: part.toBlock, events, omittedBlock: part.omittedBlock, omittedReason: part.omittedReason });
    else for (const ev of events) all.push(ev);
  }

  return { events: all, chunksScanned };
}

/* ------------------------------------------------------------------ serialization & formatting */

function bigIntReplacer(_, v) {
  return typeof v === 'bigint' ? v.toString() : v;
}

/** Serialize any watcher record as one compact NDJSON line (BigInts as decimal strings). */
export function serializeNdjson(record) {
  return JSON.stringify(record, bigIntReplacer);
}

function fmtVerifierTag(info) {
  if (!info || !info.isPhase1) return 'custom';
  return `${info.shortName} [Class ${info.claimClass}]`;
}

/** Format any watcher record as a single sanitized human-readable terminal line (zero raw ANSI/control chars). */
export function formatHumanRecord(rec) {
  if (!rec || typeof rec !== 'object') return '';
  switch (rec.type) {
    case 'startup': {
      const hashPart = rec.blockHash ? ` (${shortHex(rec.blockHash, 10, 6)})` : '';
      const c = rec.constants || {};
      const fiLabel =
        rec.forcedInclusionSeconds !== null && rec.forcedInclusionSeconds !== undefined
          ? `${rec.forcedInclusionSeconds}s`
          : 'default';
      const warnWindow =
        rec.unbondWarnWindowSeconds !== undefined && rec.unbondWarnWindowSeconds !== null
          ? rec.unbondWarnWindowSeconds
          : unbondWarnThreshold(rec.forcedInclusionSeconds);
      return `[STARTUP] PopperRegistry ${rec.registry} | chain=${rec.chainId} | block=${rec.blockNumber}${hashPart} | sources=${rec.sources} | slashFee=${c.SLASH_FEE_BPS}bps yieldFee=${c.YIELD_FEE_BPS}bps maxTranche=${c.MAX_TRANCHE_BPS}bps maturity=${c.COMMIT_MATURITY}s revealWindow=${c.REVEAL_WINDOW}s | forcedInclusion=${fiLabel} A11_window=${warnWindow}s`;
    }
    case 'event': {
      const a = rec.args || {};
      const enr = rec.enrichment || null;
      const parts = [`[block ${rec.blockNumber}]`, rec.event, `bond=#${rec.bondId}`];
      switch (rec.event) {
        case 'BondCreated':
          parts.push(`claimant=${shortAddress(a.claimant)}`);
          parts.push(`vault=${shortAddress(a.vault)}`);
          parts.push(`verifier=${fmtVerifierTag(enr ? enr.verifierInfo : rec.verifierInfo)} (${shortAddress(a.verifier)})`);
          parts.push(`shares=${a.shares}`);
          parts.push(`tranche=${a.trancheBps}bps`);
          break;
        case 'BondMetadata':
          parts.push(`uri=${JSON.stringify(a.uri)}`);
          if (a.uriSanitized) parts.push('(sanitized)');
          parts.push(`claimParams=${a.claimParamsBytes}B`);
          break;
        case 'ToppedUp':
          parts.push(`payer=${shortAddress(a.payer)}`);
          parts.push(`assets=${a.assets}`);
          parts.push(`shares=${a.shares}`);
          break;
        case 'UnbondingStarted':
          parts.push(`readyAt=${a.readyAt}`);
          if (enr && enr.unbondRemainingSeconds !== undefined) {
            parts.push(`remaining=${formatDuration(BigInt(enr.unbondRemainingSeconds))}`);
          }
          break;
        case 'ChallengeCommitted':
          parts.push(`hunter=${shortAddress(a.hunter)}`);
          parts.push(`revealDeadline=${a.revealDeadline}`);
          parts.push(`commitHash=${shortHex(a.commitHash, 10, 6)}`);
          break;
        case 'BondFalsified':
          parts.push(`hunter=${shortAddress(a.hunter)}`);
          parts.push(`hunterShares=${a.hunterShares}`);
          parts.push(`feeShares=${a.feeShares}`);
          parts.push(`trancheShares=${a.trancheShares}`);
          break;
        case 'BondWithdrawn':
          parts.push(`claimantShares=${a.claimantShares}`);
          break;
      }
      if (enr) {
        parts.push(`state=${enr.state}`);
        parts.push(`hunterNetShares=${enr.hunterNetShares !== null ? enr.hunterNetShares : 'n/a'}`);
        if (enr.slashableAssetsOk && enr.hunterNetAssets !== null) {
          parts.push(`hunterNetAssets=${enr.hunterNetAssets}`);
        }
      }
      if (Array.isArray(rec.alerts) && rec.alerts.length > 0) {
        parts.push(`ALERTS=[${rec.alerts.join(',')}]`);
      }
      return parts.join(' | ');
    }
    case 'alert':
      if (rec.alert === 'REORG_DETECTED') {
        const prevH = rec.previousHash ? shortHex(rec.previousHash, 10, 6) : 'none';
        const obsH = rec.observedHash ? shortHex(rec.observedHash, 10, 6) : 'none';
        return `[ALERT] REORG_DETECTED (${rec.reason}): block ${rec.previousBlock} (${prevH}) -> observed block ${rec.observedBlock} (${obsH}); rewinding to block ${rec.rewindToBlock}`;
      }
      if (rec.alert === 'UNBONDING_SOON') {
        const netShares = rec.hunterNetShares !== null && rec.hunterNetShares !== undefined ? rec.hunterNetShares : 'n/a';
        const alertTag =
          Array.isArray(rec.alerts) && rec.alerts.length > 0 ? ` | ALERTS=[${rec.alerts.join(',')}]` : '';
        return `[ALERT] UNBONDING_SOON bond=#${rec.bondId} | remaining=${formatDuration(BigInt(rec.unbondRemainingSeconds))} | readyAt=${rec.unbondReadyAt} | hunterNetShares=${netShares}${alertTag}`;
      }
      return `[ALERT] ${sanitizeUntrustedString(String(rec.alert || 'UNKNOWN'), 60).value}: ${sanitizeUntrustedString(String(rec.message || ''), 200).value}`;
    case 'seed':
      return `[SEED] block=${rec.blockNumber} | bonds=${rec.bondCount} | checked=${rec.checked} | unbonding=${rec.unbonding}`;
    case 'heartbeat':
      return `[HEARTBEAT] block=${rec.blockNumber} | range=${rec.scannedFrom ?? '-'}..${rec.scannedTo ?? '-'} | events=${rec.eventsFound}`;
    case 'summary':
      return `[DONE] block=${rec.blockNumber} | range=${rec.scannedFrom ?? '-'}..${rec.scannedTo ?? '-'} | chunks=${rec.chunksScanned} | events=${rec.eventsFound}`;
    case 'error':
      return `[ERROR] ${rec.code}${rec.kind ? ` (${rec.kind})` : ''}: ${sanitizeUntrustedString(String(rec.message || ''), 240).value}${
        rec.resumeFromBlock !== undefined ? ` | resume with --from-block ${rec.resumeFromBlock}` : ''
      }`;
    case 'shutdown':
      return `[SHUTDOWN] ${sanitizeUntrustedString(String(rec.reason || 'stopped'), 80).value}${
        rec.resumeFromBlock !== undefined ? ` | resume with --from-block ${rec.resumeFromBlock}` : ''
      }`;
    default:
      return sanitizeUntrustedString(serializeNdjson(rec), 300).value;
  }
}

/* ------------------------------------------------------------------ main watcher runner */

function sleepAbortable(ms, signal) {
  return new Promise((res) => {
    if (signal && signal.aborted) {
      res();
      return;
    }
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      res();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      res();
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Run the PopperRegistry Hunter Watcher (either `--once` bounded/single scan or streaming poll loop).
 *
 * @param {object} rawConfig CLI-parsed or programmatic config object
 * @param {{
 *   mkClient?: (url: string) => RpcClient,
 *   onRecord?: (record: object) => void,
 *   signal?: AbortSignal,
 *   enrich?: boolean,
 *   maxPolls?: number,
 *   maxReorgDepth?: bigint,
 *   maxSeenEvents?: number,
 *   maxSeedBonds?: number,
 *   retryBaseMs?: number,
 *   rereadDelaysMs?: number[],
 *   maxRereadMs?: number,
 *   slowPollMs?: number,
 * }} [hooks]
 */
export async function watchBonds(rawConfig, hooks = {}) {
  const cfg = validateConfig(rawConfig);
  const {
    mkClient = (u) => new RpcClient(u),
    onRecord = () => {},
    signal = null,
    enrich = true,
    maxPolls = Infinity,
    maxReorgDepth = DEFAULTS.maxReorgDepth,
    maxSeenEvents = DEFAULTS.maxSeenEvents,
    maxTrackedUnbonding = DEFAULTS.maxTrackedUnbonding,
    unbondRefreshSlice = DEFAULTS.unbondRefreshSlice,
    maxSeedBonds = DEFAULTS.maxSeedBonds,
    retryBaseMs = DEFAULTS.retryBaseMs,
    rereadDelaysMs = DEFAULTS.rereadDelaysMs,
    maxRereadMs = DEFAULTS.maxRereadMs,
    slowPollMs = DEFAULTS.slowPollMs,
    warn = (msg) => process.stderr.write(msg + '\n'),
  } = hooks;

  const clients = cfg.rpcs.map((u) => mkClient(u));
  const aborted = () => Boolean(signal && signal.aborted);
  const depth = BigInt(maxReorgDepth);

  const reportError = (e) =>
    onRecord({
      type: 'error',
      code: e instanceof RpcError ? 'RPC_ERROR' : 'POLL_ERROR',
      transient: true,
      message: sanitizeErrorMessage(e),
    });

  // Bounded retry with exponential backoff, used at startup and during the initial backfill (later polls retry by themselves).
  const retry = async (fn) => {
    for (let attempt = 1; ; attempt++) {
      try {
        return await fn();
      } catch (e) {
        if (!isTransientError(e) || e.recoverable || attempt >= DEFAULTS.retryAttempts || aborted()) throw e;
        reportError(e);
        await sleepAbortable(Math.min(retryBaseMs * 2 ** (attempt - 1), DEFAULTS.retryMaxMs), signal);
        if (aborted()) throw e;
      }
    }
  };

  /* -------------------------------- agreement: ask both endpoints again when they differ */

  const allowance = { used: 0, ms: maxRereadMs }; // re-reads done and time left since the last poll that earned a heartbeat
  const refillAllowance = () => Object.assign(allowance, { used: 0, ms: maxRereadMs });
  let deadline = Infinity; // set while a difference is open: no request may outlast it
  let nextFrom = null; // first block of the next scan, once the start block is known
  let tip = null; // newest head read so far
  if (clients.length > 1) {
    for (const c of clients) {
      const own = c.timeoutMs;
      Object.defineProperty(c, 'timeoutMs', { get: () => Math.max(1, Math.min(own, deadline - Date.now())) });
    }
  }

  /** Where a restart misses nothing: blocks inside the reorg window may have been replaced by then, so scan them again. */
  const restartFrom = () => {
    const settled = tip > depth ? tip - depth : 0n;
    const from = nextFrom < settled ? nextFrom : settled;
    return cfg.fromBlock !== 'latest' && from < cfg.fromBlock ? cfg.fromBlock : from;
  };

  /**
   * Move the next scan past the blocks read up to `completedTo`, but not past the last `depth` ones below `head`: they may be
   * replaced, and "no logs" may only mean that an endpoint did not have the block yet. A block is done once its logs were
   * read when it was that far below the head.
   */
  const keepProgress = (head) => {
    if (completedTo === null) return;
    const settled = head.number - depth;
    const done = (completedTo < settled ? completedTo : settled) + 1n;
    if (done > nextFrom) nextFrom = done;
    for (const n of omittedBlocks) if (n < nextFrom) omittedBlocks.delete(n);
  };

  /**
   * Run a cross-checked read; with `pinned`, also check afterwards that both endpoints still have that block. When they
   * differ, report it and ask both again, within the allowance; after a difference a failed request counts as another
   * one, so an endpoint cannot trade a lie for an error. Neither answer is ever preferred: this returns what both said,
   * or throws the difference.
   */
  const agree = cfg.once || clients.length < 2 ? askOnce : async (read, pinned = null) => {
    let difference = null;
    let since = 0;
    try {
      for (;;) {
        try {
          const answer = await read();
          if (pinned) await confirmPinned(clients, pinned);
          return answer;
        } catch (e) {
          if (e instanceof DisagreementError) {
            if (!difference) {
              since = Date.now();
              deadline = since + allowance.ms;
            }
            difference = e;
            if (nextFrom !== null) e.resumeFromBlock = restartFrom();
            if (await isLastingDifference(clients, e, depth)) throw e;
          } else if (!difference || !(e instanceof RpcError) || e.recoverable || aborted()) {
            throw e;
          }
          const wait = rereadDelaysMs[allowance.used];
          if (wait === undefined || Date.now() + wait >= deadline) throw difference;
          allowance.used++;
          onRecord({
            type: 'alert',
            alert: 'ENDPOINTS_DIFFER',
            transient: true,
            kind: difference.kind,
            reread: allowance.used,
            maxRereads: rereadDelaysMs.length,
            detail: difference.detail,
            message: `Re-read ${allowance.used} of ${rereadDelaysMs.length} in ${wait / 1000} s: ${
              e === difference ? '' : `the last one failed (${sanitizeErrorMessage(e, 60)}) after `
            }${sanitizeErrorMessage(difference)}`,
          });
          await sleepAbortable(wait, signal);
          if (aborted()) throw new RpcError('aborted', 'stopped while the endpoints differed');
        }
      }
    } finally {
      if (difference) {
        allowance.ms -= Date.now() - since;
        deadline = Infinity;
      }
    }
  };

  const startup = await retry(() => agree(() => verifyStartup(clients, cfg.registry)));

  const initialFrom = cfg.fromBlock === 'latest' ? startup.block.number : cfg.fromBlock;
  const initialTo = cfg.toBlock !== null ? cfg.toBlock : startup.block.number;
  nextFrom = initialFrom;
  tip = startup.block.number;

  if (cfg.toBlock !== null && cfg.toBlock > startup.block.number) {
    throw new Error(`--to-block (${cfg.toBlock}) exceeds current pinned head (${startup.block.number})`);
  }

  const scanBlock =
    cfg.toBlock !== null && cfg.toBlock < startup.block.number
      ? await retry(() => fetchVerifiedBlock(clients, cfg.toBlock))
      : startup.block;

  onRecord({
    type: 'startup',
    chainId: startup.chainId,
    registry: startup.registry,
    registryCodehash: startup.registryCodehash,
    blockNumber: startup.block.number,
    blockHash: startup.block.hash,
    blockTimestamp: startup.block.timestamp,
    sources: startup.sources, // not the hosts: some providers put the API key into the host name
    constants: startup.constants,
    forcedInclusionSeconds: cfg.forcedInclusionSeconds,
    unbondWarnWindowSeconds: cfg.unbondWarnWindowSeconds,
    fromBlock: initialFrom,
    toBlock: cfg.toBlock,
    once: cfg.once,
  });

  // FIFO deduplication map of emitted `${blockHash}:${logIndex}` keys (-> block number), so that reading the newest blocks
  // again and shallow reorg rewinds do not re-emit identical events while still emitting late and replaced-fork logs.
  const seenEvents = new Map();
  const eventKey = (ev) => `${ev.blockHash}:${ev.logIndex}`;
  const rememberEvent = (ev) => {
    const key = eventKey(ev);
    if (seenEvents.has(key)) return false;
    seenEvents.set(key, ev.blockNumber);
    return true;
  };
  /** Forget the oldest keys above the cap, but none of a block that this or the next poll still reads (see keepProgress). */
  const trimSeenEvents = () => {
    for (const [key, block] of seenEvents) {
      if (seenEvents.size <= maxSeenEvents || block > completedTo || block > tip - depth) return;
      seenEvents.delete(key);
    }
  };

  // Track UNBONDING bonds (seeded at startup or seen during streaming) so we can fire standalone UNBONDING_SOON alerts
  // if a bond enters the A11 window on a later poll with no new log emitted, and prune once settled/expired.
  const trackedUnbonding = new Map(); // bondId -> { readyAt, holdUntil, alerted }
  // Recently closed bonds (bondId -> block of the closing event): re-read after a reorg that may have orphaned it.
  const closedBonds = new Map();
  const recheck = new Set();

  let dropped = 0; // bonds evicted from the tracking table since the last report
  const reportDropped = () => {
    if (dropped === 0) return;
    onRecord({
      type: 'alert',
      alert: 'UNBONDING_TRACKING_CAPPED',
      transient: false,
      dropped,
      message: `Stopped watching ${dropped} unbonding bond(s), earliest readyAt first: more than ${maxTrackedUnbonding} are unbonding`,
    });
    dropped = 0;
  };

  const evictTrackedUnbonding = () => {
    let victimId = null;
    let victimReadyAt = null;
    for (const [id, meta] of trackedUnbonding.entries()) {
      if (victimId === null || meta.readyAt < victimReadyAt) {
        victimId = id;
        victimReadyAt = meta.readyAt;
      }
    }
    if (victimId !== null) {
      trackedUnbonding.delete(victimId);
      dropped++;
      warn(`[WARN] trackedUnbonding exceeded cap (${maxTrackedUnbonding}); evicted bond=#${victimId} (readyAt=${victimReadyAt})`);
    }
  };

  const track = (bondId, meta) => {
    if (maxTrackedUnbonding <= 0) return;
    if (!trackedUnbonding.has(bondId) && trackedUnbonding.size >= maxTrackedUnbonding) evictTrackedUnbonding();
    trackedUnbonding.set(bondId, meta);
  };

  let prunedByLiveState = new Set(); // bonds the current scan stopped watching because of state read at its head

  // `printed` holds the events actually emitted now: only those count as an already delivered UNBONDING_SOON.
  const trackEvents = (events, printed) => {
    for (const ev of events) {
      if (ev.event === 'UnbondingStarted') {
        const enr = ev.enrichment;
        if (enr && (enr.state !== 'UNBONDING' || enr.settleReady)) {
          if (trackedUnbonding.delete(ev.bondId) || !closedBonds.has(ev.bondId)) prunedByLiveState.add(ev.bondId);
          continue;
        }
        const prev = trackedUnbonding.get(ev.bondId);
        const shown = printed.has(ev) && Array.isArray(ev.alerts) && ev.alerts.includes('UNBONDING_SOON');
        track(ev.bondId, {
          readyAt: ev.args.readyAt,
          holdUntil: enr && enr.holdUntil !== undefined ? enr.holdUntil : 0n,
          alerted: shown || Boolean(prev && prev.alerted && prev.readyAt === ev.args.readyAt),
        });
      } else if (ev.event === 'BondFalsified' || ev.event === 'BondWithdrawn') {
        trackedUnbonding.delete(ev.bondId);
        closedBonds.delete(ev.bondId);
        closedBonds.set(ev.bondId, ev.blockNumber);
        if (closedBonds.size > maxTrackedUnbonding) closedBonds.delete(closedBonds.keys().next().value);
      }
    }
  };

  let totalEvents = 0;
  let chunksScanned = 0;
  let completedTo = null; // last block whose events have all been emitted by the running scan
  let rewound = false; // from a reorg to the next complete scan: printed events are not printed, but handled again
  const omittedBlocks = new Set(); // blocks reported as BLOCK_DATA_OMITTED that are still read again

  const emitChunk = (part) => {
    if (part.omittedBlock !== null && !omittedBlocks.has(part.omittedBlock)) {
      omittedBlocks.add(part.omittedBlock);
      onRecord({
        type: 'alert',
        alert: 'BLOCK_DATA_OMITTED',
        transient: false,
        blockNumber: part.omittedBlock,
        omittedEvent: 'BondMetadata',
        message: `Logs of block ${part.omittedBlock} ${
          part.omittedReason === 'too large to read' ? 'are too large to read' : `could not be read in full (${part.omittedReason})`
        }; BondMetadata omitted, all other events are shown`,
      });
    }
    const printed = new Set();
    for (const ev of part.events) {
      if (!cfg.once && !rememberEvent(ev)) continue;
      printed.add(ev);
      totalEvents++;
      onRecord(ev);
    }
    trackEvents(part.events, printed);
    reportDropped();
    chunksScanned++;
    completedTo = part.toBlock;
    trimSeenEvents();
  };

  const scan = (fromBlock, toBlock, pinnedBlock, retryFn, narrow) =>
    scanRange({
      clients,
      registry: cfg.registry,
      fromBlock,
      toBlock,
      maxRange: cfg.maxRange,
      pinnedBlock,
      slashFeeBps: startup.constants.SLASH_FEE_BPS,
      forcedInclusionSeconds: cfg.forcedInclusionSeconds,
      enrich,
      onChunk: emitChunk,
      signal,
      retry: retryFn,
      agree,
      narrow,
      skip: (ev) => !rewound && seenEvents.has(eventKey(ev)),
    });

  /* -------------------------------- block hash history (fork point search and lagging-node detection) */

  const history = new Map(); // block number -> hash, oldest first
  const remember = (number, hash) => {
    if (!hash) return;
    history.delete(number);
    history.set(number, hash);
    if (history.size > DEFAULTS.maxHashHistory) history.delete(history.keys().next().value);
  };

  // Best effort: remember the hashes of the last `depth` blocks below `head`, only where all endpoints agree. A failed
  // request only makes a later reorg rewind further and say so; two different hashes are a difference like any other.
  const fillHistory = async (head) => {
    const wanted = [];
    for (let n = head.number > depth ? head.number - depth : 0n; n < head.number; n++) if (!history.has(n)) wanted.push(n);
    const calls = wanted.map((n) => ({ method: 'eth_getBlockByNumber', params: ['0x' + n.toString(16), false] }));
    const read = async () => {
      const perRpc = await Promise.all(clients.map((c) => c.batch(calls)));
      return wanted.map((n, i) => {
        const hashes = perRpc.map((rs) => {
          const b = rs[i].ok ? rs[i].result : null;
          return b && String(b.number) === '0x' + n.toString(16) && isHexN(b.hash, 32) ? b.hash.toLowerCase() : null;
        });
        if (hashes.includes(null)) return null;
        if (hashes.some((h) => h !== hashes[0])) {
          throw new DisagreementError('block_hash', `RPC endpoints disagree on block hash at block ${n}: ${hashes.join(' vs ')}`, {
            blockNumber: n,
            hashes,
          });
        }
        return hashes[0];
      });
    };
    if (wanted.length > 0) {
      try {
        const hashes = await agree(read);
        wanted.forEach((n, i) => remember(n, hashes[i]));
      } catch (e) {
        if (e instanceof DisagreementError) throw e;
      }
    }
    remember(head.number, head.hash);
  };

  /** Newest remembered block at or below `maxNumber` whose hash is still canonical, or null. */
  const findForkPoint = async (maxNumber) => {
    const numbers = [...history.keys()].filter((n) => n <= maxNumber).sort((a, b) => (a < b ? 1 : -1));
    for (const n of numbers) {
      const block = await fetchVerifiedBlock(clients, n);
      if (block.hash === history.get(n)) return block;
    }
    return null;
  };

  /* -------------------------------- unbonding seed and refresh */

  // Read every bond (newest `maxSeedBonds`) at `block` and track those already UNBONDING.
  const seedUnbonding = async (block) => {
    const tag = block.numberHex;
    const read = async (calls, what) => {
      const perRpc = await Promise.all(clients.map((c) => c.ethCallBatch(calls, tag)));
      return calls.map((_, i) => {
        const items = perRpc.map((rs) => rs[i]);
        const failed = items.find((x) => !x.ok && x.error.kind !== 'revert');
        if (failed) throw failed.error;
        if (items.some((x) => x.data !== items[0].data)) { // a revert (no data) against a value included
          throw new DisagreementError('bond_state', `RPC endpoints disagree on ${what} at block ${block.number}`, {
            blockNumber: block.number,
          });
        }
        if (!items[0].ok) throw Object.assign(items[0].error, { fromAll: true }); // every endpoint reverted this very call
        return items[0].data;
      });
    };
    const countCall = [{ to: cfg.registry, data: encodeCall(FN_BOND_COUNT, []) }];
    const [countData] = await retry(() => agree(() => read(countCall, 'bondCount'), block));
    const count = decodeOutputs(FN_BOND_COUNT, countData)[0];
    const first = count > BigInt(maxSeedBonds) ? count - BigInt(maxSeedBonds) + 1n : 1n;
    let unbonding = 0;
    for (let lo = first; lo <= count && !aborted(); lo += BigInt(DEFAULTS.seedSlice)) {
      const ids = [];
      for (let id = lo; id <= count && id < lo + BigInt(DEFAULTS.seedSlice); id++) ids.push(id);
      const calls = ids.map((id) => ({ to: cfg.registry, data: encodeCall(FN_GET_BOND, [id]) }));
      const data = await retry(() => agree(() => read(calls, 'getBond'), block));
      data.forEach((d, i) => {
        const bond = decodeOutputs(FN_GET_BOND, d)[0];
        const settleReady = block.timestamp > bond.unbondReadyAt && block.timestamp > bond.holdUntil;
        if (bond.state !== STATE.UNBONDING || settleReady) return;
        unbonding++;
        if (!trackedUnbonding.has(ids[i])) {
          track(ids[i], { readyAt: bond.unbondReadyAt, holdUntil: bond.holdUntil, alerted: false });
        }
      });
    }
    if (aborted()) return;
    const checked = count - first + 1n;
    onRecord({ type: 'seed', blockNumber: block.number, bondCount: count, checked, unbonding });
    if (first > 1n) {
      onRecord({
        type: 'alert',
        alert: 'UNBONDING_SEED_CAPPED',
        transient: false,
        message: `Only the newest ${checked} of ${count} bonds were checked; rescan with --from-block <deploy block> to cover the rest`,
      });
    }
  };

  let confirmed = true; // false once a part of the current poll could not be read

  // Restore bonds whose closing event a reorg may have orphaned, then alert / prune tracked UNBONDING bonds.
  const refreshUnbonding = async (head) => {
    if (!enrich) return;
    const sliceSize = unbondRefreshSlice > 0 ? unbondRefreshSlice : DEFAULTS.unbondRefreshSlice;
    const slashFeeBps = startup.constants.SLASH_FEE_BPS;
    const read = (ids) =>
      agree(() => fetchEnrichmentBatch(clients, cfg.registry, ids, head, slashFeeBps, cfg.forcedInclusionSeconds), head);
    const guard = async (fn) => {
      try {
        await fn();
      } catch (e) {
        if (e instanceof DisagreementError) throw e;
        confirmed = false;
        if (!aborted()) reportError(e);
      }
    };

    for (const id of recheck) if (closedBonds.has(id)) recheck.delete(id); // the rescan saw it closed again
    const reopened = [...recheck];
    for (let offset = 0; offset < reopened.length && !aborted(); offset += sliceSize) {
      const slice = reopened.slice(offset, offset + sliceSize);
      await guard(async () => {
        const live = await read(slice);
        for (const bondId of slice) {
          recheck.delete(bondId);
          const enr = live.get(bondId)?.enrichment;
          if (enr && enr.state === 'UNBONDING' && !enr.settleReady) {
            track(bondId, { readyAt: enr.unbondReadyAt, holdUntil: enr.holdUntil, alerted: false });
            reportDropped();
          }
        }
      });
    }

    // Check tracked UNBONDING bonds that have newly crossed into the A11 window or passed readyAt (for pruning).
    const candidates = [];
    for (const [bondId, meta] of trackedUnbonding.entries()) {
      const pastReady = head.timestamp > meta.readyAt;
      if (!meta.alerted) {
        const prox = checkUnbondingSoon({
          state: STATE.UNBONDING,
          unbondReadyAt: meta.readyAt,
          holdUntil: meta.holdUntil ?? 0n,
          blockTimestamp: head.timestamp,
          forcedInclusionSeconds: cfg.forcedInclusionSeconds,
        });
        if (prox.soon || pastReady) candidates.push(bondId);
      } else if (pastReady) {
        // Re-check live state once past readyAt so settled / settle-ready bonds are pruned.
        candidates.push(bondId);
      }
    }

    for (let offset = 0; offset < candidates.length && !aborted(); offset += sliceSize) {
      const slice = candidates.slice(offset, offset + sliceSize);
      await guard(async () => {
        const live = await read(slice);
        for (const bondId of slice) {
          const entry = live.get(bondId);
          if (!entry) continue;
          if (entry.enrichment.state !== 'UNBONDING' || entry.enrichment.settleReady) {
            trackedUnbonding.delete(bondId);
            continue;
          }
          const meta = trackedUnbonding.get(bondId);
          if (meta) {
            meta.readyAt = entry.enrichment.unbondReadyAt;
            meta.holdUntil = entry.enrichment.holdUntil ?? 0n;
          }
          if (meta && !meta.alerted && entry.alerts.includes('UNBONDING_SOON')) {
            meta.alerted = true;
            onRecord({
              type: 'alert',
              alert: 'UNBONDING_SOON',
              bondId,
              blockNumber: head.number,
              blockTimestamp: head.timestamp,
              unbondReadyAt: entry.enrichment.unbondReadyAt,
              unbondRemainingSeconds: entry.enrichment.unbondRemainingSeconds,
              unbondWarnWindowSeconds: entry.enrichment.unbondWarnWindowSeconds,
              hunterNetShares: entry.enrichment.hunterNetShares,
              hunterNetAssets: entry.enrichment.hunterNetAssets,
              trancheBps: entry.enrichment.trancheBps,
              verifierCodeMatch: entry.enrichment.verifierCodeMatch,
              alerts: [...entry.alerts],
              message: `Bond #${bondId} is within the A11 unbonding warning window (${entry.enrichment.unbondRemainingSeconds}s remaining)`,
            });
          }
        }
      });
    }
  };

  /* -------------------------------- startup: seed, then initial scan */

  let seeded = cfg.once || !enrich;
  const trySeed = async (block) => {
    try {
      await seedUnbonding(block);
      seeded = true;
    } catch (e) {
      if (e instanceof DisagreementError) throw e;
      confirmed = false;
      if (aborted()) return;
      // Give up only on an answer that every endpoint gave: a revert of the call itself, or data that does not decode. A
      // failed read is tried again in each poll, whatever error one endpoint chose for it.
      seeded = !(e instanceof RpcError) || Boolean(e.fromAll);
      onRecord({
        type: 'alert',
        alert: 'UNBONDING_SEED_FAILED',
        transient: !seeded,
        message: `Could not list bonds already unbonding: ${sanitizeErrorMessage(e, 120)}`,
      });
      return;
    } finally {
      reportDropped();
    }
    await refreshUnbonding(block);
  };

  if (!cfg.once) await fillHistory(startup.block);
  if (!seeded) await trySeed(startup.block);

  let initialComplete = true;
  if (initialFrom <= initialTo) {
    try {
      await scan(initialFrom, initialTo, scanBlock, retry, true);
      initialComplete = completedTo === initialTo;
    } catch (e) {
      if (e instanceof DisagreementError) throw e;
      keepProgress(startup.block);
      if (!aborted() && (cfg.once || !isTransientError(e))) {
        e.resumeFromBlock = restartFrom();
        throw e;
      }
      initialComplete = false;
      if (!aborted()) {
        onRecord({
          type: 'error',
          code: 'RPC_ERROR',
          transient: true,
          resumeFromBlock: restartFrom(),
          message: sanitizeErrorMessage(e),
        });
      }
    }
  }

  if (cfg.once) {
    const summary = {
      type: 'summary',
      chainId: startup.chainId,
      registry: startup.registry,
      blockNumber: scanBlock.number,
      blockHash: scanBlock.hash,
      blockTimestamp: scanBlock.timestamp,
      scannedFrom: initialFrom <= initialTo ? initialFrom : null,
      scannedTo: initialFrom <= initialTo ? completedTo : null,
      chunksScanned,
      eventsFound: totalEvents,
    };
    onRecord(summary);
    return { startup, summary, eventsFound: totalEvents };
  }

  // Streaming poll loop with reorg detection, synchronized cursor updates, and clean AbortSignal shutdown.
  let lastProcessed = {
    number: startup.block.number,
    numberHex: startup.block.numberHex,
    hash: startup.block.hash,
  };
  keepProgress(startup.block);
  if (initialComplete && confirmed) refillAllowance();
  let pollsDone = 1;
  let failedScans = 0; // in a row

  while (pollsDone < maxPolls && !aborted()) {
    await sleepAbortable(cfg.pollMs, signal);
    if (aborted()) break;
    pollsDone++;
    confirmed = true;
    let slow = false;
    const startedAt = Date.now();
    const slowTimer = setInterval(() => {
      if (aborted()) return;
      slow = true;
      onRecord({
        type: 'error',
        code: 'POLL_SLOW',
        transient: true,
        message: `This poll has not finished after ${Math.round((Date.now() - startedAt) / 1000)} s; its alerts are late, and it gets no heartbeat`,
      });
    }, slowPollMs);

    try {
      const { block: head } = await agree(() => probeAndPin(clients, { expectedChainId: startup.chainId }));
      tip = head.number;

      // Check for reorg against lastProcessed block.
      let fetchedLast = null;
      if (lastProcessed.hash && head.number > lastProcessed.number) {
        fetchedLast = await agree(() => fetchVerifiedBlock(clients, lastProcessed.number));
      }
      const reorg = checkReorg({
        lastProcessed,
        currentBlock: head,
        fetchedLastBlock: fetchedLast,
        maxReorgDepth,
        knownHashAtHead: history.get(head.number) ?? null,
      });

      if (reorg.headBehind) {
        onRecord({
          type: 'alert',
          alert: 'HEAD_BEHIND',
          blockNumber: head.number,
          previousBlock: lastProcessed.number,
          message: `RPC head ${head.number} is behind block ${lastProcessed.number} on the same chain; waiting`,
        });
        continue;
      }

      if (reorg.reorg) {
        const fork = await agree(() => findForkPoint(head.number));
        // Always rewind at least maxReorgDepth; further when the fork point (or the end of our history) is lower.
        let rewind = reorg.rewindToBlock;
        if (fork && fork.number + 1n < rewind) rewind = fork.number + 1n;
        const oldest = [...history.keys()].reduce((m, n) => (m === null || n < m ? n : m), null);
        if (!fork && oldest !== null && oldest - depth < rewind) rewind = oldest > depth ? oldest - depth : 0n;
        // Clamp rewind against explicit numeric --from-block so we never scan earlier than requested.
        const effectiveRewind = cfg.fromBlock !== 'latest' && rewind < initialFrom ? initialFrom : rewind;
        onRecord({
          type: 'alert',
          alert: 'REORG_DETECTED',
          reason: reorg.reason,
          previousBlock: reorg.previousBlock,
          previousHash: reorg.previousHash,
          observedBlock: reorg.observedBlock,
          observedHash: reorg.observedHash,
          rewindToBlock: effectiveRewind,
          depth: reorg.depth + reorg.rewindToBlock - rewind,
          message: `Chain reorg detected (${reorg.reason}); rewinding scan cursor to block ${effectiveRewind}`,
        });
        if (!fork) {
          onRecord({
            type: 'alert',
            alert: 'REORG_DEEPER_THAN_HISTORY',
            transient: false,
            rewindToBlock: effectiveRewind,
            message: `Fork point is older than the tracked history; events before block ${effectiveRewind} may be missing, rescan earlier`,
          });
        }
        for (const n of [...history.keys()]) if (!fork || n > fork.number) history.delete(n);
        for (const [bondId, block] of closedBonds) {
          if (block >= effectiveRewind) {
            closedBonds.delete(bondId);
            recheck.add(bondId);
          }
        }
        for (const n of omittedBlocks) if (n >= effectiveRewind) omittedBlocks.delete(n);
        rewound = true; // the new chain may undo what an unchanged event led to
        if (enrich) seeded = false; // a bond closed before startup may be unbonding again on the new chain
        if (effectiveRewind < nextFrom) nextFrom = effectiveRewind;
        lastProcessed = fork ?? { number: effectiveRewind > 0n ? effectiveRewind - 1n : 0n, hash: null };
      }

      if (!seeded) await trySeed(head);
      await fillHistory(head); // before the scan, so a reorg during it is rewound too far rather than missed

      const before = totalEvents;
      const scannedFrom = nextFrom <= head.number ? nextFrom : null;

      if (scannedFrom !== null) {
        completedTo = null;
        prunedByLiveState = new Set();
        const narrow = omittedBlocks.size > 0 || failedScans >= DEFAULTS.escalateAfterPolls - 1;
        try {
          await scan(nextFrom, head.number, head, askOnce, narrow);
          failedScans = 0;
        } catch (e) {
          failedScans++;
          // Events up to `completedTo` are out: anchor the reorg check there, and re-read anything dropped on live state.
          if (completedTo !== null && completedTo > lastProcessed.number && history.has(completedTo)) {
            lastProcessed = { number: completedTo, hash: history.get(completedTo) };
          }
          for (const id of prunedByLiveState) recheck.add(id);
          keepProgress(head);
          throw e;
        }
        keepProgress(head);
        if (aborted()) break;
        rewound = false;
      }

      // Synchronize lastProcessed immediately with nextFrom BEFORE standalone unbonding refreshes,
      // so a transient enrichment error below can never desynchronize the block cursor and reorg anchor.
      lastProcessed = { number: head.number, numberHex: head.numberHex, hash: head.hash };

      await refreshUnbonding(head);

      if (!confirmed || slow) continue; // no heartbeat and no new allowance for a poll that was not read in full or in time
      refillAllowance();
      if (!cfg.quietHeartbeats) {
        onRecord({
          type: 'heartbeat',
          blockNumber: head.number,
          blockHash: head.hash,
          blockTimestamp: head.timestamp,
          scannedFrom,
          scannedTo: scannedFrom === null ? null : head.number,
          eventsFound: totalEvents - before,
        });
      }
    } catch (e) {
      // Already re-read as often as allowed (see `agree`): a disagreement always ends the watcher.
      if (e instanceof DisagreementError) throw e;
      if (aborted()) break;
      reportError(e);
    } finally {
      clearInterval(slowTimer);
    }
  }

  const result = { startup, eventsFound: totalEvents, pollsDone, trackedUnbondingCount: trackedUnbonding.size };
  if (aborted()) result.resumeFromBlock = restartFrom();
  return result;
}

/* ------------------------------------------------------------------ CLI entrypoint */

export const USAGE = [
  'PopperRegistry Hunter Watcher CLI (SPEC §7.3) - zero-dep, strictly read-only event watcher.',
  '',
  'Usage:',
  '  node tools/watch-bonds.mjs --rpc <url> --registry <0x...> [options]',
  '',
  'Required:',
  '  --rpc <url>                  Primary JSON-RPC URL (https://, or http:// for localhost / 127.0.0.1)',
  '  --registry <0x...>           PopperRegistry contract address (EIP-55 checksum enforced if mixed-case)',
  '',
  'Options:',
  '  --rpc2 <url>                 Optional second independent RPC URL (must be a different normalized host)',
  '  --from-block <n|latest>      Start block number or "latest" (default: latest)',
  '  --to-block <n>               End block number for bounded --once scans (requires --once and numeric --from-block)',
  '  --once                       Run one scan pass and exit (0 on clean pass, 1 on error/disagreement)',
  '  --poll-ms <ms>               Streaming poll interval in ms (default: 12000, min: 250)',
  '  --max-range <n>              Max eth_getLogs block span per request (default: 2000, range: 1..100000)',
  '  --forced-inclusion-s <sec>   L2 forced-inclusion delay in seconds; A11 warn window = value + 3600s (default: 86400s when omitted)',
  '  --json                       Emit compact NDJSON (one JSON object per line) to stdout',
  '  --quiet-heartbeats           Suppress periodic heartbeat lines in streaming mode',
  '  --help, -h                   Show this help message',
  '',
  'Follow mode also watches bonds already UNBONDING at startup (newest ' + DEFAULTS.maxSeedBonds + ' bonds at most). It prints only their number',
  '([SEED], or the "seed" record with --json) and names each one when its UNBONDING_SOON alert fires.',
  '--once reports only events inside the scanned block range.',
  `The logs of the newest ${DEFAULTS.maxReorgDepth} blocks are read again in every poll: "no logs" may only mean that an endpoint did not have`,
  'the block yet. --once reads each block one time, so use a --to-block that far below the head when they matter.',
  'BLOCK_DATA_OMITTED: one block could not be read in full (too large, timeout or server error); its BondMetadata was left',
  'out, all other events are shown.',
  'UNBONDING_TRACKING_CAPPED: more bonds are unbonding than can be watched; the earliest readyAt ones were dropped.',
  'ENDPOINTS_DIFFER: --rpc and --rpc2 gave different answers. Nothing from them is shown; follow mode asks both again, at',
  `most ${DEFAULTS.rereadDelaysMs.length} times and ${DEFAULTS.maxRereadMs / 1000} seconds until a poll is confirmed by both, then exits 1 with DISAGREEMENT.`,
  `A different chain id, registry code or protocol constant, a chain split more than ${DEFAULTS.maxReorgDepth} blocks deep, and any`,
  'difference with --once exit 1 at once.',
  `A heartbeat means that the whole poll was read within ${DEFAULTS.slowPollMs / 1000} seconds (and confirmed by both endpoints), except`,
  'BondMetadata of a block reported as BLOCK_DATA_OMITTED. A poll that takes longer goes on, but is reported as POLL_SLOW and',
  `gets no heartbeat. So an event is shown at most ${DEFAULTS.slowPollMs / 1000} s + --poll-ms + ${DEFAULTS.slowPollMs / 1000} s after both endpoints have its block, or an`,
  'error record, a HEAD_BEHIND alert or the exit says that something is wrong.',
  'After an exit, restart with --from-block <deploy block>, or the resumeFromBlock of the last record: missed events are',
  'printed again.',
  'REORG_DEEPER_THAN_HISTORY: the fork point is unknown, older events may be missing; rescan from an earlier block.',
  '',
  'Exit codes: 0 = clean pass/shutdown, 1 = runtime/RPC/disagreement error, 2 = CLI usage error.',
].join('\n');

export async function main(argv, io = {}) {
  const writeOut = io.writeOut || ((line) => process.stdout.write(line + '\n'));
  const writeErr = io.writeErr || ((line) => process.stderr.write(line + '\n'));
  const mkClient = io.mkClient || ((u) => new RpcClient(u));

  let args;
  try {
    args = parseArgs(argv);
  } catch (e) {
    writeErr(`error: ${sanitizeLine(e && e.message ? e.message : String(e), 240)}\n\n${USAGE}`);
    return 2;
  }

  if (args.help) {
    writeOut(USAGE);
    return 0;
  }

  let cfg;
  try {
    cfg = validateConfig(args);
  } catch (e) {
    writeErr(`error: ${sanitizeLine(e && e.message ? e.message : String(e), 240)}\n\n${USAGE}`);
    return 2;
  }

  const emit = (record) => {
    if (cfg.json) {
      writeOut(serializeNdjson(record));
    } else if (record.alert === 'ENDPOINTS_DIFFER') {
      writeErr(formatHumanRecord(record));
    } else {
      writeOut(formatHumanRecord(record));
    }
  };

  const ctl = new AbortController();
  let shutdownSignal = null;
  const onSig = (sig) => {
    shutdownSignal = sig;
    ctl.abort();
  };
  if (!cfg.once && !io.signal) {
    process.on('SIGINT', onSig);
    process.on('SIGTERM', onSig);
  }

  try {
    const result = await watchBonds(cfg, {
      mkClient,
      onRecord: emit,
      signal: io.signal || ctl.signal,
      warn: writeErr,
      ...(io.rereadDelaysMs ? { rereadDelaysMs: io.rereadDelaysMs } : {}),
    });
    if (shutdownSignal) {
      const rec = { type: 'shutdown', reason: shutdownSignal };
      if (result.resumeFromBlock !== undefined) rec.resumeFromBlock = result.resumeFromBlock;
      if (cfg.json) writeOut(serializeNdjson(rec));
      else writeErr(formatHumanRecord(rec));
    }
    return 0;
  } catch (e) {
    if (e instanceof DisagreementError) {
      const rec = {
        type: 'error',
        code: 'DISAGREEMENT',
        kind: e.kind,
        message: sanitizeErrorMessage(e, 240),
        detail: e.detail,
      };
      if (e.resumeFromBlock !== undefined) rec.resumeFromBlock = e.resumeFromBlock;
      if (cfg.json) writeOut(serializeNdjson(rec));
      writeErr(formatHumanRecord(rec));
      return 1;
    }
    const rec = {
      type: 'error',
      code: e instanceof RpcError ? 'RPC_ERROR' : 'ERROR',
      message: sanitizeErrorMessage(e, 240),
    };
    if (e && e.resumeFromBlock !== undefined) rec.resumeFromBlock = e.resumeFromBlock;
    if (cfg.json) writeOut(serializeNdjson(rec));
    writeErr(formatHumanRecord(rec));
    return 1;
  } finally {
    if (!cfg.once && !io.signal) {
      process.off('SIGINT', onSig);
      process.off('SIGTERM', onSig);
    }
  }
}

if (isMain(import.meta.url)) {
  if (/^(?:--help|-h)$/.test(process.argv[2])) ignoreClosedOutput();
  else stopOnClosedOutput();
  main(process.argv.slice(2)).then(
    (code) => void (process.exitCode = code),
    (e) => {
      process.stderr.write('error: ' + sanitizeUntrustedString(e && e.message ? e.message : String(e), 240).value + '\n');
      process.exitCode = 1;
    },
  );
}
