#!/usr/bin/env node
// popper-ledger.mjs - zero-dependency, READ-ONLY event-log ledger replay and solvency verifier for PopperRegistry.
//
// Replays all 11 accounting events of PopperRegistry from --from-block to one pinned block, reconciles every bond,
// share credit, ETH credit, and challenge commit (including multi-commit BondFalsified ambiguity) against on-chain
// storage at that same block, and verifies that actual vault balances and native ETH cover all liabilities.
//
// Strictly read-only: eth_chainId, eth_getBlockByNumber, eth_getCode, eth_getLogs, eth_call, eth_getBalance only.
// Zero private keys, zero signing, zero external npm dependencies.
//
// Exit codes: 0 = verified & solvent & deployment covered, 1 = mismatch / insolvency / incomplete coverage / RPC error
// or endpoint disagreement, 2 = CLI usage error.
// In no audit wave: needs an owner decision before real use. Licence: MIT.

import { isMain } from './lib/is-main.mjs';
import { ignoreClosedOutput } from './lib/closed-output.mjs';
import { UNEXPECTED_ARGUMENT, unknownToken } from './lib/args.mjs';
import { Sources, UsageError, pinBlock } from './lib/pinned-source.mjs';
import { replayLogs, reconcileLedger, verifyLedger } from './lib/ledger-replay.mjs';
import { RpcClient, RpcError, validateRpcUrl, hideUrls } from '../client/js/rpc.js';
import { parseAddress, ZERO_ADDRESS } from '../client/js/address.js';
import { sanitizeLine } from '../client/js/format.js';
import { hostKey } from '../client/js/sources.js';
import { describeFailure } from '../client/js/registry.js';
import { DEFAULTS as WATCH_DEFAULTS } from './watch-bonds.mjs';

export { UsageError, replayLogs, reconcileLedger, verifyLedger };

const NEEDS_OWNER = 'In no audit wave: needs an owner decision before real use.';
const VALUE_FLAGS = new Set(['rpc', 'rpc2', 'registry', 'chain', 'from-block', 'block', 'max-range']);
const BOOL_FLAGS = new Set(['json', 'help']);
const UINT_RE = /^(?:0|[1-9][0-9]{0,15})$/;
const POS_UINT_RE = /^[1-9][0-9]{0,15}$/;

export const USAGE = [
  'PopperRegistry ledger replay and solvency verifier. Read-only: never signs or sends.',
  '',
  'Usage: node tools/popper-ledger.mjs --rpc <url> --registry <0x..> [options]',
  '',
  '  --rpc <url>        JSON-RPC endpoint (https://, or http:// for localhost / 127.0.0.1)',
  '  --rpc2 <url>       second independent RPC on a different host: every read must match at the same block hash',
  '  --registry <0x..>  PopperRegistry address to verify',
  '  --chain <id>       expected chain id (fail if the RPC reports another chain)',
  '  --from-block <n>   first block of the log scan (default 0; must be at or before registry deployment)',
  '  --block <n>        pin this block (default: latest; with --rpc2 the lower of the two heads)',
  `  --max-range <n>    blocks per eth_getLogs request (default ${WATCH_DEFAULTS.maxRange}, max ${WATCH_DEFAULTS.maxMaxRange})`,
  '  --json             emit one JSON line on stdout',
  '  --help, -h         print this usage text',
  '',
  'Exit codes:',
  '  0  replay matches stored state, vault/ETH backing is solvent, and deployment coverage is confirmed',
  '  1  state mismatch, insolvency, incomplete/unknown deployment coverage, RPC error, or endpoint disagreement',
  '  2  CLI usage error',
  '',
  NEEDS_OWNER,
].join('\n');

/** Strict CLI parser: unknown, duplicate, empty and positional arguments are errors; values are never echoed. */
export function parseArgs(argv) {
  const out = {};
  const seen = new Set();
  for (let i = 0; i < argv.length; i++) {
    const token = String(argv[i]);
    const name = token === '-h' ? 'help' : token.startsWith('--') ? token.slice(2) : null;
    if (name === null) throw new UsageError(UNEXPECTED_ARGUMENT);
    if (!BOOL_FLAGS.has(name) && !VALUE_FLAGS.has(name)) {
      throw new UsageError(`unknown argument${unknownToken(token, i + 1)}`);
    }
    if (seen.has(name)) throw new UsageError(`duplicate flag: --${name}`);
    seen.add(name);
    if (BOOL_FLAGS.has(name)) {
      out[name] = true;
      continue;
    }
    const value = i + 1 < argv.length ? String(argv[++i]).trim() : '';
    if (value === '' || value.startsWith('--')) throw new UsageError(`missing value for --${name}`);
    out[name] = value;
  }
  return out;
}

/** Validate parsed CLI flags into normalized runtime configuration. */
export function validateConfig(flags) {
  const parseUrl = (name) => {
    try {
      return validateRpcUrl(flags[name]).toString();
    } catch (e) {
      throw new UsageError(`--${name}: ${sanitizeLine(e.message, 160)}`);
    }
  };
  const parseUint = (name) => {
    if (flags[name] === undefined) return null;
    if (!UINT_RE.test(flags[name])) throw new UsageError(`--${name} must be a non-negative decimal integer`);
    return BigInt(flags[name]);
  };

  for (const req of ['rpc', 'registry']) {
    if (flags[req] === undefined) throw new UsageError(`--${req} is required`);
  }

  const rpcs = [parseUrl('rpc')];
  if (flags.rpc2 !== undefined) {
    rpcs.push(parseUrl('rpc2'));
    if (hostKey(rpcs[0]) === hostKey(rpcs[1])) {
      throw new UsageError('--rpc2 shares the same host as --rpc: that is one source, not two');
    }
  }

  const reg = parseAddress(flags.registry);
  if (!reg.ok) throw new UsageError(`--registry: ${reg.error}`);
  if (reg.address === ZERO_ADDRESS) throw new UsageError('--registry must not be the zero address');

  let chainId = null;
  if (flags.chain !== undefined) {
    if (!POS_UINT_RE.test(flags.chain)) throw new UsageError('--chain must be a positive decimal integer');
    chainId = BigInt(flags.chain);
  }

  const fromBlock = parseUint('from-block') ?? 0n;
  const block = parseUint('block');
  if (block !== null && fromBlock > block) throw new UsageError('--from-block is after --block');

  const maxRangeBig = parseUint('max-range');
  const maxRange = maxRangeBig === null ? WATCH_DEFAULTS.maxRange : Number(maxRangeBig);
  if (maxRange < 1 || maxRange > WATCH_DEFAULTS.maxMaxRange) {
    throw new UsageError(`--max-range must be between 1 and ${WATCH_DEFAULTS.maxMaxRange}`);
  }

  return {
    rpcs,
    registry: reg.address,
    chainId,
    fromBlock,
    block,
    maxRange,
    json: Boolean(flags.json),
  };
}

/** Run pinned-block ledger verification for a validated config. */
export async function run(cfg, io = {}) {
  const mkClient = io.mkClient ?? ((u) => new RpcClient(u, { fetch: io.fetch, timeoutMs: 30_000, maxResponseBytes: 8 * 1024 * 1024 }));
  const src = new Sources(cfg.rpcs.map(mkClient));
  const pin = await pinBlock(src, cfg);
  const report = await verifyLedger(src, cfg, pin);
  return { report, code: report.ok ? 0 : 1 };
}

/** Human-readable rendering of a ledger verification report. */
export function formatReport(r) {
  const cov = r.coverage;
  const covLabel = cov.coversDeployment === true ? 'yes' : cov.coversDeployment === false ? 'NO (after deployment)' : 'UNKNOWN';
  const lines = [
    r.verdict,
    `registry     ${r.registry} (chain ${r.chainId})`,
    `block        ${r.block.number} ${r.block.hash} (${cov.sources} RPC source${cov.sources > 1 ? 's' : ''})`,
    `coverage     blocks ${cov.fromBlock}..${cov.toBlock}, ${cov.logsScanned} accounting log(s), covers deployment: ${covLabel}`,
    `bonds        ${r.bonds.replayedCount} replayed / ${r.bonds.onChainCount} on-chain (highest id ${r.bonds.highestCreatedId}, ${r.bonds.mismatches} mismatch${r.bonds.mismatches === 1 ? '' : 'es'})`,
    `credits      ${r.shareCredits.checked} share credit(s) (${r.shareCredits.mismatches} mismatch${r.shareCredits.mismatches === 1 ? '' : 'es'}), ${r.ethCredits.checked} ETH credit(s) (${r.ethCredits.mismatches} mismatch${r.ethCredits.mismatches === 1 ? '' : 'es'})`,
    `commits      ${r.commits.touched} touched, ${r.commits.live} live (${r.commits.mismatches} mismatch${r.commits.mismatches === 1 ? '' : 'es'})`,
  ];

  if (r.vaults.length === 0) {
    lines.push('vaults       none');
  } else {
    for (const v of r.vaults) {
      const balLine = v.solvent
        ? `SOLVENT (surplus ${v.surplus})`
        : `INSOLVENT (shortfall ${v.shortfall})`;
      lines.push(
        `vault        ${v.vault}: bonds ${v.bondShares} + credits ${v.shareCredits} = ${v.liabilities}, held ${v.held} -> ${balLine}`,
      );
    }
  }

  const ethLine = r.eth.solvent
    ? `SOLVENT (surplus ${r.eth.surplus} wei)`
    : `INSOLVENT (shortfall ${r.eth.shortfall} wei)`;
  lines.push(
    `eth          credits ${r.eth.ethCredits} + live commits ${r.eth.liveCommitDeposits} = ${r.eth.liabilities} wei, held ${r.eth.held} wei -> ${ethLine}`,
  );

  for (const a of r.ambiguities) {
    const status = a.resolved
      ? `resolved via ${a.resolvedBy} (consumed ${a.consumedCommitHash}, ${a.remainingLive.length} live)`
      : `UNRESOLVED (${a.remainingCandidates.length} candidates)`;
    lines.push(`ambiguity    bond #${a.bondId} hunter ${a.hunter}: ${status}`);
  }
  for (const an of r.anomalies) {
    lines.push(`anomaly      ${an.code} on ${an.event}`);
  }
  for (const m of r.mismatches) {
    lines.push(`mismatch     ${m.kind}: ${JSON.stringify(m, bigIntReplacer)}`);
  }
  for (const ins of r.insolvencies) {
    lines.push(`insolvency   ${ins.kind}: liabilities ${ins.liabilities}, held ${ins.held}, shortfall ${ins.shortfall}`);
  }
  for (const n of r.notes) {
    lines.push(`note: ${n}`);
  }
  lines.push(NEEDS_OWNER);
  return lines.join('\n') + '\n';
}

const bigIntReplacer = (_, v) => (typeof v === 'bigint' ? v.toString() : v);

function safeErrorMessage(e, urls) {
  let msg = e instanceof RpcError ? describeFailure(e) : e && e.message ? e.message : String(e);
  for (const u of urls) {
    try {
      msg = hideUrls(msg, u);
    } catch (_) {
      // ignore invalid URL during redaction
    }
  }
  return sanitizeLine(msg, 240);
}

export async function main(argv, io = {}) {
  const out = io.stdout ?? ((s) => process.stdout.write(s));
  const err = io.stderr ?? ((s) => process.stderr.write(s));
  const json = argv.includes('--json');
  let urls = [];
  try {
    const flags = parseArgs(argv);
    if (flags.help) {
      out(USAGE + '\n');
      return 0;
    }
    const cfg = validateConfig(flags);
    urls = cfg.rpcs;
    const { report, code } = await run(cfg, io);
    out(cfg.json ? JSON.stringify(report, bigIntReplacer) + '\n' : formatReport(report));
    return code;
  } catch (e) {
    const usage = e instanceof UsageError;
    const msg = safeErrorMessage(e, urls);
    if (json) out(JSON.stringify({ ok: false, error: msg }) + '\n');
    err(`error: ${msg}\n${usage ? 'see --help\n' : ''}`);
    return usage ? 2 : 1;
  }
}

if (isMain(import.meta.url)) {
  ignoreClosedOutput();
  main(process.argv.slice(2)).then((code) => void (process.exitCode = code));
}
