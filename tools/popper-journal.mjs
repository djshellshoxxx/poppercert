#!/usr/bin/env node
// popper-journal.mjs - READ-ONLY. "I committed, I lost my terminal, I only have the 0600 backup: where am I and what now?"
// Reads popper-commit-backup/v1 files, keeps ONLY their public fields (chain, registry, bond, hunter, commit hash), reads the
// matching registry records and prints the phase, deadlines and next step. The proof and the salt are dropped as soon as the
// file is verified: they never reach an RPC, stdout, stderr or an error. It never signs, sends or builds a reveal: the next
// step is text pointing at popper-cli. Exit codes: 0 = ok, 1 = runtime / RPC / disagreement / bad input, 2 = usage.
// In no audit wave: needs an owner decision before real use. Licence: MIT.

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { RpcClient, RpcError, validateRpcUrl } from '../client/js/rpc.js';
import { RegistryReader, describeFailure } from '../client/js/registry.js';
import { Sources, SourceDisagreement, hostKey } from '../client/js/sources.js';
import { encodeCall, decodeOutputs, AbiError } from '../client/js/abi.js';
import { sanitizeLine, formatDuration, formatTimestamp } from '../client/js/format.js';
import { parseChainId } from '../client/js/config.js';
import { STATE, stateName } from '../client/js/metrics.js';
import { BLOCK_SKEW_WARN_SECONDS } from '../client/js/commit-lookup.js';
import { parseCommitBackup, publicView, CommitBackupError, MAX_BACKUP_BYTES } from '../client/js/commit-backup.js';
import { journalEntry, settlePossible } from '../client/js/hunt-journal.js';
import { buildCommit, holdbackWarning } from './lib/cli-builders.mjs';

const MAX_BACKUPS = 200;
const MAX_DIR_ENTRIES = 5000;
const DEFAULT_POLL_MS = 30_000;
const DEFAULT_SOON_S = 3600n;
const NOTICE = 'In no audit wave: needs an owner decision before real use.';

export class UsageError extends Error {}
class JournalError extends Error {
  constructor(message, code = 'ERROR') {
    super(message);
    this.code = code;
  }
}

export const USAGE = [
  'popper-journal: read-only status of your commitments, from their backup files. Never signs, sends or prints a proof.',
  '',
  '  node tools/popper-journal.mjs status --backup <file> --rpc <url> [--rpc2 <url>] [--chain <id>] [--json]',
  '  node tools/popper-journal.mjs list   --dir <dir>     --rpc <url> [--rpc2 <url>] [--chain <id>] [--json]',
  '  node tools/popper-journal.mjs watch  --dir <dir>     --rpc <url> [--rpc2 <url>] [--chain <id>] [--poll-ms n] [--once] [--soon-s n] [--json]',
  '  node tools/popper-journal.mjs verify --backup <file> [--json]      (offline integrity check, no RPC)',
  '',
  'Registry and chain id come from the backup and are checked against the endpoint. Two RPC endpoints that disagree is an error.',
  `list and watch look at up to ${MAX_BACKUPS} backups; other files are skipped and counted.`,
  `watch prints each of REVEALABLE, DEADLINE_SOON (--soon-s, default ${DEFAULT_SOON_S}), REFUNDABLE, FORFEITABLE, BOND_UNBONDING and SETTLE_READY`,
  'once per commit. It remembers nothing between runs. Ctrl-C stops it.',
  'A bond that has not been falsified is never proof that its claim is true.',
  '',
  NOTICE,
].join('\n');

/* ------------------------------------------------------------------ arguments */

const COMMANDS = {
  status: { flags: ['backup', 'rpc', 'rpc2', 'chain'], required: ['backup', 'rpc'] },
  list: { flags: ['dir', 'rpc', 'rpc2', 'chain'], required: ['dir', 'rpc'] },
  watch: { flags: ['dir', 'rpc', 'rpc2', 'chain', 'poll-ms', 'once', 'soon-s'], required: ['dir', 'rpc'] },
  verify: { flags: ['backup'], required: ['backup'] },
};

function uintFlag(v, name, min, max) {
  if (!/^[0-9]{1,9}$/.test(v) || Number(v) < min || Number(v) > max) throw new UsageError(`--${name} must be a whole number from ${min} to ${max}`);
  return Number(v);
}

export function parseCli(argv) {
  const options = { json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' }, once: { type: 'boolean' } };
  for (const n of ['backup', 'dir', 'rpc', 'rpc2', 'chain', 'poll-ms', 'soon-s']) options[n] = { type: 'string' };
  let parsed;
  try {
    parsed = parseArgs({ args: argv, options, allowPositionals: true, strict: true, tokens: true });
  } catch (e) {
    throw new UsageError(e.code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION' ? 'unknown option (see --help)' : 'bad arguments (see --help)');
  }
  const seen = parsed.tokens.filter((t) => t.kind === 'option').map((t) => t.name);
  if (new Set(seen).size !== seen.length) throw new UsageError('an option was given twice');
  const { values, positionals } = parsed;
  if (values.help) return { help: true };
  const [command, ...extra] = positionals;
  if (!command || !Object.hasOwn(COMMANDS, command)) throw new UsageError('expected a command: status, list, watch or verify (see --help)');
  if (extra.length) throw new UsageError('unexpected argument (see --help)');
  const spec = COMMANDS[command];
  for (const n of seen) if (n !== 'json' && !spec.flags.includes(n)) throw new UsageError(`--${n} does not apply to ${command}`);
  for (const n of spec.required) if (values[n] === undefined) throw new UsageError(`${command} needs --${n}`);
  for (const n of seen) if (typeof values[n] === 'string' && values[n].trim() === '') throw new UsageError(`--${n} is empty`);

  const cfg = { command, json: !!values.json, once: !!values.once, backup: values.backup, dir: values.dir, rpc: null, rpc2: null, chain: null };
  for (const n of ['rpc', 'rpc2']) {
    if (values[n] === undefined) continue;
    try {
      cfg[n] = validateRpcUrl(values[n]).toString();
    } catch (e) {
      throw new UsageError(`--${n}: ${sanitizeLine(e.message, 160)}`);
    }
  }
  if (cfg.rpc2 && hostKey(cfg.rpc) === hostKey(cfg.rpc2)) throw new UsageError('--rpc2 shares a host with --rpc: that is one source, not two');
  if (values.chain !== undefined) {
    cfg.chain = parseChainId(values.chain);
    if (cfg.chain === null) throw new UsageError('--chain must be a positive chain id (decimal or 0x hex)');
  }
  cfg.pollMs = values['poll-ms'] === undefined ? DEFAULT_POLL_MS : uintFlag(values['poll-ms'], 'poll-ms', 500, 3_600_000);
  cfg.soonS = values['soon-s'] === undefined ? DEFAULT_SOON_S : BigInt(uintFlag(values['soon-s'], 'soon-s', 1, 86_400));
  return cfg;
}

/* ------------------------------------------------------------------ files */

function fsCall(what, fn) {
  try {
    return fn();
  } catch (e) {
    throw new JournalError(`cannot read ${what} (${sanitizeLine(String(e?.code || 'error'), 20)})`, 'FILE');
  }
}

/** Verify one backup file and return ONLY its public view: the proof and salt do not leave this function. */
function loadPublic(env, path) {
  const st = fsCall('the backup', () => env.stat(path));
  if (!st.isFile()) throw new CommitBackupError('not a regular file');
  if (st.size > MAX_BACKUP_BYTES) throw new CommitBackupError('not a valid popper-commit-backup/v1 file (larger than 256 KiB)');
  const view = publicView(parseCommitBackup(String(fsCall('the backup', () => env.readFile(path, 'utf8')))));
  const exposed = env.platform !== 'win32' && (st.mode & 0o077) !== 0;
  return { view, path, fileWarnings: exposed ? ['the backup file is readable by group or others and holds your proof and salt: chmod 600 it'] : [] };
}

/** Every commit backup directly inside --dir, in name order. Files that are not one are counted, not explained. */
function scanDir(env, dir) {
  const names = fsCall('--dir', () => env.readdir(dir)).slice().sort();
  const found = [];
  let skipped = 0;
  let truncated = names.length > MAX_DIR_ENTRIES;
  for (const name of names.slice(0, MAX_DIR_ENTRIES)) {
    let item;
    try {
      item = loadPublic(env, join(dir, name));
    } catch (e) {
      if (!(e instanceof CommitBackupError || e instanceof JournalError)) throw e;
      skipped++;
      continue;
    }
    if (found.length === MAX_BACKUPS) {
      truncated = true;
      break;
    }
    found.push(item);
  }
  return { found, skipped, truncated };
}

/* ------------------------------------------------------------------ chain reads */

const view1 = (name, inputs) => Object.freeze({ type: 'function', name, stateMutability: 'view', inputs, outputs: [{ name: '', type: 'uint256' }] });
const FN_ETH_CREDITS = view1('ethCredits', [{ name: 'account', type: 'address' }]);
const FN_SHARE_CREDITS = view1('shareCredits', [{ name: 'vault', type: 'address' }, { name: 'account', type: 'address' }]);

async function openRegistry(cfg, env, registry) {
  // Fresh clients per run keep nothing between polls but the URL.
  const readers = [cfg.rpc, cfg.rpc2].filter(Boolean).map((u) => new RegistryReader(env.mkClient(u), registry));
  const sources = new Sources(readers);
  const info = await sources.connect();
  if (sources.agreement.level === 'red') throw new SourceDisagreement(sources.agreement.text);
  if (cfg.chain !== null && info.chainId !== cfg.chain) throw new JournalError(`the RPC reports chain id ${info.chainId} but --chain is ${cfg.chain}`, 'CHAIN_MISMATCH');
  if (!info.registryCode) throw new JournalError('the registry code could not be fetched from the RPC; retry', 'RPC_ERROR');
  if (info.registryCode.size === 0) throw new JournalError('the backup names a registry with no contract code on this chain (wrong RPC or wrong chain)', 'NO_REGISTRY');
  if (typeof info.commitMaturity !== 'bigint' || typeof info.revealWindow !== 'bigint') throw new JournalError('COMMIT_MATURITY / REVEAL_WINDOW could not be read from the registry', 'RPC_ERROR');
  return { sources, info };
}

/** ethCredits / shareCredits: identical on every endpoint, or an error; an unreadable value stays null ("not checked"). */
async function agreedUint(ctx, fn, args) {
  const data = encodeCall(fn, args);
  const answers = await Promise.allSettled(ctx.sources.active.map((r) => r.rpc.ethCall(ctx.sources.registry, data, r.tag)));
  if (answers.some((a) => a.status === 'rejected')) return null;
  if (answers.some((a) => a.value !== answers[0].value)) throw new SourceDisagreement('the RPC endpoints returned different credit balances');
  try {
    return decodeOutputs(fn, answers[0].value)[0];
  } catch (_) {
    return null;
  }
}

const shellQuote = (s) => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(s) ? s : "'" + s.replace(/'/g, "'\\''") + "'");
/** A path we can print back faithfully goes into the command; one with control or non-ASCII characters stays a placeholder. */
const printablePath = (p) => (sanitizeLine(p, 4096) === p ? shellQuote(p) : '<backup.json>');

async function checkOne(cfg, env, ctx, item) {
  const { view, path } = item;
  const { sources, info } = ctx;
  if (info.chainId !== view.chainId) throw new JournalError(`the RPC reports chain id ${info.chainId} but the backup was made for chain ${view.chainId}`, 'CHAIN_MISMATCH');
  const commit = await sources.getCommit(view.hunter.toLowerCase(), view.commitHash);
  const [bv] = await sources.loadBonds([view.bondId]);
  if (!bv.bond) throw new JournalError(`bond #${view.bondId} could not be read`, 'RPC_ERROR');
  const bond = bv.bond.state === STATE.NONE ? null : bv.bond;
  let verifierChanged = null;
  if (bond && bv.verifierCode) verifierChanged = bv.verifierCode.size === 0 || bv.verifierCode.hash !== bond.verifierCodehash.toLowerCase();

  const recorded = commit.committedAt !== 0n && commit.bondId === view.bondId;
  let credits = null;
  if (commit.committedAt === 0n) {
    credits = {
      ethWei: await agreedUint(ctx, FN_ETH_CREDITS, [view.hunter]),
      shares: bond ? await agreedUint(ctx, FN_SHARE_CREDITS, [bond.vault, view.hunter]) : null,
    };
  }
  const now = info.block.timestamp;
  const entry = journalEntry({ publicView: view, commit, bond, constants: info, now, verifierChanged, credits });

  const warnings = [...entry.warnings, ...item.fileWarnings];
  const age = env.now() - now;
  if (age > BLOCK_SKEW_WARN_SECONDS) warnings.unshift(`the latest block is ${formatDuration(age)} old by your clock: the node may be lagging, so you may have LESS time than shown`);
  if (bv.unchecked?.length || sources.agreement.level === 'amber') warnings.push('not fully cross-checked: one RPC endpoint could not answer part of this');

  const out = {
    ...view,
    ...entry,
    next: { ...entry.next, command: entry.next.command.replace('<path>', () => printablePath(path)) },
    warnings,
    bondState: bond ? stateName(bond.state) : null,
    depositWei: recorded ? commit.deposit : null,
    block: info.block.number,
    blockTimestamp: now,
    rpcSources: sources.active.length,
  };
  // Only when nothing at all points to the commit having been mined, and a new commit would still be accepted.
  if (entry.phase === 'NOT_FOUND' && commit.committedAt === 0n && credits.ethWei === 0n && verifierChanged === false && (bond.state === STATE.ACTIVE || bond.state === STATE.UNBONDING)) {
    out.resend = {
      command: buildCommit({ registry: view.registry, bondId: view.bondId, commitHash: view.commitHash, depositWei: bond.commitDepositWei, chainId: view.chainId })[0].command,
      note: `only if your commit transaction was never mined (check it first). Sign it with the keystore of ${view.hunter}: a commit sent by any other address can never be revealed with this backup. If this commit was already forfeited, sending it again costs a new deposit.`,
    };
    const holdback = holdbackWarning(bond, now);
    if (holdback) out.warnings.push(holdback);
  }
  const unbonding = bond !== null && bond.state === STATE.UNBONDING;
  return { out, recorded, unbonding, settleReady: settlePossible(bond, now) };
}

/** One connection per (registry) for a batch of backups; failures stay with the entries they belong to. */
async function checkMany(cfg, env, items) {
  const sessions = new Map();
  const results = [];
  for (const item of items) {
    if (env.signal?.aborted) break; // Ctrl-C: the caller is no longer waiting
    try {
      const key = item.view.registry;
      if (!sessions.has(key)) sessions.set(key, openRegistry(cfg, env, key));
      results.push({ item, ...(await checkOne(cfg, env, await sessions.get(key), item)) });
    } catch (e) {
      if (e instanceof SourceDisagreement) throw e; // one endpoint is lying: nothing from this run is trustworthy
      results.push({ item, error: describe(e).message });
    }
  }
  return results;
}

/* ------------------------------------------------------------------ output */

const json = (o) => JSON.stringify(o, (_k, v) => (typeof v === 'bigint' ? v.toString() : v));
const fileName = (p) => sanitizeLine(p, 300);

function humanEntry(env, e) {
  env.out(`commit ${e.commitHash}  bond #${e.bondId}  chain ${e.chainId}`);
  env.out(`  registry ${e.registry}  hunter ${e.hunter}`);
  env.out(`  phase ${e.phase}${e.bondState ? `  (bond ${e.bondState})` : ''}`);
  if (e.maturesAt !== null) {
    env.out(`  reveal opens    ${formatTimestamp(e.maturesAt)}${e.secondsToMaturity > 0n ? ` (in ${formatDuration(e.secondsToMaturity)})` : ''}`);
    env.out(`  reveal deadline ${formatTimestamp(e.revealDeadline)} (inclusive)${e.secondsLeft !== null ? `, ${formatDuration(e.secondsLeft)} left` : ''}`);
  }
  env.out(`  read at block ${e.block} on ${e.rpcSources === 2 ? '2 RPC endpoints' : '1 RPC endpoint (not cross-checked)'}`);
  for (const w of e.warnings) env.out(`  WARNING: ${sanitizeLine(w, 600)}`);
  env.out(`  next (${e.next.action}): ${e.next.command}`);
  if (e.resend) {
    env.out(`  resend, ${e.resend.note}`);
    env.out(`  ${e.resend.command}`);
  }
}

/* ------------------------------------------------------------------ commands */

async function runStatus(cfg, env) {
  const item = loadPublic(env, cfg.backup);
  if (cfg.chain !== null && cfg.chain !== item.view.chainId) throw new UsageError('--chain differs from the chain id stored in --backup');
  const ctx = await openRegistry(cfg, env, item.view.registry);
  const { out } = await checkOne(cfg, env, ctx, item);
  if (cfg.json) env.out(json({ ok: true, command: 'status', ...out }));
  else humanEntry(env, out);
  return 0;
}

async function runList(cfg, env) {
  const { found, skipped, truncated } = scanDir(env, cfg.dir);
  const results = await checkMany(cfg, env, found);
  const failed = results.filter((r) => r.error).length;
  const entries = results.map((r) => (r.error ? { file: fileName(r.item.path), ...r.item.view, error: r.error } : { file: fileName(r.item.path), ...r.out }));
  const problem = failed ? `${failed} commit backup(s) could not be checked` : null;
  if (cfg.json) {
    env.out(json({ ok: !problem, command: 'list', ...(problem ? { error: problem } : {}), entries, skipped, truncated }));
  } else {
    for (const e of entries) {
      env.out(`== ${e.file}`);
      if (e.error) env.out(`  NOT CHECKED: ${e.error}`);
      else humanEntry(env, e);
    }
    env.out(`${entries.length} commit backup(s), ${skipped} other file(s) skipped`);
  }
  if (truncated) env.err(`Warning: more than ${MAX_BACKUPS} backups or ${MAX_DIR_ENTRIES} files in --dir: the rest were NOT looked at`);
  if (problem) env.err('Error: ' + problem);
  return problem ? 1 : 0;
}

/** `work`, or null as soon as the signal aborts: a slow or dead endpoint must not hold up Ctrl-C. */
async function unlessAborted(signal, work) {
  if (!signal) return work;
  let stop;
  const aborted = new Promise((done) => {
    stop = () => done(null);
    signal.addEventListener('abort', stop);
  });
  try {
    return await Promise.race([work, aborted]);
  } finally {
    signal.removeEventListener('abort', stop);
  }
}

/** The conditions that are true of one checked commit right now. */
function eventsOf(r, soonS) {
  const { phase, secondsLeft } = r.out;
  const events = [];
  if (phase === 'REVEALABLE') events.push('REVEALABLE');
  if (phase === 'REVEALABLE' && secondsLeft <= soonS) events.push('DEADLINE_SOON');
  if (phase === 'REFUNDABLE' || phase === 'FORFEITABLE') events.push(phase);
  if (r.recorded && r.unbonding) events.push('BOND_UNBONDING');
  if (r.recorded && r.settleReady) events.push('SETTLE_READY');
  return events;
}

async function runWatch(cfg, env) {
  const seen = new Set(); // "commit|EVENT", memory only
  let complaints = new Set();
  let lastCount = null;
  let failed = false; // about the last finished round only: a blip that cleared is not a failure
  while (!env.signal?.aborted) {
    const { found, skipped, truncated } = scanDir(env, cfg.dir);
    if (truncated) throw new JournalError(`more than ${MAX_BACKUPS} backups or ${MAX_DIR_ENTRIES} files in --dir: watching only some of them would be unsafe, split the directory`, 'TOO_MANY');
    const count = `watching ${found.length} commit backup(s), ${skipped} other file(s) skipped`;
    if (count !== lastCount) env.err((lastCount = count));
    const results = await unlessAborted(env.signal, checkMany(cfg, env, found));
    if (results === null || env.signal?.aborted) break;
    failed = false;
    const now = new Set();
    for (const r of results) {
      const file = fileName(r.item.path);
      if (r.error) {
        failed = true;
        const line = `Error: ${file}: not checked: ${r.error}`;
        now.add(line);
        if (!complaints.has(line)) env.err(line); // once, and again if it comes back after a good round
        continue;
      }
      const { chainId, registry, hunter, commitHash, bondId } = r.out;
      for (const event of eventsOf(r, cfg.soonS)) {
        const key = `${chainId}|${registry}|${hunter}|${commitHash}|${event}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const { phase, secondsToMaturity, secondsLeft, warnings, next } = r.out;
        if (cfg.json) env.out(json({ event, file, bondId, chainId, registry, hunter, commitHash, phase, secondsToMaturity, secondsLeft, warnings, next }));
        else {
          env.out(`${event}  bond #${bondId}  ${file}${secondsLeft !== null ? `  ${formatDuration(secondsLeft)} left` : ''}`);
          for (const w of warnings) env.out(`  WARNING: ${sanitizeLine(w, 600)}`);
          env.out(`  next (${next.action}): ${next.command}`);
        }
      }
    }
    complaints = now;
    if (cfg.once) return failed ? 1 : 0;
    await env.sleep(cfg.pollMs, env.signal);
  }
  // A backup that could not be checked in the last round is still an error after Ctrl-C, and so is an interrupted --once.
  return failed || cfg.once ? 1 : 0;
}

function runVerify(cfg, env) {
  const { view, fileWarnings } = loadPublic(env, cfg.backup);
  const note = 'the stored digest and commit hash match the file\'s own proof, salt and addresses. Nothing was checked on chain, and this says nothing about whether the proof falsifies the bond.';
  if (cfg.json) env.out(json({ ok: true, command: 'verify', ...view, warnings: fileWarnings, note }));
  else {
    env.out(`backup OK: commit ${view.commitHash}  bond #${view.bondId}  chain ${view.chainId}`);
    env.out(`  registry ${view.registry}  hunter ${view.hunter}`);
    for (const w of fileWarnings) env.out(`  WARNING: ${w}`);
    env.out(`  ${note}`);
  }
  return 0;
}

const RUNNERS = { status: runStatus, list: runList, watch: runWatch, verify: runVerify };

/* ------------------------------------------------------------------ main */

function describe(e) {
  if (e instanceof UsageError) return { exit: 2, message: e.message };
  if (e instanceof SourceDisagreement) return { exit: 1, message: sanitizeLine(e.message, 400) };
  if (e instanceof CommitBackupError || e instanceof JournalError) return { exit: 1, message: e.message };
  if (e instanceof RpcError || e instanceof AbiError) return { exit: 1, message: describeFailure(e) };
  return { exit: 1, message: 'unexpected failure' }; // an unknown error's text is not known to be safe to print
}

function sleep(ms, signal) {
  return new Promise((done) => {
    if (signal?.aborted) return done();
    const finish = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', finish);
      done();
    };
    const timer = setTimeout(finish, ms);
    signal?.addEventListener('abort', finish);
  });
}

export async function main(argv, io = {}) {
  const env = {
    out: io.writeOut || ((l) => process.stdout.write(l + '\n')),
    err: io.writeErr || ((l) => process.stderr.write(l + '\n')),
    mkClient: io.mkClient || ((u) => new RpcClient(u)),
    readFile: io.readFile || ((p, enc) => readFileSync(p, enc)),
    stat: io.stat || ((p) => statSync(p)),
    readdir: io.readdir || ((p) => readdirSync(p)),
    now: io.now || (() => BigInt(Math.floor(Date.now() / 1000))),
    sleep: io.sleep || sleep,
    signal: io.signal,
    platform: io.platform || process.platform,
  };
  let asJson = argv.includes('--json');
  try {
    const cfg = parseCli(argv);
    if (cfg.help) {
      env.out(USAGE);
      return 0;
    }
    asJson = cfg.json;
    return await RUNNERS[cfg.command](cfg, env);
  } catch (e) {
    const { exit, message } = describe(e);
    const safe = sanitizeLine(message, 400);
    if (asJson) env.out(JSON.stringify({ ok: false, error: safe }));
    env.err('Error: ' + safe);
    return exit;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2);
  const stop = new AbortController();
  if (argv.includes('watch')) for (const s of ['SIGINT', 'SIGTERM']) process.once(s, () => stop.abort());
  process.exitCode = await main(argv, { signal: stop.signal });
  // A request still in flight would keep the process alive until its timeout: flush stdout, then leave.
  if (stop.signal.aborted) process.stdout.write('', () => process.exit());
}
