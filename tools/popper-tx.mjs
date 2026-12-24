#!/usr/bin/env node
// popper-tx.mjs - READ-ONLY transaction hand-off and tracking. `status` says what happened to a transaction hash;
// `export` writes an unsigned transaction (or a Safe Transaction Builder batch) for you to sign elsewhere. It never holds
// a key, never signs and never sends. A reveal is built only from a commitment backup file and written only to --out
// (mode 0600, never overwritten), so the proof and salt never appear in argv or on stdout.
// Exit codes: 0 = ok, 1 = runtime / RPC / disagreement / wrong chain / invalid input, 2 = usage. Licence: MIT.

import { writeFileSync, chmodSync, openSync, fstatSync, readSync, closeSync, constants } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { RpcClient, validateRpcUrl } from '../client/js/rpc.js';
import { hostKey } from '../client/js/sources.js';
import { parseChainId } from '../client/js/config.js';
import { parseAddress } from '../client/js/address.js';
import { sanitizeLine } from '../client/js/format.js';
import { hexToBytes } from '../client/js/bytes.js';
import { buildCommitBackup } from '../client/js/commit.js';
import { checkTransaction, parseTxHash, parseConfirmations, DEFAULT_CONFIRMATIONS, MAX_CONFIRMATIONS } from '../client/js/tx-status.js';
import { buildUnsignedTx, buildSafeBatch, WRITE_ABI, MAX_PROOF_BYTES } from '../client/js/tx-export.js';

const MAX_BACKUP_BYTES = 4 * MAX_PROOF_BYTES;

class UsageError extends Error {}

export const USAGE = [
  'popper-tx: track a transaction, or export an unsigned one. Read-only: never signs or sends.',
  '',
  '  node tools/popper-tx.mjs status <txHash> --rpc <url> [--rpc2 <url>] --registry <0x..> --chain <id> [--confirmations n] [--json]',
  '  node tools/popper-tx.mjs export <action> --registry <0x..> --chain <id> [fields] [--safe [--safe-address <0x..>]] [--out <file>] [--json]',
  '',
  `  --confirmations  target, default ${DEFAULT_CONFIRMATIONS}, capped at ${MAX_CONFIRMATIONS}`,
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
  '    revealAndFalsify --backup <commit backup json> --out <new file>   (no Safe export: a proposal would publish the proof)',
  '',
  'Export checks the inputs only, not the chain state: the registry may still revert it.',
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
  revealAndFalsify: ['backup'],
};

function parse(argv) {
  const names = new Set(['rpc', 'rpc2', 'registry', 'chain', 'confirmations', 'safe-address', 'out', 'backup', ...Object.keys(CREATE_FLAGS), ...Object.keys(PARAM_FLAGS)]);
  const options = { json: { type: 'boolean' }, safe: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } };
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

async function status(flags, hashArg, env) {
  only(flags, ['rpc', 'rpc2', 'registry', 'chain', 'confirmations', 'json']);
  const hash = parseTxHash(hashArg);
  if (!hash) throw new UsageError('status needs a transaction hash (0x + 64 hex characters)');
  const { registry, chainId } = network(flags);
  if (!flags.rpc) throw new UsageError('--rpc is required');
  const urls = [flags.rpc, flags.rpc2].filter((u) => u !== undefined).map((u) => {
    try {
      return validateRpcUrl(u).toString();
    } catch (e) {
      throw new UsageError(sanitizeLine(e.message, 160));
    }
  });
  if (urls.length === 2 && hostKey(urls[0]) === hostKey(urls[1])) throw new UsageError('--rpc2 shares a host with --rpc: that is one source, not two');
  const target = parseConfirmations(flags.confirmations);
  if (target === null) throw new UsageError('--confirmations must be a positive integer');
  const r = await checkTransaction({ clients: urls.map(env.mkClient), hash, registry, chainId, confirmations: target });
  const code = r.state === 'disagree' || r.state === 'wrong-chain' ? 1 : 0;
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
    if (!fstatSync(fd).isFile()) throw new Error('not a regular file');
    const buf = Buffer.alloc(MAX_BACKUP_BYTES + 1);
    let n = 0;
    for (let got = -1; got !== 0 && n < buf.length; n += got) got = readSync(fd, buf, n, buf.length - n, null);
    if (n > MAX_BACKUP_BYTES) throw new Error('too large');
    return buf.toString('utf8', 0, n);
  } finally {
    closeSync(fd);
  }
}

/** Fields of a reveal from the commitment backup; the backup is re-derived so a damaged or foreign file is refused. */
function revealParams(path, { registry, chainId }, env) {
  let b;
  try {
    b = JSON.parse(env.read(path));
    if (b?.schema !== 'popper-commit-backup/v1') throw new Error('schema');
    const again = buildCommitBackup({ ...b, proof: hexToBytes(b.proofHex, MAX_BACKUP_BYTES), proofDigest: undefined, commitHash: undefined });
    if (again.commitHash !== String(b.commitHash).toLowerCase()) throw new Error('hash');
    b = again;
  } catch (_) {
    throw new Error('--backup is not a readable, self-consistent popper-commit-backup/v1 file');
  }
  if (b.registry !== registry || b.chainId !== chainId.toString()) throw new Error('--backup belongs to another registry or chain');
  return { params: { bondId: b.bondId, proof: b.proofHex, salt: b.salt }, hunter: b.hunter };
}

function exportTx(flags, action, env) {
  if (!Object.hasOwn(WRITE_ABI, action || '')) throw new UsageError('export needs an action: ' + Object.keys(WRITE_ABI).join(', '));
  only(flags, ['registry', 'chain', 'json', 'safe', 'safe-address', 'out', ...ACTION_FLAGS[action]]);
  const net = network(flags);
  if (flags['safe-address'] !== undefined && !flags.safe) throw new UsageError('--safe-address needs --safe');
  const reveal = action === 'revealAndFalsify';
  if (reveal && flags.safe) throw new UsageError('a reveal is not exported as a Safe batch: proposing it would publish the proof and salt early');
  if (reveal && (!flags.backup || !flags.out)) throw new UsageError('revealAndFalsify needs --backup <file> and --out <new file>');

  let params = {};
  let hunter = null;
  if (reveal) ({ params, hunter } = revealParams(flags.backup, net, env));
  else if (action === 'createBond') params = { input: Object.fromEntries(Object.entries(CREATE_FLAGS).map(([f, k]) => [k, flags[f]])) };
  else for (const f of ACTION_FLAGS[action]) params[PARAM_FLAGS[f]] = flags[f];
  const tx = buildUnsignedTx({ action, ...net, params });
  if (hunter) tx.warnings.push(`Sign with the committing hunter ${hunter}; any other sender reverts.`);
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
  else if (flags.json) env.out(JSON.stringify({ ok: true, action, out: flags.out, secret: tx.secret }));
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
    if (command === 'export') return exportTx(flags, arg, env);
    throw new UsageError('expected `status` or `export` (see --help)');
  } catch (e) {
    const usage = e instanceof UsageError;
    const message = sanitizeLine(String(e?.message || 'failed'), 300);
    if (json) env.out(JSON.stringify({ ok: false, error: message }));
    env.err('Error: ' + message);
    return usage ? 2 : 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
