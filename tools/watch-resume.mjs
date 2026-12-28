#!/usr/bin/env node
// watch-resume.mjs - durable checkpointing, offline reorg reconciliation, and fail-closed health checks for watch-bonds.
//
// Wraps tools/watch-bonds.mjs (read-only Hunter Watcher) without modifying it:
//  - `run`: loads & verifies an existing checkpoint (or initializes one and checks deployment coverage via pinned-source.mjs),
//    reconciles saved block hashes against ALL RPC endpoints (failing closed on DisagreementError), emits a structured
//    RESTART_REORG alert and trims orphaned hashes when a reorg occurred while offline, streams watchBonds records while
//    persisting checkpoints atomically (temp file + fsync + rename, mode 0600), and backfills reorg-window hashes on exit.
//  - `status`: strictly parses the checkpoint (rejecting duplicate keys, symlinks, corruption, and schema violations),
//    optionally cross-checks live head lag and canonical block hash across all RPC endpoints, and exits 0 ONLY when healthy.
//
// Strictly read-only on chain: zero private keys, zero signing, zero external npm dependencies.
// Exit codes: 0 = clean pass / healthy, 1 = unhealthy / runtime / RPC / checkpoint / disagreement error, 2 = CLI usage error.
// In no audit wave: needs an owner decision before real use. Licence: MIT.

import { parseAddress } from '../client/js/address.js';
import { sanitizeLine, shortHex } from '../client/js/format.js';
import { describeFailure } from '../client/js/registry.js';
import { RpcClient, RpcError, validateRpcUrl } from '../client/js/rpc.js';
import { hostKey } from '../client/js/sources.js';
import {
  CheckpointError,
  DEFAULT_MAX_AGE_SECONDS,
  DEFAULT_MAX_HASH_HISTORY,
  DEFAULT_MAX_LAG_BLOCKS,
  MAX_STORED_HASHES,
  applyReconciliation,
  applyWatcherRecord,
  createCheckpoint,
  evaluateHealth,
  fillCheckpointHashes,
  loadCheckpoint,
  readCanonicalBlock,
  readCanonicalHead,
  reconcileCheckpoint,
  saveCheckpoint,
} from './lib/checkpoint.mjs';
import { ignoreClosedOutput, stopOnClosedOutput } from './lib/closed-output.mjs';
import { isMain } from './lib/is-main.mjs';
import { coversDeployment } from './lib/pinned-source.mjs';
import {
  DEFAULTS,
  DisagreementError,
  formatHumanRecord,
  sanitizeUntrustedString,
  serializeNdjson,
  watchBonds,
} from './watch-bonds.mjs';

export const AUDIT_NOTE = 'In no audit wave: needs an owner decision before real use.';

const MAX_UINT64 = (1n << 64n) - 1n;
const MAX_UINT40 = (1n << 40n) - 1n;
const MAX_REORG_DEPTH_LIMIT = 4095n;
const MAX_AGE_SECONDS_LIMIT = 31_536_000n;

export class UsageError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UsageError';
  }
}

export const USAGE = [
  'watch-resume: durable checkpointing, restart reorg reconciliation, and health checks for watch-bonds.',
  '',
  'Usage:',
  '  node tools/watch-resume.mjs run --checkpoint <file> --rpc <url> [--rpc2 <url>] --registry <0x..>',
  '    [--chain <id>] [--from-block <n|latest>] [--poll-ms <ms>] [--max-reorg-depth <n>]',
  '    [--max-range <n>] [--forced-inclusion-s <sec>] [--once] [--json]',
  '',
  '  node tools/watch-resume.mjs status --checkpoint <file> --registry <0x..>',
  '    [--chain <id>] [--rpc <url> [--rpc2 <url>]] [--max-age-s <sec>] [--max-lag-blocks <n>]',
  '    [--allow-partial-history] [--json]',
  '',
  'Subcommands:',
  '  run       Initialize or resume watcher from a durable checkpoint, reconciling offline reorgs.',
  '  status    Evaluate checkpoint completeness, freshness, and optional live canonical chain agreement.',
  '',
  'Common options:',
  '  --checkpoint <file>          Path to durable JSON checkpoint file (regular file, no symlinks)',
  '  --registry <0x..>            PopperRegistry contract address (EIP-55 checksum enforced if mixed-case)',
  '  --chain <id>                 Optional expected chain ID',
  '  --rpc <url>                  Primary JSON-RPC URL (https://, or http:// for localhost / 127.0.0.1)',
  '  --rpc2 <url>                 Optional second independent RPC URL (must use a distinct normalized host)',
  '  --json                       Emit NDJSON stream (run) or single JSON object (status / errors)',
  '  --help, -h                   Show this help message',
  '',
  'Run options:',
  '  --from-block <n|latest>      Origin start block for a fresh checkpoint (must match existing if given)',
  `  --poll-ms <ms>               Streaming poll interval in ms (default: ${DEFAULTS.pollMs}, min: ${DEFAULTS.minPollMs})`,
  `  --max-reorg-depth <n>        Reorg lookback window in blocks (default: ${DEFAULTS.maxReorgDepth}, max: ${MAX_REORG_DEPTH_LIMIT})`,
  `  --max-range <n>              Max eth_getLogs block span per request (default: ${DEFAULTS.maxRange})`,
  '  --forced-inclusion-s <sec>   L2 forced-inclusion delay in seconds (A11 warn window = value + 3600s)',
  '  --once                       Run one scan pass, update checkpoint, and exit',
  '',
  'Status options:',
  `  --max-age-s <sec>            Maximum allowed age of last confirmed heartbeat (default: ${DEFAULT_MAX_AGE_SECONDS})`,
  `  --max-lag-blocks <n>         Maximum allowed block lag behind live head (default: ${DEFAULT_MAX_LAG_BLOCKS})`,
  '  --allow-partial-history      Do not fail status when coversDeployment is false or null',
  '',
  'Exit codes: 0 = clean pass / healthy, 1 = unhealthy / runtime / RPC / checkpoint / disagreement error, 2 = usage error.',
  AUDIT_NOTE,
].join('\n');

/* ------------------------------------------------------------------ strict argument parsing */

function parseIntBound(raw, flag, { min = 0n, max = MAX_UINT64, allowHex = false } = {}) {
  const s = typeof raw === 'string' ? raw.trim() : '';
  const re = allowHex ? /^(?:0x[0-9a-fA-F]+|0|[1-9][0-9]*)$/ : /^(?:0|[1-9][0-9]*)$/;
  if (!re.test(s)) {
    throw new UsageError(`${flag} must be a non-negative integer`);
  }
  const v = BigInt(s);
  if (v < min || v > max) {
    throw new UsageError(`${flag} must be between ${min} and ${max}`);
  }
  return v;
}

const runValueFlags = new Set([
  'checkpoint',
  'rpc',
  'rpc2',
  'registry',
  'chain',
  'from-block',
  'poll-ms',
  'max-reorg-depth',
  'max-range',
  'forced-inclusion-s',
]);
const runBoolFlags = new Set(['once', 'json', 'help']);

const statusValueFlags = new Set([
  'checkpoint',
  'registry',
  'chain',
  'rpc',
  'rpc2',
  'max-age-s',
  'max-lag-blocks',
]);
const statusBoolFlags = new Set(['allow-partial-history', 'json', 'help']);

/**
 * Parse CLI arguments strictly for `watch-resume`. Never echoes unknown flags or raw values
 * (so pasted secrets, API keys, or private keys can never leak into error output).
 */
export function parseArgs(argv) {
  if (!Array.isArray(argv) || argv.length === 0) {
    throw new UsageError('expected subcommand: run or status (see --help)');
  }

  if (argv.length === 1 && (argv[0] === '--help' || argv[0] === '-h')) {
    return { command: null, help: true, json: false };
  }

  const command = argv[0];
  if (command !== 'run' && command !== 'status') {
    throw new UsageError('unknown subcommand at position 1 (expected run or status)');
  }

  const valueFlags = command === 'run' ? runValueFlags : statusValueFlags;
  const boolFlags = command === 'run' ? runBoolFlags : statusBoolFlags;
  const seen = new Set();
  const out = { command, help: false, json: false };

  for (let i = 1; i < argv.length; i++) {
    const token = argv[i];
    if (token === '-h') {
      if (seen.has('help')) throw new UsageError('duplicate flag: --help');
      seen.add('help');
      out.help = true;
      continue;
    }
    if (typeof token !== 'string' || !token.startsWith('--')) {
      throw new UsageError(`unknown argument at position ${i + 1}`);
    }
    const key = token.slice(2);
    if (boolFlags.has(key)) {
      if (seen.has(key)) throw new UsageError(`duplicate flag: --${key}`);
      seen.add(key);
      out[key] = true;
      continue;
    }
    if (!valueFlags.has(key)) {
      // Never echo the unknown flag name or value: it could be a pasted secret or flag=secret.
      throw new UsageError(`unknown argument at position ${i + 1}`);
    }
    if (seen.has(key)) {
      throw new UsageError(`duplicate flag: --${key}`);
    }
    if (i + 1 >= argv.length) {
      throw new UsageError(`missing value for --${key}`);
    }
    const rawVal = argv[++i];
    const trimmed = typeof rawVal === 'string' ? rawVal.trim() : '';
    if (trimmed === '') {
      throw new UsageError(`empty value for --${key}`);
    }
    seen.add(key);
    out[key] = trimmed;
  }

  return out;
}

function validateRpcs(rpcRaw, rpc2Raw, required) {
  if (!rpcRaw) {
    if (rpc2Raw) throw new UsageError('--rpc2 requires --rpc');
    if (required) throw new UsageError('--rpc is required');
    return [];
  }
  let rpc1;
  try {
    rpc1 = validateRpcUrl(rpcRaw).toString();
  } catch (e) {
    throw new UsageError(sanitizeLine(e.message, 160));
  }
  const rpcs = [rpc1];
  if (rpc2Raw) {
    let rpc2;
    try {
      rpc2 = validateRpcUrl(rpc2Raw).toString();
    } catch (e) {
      throw new UsageError(sanitizeLine(e.message, 160));
    }
    if (rpc2 === rpc1 || hostKey(rpc2) === hostKey(rpc1)) {
      // Do not echo the host: some RPC providers embed API keys in subdomains.
      throw new UsageError(
        '--rpc2 shares the same host as --rpc: two URLs on the same host are one source, not two independent endpoints',
      );
    }
    rpcs.push(rpc2);
  }
  return rpcs;
}

/** Validate parsed CLI flags into a normalized `run` or `status` configuration. */
export function validateParsed(parsed) {
  if (parsed.help) return { help: true, json: Boolean(parsed.json) };

  const checkpoint = typeof parsed.checkpoint === 'string' ? parsed.checkpoint.trim() : '';
  if (!checkpoint) throw new UsageError('--checkpoint is required');

  const regRaw = typeof parsed.registry === 'string' ? parsed.registry.trim() : '';
  if (!regRaw) throw new UsageError('--registry is required');
  const pa = parseAddress(regRaw);
  if (!pa.ok) throw new UsageError(`--registry: ${pa.error}`);

  const chainId =
    parsed.chain !== undefined ? parseIntBound(parsed.chain, '--chain', { min: 0n, max: MAX_UINT64 }) : null;
  const json = Boolean(parsed.json);

  if (parsed.command === 'run') {
    const rpcs = validateRpcs(parsed.rpc, parsed.rpc2, true);
    let fromBlock = null;
    if (parsed['from-block'] !== undefined) {
      const fb = parsed['from-block'].trim();
      if (fb.toLowerCase() === 'latest') {
        fromBlock = 'latest';
      } else {
        fromBlock = parseIntBound(fb, '--from-block', { min: 0n, max: MAX_UINT64, allowHex: true });
      }
    }
    const pollMs =
      parsed['poll-ms'] !== undefined
        ? Number(
            parseIntBound(parsed['poll-ms'], '--poll-ms', {
              min: BigInt(DEFAULTS.minPollMs),
              max: BigInt(DEFAULTS.maxPollMs),
            }),
          )
        : DEFAULTS.pollMs;
    const maxReorgDepth =
      parsed['max-reorg-depth'] !== undefined
        ? parseIntBound(parsed['max-reorg-depth'], '--max-reorg-depth', { min: 0n, max: MAX_REORG_DEPTH_LIMIT })
        : DEFAULTS.maxReorgDepth;
    const maxRange =
      parsed['max-range'] !== undefined
        ? Number(
            parseIntBound(parsed['max-range'], '--max-range', {
              min: BigInt(DEFAULTS.minMaxRange),
              max: BigInt(DEFAULTS.maxMaxRange),
            }),
          )
        : DEFAULTS.maxRange;
    const forcedInclusionSeconds =
      parsed['forced-inclusion-s'] !== undefined
        ? parseIntBound(parsed['forced-inclusion-s'], '--forced-inclusion-s', { min: 0n, max: MAX_UINT40 })
        : null;

    return {
      command: 'run',
      checkpoint,
      rpcs,
      registry: pa.address,
      registryChecksum: pa.checksum,
      chainId,
      fromBlock,
      pollMs,
      maxReorgDepth,
      maxRange,
      forcedInclusionSeconds,
      once: Boolean(parsed.once),
      json,
    };
  }

  // status
  const rpcs = validateRpcs(parsed.rpc, parsed.rpc2, false);
  const maxAgeSeconds =
    parsed['max-age-s'] !== undefined
      ? Number(parseIntBound(parsed['max-age-s'], '--max-age-s', { min: 0n, max: MAX_AGE_SECONDS_LIMIT }))
      : DEFAULT_MAX_AGE_SECONDS;
  const maxLagBlocks =
    parsed['max-lag-blocks'] !== undefined
      ? parseIntBound(parsed['max-lag-blocks'], '--max-lag-blocks', { min: 0n, max: MAX_UINT64 })
      : DEFAULT_MAX_LAG_BLOCKS;

  return {
    command: 'status',
    checkpoint,
    rpcs,
    registry: pa.address,
    registryChecksum: pa.checksum,
    chainId,
    maxAgeSeconds,
    maxLagBlocks,
    allowPartialHistory: Boolean(parsed['allow-partial-history']),
    json,
  };
}

/* ------------------------------------------------------------------ formatting & safe errors */

function safeErrorText(err) {
  if (err instanceof UsageError || err instanceof CheckpointError || err instanceof DisagreementError) {
    return sanitizeUntrustedString(err.message, 240).value;
  }
  if (err instanceof RpcError) {
    return sanitizeUntrustedString(describeFailure(err), 240).value;
  }
  return sanitizeUntrustedString(err && err.message ? err.message : String(err), 240).value;
}

function buildRestartReorgAlert(rec, originFromBlock) {
  const isDeep = rec.status === 'deep_reorg';
  const depth = rec.forkPoint
    ? rec.previousBlock - rec.forkPoint.number
    : rec.previousBlock - BigInt(originFromBlock);
  return {
    type: 'alert',
    alert: 'RESTART_REORG',
    transient: false,
    reason: isDeep ? 'restart_deep_reorg' : 'restart_reorg',
    previousBlock: rec.previousBlock,
    previousHash: rec.previousHash,
    observedBlock: rec.observedBlock,
    observedHash: rec.observedHash,
    rewindToBlock: rec.resumeFromBlock,
    depth: depth >= 0n ? depth : 0n,
    message: isDeep
      ? `Offline reorg deeper than tracked checkpoint history (previous block ${rec.previousBlock}); rescanning from originFromBlock ${rec.resumeFromBlock}`
      : `Offline reorg detected on restart (previous block ${rec.previousBlock}, forkPoint ${rec.forkPoint.number}); rewinding to block ${rec.resumeFromBlock}`,
  };
}

function formatStatusHuman(report) {
  const lines = [];
  lines.push(`STATUS: ${report.healthy ? 'HEALTHY' : 'UNHEALTHY'}`);
  if (report.chainId !== undefined && report.chainId !== null) {
    lines.push(`  chainId:          ${report.chainId}`);
  }
  if (report.registry) {
    lines.push(`  registry:         ${report.registry}`);
  }
  const c = report.coverage;
  if (c) {
    lines.push(
      `  coverage:         originFromBlock=${c.originFromBlock ?? '-'} coversDeployment=${String(c.coversDeployment)} unbondingSeeded=${String(c.unbondingSeeded)} omittedBlocks=${c.omittedBlocks.length} reorgOverflow=${String(c.reorgOverflow)} reorgsSeen=${c.reorgsSeen}`,
    );
  }
  if (report.lastProcessed) {
    const h = report.lastProcessed.hash ? shortHex(report.lastProcessed.hash, 10, 6) : 'none';
    lines.push(
      `  lastProcessed:    block=${report.lastProcessed.number} hash=${h} timestamp=${report.lastProcessed.timestamp}`,
    );
  } else {
    lines.push('  lastProcessed:    none');
  }
  lines.push(`  resumeFromBlock:  ${report.resumeFromBlock ?? '-'}`);
  const f = report.freshness;
  if (f) {
    const agePart = f.ageSeconds !== null ? `${f.ageSeconds}s (max ${f.maxAgeSeconds}s)` : 'none';
    const headPart =
      f.headBlock !== null
        ? ` | head=${f.headBlock} lag=${f.lagBlocks} (max ${f.maxLagBlocks}) canonicalHashMatch=${String(f.canonicalHashMatch)}`
        : ' | liveRpc=offline';
    lines.push(`  freshness:        heartbeat=${f.lastHeartbeatAt ?? 'none'} age=${agePart}${headPart}`);
  }
  if (report.reasons && report.reasons.length > 0) {
    lines.push('  reasons:');
    for (const r of report.reasons) {
      lines.push(`    - ${sanitizeLine(r, 240)}`);
    }
  }
  lines.push(AUDIT_NOTE);
  return lines.join('\n');
}

/* ------------------------------------------------------------------ subcommand handlers */

/**
 * Execute `watch-resume run`: load or initialize checkpoint, reconcile against canonical chain,
 * stream watchBonds while atomically persisting checkpoint updates, and backfill reorg-window hashes on exit.
 */
export async function runWatcher(cfg, io = {}) {
  const writeOut = io.writeOut || ((line) => process.stdout.write(line + '\n'));
  const writeErr = io.writeErr || ((line) => process.stderr.write(line + '\n'));
  const mkClient = io.mkClient || ((u) => new RpcClient(u));
  const now = io.now || (() => Date.now());
  const maxHashHistory = Math.min(
    MAX_STORED_HASHES,
    Math.max(io.maxHashHistory ?? DEFAULT_MAX_HASH_HISTORY, Number(cfg.maxReorgDepth) + 1),
  );

  const emit = (record) => {
    if (cfg.json) {
      writeOut(serializeNdjson(record));
    } else if (record.alert === 'ENDPOINTS_DIFFER') {
      writeErr(formatHumanRecord(record));
    } else {
      writeOut(formatHumanRecord(record));
    }
  };

  // Dedicated clients for checkpoint reconciliation / coverage / backfill (watchBonds constructs its own via mkClient).
  const checkClients = cfg.rpcs.map((u) => mkClient(u));
  const existing = loadCheckpoint(cfg.checkpoint, {
    chainId: cfg.chainId,
    registry: cfg.registryChecksum,
  });

  let state;
  let startFromBlock;

  if (existing === null) {
    const { src, chainId, head } = await readCanonicalHead(checkClients);
    if (cfg.chainId !== null && chainId !== cfg.chainId) {
      throw new CheckpointError(`RPC chainId ${chainId} does not match expected --chain ${cfg.chainId}`, 'MISMATCH');
    }
    const originFromBlock = cfg.fromBlock === null || cfg.fromBlock === 'latest' ? head.number : cfg.fromBlock;
    if (originFromBlock > head.number) {
      throw new Error(`--from-block (${originFromBlock}) exceeds current pinned head (${head.number})`);
    }
    const covered = await coversDeployment(src, { registry: cfg.registry, fromBlock: originFromBlock });
    state = createCheckpoint({
      chainId,
      registry: cfg.registryChecksum,
      originFromBlock,
      coversDeployment: covered,
      nowMs: now(),
    });
    saveCheckpoint(cfg.checkpoint, state);
    startFromBlock = originFromBlock;
  } else {
    if (
      cfg.fromBlock !== null &&
      cfg.fromBlock !== 'latest' &&
      cfg.fromBlock !== BigInt(existing.originFromBlock)
    ) {
      throw new CheckpointError(
        `--from-block (${cfg.fromBlock}) differs from checkpoint originFromBlock (${existing.originFromBlock}); use a new checkpoint file or matching --from-block`,
        'MISMATCH',
      );
    }
    const rec = await reconcileCheckpoint(existing, checkClients, { maxReorgDepth: cfg.maxReorgDepth });
    state = applyReconciliation(existing, rec, { nowMs: now() });
    if (rec.reorged) {
      const alertRecord = buildRestartReorgAlert(rec, existing.originFromBlock);
      saveCheckpoint(cfg.checkpoint, state);
      emit(alertRecord);
    } else {
      saveCheckpoint(cfg.checkpoint, state);
    }
    startFromBlock = rec.resumeFromBlock;
  }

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

  const omittedInRun = new Set();
  const bufferedEventHashes = new Map();
  const originNum = BigInt(state.originFromBlock);
  let hadConfirmedScan = false;
  let fullRescanPending = state.reorgOverflow && startFromBlock <= originNum;

  const handleRecord = (record) => {
    if (record.type === 'event' && record.blockNumber !== undefined && typeof record.blockHash === 'string') {
      bufferedEventHashes.set(String(record.blockNumber), record.blockHash.toLowerCase());
    }
    if (record.type === 'alert' && record.alert === 'BLOCK_DATA_OMITTED' && record.blockNumber !== undefined) {
      omittedInRun.add(String(record.blockNumber));
    }
    if (record.type === 'alert' && record.alert === 'REORG_DETECTED' && record.rewindToBlock !== undefined) {
      const rw = BigInt(record.rewindToBlock);
      for (const b of [...omittedInRun]) if (BigInt(b) >= rw) omittedInRun.delete(b);
      for (const b of [...bufferedEventHashes.keys()]) if (BigInt(b) >= rw) bufferedEventHashes.delete(b);
    }
    if (record.type === 'alert' && record.alert === 'REORG_DEEPER_THAN_HISTORY') {
      fullRescanPending = false;
    }

    const isConfirm = record.type === 'heartbeat' || record.type === 'summary';
    state = applyWatcherRecord(state, record, {
      maxHashHistory,
      maxReorgDepth: cfg.maxReorgDepth,
      nowMs: now(),
      omittedInRun,
      initialScanFrom: hadConfirmedScan ? null : startFromBlock,
      fullRescanComplete: fullRescanPending,
      extraBlockHashes: isConfirm && bufferedEventHashes.size > 0 ? bufferedEventHashes : null,
    });
    if (isConfirm) {
      bufferedEventHashes.clear();
      hadConfirmedScan = true;
      if (!state.reorgOverflow) fullRescanPending = false;
    }
    saveCheckpoint(cfg.checkpoint, state);
    emit(record);
  };

  try {
    const watchCfg = {
      rpcs: cfg.rpcs,
      registry: cfg.registryChecksum,
      fromBlock: startFromBlock,
      once: cfg.once,
      pollMs: cfg.pollMs,
      maxRange: cfg.maxRange,
      forcedInclusionSeconds: cfg.forcedInclusionSeconds,
      json: cfg.json,
      quietHeartbeats: false,
    };

    const result = await watchBonds(watchCfg, {
      mkClient,
      onRecord: handleRecord,
      signal: io.signal || ctl.signal,
      maxReorgDepth: cfg.maxReorgDepth,
      warn: writeErr,
      ...(io.maxPolls !== undefined ? { maxPolls: io.maxPolls } : {}),
      ...(io.enrich !== undefined ? { enrich: io.enrich } : {}),
      ...(io.retryBaseMs !== undefined ? { retryBaseMs: io.retryBaseMs } : {}),
      ...(io.rereadDelaysMs !== undefined ? { rereadDelaysMs: io.rereadDelaysMs } : {}),
      ...(io.maxRereadMs !== undefined ? { maxRereadMs: io.maxRereadMs } : {}),
      ...(io.slowPollMs !== undefined ? { slowPollMs: io.slowPollMs } : {}),
    });

    if (shutdownSignal || result.resumeFromBlock !== undefined) {
      const shutRec = {
        type: 'shutdown',
        reason: shutdownSignal || 'stopped',
        ...(result.resumeFromBlock !== undefined ? { resumeFromBlock: result.resumeFromBlock } : {}),
      };
      state = applyWatcherRecord(state, shutRec, {
        maxHashHistory,
        maxReorgDepth: cfg.maxReorgDepth,
        nowMs: now(),
      });
      saveCheckpoint(cfg.checkpoint, state);
      if (shutdownSignal) {
        if (cfg.json) writeOut(serializeNdjson(shutRec));
        else writeErr(formatHumanRecord(shutRec));
      }
    }

    // Backfill canonical block hashes across the reorg window so subsequent offline reorgs locate exact forkPoint.
    if (state.lastProcessed !== null) {
      const filled = await fillCheckpointHashes(state, checkClients, {
        maxReorgDepth: cfg.maxReorgDepth,
        maxHashHistory,
        nowMs: now(),
      });
      if (filled !== state) {
        state = filled;
        saveCheckpoint(cfg.checkpoint, state);
      }
    }

    return { exitCode: 0, state, result };
  } catch (e) {
    const errRec = {
      type: 'error',
      code: e instanceof DisagreementError ? 'DISAGREEMENT' : e instanceof RpcError ? 'RPC_ERROR' : 'ERROR',
      message: safeErrorText(e),
      ...(e && e.resumeFromBlock !== undefined ? { resumeFromBlock: e.resumeFromBlock } : {}),
    };
    try {
      state = applyWatcherRecord(state, errRec, {
        maxHashHistory,
        maxReorgDepth: cfg.maxReorgDepth,
        nowMs: now(),
      });
      saveCheckpoint(cfg.checkpoint, state);
    } catch (_) {
      /* do not mask original error */
    }
    throw e;
  } finally {
    if (!cfg.once && !io.signal) {
      process.off('SIGINT', onSig);
      process.off('SIGTERM', onSig);
    }
  }
}

/**
 * Execute `watch-resume status`: load checkpoint, optionally verify live canonical head & block hash
 * across all RPC endpoints, evaluate health, and return exit code 0 ONLY when healthy === true.
 */
export async function checkStatus(cfg, io = {}) {
  const writeOut = io.writeOut || ((line) => process.stdout.write(line + '\n'));
  const writeErr = io.writeErr || ((line) => process.stderr.write(line + '\n'));
  const mkClient = io.mkClient || ((u) => new RpcClient(u));
  const now = io.now || (() => Date.now());

  const state = loadCheckpoint(cfg.checkpoint);
  if (state === null) {
    const msg = 'checkpoint file does not exist';
    const report = {
      ok: false,
      healthy: false,
      error: msg,
      reasons: [`MISSING_CHECKPOINT: ${msg}`],
      coverage: null,
      freshness: null,
      lastProcessed: null,
      resumeFromBlock: null,
    };
    if (cfg.json) writeOut(serializeNdjson(report));
    else writeOut(formatStatusHuman(report));
    writeErr(`error: ${msg}`);
    return { exitCode: 1, report };
  }

  let liveHead = null;
  let liveChainId = null;
  let liveHashAtLastProcessed = undefined;

  if (cfg.rpcs.length > 0) {
    const clients = cfg.rpcs.map((u) => mkClient(u));
    const { src, chainId, head } = await readCanonicalHead(clients);
    liveChainId = chainId;
    liveHead = head;
    if (state.lastProcessed !== null) {
      const canonical = await readCanonicalBlock(src, BigInt(state.lastProcessed.number));
      liveHashAtLastProcessed = canonical ? canonical.hash : null;
    }
  }

  const health = evaluateHealth(state, {
    expectedChainId: cfg.chainId !== null ? cfg.chainId : liveChainId,
    expectedRegistry: cfg.registryChecksum,
    allowPartialHistory: cfg.allowPartialHistory,
    requireUnbondingSeeded: true,
    nowMs: now(),
    maxAgeSeconds: cfg.maxAgeSeconds,
    maxLagBlocks: cfg.maxLagBlocks,
    liveHead,
    liveHashAtLastProcessed,
  });

  if (cfg.chainId !== null && liveChainId !== null && liveChainId !== cfg.chainId) {
    health.reasons.push(`LIVE_CHAIN_MISMATCH: RPC reports chainId ${liveChainId}, expected ${cfg.chainId}`);
    health.healthy = false;
    health.ok = false;
  }

  const report = {
    ok: health.healthy,
    healthy: health.healthy,
    ...(health.healthy ? {} : { error: health.reasons[0] || 'unhealthy' }),
    chainId: state.chainId,
    registry: state.registry,
    sources: cfg.rpcs.length,
    reasons: health.reasons,
    coverage: health.coverage,
    freshness: health.freshness,
    lastProcessed: health.lastProcessed,
    resumeFromBlock: health.resumeFromBlock,
  };

  if (cfg.json) {
    writeOut(serializeNdjson(report));
  } else {
    writeOut(formatStatusHuman(report));
  }
  if (!health.healthy) {
    writeErr(`error: ${report.error}`);
  }
  return { exitCode: health.healthy ? 0 : 1, report };
}

/* ------------------------------------------------------------------ CLI entrypoint */

export async function main(argv, io = {}) {
  const writeOut = io.writeOut || ((line) => process.stdout.write(line + '\n'));
  const writeErr = io.writeErr || ((line) => process.stderr.write(line + '\n'));
  const wantJson = Array.isArray(argv) && argv.includes('--json');

  let cfg;
  try {
    const parsed = parseArgs(argv);
    if (parsed.help) {
      writeOut(USAGE);
      return 0;
    }
    cfg = validateParsed(parsed);
  } catch (e) {
    const message = safeErrorText(e);
    if (wantJson) {
      writeOut(JSON.stringify({ ok: false, error: message }));
      writeErr(`error: ${message}`);
    } else {
      writeErr(`error: ${message}\n\n${USAGE}`);
    }
    return 2;
  }

  try {
    if (cfg.command === 'run') {
      const { exitCode } = await runWatcher(cfg, io);
      return exitCode;
    }
    const { exitCode } = await checkStatus(cfg, io);
    return exitCode;
  } catch (e) {
    const message = safeErrorText(e);
    if (cfg.json) {
      writeOut(JSON.stringify({ ok: false, error: message }));
    }
    writeErr(`error: ${message}`);
    return e instanceof UsageError ? 2 : 1;
  }
}

if (isMain(import.meta.url)) {
  const args = process.argv.slice(2);
  const streamingRun =
    args[0] === 'run' && !args.includes('--once') && !args.includes('--help') && !args.includes('-h');
  if (streamingRun) stopOnClosedOutput();
  else ignoreClosedOutput();

  main(args).then(
    (code) => void (process.exitCode = code),
    (e) => {
      const message = safeErrorText(e);
      if (args.includes('--json')) {
        process.stdout.write(JSON.stringify({ ok: false, error: message }) + '\n');
      }
      process.stderr.write(`error: ${message}\n`);
      process.exitCode = 1;
    },
  );
}
