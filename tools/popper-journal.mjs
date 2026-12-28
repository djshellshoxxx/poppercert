#!/usr/bin/env node
// popper-journal.mjs - READ-ONLY. "I committed, I lost my terminal, I only have the 0600 backup: where am I and what now?"
// Reads popper-commit-backup/v1 files, keeps ONLY their public fields (chain, registry, bond, hunter, commit hash), reads the
// matching registry records and prints the phase, deadlines and next step. The proof and the salt are dropped as soon as the
// file is verified: they never reach an RPC, stdout, stderr or an error. It never signs, sends or builds a reveal: the next
// step is text pointing at popper-cli. For an onChainInvariant bond it also asks the verifier whether the predicate is violated
// (tools/lib/invariant-check.mjs, always with an empty proof). `commits` needs no backup: it finds the commits of an address in
// the registry's event logs and says how each one ended. A bond whose vault or token answer failed, does not decode or differs
// between the endpoints is named as NOT CHECKED; nothing the journal says depends on that answer. Exit codes: 0 = ok (also with
// such a bond), 1 = runtime / RPC / disagreement / bad input, 2 = usage.
// In no audit wave: needs an owner decision before real use. Licence: MIT.

import { closeSync, openSync, readFileSync, readSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';

import { RpcClient, RpcError, parseQuantity, validateRpcUrl } from '../client/js/rpc.js';
import { describeFailure } from '../client/js/registry.js';
import { SourceDisagreement, hostKey } from '../client/js/sources.js';
import { decode, encodeCall, decodeOutputs, topic0, AbiError } from '../client/js/abi.js';
import { isHex, isHexN } from '../client/js/bytes.js';
import { parseAddress, toChecksumAddress } from '../client/js/address.js';
import { classifyCommitStatus } from '../client/js/commit.js';
import { EFFECT_EVENTS } from '../client/js/tx-status.js';
import { EMPTY_TIERS, parseTiers, claimKindForCodehash } from '../client/js/tiers.js';
import { sanitizeLine, formatDuration, formatTimestamp } from '../client/js/format.js';
import { shellQuote } from '../client/js/claimant.js';
import { parseChainId } from '../client/js/config.js';
import { STATE, stateName } from '../client/js/metrics.js';
import { BLOCK_SKEW_WARN_SECONDS } from '../client/js/commit-lookup.js';
import { parseCommitBackup, publicView, CommitBackupError, MAX_BACKUP_BYTES, TOO_LARGE } from '../client/js/commit-backup.js';
import { journalEntry, settlePossible } from '../client/js/hunt-journal.js';
import { buildCommit, buildResolve, buildWithdrawEth, buildWithdrawShares, holdbackWarning } from './lib/cli-builders.mjs';
import { checkInvariant } from './lib/invariant-check.mjs';
import { BondReader, connectBonds, loadBondsIsolated, newBudget, notCheckedLine, notCheckedRecord } from './lib/isolated-bonds.mjs';
import { isMain } from './lib/is-main.mjs';

const MAX_BACKUPS = 200;
const MAX_DIR_ENTRIES = 5000;
const DEFAULT_POLL_MS = 30_000;
const DEFAULT_SOON_S = 3600n;
/** How much of an oversized file is searched for a popper backup tag: both formats write it in their first line. */
const TAG_PREFIX_BYTES = 64 * 1024;
const TIERS_URL = new URL('../client/tiers.json', import.meta.url);
/** Limits of one `commits` run. A provider that allows a smaller block span makes the span shrink. */
const LOG_SPAN = 10_000n;
const MAX_LOG_REQUESTS = 1000;
const MAX_LOG_BYTES = 8 * 1024 * 1024;
const MAX_COMMITS = 200;
const READ_CHUNK = 10;
const LOST_BACKUP = 'The proof and the salt cannot be recovered from the chain. With a lost backup a commit can never be revealed: only resolveCommit remains. It returns the deposit if the bond closed inside the reveal window or its verifier code changed, and burns it after the window otherwise.';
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
  '  node tools/popper-journal.mjs commits --hunter <0x..> --registry <0x..> --from-block <n> --rpc <url> [--rpc2 <url>] [--to-block <n>] [--chain <id>] [--json]',
  '',
  'For status, list and watch the registry and chain id come from the backup and are checked against the endpoint. Two RPC endpoints that disagree is an error.',
  `list and watch look at up to ${MAX_BACKUPS} backups; other files and subdirectories are skipped and counted.`,
  'A file that cannot be read, a damaged commit backup and a hunt pool backup are named as NOT CHECKED and make the exit code 1.',
  'Pool backups belong in a directory of their own: see popper-pools.mjs and popper-pool-keeper.mjs.',
  `watch prints each of REVEALABLE, DEADLINE_SOON (--soon-s, default ${DEFAULT_SOON_S}), REFUNDABLE, FORFEITABLE, BOND_UNBONDING, SETTLE_READY and`,
  'PREDICATE_VIOLATED once per commit. It remembers nothing between runs. Ctrl-C stops it. With --json a file that was not checked is one',
  '{"ok":false,"event":"NOT_CHECKED","file","error"} line, printed once and again if the problem comes back.',
  'For an onChainInvariant bond the journal asks the verifier whether the predicate is violated now. While it holds, the next step is to wait.',
  'PREDICATE_VIOLATED is printed again if the predicate held in between. It describes one block and does not say a reveal will get through.',
  'When the two endpoints answer isFalsified differently, the predicate of that bond is NOT CHECKED and the other backups go on.',
  '',
  'commits needs no backup: it reads the registry event logs from --from-block (at or before your first commit) and shows each commit that',
  `was mined up to --to-block (default: latest): bond, hash, deadlines, how it ended, and the resolveCommit command. At most ${MAX_COMMITS} commits.`,
  LOST_BACKUP,
  '',
  'Vault and token answers belong to the creator of a bond. When slashableAssets, the vault asset or the token data failed, does not decode',
  'or differs between the endpoints, the bond is named as NOT CHECKED with the reason (notChecked in the JSON of status, list and commits;',
  '{"event":"NOT_CHECKED","file","notChecked"} in watch, once until it clears). Phase, deadlines, events and next step do not use those answers.',
  'So watch neither prints nor repeats an event because of them, and it asks again on the next pass. The journal has no filter.',
  '',
  'Exit codes: 0 = ok, 1 = runtime/RPC/disagreement/bad input or a backup that could not be checked, 2 = usage error. A NOT CHECKED bond',
  'alone is still 0: a script has to read notChecked. A backup, or its commit or bond record, that could not be read stays 1.',
  '',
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
  commits: { flags: ['hunter', 'registry', 'from-block', 'to-block', 'rpc', 'rpc2', 'chain'], required: ['hunter', 'registry', 'from-block', 'rpc'] },
};

function uintFlag(v, name, min, max) {
  if (!/^[0-9]{1,9}$/.test(v) || Number(v) < min || Number(v) > max) throw new UsageError(`--${name} must be a whole number from ${min} to ${max}`);
  return Number(v);
}

function blockFlag(v, name) {
  if (!/^[0-9]{1,15}$/.test(v)) throw new UsageError(`--${name} must be a block number`);
  return BigInt(v);
}

export function parseCli(argv) {
  const options = { json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' }, once: { type: 'boolean' } };
  for (const n of ['backup', 'dir', 'rpc', 'rpc2', 'chain', 'poll-ms', 'soon-s', 'hunter', 'registry', 'from-block', 'to-block']) options[n] = { type: 'string' };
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
  if (!command || !Object.hasOwn(COMMANDS, command)) throw new UsageError('expected a command: status, list, watch, verify or commits (see --help)');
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
  for (const n of ['hunter', 'registry']) {
    if (values[n] === undefined) continue;
    const a = parseAddress(values[n]);
    if (!a.ok) throw new UsageError(`--${n}: ${a.error}`);
    cfg[n] = a.checksum;
  }
  if (command === 'commits') {
    cfg.fromBlock = blockFlag(values['from-block'], 'from-block');
    cfg.toBlock = values['to-block'] === undefined ? null : blockFlag(values['to-block'], 'to-block');
    if (cfg.toBlock !== null && cfg.toBlock < cfg.fromBlock) throw new UsageError('--to-block must not be smaller than --from-block');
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
  if (st.size > MAX_BACKUP_BYTES) throw new CommitBackupError(`not a valid popper-commit-backup/v1 file (${TOO_LARGE})`);
  const view = publicView(parseCommitBackup(String(fsCall('the backup', () => env.readFile(path, 'utf8')))));
  const exposed = env.platform !== 'win32' && (st.mode & 0o077) !== 0;
  return { view, path, fileWarnings: exposed ? ['the backup file is readable by group or others and holds your proof and salt: chmod 600 it'] : [] };
}

/** Which popper backup format `text` carries the tag of. Works on a file that was cut off, which JSON.parse does not. */
function backupTag(text) {
  if (text.includes('popper-commit-backup/')) return 'commit';
  return text.includes('popper-hunt-backup/') ? 'pool' : null;
}

const POOL_BACKUP = 'this is a hunt pool backup, which the journal does not follow: use popper-pools.mjs and popper-pool-keeper.mjs, and keep pool backups in a directory of their own';

/**
 * One directory entry: {item} for a verified commit backup, {failed} for a file that must not be passed over in silence (it
 * cannot be read, or it carries a popper backup tag), or null for anything else. `failed` never holds file contents.
 */
function classifyFile(env, path) {
  const failed = (kind, error) => ({ failed: { path, kind, error } });
  let st;
  try {
    st = fsCall('this entry', () => env.stat(path));
    if (!st.isFile()) return null; // a subdirectory, a socket: not a backup file
    if (st.size <= MAX_BACKUP_BYTES) return { item: loadPublic(env, path) };
  } catch (e) {
    if (e instanceof JournalError) return failed('unreadable', e.message);
    if (!(e instanceof CommitBackupError)) throw e;
    let tag;
    try {
      tag = backupTag(String(fsCall('this file', () => env.readFile(path, 'utf8'))));
    } catch (again) {
      return failed('unreadable', again.message);
    }
    if (tag === 'commit') return failed('damaged_backup', e.message);
    return tag === 'pool' ? failed('pool_backup', POOL_BACKUP) : null;
  }
  // Too large to be parsed: only its start is read, to tell a broken backup from a film.
  try {
    const tag = backupTag(String(fsCall('this file', () => env.readHead(path, TAG_PREFIX_BYTES))));
    if (tag === 'pool') return failed('pool_backup', POOL_BACKUP);
    return tag === 'commit' ? failed('damaged_backup', `not a valid popper-commit-backup/v1 file (${TOO_LARGE})`) : null;
  } catch (e) {
    return failed('unreadable', e.message);
  }
}

/** Every commit backup directly inside --dir, in name order, plus the files that need attention and a count of the others. */
function scanDir(env, dir) {
  const names = fsCall('--dir', () => env.readdir(dir)).slice().sort();
  const found = [];
  const failed = [];
  let skipped = 0;
  let truncated = names.length > MAX_DIR_ENTRIES;
  for (const name of names.slice(0, MAX_DIR_ENTRIES)) {
    const got = classifyFile(env, join(dir, name));
    if (got === null) skipped++;
    else if (got.failed) failed.push(got.failed);
    else if (found.length === MAX_BACKUPS) {
      truncated = true;
      break;
    } else found.push(got.item);
  }
  return { found, failed, skipped, truncated };
}

/* ------------------------------------------------------------------ chain reads */

const view1 = (name, inputs) => Object.freeze({ type: 'function', name, stateMutability: 'view', inputs, outputs: [{ name: '', type: 'uint256' }] });
const FN_ETH_CREDITS = view1('ethCredits', [{ name: 'account', type: 'address' }]);
const FN_SHARE_CREDITS = view1('shareCredits', [{ name: 'vault', type: 'address' }, { name: 'account', type: 'address' }]);

async function openRegistry(cfg, env, registry) {
  // Fresh clients per run keep nothing between polls but the URL.
  const { sources, info } = await connectBonds([cfg.rpc, cfg.rpc2].filter(Boolean).map((u) => new BondReader(env.mkClient(u), registry)));
  if (sources.agreement.level === 'red') throw new SourceDisagreement(sources.agreement.text);
  if (cfg.chain !== null && info.chainId !== cfg.chain) throw new JournalError(`the RPC reports chain id ${info.chainId} but --chain is ${cfg.chain}`, 'CHAIN_MISMATCH');
  if (!info.registryCode) throw new JournalError('the registry code could not be fetched from the RPC; retry', 'RPC_ERROR');
  if (info.registryCode.size === 0) throw new JournalError(`${cfg.command === 'commits' ? '--registry is an address' : 'the backup names a registry'} with no contract code on this chain (wrong RPC or wrong chain)`, 'NO_REGISTRY');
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

/** Is the verifier code no longer the code pinned at creation? null = it could not be read. */
const codeChanged = (bv, bond) => (bv.verifierCode ? bv.verifierCode.size === 0 || bv.verifierCode.hash !== bond.verifierCodehash.toLowerCase() : null);

/** `list` between the warnings about the session itself: an old block first, a second endpoint that did not answer all last. */
function withSessionWarnings(env, sources, info, unchecked, list) {
  const age = env.now() - info.block.timestamp;
  if (age > BLOCK_SKEW_WARN_SECONDS) list.unshift(`the latest block is ${formatDuration(age)} old by your clock: the node may be lagging, so you may have LESS time than shown`);
  if (unchecked || sources.agreement.level === 'amber') list.push('not fully cross-checked: one RPC endpoint could not answer part of this');
  return list;
}

/** The trust list names the verifier codehashes beyond the built-in ones. Unreadable: say so once, keep the built-in ones. */
function loadTiers(env) {
  try {
    return parseTiers(JSON.parse(String(env.readTiers())));
  } catch (_) {
    env.err('Warning: client/tiers.json could not be read: only the built-in verifier codehashes are recognised');
    return EMPTY_TIERS;
  }
}

/** A path we can print back faithfully goes into the command; one with control or non-ASCII characters stays a placeholder. */
const printablePath = (p) => (sanitizeLine(p, 4096) === p ? shellQuote(p) : '<backup.json>');

/**
 * checkInvariant, but a different answer to isFalsified costs only this bond: that call runs into the target, a contract the creator of
 * the bond chose. invariant-check.mjs has no error code for it, only these fixed words (popper-journal.test.mjs fails when they change).
 * Different code at the verifier or the target is still an error.
 */
async function predicateOf(env, sources, registry, bond) {
  try {
    return await checkInvariant(sources, registry, bond, { tiers: env.tiers });
  } catch (e) {
    if (!(e instanceof SourceDisagreement && e.message.startsWith('the RPC endpoints returned different answers to isFalsified'))) throw e;
    return { state: 'not_checked', reason: 'the RPC endpoints answer isFalsified differently: the target of the claim can cause that, or one of them is wrong or lying' };
  }
}

async function checkOne(cfg, env, ctx, item) {
  const { view, path } = item;
  const { sources, info } = ctx;
  if (info.chainId !== view.chainId) throw new JournalError(`the RPC reports chain id ${info.chainId} but the backup was made for chain ${view.chainId}`, 'CHAIN_MISMATCH');
  const commit = await sources.getCommit(view.hunter.toLowerCase(), view.commitHash);
  const [bv] = await loadBondsIsolated(sources, [view.bondId]);
  if (!bv.bond) throw new JournalError(`bond #${view.bondId} could not be read`, 'RPC_ERROR');
  const bond = bv.bond.state === STATE.NONE ? null : bv.bond;
  const verifierChanged = bond ? codeChanged(bv, bond) : null;

  const recorded = commit.committedAt !== 0n && commit.bondId === view.bondId;
  let credits = null;
  if (commit.committedAt === 0n) {
    credits = {
      ethWei: await agreedUint(ctx, FN_ETH_CREDITS, [view.hunter]),
      shares: bond ? await agreedUint(ctx, FN_SHARE_CREDITS, [bond.vault, view.hunter]) : null,
    };
  }
  const now = info.block.timestamp;
  // Only for an onChainInvariant bond, and only while a reveal is still ahead. No other claim kind is ever asked.
  let predicate = null;
  if (recorded && bond && verifierChanged !== true && now <= commit.committedAt + info.commitMaturity + info.revealWindow
    && claimKindForCodehash(env.tiers, bond.verifierCodehash) === 'onChainInvariant') {
    predicate = await predicateOf(env, sources, view.registry, bond);
  }
  const entry = journalEntry({ publicView: view, commit, bond, constants: info, now, verifierChanged, credits, predicate });
  const warnings = withSessionWarnings(env, sources, info, bv.unchecked?.length > 0, [...entry.warnings, ...item.fileWarnings]);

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
    ...(bv.notChecked ? { notChecked: [notCheckedRecord(bv)] } : {}),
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

const PREDICATE_TEXT = Object.freeze({
  violated: 'violated at this block (it can change, and another mature commit can be revealed first)',
  holds: 'not violated at this block: a reveal now would revert',
  not_checked: 'NOT CHECKED',
});

/** Nothing the journal prints uses an answer of the vault or the token. */
function bondNotChecked(env, r, indent = '') {
  env.out(`${indent}${notCheckedLine(r)}`);
  env.out(`${indent}  phase, deadlines, events and next step rest on what the registry itself stores and do not use that answer`);
}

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
  for (const r of e.notChecked ?? []) bondNotChecked(env, r, '  ');
  if (e.predicate !== null) env.out(`  predicate ${PREDICATE_TEXT[e.predicate]}`);
  env.out(`  next (${e.next.action}): ${e.next.command}`);
  for (const w of e.withdraw) if (w.command !== e.next.command) env.out(`  withdraw ${w.asset}: ${w.command}`);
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
  const { found, failed: files, skipped, truncated } = scanDir(env, cfg.dir);
  const results = await checkMany(cfg, env, found);
  const failed = results.filter((r) => r.error).length;
  const notChecked = files.map((f) => ({ file: fileName(f.path), kind: f.kind, error: f.error }));
  const entries = results.map((r) => (r.error ? { file: fileName(r.item.path), ...r.item.view, error: r.error } : { file: fileName(r.item.path), ...r.out }));
  const problem = [
    failed && `${failed} commit backup(s) could not be checked`,
    files.length && `${files.length} file(s) are unreadable or are backups the journal cannot use`,
  ].filter(Boolean).join('; ') || null;
  if (cfg.json) {
    env.out(json({ ok: !problem, command: 'list', ...(problem ? { error: problem } : {}), entries, notChecked, skipped, truncated }));
  } else {
    for (const e of entries) {
      env.out(`== ${e.file}`);
      if (e.error) env.out(`  NOT CHECKED: ${e.error}`);
      else humanEntry(env, e);
    }
    for (const f of notChecked) env.out(`== ${f.file}\n  NOT CHECKED: ${f.error}`);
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
  if (r.out.predicate === 'violated') events.push('PREDICATE_VIOLATED');
  return events;
}

async function runWatch(cfg, env) {
  const seen = new Set(); // "commit|EVENT", memory only
  let complaints = new Set();
  let gaps = new Set(); // the bonds named as NOT CHECKED in the last round
  let lastCount = null;
  let failed = false; // about the last finished round only: a blip that cleared is not a failure
  while (!env.signal?.aborted) {
    const { found, failed: files, skipped, truncated } = scanDir(env, cfg.dir);
    if (truncated) throw new JournalError(`more than ${MAX_BACKUPS} backups or ${MAX_DIR_ENTRIES} files in --dir: watching only some of them would be unsafe, split the directory`, 'TOO_MANY');
    const count = `watching ${found.length} commit backup(s), ${skipped} other file(s) skipped`;
    if (count !== lastCount) env.err((lastCount = count));
    const results = await unlessAborted(env.signal, checkMany(cfg, env, found));
    if (results === null || env.signal?.aborted) break;
    failed = false;
    const now = new Set();
    const gapsNow = new Set();
    const complain = (file, error) => {
      failed = true;
      const line = `Error: ${file}: not checked: ${error}`;
      now.add(line);
      if (complaints.has(line)) return; // once, and again if it comes back after a good round
      env.err(line);
      if (cfg.json) env.out(json({ ok: false, event: 'NOT_CHECKED', file, error }));
    };
    for (const f of files) complain(fileName(f.path), f.error);
    for (const r of results) {
      const file = fileName(r.item.path);
      if (r.error) {
        complain(file, r.error);
        continue;
      }
      const { chainId, registry, hunter, commitHash, bondId, predicate } = r.out;
      // Not a failed round: the events below do not need the missing answer. Said once, and again if it comes back.
      for (const record of r.out.notChecked ?? []) {
        const key = `${file}|${record.read}|${record.reason}`;
        gapsNow.add(key);
        if (gaps.has(key)) continue;
        if (cfg.json) env.out(json({ event: 'NOT_CHECKED', file, notChecked: [record] }));
        else bondNotChecked(env, record);
      }
      // A predicate that holds again re-arms its event: the hunter is waiting for exactly that change.
      if (predicate === 'holds') seen.delete(`${chainId}|${registry}|${hunter}|${commitHash}|PREDICATE_VIOLATED`);
      for (const event of eventsOf(r, cfg.soonS)) {
        const key = `${chainId}|${registry}|${hunter}|${commitHash}|${event}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const { phase, secondsToMaturity, secondsLeft, warnings, next } = r.out;
        if (cfg.json) env.out(json({ event, file, bondId, chainId, registry, hunter, commitHash, phase, secondsToMaturity, secondsLeft, predicate, warnings, next }));
        else {
          env.out(`${event}  bond #${bondId}  ${file}${secondsLeft !== null ? `  ${formatDuration(secondsLeft)} left` : ''}`);
          for (const w of warnings) env.out(`  WARNING: ${sanitizeLine(w, 600)}`);
          env.out(`  next (${next.action}): ${next.command}`);
        }
      }
    }
    complaints = now;
    gaps = gapsNow;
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

/* ------------------------------------------------------------------ commits: from the event logs, without a backup */

const COMMIT_EVENTS = ['ChallengeCommitted', 'BondFalsified', 'CommitRefunded', 'CommitForfeited'].map((n) => EFFECT_EVENTS[n]);
const EVENT_BY_TOPIC = new Map(COMMIT_EVENTS.map((e) => [topic0(e), e]));

/** One endpoint's eth_getLogs answer, checked against what was asked and decoded; anything else is a malformed answer. */
function readLogs(raw, registry, hunterTopic, from, to) {
  const bad = () => new RpcError('shape', 'eth_getLogs returned something that was not asked for');
  if (!Array.isArray(raw)) throw bad();
  const seen = new Set();
  const events = raw.map((l) => {
    if (!l || l.removed === true || typeof l.address !== 'string' || l.address.toLowerCase() !== registry) throw bad();
    // every one of the four events has exactly two indexed members, in this order: bondId, hunter
    if (!Array.isArray(l.topics) || l.topics.length !== 3 || l.topics.some((t) => !isHexN(t, 32))) throw bad();
    const def = EVENT_BY_TOPIC.get(l.topics[0].toLowerCase());
    if (!def || l.topics[2].toLowerCase() !== hunterTopic || !isHexN(l.transactionHash, 32) || !isHex(l.data)) throw bad();
    const block = parseQuantity(l.blockNumber, 'log block number');
    const index = parseQuantity(l.logIndex, 'log index');
    if (block < from || block > to || seen.has(`${block}:${index}`)) throw bad();
    seen.add(`${block}:${index}`);
    let args;
    try {
      args = decode(def.inputs.slice(2), l.data);
    } catch (e) {
      if (e instanceof AbiError) throw bad();
      throw e;
    }
    const byHash = def.name !== 'BondFalsified'; // that event names the bond and the hunter, not the commit
    return {
      name: def.name, bondId: BigInt(l.topics[1]), block, index, txHash: l.transactionHash.toLowerCase(),
      commitHash: byHash ? args[0].toLowerCase() : null, value: byHash ? args[1] : null,
    };
  });
  return events.sort((a, b) => (a.block !== b.block ? (a.block < b.block ? -1 : 1) : a.index < b.index ? -1 : 1));
}

/**
 * The four events of one hunter, identical on every endpoint, in chain order. Blocks from..needed are always covered, or it
 * throws; needed..to only as far as the limits of one run allow. `searched` is the last block that was covered.
 */
async function hunterEvents(ctx, registry, hunter, from, needed, to) {
  const reg = registry.toLowerCase();
  const hunterTopic = '0x' + '0'.repeat(24) + hunter.slice(2).toLowerCase();
  const tooLong = () => new JournalError('the block range is too long to search: pass a later --from-block, just before your first commit, or a --to-block just after it', 'TOO_MANY');
  if ((needed - from) / LOG_SPAN >= BigInt(MAX_LOG_REQUESTS)) throw tooLong();
  const events = [];
  let span = LOG_SPAN;
  let requests = 0;
  for (let start = from; start <= to;) {
    if (requests >= MAX_LOG_REQUESTS && start > needed) return { events, searched: start - 1n };
    if (++requests > 2 * MAX_LOG_REQUESTS) throw tooLong();
    const end = start + span - 1n < to ? start + span - 1n : to;
    const filter = { address: reg, fromBlock: '0x' + start.toString(16), toBlock: '0x' + end.toString(16), topics: [[...EVENT_BY_TOPIC.keys()], null, hunterTopic] };
    let answers;
    try {
      answers = await Promise.all(ctx.sources.active.map(async (r) => readLogs(await r.rpc.request('eth_getLogs', [filter], { maxResponseBytes: MAX_LOG_BYTES }), reg, hunterTopic, start, end)));
    } catch (e) {
      // providers cap the block span or the response size in their own ways: ask for less until one block is left
      if (!(e instanceof RpcError) || end === start || !['size', 'rpc', 'http', 'revert'].includes(e.kind)) throw e;
      span = (end - start + 1n) / 2n;
      continue;
    }
    if (answers.some((a) => json(a) !== json(answers[0]))) throw new SourceDisagreement('the RPC endpoints returned different event logs: one of them is wrong or lying');
    events.push(...answers[0]);
    if (events.length > 4 * MAX_COMMITS) {
      if (end >= needed) return { events, searched: end };
      throw new JournalError(`more than ${4 * MAX_COMMITS} events of this hunter in the range: narrow it with --from-block and --to-block`, 'TOO_MANY');
    }
    start = end + 1n;
  }
  return { events, searched: to };
}

/** The deadline in the event and the stored commit time belong together: is this record the one this event announced? */
const isRecordOf = (row, record, info) => record.committedAt !== 0n && record.bondId === row.bondId
  && record.committedAt + info.commitMaturity + info.revealWindow === row.revealDeadline;

/**
 * Give every ChallengeCommitted its end. A refund and a forfeit carry the commit hash. A win (BondFalsified) does not, so it
 * belongs to the one commit of that hunter on that bond that is gone without another end; if that is not exactly one, the
 * logs are incomplete and nothing is guessed. `records` maps a commit hash to the stored record now.
 */
export function matchCommits(events, records, info) {
  const rows = [];
  const open = new Map();
  const wins = [];
  let unmatched = 0;
  events.forEach((e, at) => {
    if (e.name === 'ChallengeCommitted') {
      const row = { bondId: e.bondId, commitHash: e.commitHash, revealDeadline: e.value, block: e.block, txHash: e.txHash, at, goneBy: null, outcome: null, end: null, record: null, contradicted: false };
      if (open.has(e.commitHash)) open.get(e.commitHash).goneBy = at; // the registry takes the same hash again only when the first is gone
      open.set(e.commitHash, row);
      rows.push(row);
    } else if (e.name === 'BondFalsified') wins.push({ ...e, at });
    else {
      const row = open.get(e.commitHash);
      if (!row || row.bondId !== e.bondId) unmatched++;
      else {
        row.outcome = e.name === 'CommitRefunded' ? 'refunded' : 'forfeited';
        row.end = { block: e.block, txHash: e.txHash };
        open.delete(e.commitHash);
      }
    }
  });
  for (const [hash, row] of open) {
    const record = records.get(hash);
    if (isRecordOf(row, record, info)) Object.assign(row, { outcome: 'live', record });
    else if (record.committedAt !== 0n) row.contradicted = true; // something else is stored under this hash
  }
  for (const r of rows) if (r.end && isRecordOf(r, records.get(r.commitHash), info)) r.contradicted = true; // ended, yet still stored
  for (const w of wins) {
    const gone = rows.filter((r) => r.outcome === null && r.bondId === w.bondId && r.at < w.at && (r.goneBy === null || r.goneBy > w.at));
    if (gone.length === 1) Object.assign(gone[0], { outcome: 'won', end: { block: w.block, txHash: w.txHash } });
    else if (gone.length === 0) unmatched++;
  }
  for (const r of rows) {
    if (r.contradicted) Object.assign(r, { outcome: 'unknown', end: null });
    r.outcome ??= 'unknown';
  }
  return { rows, unmatched };
}

async function inChunks(list, size, work) {
  const out = [];
  for (let i = 0; i < list.length; i += size) out.push(...await work(list.slice(i, i + size)));
  return out;
}

/** What can be done about a commit that is still stored, without its backup. */
function resolveAdvice(cls, verifierChanged) {
  if (cls.status === 'REFUNDABLE') return { possible: true, note: 'anyone can resolve it now and the deposit is credited to the hunter, who then withdraws it' };
  if (cls.status !== 'FORFEITABLE' && verifierChanged === null) {
    return { possible: false, note: `the verifier code was not checked, so whether this refunds the deposit now or reverts (CommitStillLive) is not known: run this again first. After ${formatTimestamp(cls.deadline)} it burns the deposit, unless the bond closed inside the window or the verifier code changed` };
  }
  if (cls.status === 'FORFEITABLE') {
    return { possible: true, note: verifierChanged === null
      ? 'the window is over. The verifier code was not checked, so whether resolving refunds the deposit or burns it is not known: run this again first'
      : 'the window is over: resolving burns the deposit and nobody gets it' };
  }
  return { possible: false, note: `reverts now (CommitStillLive). It refunds the deposit once the bond has closed inside the window or the verifier code has changed; after ${formatTimestamp(cls.deadline)} it burns the deposit otherwise` };
}

async function runCommits(cfg, env) {
  const { registry, hunter } = cfg;
  const ctx = await openRegistry(cfg, env, registry);
  const { sources, info } = ctx;
  const head = info.block.number;
  if (cfg.fromBlock > head) throw new JournalError('--from-block is above the latest block this RPC serves', 'RANGE');
  if (cfg.toBlock !== null && cfg.toBlock > head) throw new JournalError('--to-block is above the latest block this RPC serves', 'RANGE');
  const toBlock = cfg.toBlock ?? head;

  // Ends are read past --to-block, up to the pinned block or as far as one run reaches. A commit that ended further on is told
  // apart from an open one by its stored record, and is reported as unknown.
  const { events, searched } = await hunterEvents(ctx, registry, hunter, cfg.fromBlock, toBlock, head);
  const made = events.filter((e) => e.name === 'ChallengeCommitted');
  if (made.filter((e) => e.block <= toBlock).length > MAX_COMMITS) throw new JournalError(`more than ${MAX_COMMITS} commits in the range: pass a later --from-block or an earlier --to-block`, 'TOO_MANY');
  const hashes = [...new Set(made.map((e) => e.commitHash))]; // later ones too: a win is matched against every commit on that bond
  const records = new Map(await inChunks(hashes, READ_CHUNK, (part) => Promise.all(part.map(async (h) => [h, await sources.getCommit(hunter.toLowerCase(), h)]))));
  const { rows: all, unmatched } = matchCommits(events, records, info);
  const rows = all.filter((r) => r.block <= toBlock);

  const ids = [...new Set(rows.map((r) => r.bondId))];
  const budget = newBudget();
  const bonds = new Map((await inChunks(ids, READ_CHUNK, (part) => loadBondsIsolated(sources, part, { budget }))).map((v) => [v.id, v]));
  for (const id of ids) if (!bonds.get(id)?.bond || bonds.get(id).bond.state === STATE.NONE) throw new JournalError(`bond #${id} could not be read`, 'RPC_ERROR');

  // A win closes the bond: one that is not FALSIFIED was not won, whatever the logs say.
  for (const r of rows) if (r.outcome === 'won' && bonds.get(r.bondId).bond.state !== STATE.FALSIFIED) Object.assign(r, { outcome: 'unknown', end: null });

  const now = info.block.timestamp;
  const commits = rows.map((r) => {
    const { bond } = bonds.get(r.bondId);
    const verifierChanged = codeChanged(bonds.get(r.bondId), bond);
    const cls = classifyCommitStatus({ commit: r.record, bond, commitMaturity: info.commitMaturity, revealWindow: info.revealWindow, verifierChanged: verifierChanged === true, nowSeconds: now });
    const warnings = [];
    if (r.outcome === 'live' && verifierChanged === null) warnings.push('the verifier code was not checked: if it changed, this commit is refundable');
    if (r.outcome === 'unknown' && searched < head) warnings.push(`how this commit ended is not known: the logs were not searched above block ${searched}. Pass a later --from-block to search further.`);
    else if (r.outcome === 'unknown') warnings.push('how this commit ended could not be told: the logs this RPC served and the registry state do not fit together. Try another RPC.');
    return {
      bondId: r.bondId,
      commitHash: r.commitHash,
      outcome: r.outcome,
      phase: cls.status,
      maturesAt: r.revealDeadline - info.revealWindow,
      revealDeadline: r.revealDeadline,
      depositWei: r.record ? r.record.deposit : null,
      bondState: stateName(bond.state),
      committedBlock: r.block,
      committedTx: r.txHash,
      endedBlock: r.end?.block ?? null,
      endedTx: r.end?.txHash ?? null,
      resolve: r.outcome === 'live'
        ? { ...resolveAdvice(cls, verifierChanged), command: buildResolve({ registry, bondId: r.bondId, hunter, commitHash: r.commitHash, chainId: info.chainId })[0].command }
        : null,
      warnings,
    };
  });

  const warnings = withSessionWarnings(env, sources, info, [...bonds.values()].some((v) => v.unchecked?.length > 0), []);
  if (unmatched) warnings.push(`${unmatched} event(s) of this hunter end a commit that was made before --from-block: pass an earlier one to see it`);
  if (!commits.length) warnings.push('no commit of this hunter in these blocks. An earlier one is not shown (pass an earlier --from-block), and an RPC that no longer keeps logs that old answers with an empty list too: try another one before you conclude there is none.');
  const ethWei = await agreedUint(ctx, FN_ETH_CREDITS, [hunter]);
  const vaults = [...new Set(ids.map((id) => bonds.get(id).bond.vault.toLowerCase()))].map(toChecksumAddress);
  const shares = await inChunks(vaults, READ_CHUNK, (part) => Promise.all(part.map(async (vault) => ({ vault, shares: await agreedUint(ctx, FN_SHARE_CREDITS, [vault, hunter]) }))));
  if (ethWei === null || shares.some((s) => s.shares === null)) warnings.push('not every credit of the hunter could be read: there may be more to withdraw than shown');
  const pay = { registry, to: hunter, holder: hunter, chainId: info.chainId };
  const withdraw = [
    ...(ethWei > 0n ? [{ asset: 'eth', command: buildWithdrawEth({ ...pay, amount: ethWei })[0].command }] : []),
    ...shares.filter((s) => s.shares > 0n).map((s) => ({ asset: 'shares', command: buildWithdrawShares({ ...pay, vault: s.vault, amount: s.shares })[0].command })),
  ];

  const lost = commits.filter((c) => c.outcome === 'unknown').length;
  const problem = lost ? `how ${lost} commit(s) ended could not be told` : null;
  const notChecked = ids.map((id) => bonds.get(id)).filter((v) => v.notChecked).map(notCheckedRecord);
  const report = {
    ok: !problem, command: 'commits', ...(problem ? { error: problem } : {}),
    chainId: info.chainId, registry, hunter, fromBlock: cfg.fromBlock, toBlock, block: head, blockTimestamp: now, rpcSources: sources.active.length,
    note: LOST_BACKUP, commits, credits: { ethWei, shares }, withdraw, warnings, ...(notChecked.length ? { notChecked } : {}),
  };
  if (cfg.json) env.out(json(report));
  else humanCommits(env, report);
  if (problem) env.err('Error: ' + problem);
  return problem ? 1 : 0;
}

const OUTCOME_TEXT = Object.freeze({
  live: 'still live',
  won: 'revealed and won',
  refunded: 'refunded (the deposit was credited to the hunter)',
  forfeited: 'forfeited (the deposit was burned)',
  unknown: 'NOT KNOWN',
});

function humanCommits(env, r) {
  env.out(`commits of ${r.hunter}  registry ${r.registry}  chain ${r.chainId}  blocks ${r.fromBlock}..${r.toBlock}`);
  env.out(`read at block ${r.block} on ${r.rpcSources === 2 ? '2 RPC endpoints' : '1 RPC endpoint (not cross-checked)'}`);
  env.out(r.note);
  for (const w of r.warnings) env.out(`WARNING: ${sanitizeLine(w, 600)}`);
  for (const g of r.notChecked ?? []) bondNotChecked(env, g);
  for (const c of r.commits) {
    env.out('');
    env.out(`commit ${c.commitHash}  bond #${c.bondId} (${c.bondState})`);
    env.out(`  outcome ${OUTCOME_TEXT[c.outcome]}${c.outcome === 'live' ? `, phase ${c.phase}, deposit ${c.depositWei} wei` : ''}`);
    env.out(`  committed in block ${c.committedBlock}, tx ${c.committedTx}`);
    if (c.endedBlock !== null) env.out(`  ended in block ${c.endedBlock}, tx ${c.endedTx}`);
    env.out(`  reveal window ${formatTimestamp(c.maturesAt)} to ${formatTimestamp(c.revealDeadline)} (inclusive)`);
    for (const w of c.warnings) env.out(`  WARNING: ${sanitizeLine(w, 600)}`);
    if (c.resolve) {
      env.out(`  resolveCommit: ${c.resolve.note}`);
      env.out(`  ${c.resolve.command}`);
    }
  }
  if (r.withdraw.length) env.out('\ncredited to the hunter in the registry (per address, not per commit):');
  for (const w of r.withdraw) for (const line of w.command.split('\n')) env.out(`  ${line}`);
  if (r.commits.some((c) => c.phase === 'MATURING' || c.phase === 'REVEALABLE')) env.out('\nIf you still have the backup file of a live commit: node tools/popper-journal.mjs status --backup <file> --rpc <your rpc>');
}

const RUNNERS = { status: runStatus, list: runList, watch: runWatch, verify: runVerify, commits: runCommits };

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

/** The first `bytes` bytes of a file as text, without reading the rest. */
function readHead(path, bytes) {
  const fd = openSync(path, 'r');
  try {
    const buf = Buffer.alloc(bytes);
    return buf.toString('utf8', 0, readSync(fd, buf, 0, bytes, 0));
  } finally {
    closeSync(fd);
  }
}

export async function main(argv, io = {}) {
  const env = {
    out: io.writeOut || ((l) => process.stdout.write(l + '\n')),
    err: io.writeErr || ((l) => process.stderr.write(l + '\n')),
    mkClient: io.mkClient || ((u) => new RpcClient(u)),
    readFile: io.readFile || ((p, enc) => readFileSync(p, enc)),
    stat: io.stat || ((p) => statSync(p)),
    readHead: io.readHead || readHead,
    readTiers: io.readTiers || (() => readFileSync(TIERS_URL, 'utf8')),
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
    env.tiers = ['status', 'list', 'watch'].includes(cfg.command) ? loadTiers(env) : EMPTY_TIERS;
    return await RUNNERS[cfg.command](cfg, env);
  } catch (e) {
    const { exit, message } = describe(e);
    const safe = sanitizeLine(message, 400);
    if (asJson) env.out(JSON.stringify({ ok: false, error: safe }));
    env.err('Error: ' + safe);
    return exit;
  }
}

if (isMain(import.meta.url)) {
  const argv = process.argv.slice(2);
  const stop = new AbortController();
  if (argv.includes('watch')) for (const s of ['SIGINT', 'SIGTERM']) process.once(s, () => stop.abort());
  // `journal watch | head -1`: the reader is gone, so stop polling and end with the exit code the run has, without a stack trace.
  let piped = true;
  process.stdout.on('error', (e) => {
    if (e.code !== 'EPIPE') throw e;
    piped = false;
    stop.abort();
  });
  process.stderr.on('error', (e) => { if (e.code !== 'EPIPE') throw e; });
  process.exitCode = await main(argv, { signal: stop.signal });
  // A request still in flight would keep the process alive until its timeout: flush stdout, then leave.
  if (stop.signal.aborted && piped) process.stdout.write('', () => process.exit());
  else if (stop.signal.aborted) process.exit();
}
