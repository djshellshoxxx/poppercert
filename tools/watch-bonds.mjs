#!/usr/bin/env node
// watch-bonds.mjs - zero-dependency, read-only open-source Hunter Watcher CLI for PopperRegistry (SPEC §7.3).
//
// Streams or scans all 7 key PopperRegistry lifecycle events from 1 or 2 independent JSON-RPC endpoints,
// verifies startup constants and multi-RPC agreement, enriches active bond events with live A10 hunter
// net payout, A11 dinner-bell UNBONDING_SOON alerts, verifier codehash integrity checks, and Phase-1
// verifier classification, and outputs either sanitized human-readable lines or compact NDJSON (--json).
//
// Strictly read-only: eth_chainId, eth_getBlockByNumber, eth_getCode, eth_call, eth_getLogs only.
// Zero private keys, zero signing, zero external npm dependencies.
//
// Exit codes: 0 = clean pass / clean shutdown, 1 = runtime / RPC / disagreement error, 2 = CLI usage error.
// Licence: MIT.

import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RpcClient, RpcError, validateRpcUrl, parseQuantity } from '../client/js/rpc.js';
import { REGISTRY_ABI } from '../client/js/registry-abi.js';
import { encodeCall, decodeOutputs, decode, topic0, AbiError } from '../client/js/abi.js';
import { hashCode, describeFailure } from '../client/js/registry.js';
import {
  STATE,
  stateName,
  computeHunterPayout,
  DEFAULT_UNBOND_WARN_SECONDS,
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
  forcedInclusionSeconds: DEFAULT_UNBOND_WARN_SECONDS, // 86400n (24h, matching client tiers.js / metrics.js)
  maxReorgDepth: 16n,
  maxBlockSkew: MAX_BLOCK_SKEW, // 12n
  maxLogsPerChunk: 50_000,
  maxUriLength: 256,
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

/** Host (with trailing DNS dots stripped, lower-cased) and explicit non-default port for same-host detection. */
export function normalizedHostKey(url) {
  try {
    const u = new URL(String(url).trim());
    const host = u.hostname.toLowerCase().replace(/\.+$/, '');
    return u.port ? `${host}:${u.port}` : host;
  } catch (_) {
    return hostKey(url);
  }
}

/**
 * Strip ANSI/VT100 terminal escape sequences (CSI, OSC, 8-bit CSI, 2-byte ESC) and pass through
 * `sanitizeLine` so untrusted on-chain text (such as `BondMetadata.uri`) can never inject terminal
 * control codes, fake newlines, bidi overrides, or invisible characters into human OR NDJSON output.
 */
// eslint-disable-next-line no-control-regex
const ANSI_ESCAPE_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-?]*[ -/]*[@-~]|\x9b[0-?]*[ -/]*[@-~]|\x1b[@-Z\\-_]/g;

export function sanitizeUntrustedString(raw, maxLen = DEFAULTS.maxUriLength) {
  const original = typeof raw === 'string' ? raw : '';
  const bounded = original.length > maxLen * 8 ? original.slice(0, maxLen * 8) : original;
  const stripped = bounded.replace(ANSI_ESCAPE_RE, '');
  const value = sanitizeLine(stripped, maxLen, { ascii: true });
  return { value, modified: value !== original };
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
 *  - rejects unknown flags, positional arguments, missing values, and duplicate flags.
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
      throw new Error(`unknown argument: ${token}`);
    }
    const key = token.slice(2);
    if (boolFlags.has(key)) {
      if (seen.has(key)) throw new Error(`duplicate flag: --${key}`);
      seen.add(key);
      out[key] = true;
      continue;
    }
    if (!valueFlags.has(key)) {
      throw new Error(`unknown argument: ${token}`);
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
      throw new Error(
        `--rpc2 shares the same host as --rpc (${host2}): two URLs on the same host are one source, not two independent endpoints`,
      );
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
      : DEFAULTS.forcedInclusionSeconds;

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
 * Evaluate A11 dinner-bell `UNBONDING_SOON` proximity for an UNBONDING bond.
 * Flags `soon = true` iff `state === STATE.UNBONDING` and `0 < unbondReadyAt - blockTimestamp <= forcedInclusionSeconds`.
 * @param {{state: bigint, unbondReadyAt: bigint, holdUntil?: bigint, blockTimestamp: bigint, forcedInclusionSeconds?: bigint}} p
 * @returns {{soon: boolean, remainingSeconds: bigint, settleReady: boolean, thresholdSeconds: bigint}}
 */
export function checkUnbondingSoon({
  state,
  unbondReadyAt,
  holdUntil = 0n,
  blockTimestamp,
  forcedInclusionSeconds = DEFAULTS.forcedInclusionSeconds,
}) {
  const threshold = typeof forcedInclusionSeconds === 'bigint' ? forcedInclusionSeconds : BigInt(forcedInclusionSeconds);
  if (state !== STATE.UNBONDING) {
    return { soon: false, remainingSeconds: 0n, settleReady: false, thresholdSeconds: threshold };
  }
  const diff = unbondReadyAt - blockTimestamp;
  const remainingSeconds = diff > 0n ? diff : 0n;
  const settleReady = blockTimestamp > unbondReadyAt && blockTimestamp > holdUntil;
  const soon = remainingSeconds > 0n && remainingSeconds <= threshold;
  return { soon, remainingSeconds, settleReady, thresholdSeconds: threshold };
}

/**
 * Compute live bond enrichment (A10 net hunter payout, A11 UNBONDING_SOON alert, verifier codehash integrity,
 * and Phase-1 verifier classification) from decoded on-chain state at a pinned block.
 */
export function computeBondEnrichment({
  bond,
  slashable,
  verifierCode,
  slashFeeBps = EXPECTED_CONSTANTS.SLASH_FEE_BPS,
  blockTimestamp,
  forcedInclusionSeconds = DEFAULTS.forcedInclusionSeconds,
}) {
  const alerts = [];

  const sharePayout = computeHunterPayout(bond.shares, slashFeeBps, bond.trancheBps);
  const slashableOk = Boolean(slashable && slashable.ok);
  const assetPayout = slashableOk
    ? computeHunterPayout(slashable.assets, slashFeeBps, bond.trancheBps)
    : null;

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
    holdUntil: bond.holdUntil,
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
    hunterBps: sharePayout.hunterBps,
    depthMultiplierBps: sharePayout.depthMultiplierBps,
    shares: bond.shares,
    principalAssets: bond.principalAssets,
    hunterNetShares: sharePayout.hunter,
    feeShares: sharePayout.fee,
    trancheShares: sharePayout.tranche,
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
    enrichment.unbondRemainingSeconds = unbond.remainingSeconds;
    enrichment.settleReady = unbond.settleReady;
  }

  return { enrichment, alerts };
}

/* ------------------------------------------------------------------ reorg detection */

/**
 * Pure reorg check comparing the previously processed `(blockNumber, blockHash)` against the newly observed chain head
 * and the current canonical block at `lastProcessed.number`.
 *
 * Returns `{ reorg: false }` when the chain extended cleanly, or `{ reorg: true, reason, previousBlock, previousHash,
 * observedBlock, observedHash, rewindToBlock, depth }` when the tip regressed or the block hash changed.
 */
export function checkReorg({
  lastProcessed,
  currentBlock,
  fetchedLastBlock = null,
  maxReorgDepth = DEFAULTS.maxReorgDepth,
}) {
  if (!lastProcessed || !lastProcessed.hash) {
    return { reorg: false };
  }
  const bound = typeof maxReorgDepth === 'bigint' ? maxReorgDepth : BigInt(maxReorgDepth);
  const clampRewind = (anchor) => {
    if (anchor <= bound) return 0n;
    return anchor - bound;
  };

  // Case 1: Chain tip regressed below last processed height.
  if (currentBlock.number < lastProcessed.number) {
    const rewindToBlock = clampRewind(currentBlock.number);
    const depth = currentBlock.number - rewindToBlock;
    return {
      reorg: true,
      reason: 'tip_height_regressed',
      previousBlock: lastProcessed.number,
      previousHash: lastProcessed.hash,
      observedBlock: currentBlock.number,
      observedHash: currentBlock.hash,
      rewindToBlock,
      depth,
    };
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
 * Validate, filter active (`!removed`) logs, sort deterministically by `(blockNumber, transactionIndex, logIndex)`,
 * and return canonicalized logs + fingerprint keys for exact multi-RPC comparison.
 */
export function canonicalizeLogs(rawLogs, expectedRegistryLower, range = null) {
  if (!Array.isArray(rawLogs)) {
    throw new RpcError('shape', 'eth_getLogs result is not an array');
  }
  if (rawLogs.length > DEFAULTS.maxLogsPerChunk) {
    throw new RpcError('size', `eth_getLogs returned ${rawLogs.length} logs (exceeds limit ${DEFAULTS.maxLogsPerChunk})`);
  }
  const active = [];
  for (const raw of rawLogs) {
    const norm = validateRawLog(raw, expectedRegistryLower, range);
    if (!norm.removed) active.push(norm);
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
  const blocks = await Promise.all(clients.map((c) => c.blockAt(tag)));
  if (blocks.some((b) => b.number !== blockNumber)) {
    throw new DisagreementError(
      'block_number',
      `RPC returned wrong block number for requested block ${blockNumber}: ${blocks.map((b) => b.number).join(' vs ')}`,
      { requested: blockNumber, returned: blocks.map((b) => b.number) },
    );
  }
  const ts = blocks[0].timestamp;
  if (blocks.some((b) => b.timestamp !== ts)) {
    throw new DisagreementError(
      'block_timestamp',
      `RPC endpoints disagree on timestamp at block ${blockNumber}: ${blocks.map((b) => b.timestamp).join(' vs ')}`,
      { blockNumber, timestamps: blocks.map((b) => b.timestamp) },
    );
  }
  const hashes = blocks.map((b) => b.hash);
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
    const decoded = [];
    for (let r = 0; r < items.length; r++) {
      const item = items[r];
      if (!item.ok) {
        throw new Error(`RPC #${r + 1} ${name}() failed: ${describeFailure(item.error)}`);
      }
      try {
        decoded.push(decodeOutputs(fn, item.data)[0]);
      } catch (e) {
        throw new Error(`RPC #${r + 1} ${name}() decode failed: ${describeFailure(e)}`);
      }
    }
    if (decoded.length > 1 && decoded.some((v) => v !== decoded[0])) {
      throw new DisagreementError(
        'constant',
        `RPC endpoints disagree on ${name}(): ${decoded.map((v) => v.toString()).join(' vs ')}`,
        { constant: name, values: decoded },
      );
    }
    const expected = EXPECTED_CONSTANTS[name];
    if (decoded[0] !== expected) {
      throw new Error(`registry constant ${name} is ${decoded[0]}, expected ${expected}`);
    }
    constants[name] = decoded[0];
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

/** Fetch & cross-check `eth_getLogs` for one chunk across 1 or 2 RPCs. */
async function fetchChunkLogs(clients, registryLower, chunk) {
  const filter = {
    address: registryLower,
    fromBlock: '0x' + chunk.fromBlock.toString(16),
    toBlock: '0x' + chunk.toBlock.toString(16),
    topics: [ALL_TOPIC0S],
  };
  const perRpc = await Promise.all(
    clients.map(async (c) => canonicalizeLogs(await c.request('eth_getLogs', [filter]), registryLower, chunk)),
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
      throw new Error(`getBond(${id}) failed: ${describeFailure(bondFailed.error)}`);
    }
    if (bondItems.length > 1 && bondItems.some((x) => x.data !== bondItems[0].data)) {
      throw new DisagreementError(
        'bond_state',
        `RPC endpoints disagree on getBond(${id}) at block ${block.number}`,
        { bondId: id, blockNumber: block.number },
      );
    }
    const bond = decodeOutputs(FN_GET_BOND, bondItems[0].data)[0];

    // Cross-check slashableAssets across all RPCs (reverts must also agree; transient errors propagate as RpcError).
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
        throw new DisagreementError(
          'bond_state',
          `RPC endpoints disagree on slashableAssets(${id}) at block ${block.number}`,
          { bondId: id, blockNumber: block.number },
        );
      }
      const [ok, assets] = decodeOutputs(FN_SLASHABLE_ASSETS, slashItems[0].data);
      slashable = { ok, assets };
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
      throw new Error(`eth_getCode(${addr}) failed: ${describeFailure(failed.error)}`);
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
 * Scan `[fromBlock, toBlock]` in `<= maxRange` chunks, decode all 7 lifecycle events, and enrich qualifying
 * events with live bond state at `pinnedBlock`.
 */
export async function scanRange({
  clients,
  registry,
  fromBlock,
  toBlock,
  maxRange = DEFAULTS.maxRange,
  pinnedBlock,
  slashFeeBps = EXPECTED_CONSTANTS.SLASH_FEE_BPS,
  forcedInclusionSeconds = DEFAULTS.forcedInclusionSeconds,
  enrich = true,
}) {
  const registryLower = registry.toLowerCase();
  const chunks = splitBlockRanges(fromBlock, toBlock, maxRange);
  const events = [];

  for (const chunk of chunks) {
    const logs = await fetchChunkLogs(clients, registryLower, chunk);
    for (const log of logs) {
      const ev = decodeEventLog(log, registryLower);
      if (ev) events.push(ev);
    }
  }

  if (enrich && events.length > 0) {
    const toEnrichIds = events.filter((e) => ENRICHED_EVENT_NAMES.has(e.event)).map((e) => e.bondId);
    const enrichById = await fetchEnrichmentBatch(
      clients,
      registryLower,
      toEnrichIds,
      pinnedBlock,
      slashFeeBps,
      forcedInclusionSeconds,
    );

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
  } else if (!enrich) {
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
        if (prox.soon) ev.alerts.push('UNBONDING_SOON');
      }
    }
  }

  return { events, chunksScanned: chunks.length };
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
      return `[STARTUP] PopperRegistry ${rec.registry} | chain=${rec.chainId} | block=${rec.blockNumber}${hashPart} | sources=${rec.sources} (${rec.rpcHosts.join(', ')}) | slashFee=${rec.constants.SLASH_FEE_BPS}bps maxTranche=${rec.constants.MAX_TRANCHE_BPS}bps | A11_window=${rec.forcedInclusionSeconds}s`;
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
          parts.push(`uri="${a.uri}"`);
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
        parts.push(`hunterNetShares=${enr.hunterNetShares}`);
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
        return `[ALERT] REORG_DETECTED (${rec.reason}): block ${rec.previousBlock} (${shortHex(rec.previousHash, 10, 6)}) -> observed block ${rec.observedBlock} (${shortHex(rec.observedHash, 10, 6)}); rewinding to block ${rec.rewindToBlock}`;
      }
      if (rec.alert === 'UNBONDING_SOON') {
        return `[ALERT] UNBONDING_SOON bond=#${rec.bondId} | remaining=${formatDuration(BigInt(rec.unbondRemainingSeconds))} | readyAt=${rec.unbondReadyAt} | hunterNetShares=${rec.hunterNetShares}`;
      }
      return `[ALERT] ${sanitizeLine(String(rec.alert || 'UNKNOWN'), 60)}: ${sanitizeLine(String(rec.message || ''), 200)}`;
    case 'heartbeat':
      return `[HEARTBEAT] block=${rec.blockNumber} | range=${rec.scannedFrom ?? '-'}..${rec.scannedTo ?? '-'} | events=${rec.eventsFound}`;
    case 'summary':
      return `[DONE] block=${rec.blockNumber} | range=${rec.scannedFrom ?? '-'}..${rec.scannedTo ?? '-'} | chunks=${rec.chunksScanned} | events=${rec.eventsFound}`;
    case 'error':
      return `[ERROR] ${rec.code}${rec.kind ? ` (${rec.kind})` : ''}: ${sanitizeLine(String(rec.message || ''), 240)}`;
    case 'shutdown':
      return `[SHUTDOWN] ${sanitizeLine(String(rec.reason || 'stopped'), 80)}`;
    default:
      return sanitizeLine(serializeNdjson(rec), 300);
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
  } = hooks;

  const clients = cfg.rpcs.map((u) => mkClient(u));
  const startup = await verifyStartup(clients, cfg.registry);

  let initialFrom = cfg.fromBlock === 'latest' ? startup.block.number : cfg.fromBlock;
  let initialTo = cfg.toBlock !== null ? cfg.toBlock : startup.block.number;

  if (cfg.toBlock !== null && cfg.toBlock > startup.block.number) {
    throw new Error(`--to-block (${cfg.toBlock}) exceeds current pinned head (${startup.block.number})`);
  }

  const scanBlock =
    cfg.toBlock !== null && cfg.toBlock < startup.block.number
      ? await fetchVerifiedBlock(clients, cfg.toBlock)
      : startup.block;

  onRecord({
    type: 'startup',
    chainId: startup.chainId,
    registry: startup.registry,
    registryCodehash: startup.registryCodehash,
    blockNumber: startup.block.number,
    blockHash: startup.block.hash,
    blockTimestamp: startup.block.timestamp,
    sources: startup.sources,
    rpcHosts: cfg.rpcHosts,
    constants: startup.constants,
    forcedInclusionSeconds: cfg.forcedInclusionSeconds,
    fromBlock: initialFrom,
    toBlock: cfg.toBlock,
    once: cfg.once,
  });

  // Track UNBONDING bonds seen during streaming so we can also fire standalone UNBONDING_SOON alerts
  // if a bond enters the A11 window on a later poll with no new log emitted.
  const trackedUnbonding = new Map(); // bondId -> { readyAt, alerted }

  const trackEvents = (events) => {
    for (const ev of events) {
      if (ev.event === 'UnbondingStarted') {
        const alreadyAlerted = Array.isArray(ev.alerts) && ev.alerts.includes('UNBONDING_SOON');
        trackedUnbonding.set(ev.bondId, { readyAt: ev.args.readyAt, alerted: alreadyAlerted });
      } else if (ev.event === 'BondFalsified' || ev.event === 'BondWithdrawn') {
        trackedUnbonding.delete(ev.bondId);
      }
    }
  };

  // Initial scan pass.
  let totalEvents = 0;
  let chunksScanned = 0;
  if (initialFrom <= initialTo) {
    const res = await scanRange({
      clients,
      registry: cfg.registry,
      fromBlock: initialFrom,
      toBlock: initialTo,
      maxRange: cfg.maxRange,
      pinnedBlock: scanBlock,
      slashFeeBps: startup.constants.SLASH_FEE_BPS,
      forcedInclusionSeconds: cfg.forcedInclusionSeconds,
      enrich,
    });
    chunksScanned = res.chunksScanned;
    totalEvents += res.events.length;
    for (const ev of res.events) onRecord(ev);
    trackEvents(res.events);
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
      scannedTo: initialFrom <= initialTo ? initialTo : null,
      chunksScanned,
      eventsFound: totalEvents,
    };
    onRecord(summary);
    return { startup, summary, eventsFound: totalEvents };
  }

  // Streaming poll loop with reorg detection & clean AbortSignal shutdown.
  let lastProcessed = {
    number: startup.block.number,
    numberHex: startup.block.numberHex,
    hash: startup.block.hash,
  };
  let nextFrom = initialFrom > startup.block.number ? initialFrom : startup.block.number + 1n;
  let pollsDone = 1;

  while (pollsDone < maxPolls && !(signal && signal.aborted)) {
    await sleepAbortable(cfg.pollMs, signal);
    if (signal && signal.aborted) break;
    pollsDone++;

    try {
      const { block: head } = await probeAndPin(clients, { expectedChainId: startup.chainId });

      // Check for reorg against lastProcessed block hash.
      let fetchedLast = null;
      if (lastProcessed.hash && head.number > lastProcessed.number) {
        fetchedLast = await fetchVerifiedBlock(clients, lastProcessed.number);
      }
      const reorg = checkReorg({
        lastProcessed,
        currentBlock: head,
        fetchedLastBlock: fetchedLast,
        maxReorgDepth,
      });

      if (reorg.reorg) {
        onRecord({
          type: 'alert',
          alert: 'REORG_DETECTED',
          reason: reorg.reason,
          previousBlock: reorg.previousBlock,
          previousHash: reorg.previousHash,
          observedBlock: reorg.observedBlock,
          observedHash: reorg.observedHash,
          rewindToBlock: reorg.rewindToBlock,
          depth: reorg.depth,
          message: `Chain reorg detected (${reorg.reason}); rewinding scan cursor to block ${reorg.rewindToBlock}`,
        });
        nextFrom = reorg.rewindToBlock;
      }

      let pollEvents = 0;
      const scannedFrom = nextFrom <= head.number ? nextFrom : null;
      const scannedTo = nextFrom <= head.number ? head.number : null;

      if (nextFrom <= head.number) {
        const res = await scanRange({
          clients,
          registry: cfg.registry,
          fromBlock: nextFrom,
          toBlock: head.number,
          maxRange: cfg.maxRange,
          pinnedBlock: head,
          slashFeeBps: startup.constants.SLASH_FEE_BPS,
          forcedInclusionSeconds: cfg.forcedInclusionSeconds,
          enrich,
        });
        pollEvents = res.events.length;
        totalEvents += pollEvents;
        for (const ev of res.events) onRecord(ev);
        trackEvents(res.events);
        nextFrom = head.number + 1n;
      }

      // Check tracked UNBONDING bonds that have newly crossed into the A11 UNBONDING_SOON window.
      if (enrich && trackedUnbonding.size > 0) {
        const candidates = [];
        for (const [bondId, meta] of trackedUnbonding.entries()) {
          if (meta.alerted) continue;
          const prox = checkUnbondingSoon({
            state: STATE.UNBONDING,
            unbondReadyAt: meta.readyAt,
            blockTimestamp: head.timestamp,
            forcedInclusionSeconds: cfg.forcedInclusionSeconds,
          });
          if (prox.soon) candidates.push(bondId);
        }
        if (candidates.length > 0) {
          const live = await fetchEnrichmentBatch(
            clients,
            cfg.registry,
            candidates,
            head,
            startup.constants.SLASH_FEE_BPS,
            cfg.forcedInclusionSeconds,
          );
          for (const bondId of candidates) {
            const entry = live.get(bondId);
            if (!entry) continue;
            if (entry.enrichment.state !== 'UNBONDING') {
              trackedUnbonding.delete(bondId);
              continue;
            }
            if (entry.alerts.includes('UNBONDING_SOON')) {
              const meta = trackedUnbonding.get(bondId);
              if (meta) meta.alerted = true;
              onRecord({
                type: 'alert',
                alert: 'UNBONDING_SOON',
                bondId,
                blockNumber: head.number,
                blockTimestamp: head.timestamp,
                unbondReadyAt: entry.enrichment.unbondReadyAt,
                unbondRemainingSeconds: entry.enrichment.unbondRemainingSeconds,
                hunterNetShares: entry.enrichment.hunterNetShares,
                hunterNetAssets: entry.enrichment.hunterNetAssets,
                trancheBps: entry.enrichment.trancheBps,
                message: `Bond #${bondId} is within the A11 unbonding warning window (${entry.enrichment.unbondRemainingSeconds}s remaining)`,
              });
            }
          }
        }
      }

      lastProcessed = { number: head.number, numberHex: head.numberHex, hash: head.hash };

      if (!cfg.quietHeartbeats) {
        onRecord({
          type: 'heartbeat',
          blockNumber: head.number,
          blockHash: head.hash,
          blockTimestamp: head.timestamp,
          scannedFrom,
          scannedTo,
          eventsFound: pollEvents,
        });
      }
    } catch (e) {
      // Disagreements between two RPC endpoints ALWAYS hard-fail immediately.
      if (e instanceof DisagreementError) throw e;
      onRecord({
        type: 'error',
        code: e instanceof RpcError ? 'RPC_ERROR' : 'POLL_ERROR',
        transient: true,
        message: describeFailure(e),
      });
    }
  }

  return { startup, eventsFound: totalEvents, pollsDone };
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
  '  --forced-inclusion-s <sec>   A11 UNBONDING_SOON threshold in seconds (default: 86400)',
  '  --json                       Emit compact NDJSON (one JSON object per line) to stdout',
  '  --quiet-heartbeats           Suppress periodic heartbeat lines in streaming mode',
  '  --help, -h                   Show this help message',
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
    writeErr(`error: ${e.message}\n\n${USAGE}`);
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
    writeErr(`error: ${e.message}\n\n${USAGE}`);
    return 2;
  }

  const emit = (record) => {
    if (cfg.json) {
      writeOut(serializeNdjson(record));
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
    await watchBonds(cfg, {
      mkClient,
      onRecord: emit,
      signal: io.signal || ctl.signal,
    });
    if (shutdownSignal) {
      const rec = { type: 'shutdown', reason: shutdownSignal };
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
        message: sanitizeLine(e.message, 240),
        detail: e.detail,
      };
      if (cfg.json) writeOut(serializeNdjson(rec));
      writeErr(formatHumanRecord(rec));
      return 1;
    }
    const rec = {
      type: 'error',
      code: e instanceof RpcError ? 'RPC_ERROR' : 'ERROR',
      message: describeFailure(e),
    };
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

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then(
    (code) => void (process.exitCode = code),
    (e) => {
      process.stderr.write('error: ' + sanitizeLine(e && e.message ? e.message : String(e), 240) + '\n');
      process.exitCode = 1;
    },
  );
}
