#!/usr/bin/env node
// popper-tx.mjs - READ-ONLY transaction hand-off and tracking. `status` says what happened to a transaction hash;
// `export` writes an unsigned transaction (or a Safe Transaction Builder batch) for you to sign elsewhere. It never holds
// a key, never signs and never sends. A reveal is built only from a commitment backup file and written only to --out
// (mode 0600, never overwritten), so the proof and salt never appear in argv or on stdout. Like popper-cli `hunter reveal` it needs --rpc,
// which refuses a commit that is not revealable (tools/lib/reveal-rule.mjs), or an explicit --offline; only the commit hash is sent.
// Exit codes: 0 = ok (status: the transaction succeeded and has the wanted confirmations), 1 = runtime / RPC / disagreement / wrong chain /
// invalid input, or a Safe transaction whose effect no event shows, 2 = usage. Only status: 3 = not final yet (pending, not found, reorged,
// too few confirmations, or not confirmed by both endpoints), 4 = final and failed. Licence: MIT.

import { readFileSync, writeFileSync, chmodSync, openSync, fstatSync, readSync, closeSync, constants } from 'node:fs';
import { isMain } from './lib/is-main.mjs';
import { ignoreClosedOutput } from './lib/closed-output.mjs';
import { parseArgs } from 'node:util';
import { RpcClient, RpcError, validateRpcUrl } from '../client/js/rpc.js';
import { hostKey } from '../client/js/sources.js';
import { parseChainId } from '../client/js/config.js';
import { parseAddress } from '../client/js/address.js';
import { parseBondId, sanitizeLine, formatTimestamp } from '../client/js/format.js';
import { hexToBytes } from '../client/js/bytes.js';
import { parseStrictJson } from '../client/js/strict-json.js';
import { buildCommitBackup } from '../client/js/commit.js';
import { describeFailure } from '../client/js/registry.js';
import { checkTransaction, parseTxHash, parseConfirmations, DEFAULT_CONFIRMATIONS, MAX_CONFIRMATIONS } from '../client/js/tx-status.js';
import { buildUnsignedTx, buildSafeBatch, WRITE_ABI, MAX_PROOF_BYTES } from '../client/js/tx-export.js';
import { UsageError, openRegistry, checkReveal, enforce } from './popper-cli.mjs';
import { revealModeProblem, revealRiskHelp, REVEAL_NOT_CHECKED } from './lib/reveal-rule.mjs';

const MAX_BACKUP_BYTES = 4 * MAX_PROOF_BYTES;

export const USAGE = [
  'popper-tx: track a transaction, or export an unsigned one. Read-only: never signs or sends.',
  '',
  '  node tools/popper-tx.mjs status <txHash> --rpc <url> [--rpc2 <url>] --registry <0x..> --chain <id> [--confirmations n] [--json]',
  '  node tools/popper-tx.mjs export <action> --registry <0x..> --chain <id> [fields] [--safe [--safe-address <0x..>]] [--out <file>] [--json]',
  '',
  `  --confirmations  target, 1 to ${MAX_CONFIRMATIONS}, default ${DEFAULT_CONFIRMATIONS}; a larger number is refused`,
  '  actions and fields:',
  '    createBond       --vault --verifier --spec-hash --unbonding-days --commit-deposit-wei --assets [--claim-params] [--metadata-ref] [--tranche-bps] [--min-shares-out]',
  '    approve          --token --amount           (spender is always the registry)',
  '    topUp            --bond --assets [--min-shares-out]',
  '    harvestYield | skimYield | initiateUnbond | settle   --bond',
  '    withdrawShares   --vault --to --amount',
  '    withdrawEth      --to --amount',
  '    sweepFees        --vault',
  '    commitChallenge  --bond --commit-hash --deposit-wei',
  '    resolveCommit    --bond --hunter --commit-hash',
  '    revealAndFalsify --backup <commit backup json> --out <new file> [--bond] (--rpc <url> [--rpc2 <url>] [--force] | --offline)',
  '                     --rpc refuses a commit that is not revealable now; --force writes the file anyway; --offline checks nothing.',
  '                     It warns when settle() can land before the reveal, or when little time is left.',
  '                     No Safe export: a proposal would publish the proof.',
  ...revealRiskHelp('                     '),
  '',
  'For every other action export checks the inputs only, not the chain state: the registry may still revert it.',
  '',
  'Exit codes:',
  '  0 = ok; for status only when the transaction succeeded and has the wanted confirmations ("ok": true in --json)',
  '  1 = runtime or RPC error, endpoints that disagree, wrong chain, invalid input, or a Safe transaction whose effect no event shows',
  '  2 = usage error',
  '  3 = status: not final yet (pending, not found, reorged, too few confirmations, or not confirmed by both endpoints): ask again later',
  '  4 = status: final and failed (reverted, or the call inside a Safe transaction failed): asking again will not change it',
].join('\n');

/** flag -> createBond input key / action parameter key. */
const CREATE_FLAGS = {
  vault: 'vault', verifier: 'verifier', 'claim-params': 'claimParams', 'spec-hash': 'specHash', 'metadata-ref': 'metadataRef',
  'unbonding-days': 'unbondingDays', 'tranche-bps': 'trancheBps', 'commit-deposit-wei': 'commitDepositWei', assets: 'assets', 'min-shares-out': 'minSharesOut',
};
const PARAM_FLAGS = {
  token: 'token', amount: 'amount', bond: 'bondId', assets: 'assets', 'min-shares-out': 'minSharesOut', vault: 'vault', to: 'to',
  'commit-hash': 'commitHash', 'deposit-wei': 'depositWei', hunter: 'hunter',
};
const ACTION_FLAGS = {
  createBond: Object.keys(CREATE_FLAGS), approve: ['token', 'amount'], topUp: ['bond', 'assets', 'min-shares-out'], harvestYield: ['bond'],
  skimYield: ['bond'], initiateUnbond: ['bond'], settle: ['bond'], withdrawShares: ['vault', 'to', 'amount'], withdrawEth: ['to', 'amount'],
  sweepFees: ['vault'], commitChallenge: ['bond', 'commit-hash', 'deposit-wei'], resolveCommit: ['bond', 'hunter', 'commit-hash'],
  revealAndFalsify: ['backup', 'bond', 'rpc', 'rpc2', 'offline', 'force'],
};

function parse(argv) {
  const names = new Set(['rpc', 'rpc2', 'registry', 'chain', 'confirmations', 'safe-address', 'out', 'backup', ...Object.keys(CREATE_FLAGS), ...Object.keys(PARAM_FLAGS)]);
  const options = { json: { type: 'boolean' }, safe: { type: 'boolean' }, offline: { type: 'boolean' }, force: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } };
  for (const n of names) options[n] = { type: 'string' };
  let parsed;
  try {
    parsed = parseArgs({ args: argv, options, allowPositionals: true, strict: true, tokens: true });
  } catch (e) {
    // Never echo the message: it can contain an argument value the user pasted by mistake (a key, for instance).
    throw new UsageError(e.code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION' ? 'unknown option' : 'bad arguments (see --help)');
  }
  const seen = parsed.tokens.filter((t) => t.kind === 'option').map((t) => t.name);
  if (new Set(seen).size !== seen.length) throw new UsageError('an option was given twice');
  return parsed;
}

function only(flags, allowed) {
  const bad = Object.keys(flags).find((k) => !allowed.includes(k));
  if (bad) throw new UsageError(`--${bad} does not apply to this command`);
}

function network(flags) {
  const registry = parseAddress(flags.registry || '');
  if (!registry.ok) throw new UsageError('--registry: ' + registry.error);
  const chainId = parseChainId(flags.chain || '');
  if (chainId === null) throw new UsageError('--chain must be a positive chain id');
  return { registry: registry.checksum, chainId };
}

/** --rpc and --rpc2 as validated URLs; two of them must be two hosts. */
function rpcUrls(flags) {
  const urls = [flags.rpc, flags.rpc2].filter((u) => u !== undefined).map((u) => {
    try {
      return validateRpcUrl(u).toString();
    } catch (e) {
      throw new UsageError(sanitizeLine(e.message, 160));
    }
  });
  if (urls.length === 2 && hostKey(urls[0]) === hostKey(urls[1])) throw new UsageError('--rpc2 shares a host with --rpc: that is one source, not two');
  return urls;
}

/** Exit code of `status` for a checkTransaction result: 0 is only a success that can be relied on (see the header). */
function statusExit(r) {
  if (r.state === 'disagree' || r.state === 'wrong-chain') return 1;
  if (!r.final) return 3;
  if (r.state !== 'succeeded') return 4;
  return r.unconfirmed ? 1 : 0;
}

async function status(flags, hashArg, env) {
  only(flags, ['rpc', 'rpc2', 'registry', 'chain', 'confirmations', 'json']);
  const hash = parseTxHash(hashArg);
  if (!hash) throw new UsageError('status needs a transaction hash (0x + 64 hex characters)');
  const { registry, chainId } = network(flags);
  if (!flags.rpc) throw new UsageError('--rpc is required');
  const urls = rpcUrls(flags);
  const target = parseConfirmations(flags.confirmations);
  // parseConfirmations lowers a larger number and reads an empty text as the default: exit 0 would then promise less than was asked for
  if (target === null || (flags.confirmations !== undefined && Number(flags.confirmations) !== target)) {
    throw new UsageError(`--confirmations must be an integer from 1 to ${MAX_CONFIRMATIONS}`);
  }
  const r = await checkTransaction({ clients: urls.map(env.mkClient), hash, registry, chainId, confirmations: target });
  const code = statusExit(r);
  if (flags.json) env.out(JSON.stringify({ ok: code === 0, status: r }));
  else {
    env.out(`${r.state.toUpperCase()}: ${r.summary}`);
    for (const c of r.calls) env.out(`  call: ${c.name || 'unrecognised'} to ${c.to} ${Object.entries(c.args).map(([k, v]) => `${k}=${v}`).join(' ')}`.trimEnd());
    if (r.bondId) env.out('  new bond id: ' + r.bondId);
    if (r.revertReason) env.out('  reason: ' + r.revertReason);
    for (const m of r.meaning) env.out('  ' + m);
    for (const n of r.notes) env.out('  note: ' + n);
    if (r.next) env.out('  next: ' + r.next);
  }
  return code;
}

/** Text of a regular file of at most MAX_BACKUP_BYTES; devices and pipes are refused before anything is read. */
function readBounded(path) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    if (!fstatSync(fd).isFile()) {
      throw Object.assign(new Error('--backup is not a readable regular file: a pipe or a device is refused. Save the backup in a file only you can read (umask 077) and use that path'), { code: 'NOT_A_FILE' });
    }
    const buf = Buffer.alloc(MAX_BACKUP_BYTES + 1);
    let n = 0;
    for (let got = -1; got !== 0 && n < buf.length; n += got) got = readSync(fd, buf, n, buf.length - n, null);
    if (n > MAX_BACKUP_BYTES) throw new Error('too large');
    return buf.toString('utf8', 0, n);
  } finally {
    closeSync(fd);
  }
}

/** The commitment backup of a reveal; it is re-derived, so a damaged file is refused, and must be for the registry, chain and bond of the flags. */
function readBackup(path, { registry, chainId }, bondId, env) {
  let b;
  try {
    b = parseStrictJson(env.read(path));
    if (b?.schema !== 'popper-commit-backup/v1') throw new Error('schema');
    const again = buildCommitBackup({ ...b, proof: hexToBytes(b.proofHex, MAX_BACKUP_BYTES), proofDigest: undefined, commitHash: undefined });
    if (again.commitHash !== String(b.commitHash).toLowerCase()) throw new Error('hash');
    b = again;
  } catch (e) {
    if (e?.code === 'NOT_A_FILE') throw e;
    throw new Error('--backup is not a readable, self-consistent popper-commit-backup/v1 file');
  }
  if (b.registry !== registry || b.chainId !== chainId.toString()) throw new Error('--backup belongs to another registry or chain');
  if (bondId !== null && b.bondId !== bondId.toString()) throw new Error(`--backup is for bond #${b.bondId}, not --bond ${bondId}`);
  return b;
}

/**
 * The reveal transaction of a backup, by the rule every tool shares. With --rpc the commit must be revealable now (or --force); without it
 * --offline must be said. Returns {tx, checked}; `checked` is null when nothing was read from the chain.
 */
async function buildReveal(flags, net, env) {
  const mode = revealModeProblem(flags, 'revealAndFalsify');
  if (mode !== null) throw new UsageError(mode);
  if (flags.rpc2 !== undefined && flags.rpc === undefined) throw new UsageError('--rpc2 needs --rpc');
  const urls = rpcUrls(flags);
  const bondFlag = flags.bond === undefined ? null : parseBondId(flags.bond);
  if (flags.bond !== undefined && bondFlag === null) throw new UsageError('--bond must be a positive integer bond id');
  const b = readBackup(flags.backup, net, bondFlag, env);
  const warnings = [`Sign with the committing hunter ${b.hunter}; any other sender reverts.`];
  let checked = null;
  let claimParams = null;
  if (urls.length > 0) {
    const ctx = await openRegistry({ rpc: urls[0], rpc2: urls[1] ?? null, registry: net.registry, chain: net.chainId }, env);
    const r = await checkReveal(ctx, env, { bondId: BigInt(b.bondId), hunter: b.hunter, commitHash: b.commitHash, proof: hexToBytes(b.proofHex, MAX_BACKUP_BYTES) });
    enforce({ force: !!flags.force, toFile: true }, warnings, r.problems);
    warnings.push(...r.warnings, `Commit ${r.status} at block ${ctx.check.block} (${formatTimestamp(ctx.check.blockTimestamp)}); ${ctx.check.text}.`
      + (r.status === 'REVEALABLE' ? ` The reveal window closes at ${formatTimestamp(r.deadline)}: do not send this later.` : ''));
    claimParams = r.bond?.claimParams ?? null;
    checked = { status: r.status, summary: r.summary, maturesAt: r.maturesAt, deadline: r.deadline, block: ctx.check.block, sources: ctx.check.sources, disputed: ctx.check.disputed, proofCheck: r.proofCheck };
  } else {
    warnings.push(REVEAL_NOT_CHECKED + '.');
  }
  const tx = buildUnsignedTx({ action: 'revealAndFalsify', ...net, params: { bondId: b.bondId, proof: b.proofHex, salt: b.salt, claimParams } });
  tx.warnings.push(...warnings);
  return { tx, checked };
}

async function exportTx(flags, action, env) {
  if (!Object.hasOwn(WRITE_ABI, action || '')) throw new UsageError('export needs an action: ' + Object.keys(WRITE_ABI).join(', '));
  only(flags, ['registry', 'chain', 'json', 'safe', 'safe-address', 'out', ...ACTION_FLAGS[action]]);
  const net = network(flags);
  if (flags['safe-address'] !== undefined && !flags.safe) throw new UsageError('--safe-address needs --safe');
  const reveal = action === 'revealAndFalsify';
  if (reveal && flags.safe) throw new UsageError('a reveal is not exported as a Safe batch: proposing it would publish the proof and salt early');
  if (reveal && (!flags.backup || !flags.out)) throw new UsageError('revealAndFalsify needs --backup <file> and --out <new file>');

  let tx;
  let checked = null;
  if (reveal) {
    ({ tx, checked } = await buildReveal(flags, net, env));
  } else {
    const params = action === 'createBond'
      ? { input: Object.fromEntries(Object.entries(CREATE_FLAGS).map(([f, k]) => [k, flags[f]])) }
      : Object.fromEntries(ACTION_FLAGS[action].map((f) => [PARAM_FLAGS[f], flags[f]]));
    tx = buildUnsignedTx({ action, ...net, params });
  }
  const doc = flags.safe ? buildSafeBatch([tx], { safeAddress: flags['safe-address'] ?? null, createdAt: env.now() }) : tx;

  if (flags.out) {
    try {
      env.writeNew(flags.out, JSON.stringify(doc, null, 2) + '\n');
    } catch (e) {
      throw new Error(`cannot write --out (${sanitizeLine(String(e.code || 'error'), 20)}); existing files are never overwritten`);
    }
  }
  for (const w of tx.warnings) env.err('warning: ' + w);
  if (!flags.out) env.out(flags.json || flags.safe ? JSON.stringify(doc) : JSON.stringify(doc, null, 2));
  else if (flags.json) env.out(JSON.stringify({ ok: true, action, out: flags.out, secret: tx.secret, ...(reveal ? { checked } : {}) }, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)));
  else env.out(`Wrote unsigned ${action}${flags.safe ? ' Safe batch' : ''} to ${flags.out}${tx.secret ? ' (SECRET until mined)' : ''}.`);
  return 0;
}

/** Run the CLI; returns the exit code. `io` overrides for tests. */
export async function main(argv, io = {}) {
  const env = {
    out: io.writeOut || ((l) => process.stdout.write(l + '\n')),
    err: io.writeErr || ((l) => process.stderr.write(l + '\n')),
    mkClient: io.mkClient || ((u) => new RpcClient(u)),
    read: io.read || readBounded,
    readFile: io.readFile || readFileSync, // the shipped tiers.json, for the local proof check
    now: io.now || (() => Date.now()),
    writeNew: io.writeNew || ((p, data) => {
      writeFileSync(p, data, { flag: 'wx', mode: 0o600 });
      chmodSync(p, 0o600);
    }),
  };
  let json = argv.includes('--json');
  try {
    const { values: flags, positionals } = parse(argv);
    json = !!flags.json;
    if (flags.help) {
      env.out(USAGE);
      return 0;
    }
    const [command, arg, extra] = positionals;
    if (extra !== undefined) throw new UsageError('too many arguments');
    if (command === 'status') return await status(flags, arg, env);
    if (command === 'export') return await exportTx(flags, arg, env);
    throw new UsageError('expected `status` or `export` (see --help)');
  } catch (e) {
    const usage = e instanceof UsageError;
    const message = e instanceof RpcError ? describeFailure(e) : sanitizeLine(String(e?.message || 'failed'), 600);
    if (json) env.out(JSON.stringify({ ok: false, error: message }));
    env.err('Error: ' + message);
    return usage ? 2 : 1;
  }
}

if (isMain(import.meta.url)) {
  ignoreClosedOutput();
  process.exitCode = await main(process.argv.slice(2));
}
