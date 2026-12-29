#!/usr/bin/env node
// popper-cli.mjs - zero-dependency, non-custodial, READ-ONLY command generator for PopperRegistry claimants, keepers and hunters.
//
// It validates every input (EIP-55 enforced, bounds checked), optionally reads bond state over read-only JSON-RPC (eth_chainId,
// eth_getBlockByNumber, eth_getCode, eth_call, nothing else) to refuse commands the registry would revert, and PRINTS `cast`
// commands for a person to review and run with their own keystore. It never holds a key, never signs, never sends a transaction.
// Printed commands always use the placeholder RPC https://rpc.example.org and `--account <keystore>`: the RPC URL you pass here
// (which may embed an API key) is never echoed. The only file it ever writes is the hunter commit backup (--out, mode 0600,
// refuses to overwrite); a hunter proof is never put in an RPC call: it is checked locally (client/js/proof-check.js) against the
// bond claim before a commit or a reveal is printed.
//
// Exit codes: 0 = ok, 1 = runtime / RPC / disagreement / action-not-legal error, 2 = CLI usage error.
// Licence: MIT.

import { readFileSync, writeFileSync, chmodSync, readlinkSync, statSync, openSync, readSync, closeSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMain } from './lib/is-main.mjs';
import { ignoreClosedOutput } from './lib/closed-output.mjs';
import { RpcClient, RpcError, validateRpcUrl } from '../client/js/rpc.js';
import { RegistryReader, describeFailure, endpointsDifferText, uncheckedReads, verifierCodeProblem } from '../client/js/registry.js';
import { Sources, SourceDisagreement, hostKey } from '../client/js/sources.js';
import { encodeCall, decodeOutputs } from '../client/js/abi.js';
import { parseAddress, toChecksumAddress, ZERO_ADDRESS } from '../client/js/address.js';
import { isHex, isHexN, hexToBytes, bytesToHex } from '../client/js/bytes.js';
import { parseChainId } from '../client/js/config.js';
import { parseStrictJson, StrictJsonError } from '../client/js/strict-json.js';
import { parseBondId, sanitizeLine, sanitizeText, formatTimestamp, formatDuration, formatDays, formatNative, formatRatio, shortHex } from '../client/js/format.js';
import {
  commitHashLocal,
  proofDigestOf,
  buildCommitBackup,
  crossCheckVector,
  COMMIT_BACKUP_WARNING,
} from '../client/js/commit.js';
import { MAX_SHELL_PROOF_BYTES, MAX_AMOUNT, MAX_UINT96, shellQuote } from '../client/js/claimant.js';
import { MAX_PROOF_BYTES as MAX_EXPORT_PROOF_BYTES } from '../client/js/tx-export.js';
import { yieldLoadOpts } from '../client/js/yield-reads.js';
import { settleStatus } from '../client/js/actions.js';
import { holdbackWarning, laterOf } from '../client/js/holdback.js';
import { VERIFIER_ABI } from '../client/js/registry-abi.js';
import {
  STATE,
  stateName,
  computeHunterPayout,
  DEFAULT_SLASH_FEE_BPS,
} from '../client/js/metrics.js';
import { EMPTY_TIERS, parseTiers, claimLoadOpts, claimKindForCodehash, phase1Verifier } from '../client/js/tiers.js';
import { assessBond, assessRegistry } from '../client/js/assess.js';
import { amountText } from '../client/js/display.js';
import {
  PLACEHOLDER_RPC,
  buildCreateBondCommands,
  validateCreateBondInput,
  buildTopUp,
  buildHarvest,
  buildSkim,
  buildUnbond,
  buildSettle,
  buildWithdrawShares,
  buildWithdrawEth,
  buildSweep,
  buildCommit,
  buildReveal,
  buildResolve,
  legalActions,
} from './lib/cli-builders.mjs';
import { UNEXPECTED_ARGUMENT, unknownToken } from './lib/args.mjs';
import { badProof, checkProof, judgeProof, proofCheckLine } from './lib/proof-rule.mjs';
import { judgeReveal, revealModeProblem, revealRiskHelp, REVEAL_NOT_CHECKED } from './lib/reveal-rule.mjs';

/* ------------------------------------------------------------------ errors */

/** Bad command line or invalid input value: exit 2. */
export class UsageError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UsageError';
  }
}

/** Runtime failure (RPC, disagreement, action not legal, file I/O): exit 1. */
export class CliError extends Error {
  constructor(message, code = 'ERROR') {
    super(message);
    this.name = 'CliError';
    this.code = code;
  }
}

/* ------------------------------------------------------------------ constants */

const MAX_UINT256 = (1n << 256n) - 1n;
const MAX_PROOF_BYTES = 1 << 20;
const MAX_HEX_FILE_BYTES = 3 * MAX_PROOF_BYTES; // the largest proof as hex, with the other fields of a backup
/** Longest printed error or warning: room for a command with a claim and a file path in it. */
const MAX_MESSAGE = 1000;
const UINT_RE = /^(?:0|[1-9][0-9]{0,77})$/;
const BACKUP_SCHEMA = 'popper-commit-backup/v1';
const DEFAULT_TIERS_URL = new URL('../client/tiers.json', import.meta.url);

const FN_SHARE_CREDITS = Object.freeze({
  type: 'function',
  name: 'shareCredits',
  stateMutability: 'view',
  inputs: [{ name: 'vault', type: 'address' }, { name: 'account', type: 'address' }],
  outputs: [{ name: '', type: 'uint256' }],
});
const FN_ETH_CREDITS = Object.freeze({
  type: 'function',
  name: 'ethCredits',
  stateMutability: 'view',
  inputs: [{ name: 'account', type: 'address' }],
  outputs: [{ name: '', type: 'uint256' }],
});

const NET = ['rpc', 'rpc2', 'chain'];
const BOOL_FLAGS = new Set(['json', 'help', 'force', 'offline']);

const FN_VALIDATE_CLAIM = VERIFIER_ABI.find((f) => f.type === 'function' && f.name === 'validateClaim');

/**
 * One entry per `<group> <action>`: the value flags it accepts (anything else is a usage error, so a stray --private-key can
 * never be silently swallowed) and the ones it requires. `reveal` and `resolve` have custom requirements (--backup or the
 * individual fields), checked in their normalizers.
 */
const SPECS = {
  'claimant create': { value: [...NET, 'registry', 'vault', 'verifier', 'claim-params', 'spec-hash', 'metadata-ref', 'unbonding-days', 'tranche-bps', 'commit-deposit-wei', 'assets', 'min-shares-out'], required: ['registry', 'vault', 'verifier', 'spec-hash', 'unbonding-days', 'commit-deposit-wei', 'assets'] },
  'claimant topup': { value: [...NET, 'registry', 'bond', 'assets', 'min-shares-out', 'asset'], required: ['registry', 'bond', 'assets'] },
  'claimant harvest': { value: [...NET, 'registry', 'bond'], required: ['registry', 'bond'] },
  'claimant skim': { value: [...NET, 'registry', 'bond'], required: ['registry', 'bond'] },
  'claimant unbond': { value: [...NET, 'registry', 'bond'], required: ['registry', 'bond'] },
  'claimant settle': { value: [...NET, 'registry', 'bond'], required: ['registry', 'bond'] },
  'claimant withdraw-shares': { value: [...NET, 'registry', 'vault', 'to', 'amount', 'from'], required: ['registry', 'vault', 'to', 'amount'] },
  'claimant withdraw-eth': { value: [...NET, 'registry', 'to', 'amount', 'from'], required: ['registry', 'to', 'amount'] },
  'claimant sweep': { value: [...NET, 'registry', 'vault'], required: ['registry', 'vault'] },
  'hunter commit': { value: [...NET, 'registry', 'bond', 'hunter', 'proof-file', 'proof-format', 'salt', 'out', 'deposit-wei'], required: ['registry', 'bond', 'hunter', 'proof-file', 'out'] },
  'hunter reveal': { value: [...NET, 'backup', 'registry', 'bond', 'hunter', 'proof-file', 'proof-format', 'salt'], required: [] },
  'hunter resolve': { value: [...NET, 'backup', 'registry', 'bond', 'hunter', 'commit-hash'], required: [] },
  status: { value: [...NET, 'registry', 'bond', 'who', 'tiers'], required: ['registry', 'rpc'] },
};
const ALL_VALUE_FLAGS = new Set(Object.values(SPECS).flatMap((s) => s.value));
const GROUP_ACTIONS = {
  claimant: ['create', 'topup', 'harvest', 'skim', 'unbond', 'settle', 'withdraw-shares', 'withdraw-eth', 'sweep'],
  hunter: ['commit', 'reveal', 'resolve'],
};

export const USAGE = [
  'PopperRegistry CLI - zero-dep, non-custodial, read-only. Prints `cast` commands; never signs or sends.',
  '',
  'Usage:',
  '  node tools/popper-cli.mjs claimant <create|topup|harvest|skim|unbond|settle|withdraw-shares|withdraw-eth|sweep> --registry <0x..> [options]',
  '  node tools/popper-cli.mjs hunter <commit|reveal|resolve> [options]',
  '  node tools/popper-cli.mjs status <bondId> --registry <0x..> --rpc <url> [options]',
  '',
  'Common flags:',
  '  --registry <0x..>        PopperRegistry address (EIP-55 checksum enforced if mixed-case)',
  '  --rpc <url>              Optional (required for status): read-only JSON-RPC; checks bond state and refuses illegal actions',
  '  --rpc2 <url>             Optional second independent RPC (different host); answers are cross-checked, a disagreement is an error. Only the token',
  '                           data and the live value of a bond, which contracts chosen by its creator answer, are left out with a warning',
  '  --chain <id>             Expected chain id (decimal or 0x hex); verified against --rpc when given; needed by `hunter commit` offline',
  '  --force                  Print the command even when a check says it would revert or lose the deposit (warning added)',
  '  --json                   One compact JSON object on stdout instead of commented shell text',
  '  --help, -h               This help',
  '',
  'claimant create:  --vault --verifier --spec-hash --unbonding-days --commit-deposit-wei --assets [--claim-params 0x..] [--metadata-ref s] [--tranche-bps n] [--min-shares-out n]',
  '                  With --rpc a verifier without code or with EIP-7702 delegated code is refused: createBond reverts on both.',
  'claimant topup:   --bond --assets [--min-shares-out n] [--asset <0x..>  (or --rpc to read it from the bond)]',
  'claimant harvest | skim | unbond | settle:   --bond',
  'claimant withdraw-shares:  --vault --to --amount <n|all> [--from <0x..>]     (amount "all" needs --from and --rpc)',
  'claimant withdraw-eth:     --to --amount <n|all> [--from <0x..>]',
  'claimant sweep:   --vault',
  'hunter commit:    --bond --hunter --proof-file <path> --out <backup.json> [--proof-format raw|hex] [--salt 0x..32 bytes] [--deposit-wei n]',
  '                  The proof stays local: only the salt-blinded commit hash is printed. The 0600 backup (proof + salt) is written to --out',
  '                  (never overwritten). Keep it secret until reveal. --salt on the command line lands in shell history: prefer the random default.',
  '                  With --rpc the proof is first checked LOCALLY against the bond claim; a proof that cannot falsify is refused.',
  '                  It also warns when the commit would not hold settle() back: then the bond can close before the reveal.',
  'hunter reveal:    --backup <backup.json> | (--bond --hunter --proof-file <path> --salt 0x..)     [--registry --chain]',
  '                  Needs --rpc (checks the commit is revealable) or an explicit --offline (nothing is checked): a reveal publishes the proof.',
  '                  With --rpc it warns when settle() can land before the reveal, or when little time is left.',
  '                  With --backup (a file, not a pipe) the printed command reads the proof and the salt from it (jq); neither is printed.',
  ...revealRiskHelp('                  '),
  'hunter resolve:   --backup <backup.json> | (--bond --hunter --commit-hash 0x..)                [--registry]',
  'status:           <bondId> [--who <0x..>] [--tiers <tiers.json>]',
  '',
  `Every printed command uses ${PLACEHOLDER_RPC} and --account <keystore>; the RPC URL you pass is never printed.`,
  'Sends carry --chain <id> whenever the chain id is known (--rpc, --chain or --backup).',
  'Exit codes: 0 = ok, 1 = runtime/RPC/disagreement/action-not-legal error, 2 = CLI usage or input error.',
].join('\n');

/* ------------------------------------------------------------------ argument parsing */

/**
 * Parse argv into { group, action, flags, json, help, force }. `status` takes its bond id as the second positional (stored in
 * `action`). Rejects unknown flags, duplicate flags, missing and empty values, and never echoes a flag VALUE or a stray argument in an error.
 */
export function parseArgs(argv) {
  const out = { group: null, action: null, flags: {}, json: false, help: false, force: false, offline: false };
  let i = 0;
  if (argv.length > 0 && !String(argv[0]).startsWith('-')) {
    out.group = String(argv[0]);
    i = 1;
    if (out.group !== 'status' && !Object.prototype.hasOwnProperty.call(GROUP_ACTIONS, out.group)) {
      throw new UsageError(`unknown command, expected one of: ${[...Object.keys(GROUP_ACTIONS), 'status'].join(', ')}`);
    }
    if (argv.length > 1 && !String(argv[1]).startsWith('-')) {
      out.action = String(argv[1]);
      i = 2;
    }
  }
  const seen = new Set();
  for (; i < argv.length; i++) {
    const token = String(argv[i]);
    if (token === '-h') {
      if (seen.has('help')) throw new UsageError('duplicate flag: --help');
      seen.add('help');
      out.help = true;
      continue;
    }
    if (!token.startsWith('--')) throw new UsageError(UNEXPECTED_ARGUMENT);
    const key = token.slice(2);
    if (BOOL_FLAGS.has(key)) {
      if (seen.has(key)) throw new UsageError(`duplicate flag: --${key}`);
      seen.add(key);
      out[key] = true;
      continue;
    }
    if (!ALL_VALUE_FLAGS.has(key)) throw new UsageError(`unknown argument${unknownToken(token, i + 1)}`);
    if (seen.has(key)) throw new UsageError(`duplicate flag: --${key}`);
    if (i + 1 >= argv.length) throw new UsageError(`missing value for --${key}`);
    const trimmed = String(argv[++i]).trim();
    if (trimmed === '') throw new UsageError(`empty value for --${key}`);
    seen.add(key);
    out.flags[key] = trimmed;
  }
  return out;
}

function resolveSpec(parsed) {
  if (parsed.group === null) throw new UsageError('a command is required: claimant, hunter or status');
  if (parsed.group === 'status') {
    const spec = SPECS.status;
    const flags = { ...parsed.flags };
    if (parsed.action !== null) {
      if (flags.bond !== undefined) throw new UsageError('give the bond id once: either positionally or with --bond');
      flags.bond = parsed.action;
    }
    if (flags.bond === undefined) throw new UsageError('status needs a bond id: status <bondId>');
    return { key: 'status', spec, flags };
  }
  if (parsed.action === null) throw new UsageError(`${parsed.group} needs an action: ${GROUP_ACTIONS[parsed.group].join(', ')}`);
  if (!GROUP_ACTIONS[parsed.group].includes(parsed.action)) {
    throw new UsageError(`unknown ${parsed.group} action, expected one of: ${GROUP_ACTIONS[parsed.group].join(', ')}`);
  }
  const key = `${parsed.group} ${parsed.action}`;
  return { key, spec: SPECS[key], flags: parsed.flags };
}

/* ------------------------------------------------------------------ typed flag access */

function makeFlagReader(flags, key, spec) {
  for (const name of Object.keys(flags)) {
    if (!spec.value.includes(name)) throw new UsageError(`--${name} is not valid for "${key}"`);
  }
  for (const name of spec.required) {
    if (flags[name] === undefined) throw new UsageError(`--${name} is required for "${key}"`);
  }
  const warnings = [];
  const r = {
    warnings,
    has: (n) => flags[n] !== undefined,
    raw: (n) => flags[n],
    address(n, { allowZero = false } = {}) {
      if (flags[n] === undefined) return null;
      const p = parseAddress(flags[n]);
      if (!p.ok) throw new UsageError(`--${n}: ${p.error}`);
      if (!allowZero && p.address === ZERO_ADDRESS) throw new UsageError(`--${n} must not be the zero address`);
      if (p.unchecksummed) warnings.push(`--${n} has no EIP-55 checksum (all one case): verify every character against the original source; checksummed form ${p.checksum}`);
      return p.checksum;
    },
    uint(n, { positive = false, max = MAX_UINT256, maxLabel = 'uint256 max' } = {}) {
      if (flags[n] === undefined) return null;
      if (!UINT_RE.test(flags[n])) throw new UsageError(`--${n} must be a non-negative decimal integer`);
      const v = BigInt(flags[n]);
      if (positive && v === 0n) throw new UsageError(`--${n} must be greater than 0`);
      if (v > max) throw new UsageError(`--${n} exceeds ${maxLabel}`);
      return v;
    },
    bond() {
      if (flags.bond === undefined) return null;
      const id = parseBondId(flags.bond);
      if (id === null) throw new UsageError('--bond must be a positive integer bond id');
      return id;
    },
    hex32(n) {
      if (flags[n] === undefined) return null;
      if (!isHexN(flags[n], 32)) throw new UsageError(`--${n} must be 32 bytes of hex (0x + 64 hex characters)`);
      return flags[n].toLowerCase();
    },
  };
  return r;
}

/** Shared network flags: --rpc / --rpc2 / --chain / --registry. Returns normalized fields (registry may be null). */
function readNet(r, flags, { registryRequired = true } = {}) {
  const net = { rpc: null, rpc2: null, chain: null, registry: null };
  const check = (n) => {
    try {
      return validateRpcUrl(flags[n]).toString();
    } catch (e) {
      throw new UsageError(`--${n}: ${sanitizeLine(e.message, 160)}`);
    }
  };
  if (flags.rpc !== undefined) net.rpc = check('rpc');
  if (flags.rpc2 !== undefined) {
    if (net.rpc === null) throw new UsageError('--rpc2 needs --rpc');
    net.rpc2 = check('rpc2');
    if (hostKey(net.rpc2) === hostKey(net.rpc)) {
      throw new UsageError('--rpc2 shares a host with --rpc: two URLs on one host are one source, not two independent endpoints');
    }
  }
  if (flags.chain !== undefined) {
    net.chain = parseChainId(flags.chain);
    if (net.chain === null) throw new UsageError('--chain must be a positive chain id (decimal or 0x hex)');
  }
  net.registry = r.address('registry');
  if (registryRequired && net.registry === null) throw new UsageError('--registry is required');
  return net;
}

/* ------------------------------------------------------------------ environment / I/O */

function makeEnv(io) {
  const out = io.writeOut || ((line) => process.stdout.write(line + '\n'));
  const err = io.writeErr || ((line) => process.stderr.write(line + '\n'));
  return {
    out,
    err,
    mkClient: io.mkClient || ((u) => new RpcClient(u)),
    readFile: io.readFile || ((p, enc, max) => (max === undefined ? readFileSync(p, enc) : readAtMost(p, enc, max))),
    // mode 0600, create-only: a backup holds the proof and the salt, and overwriting one could destroy the only copy.
    writeNewFile:
      io.writeNewFile ||
      ((p, data) => {
        writeFileSync(p, data, { flag: 'wx', mode: 0o600 });
        chmodSync(p, 0o600);
      }),
    random: io.randomBytes || ((n) => new Uint8Array(randomBytes(n))),
    now: io.now || Date.now,
  };
}

/** A file or pipe of at most `max` bytes: a huge file or an endless pipe is refused after `max` bytes, not loaded first. */
function readAtMost(path, enc, max) {
  const fd = openSync(path, 'r');
  try {
    const chunks = [];
    let size = 0;
    for (;;) {
      const chunk = Buffer.alloc(Math.min(65536, max + 1 - size));
      const n = readSync(fd, chunk, 0, chunk.length, null);
      if (n === 0) break;
      chunks.push(chunk.subarray(0, n));
      size += n;
      if (size > max) throw Object.assign(new Error('too large'), { code: 'E2BIG' });
    }
    const all = Buffer.concat(chunks);
    return enc ? all.toString(enc) : all;
  } finally {
    closeSync(fd);
  }
}

function readUserFile(env, path, enc, label, max) {
  try {
    return env.readFile(path, enc, max);
  } catch (e) {
    if (e?.code === 'E2BIG') throw new CliError(`${label} is larger than ${max >> 20} MiB`, 'FILE');
    const code = e && e.code ? String(e.code) : 'error';
    throw new CliError(`cannot read ${label} (${sanitizeLine(code, 20)})`, 'FILE');
  }
}

/** This machine's clock in whole seconds, as the contracts count time. */
export const wallClock = (env) => BigInt(Math.floor(env.now() / 1000));

const jsonReplacer = (_k, v) => (typeof v === 'bigint' ? v.toString() : v);

/* ------------------------------------------------------------------ RPC session (read-only) */

/** Connect to one or two endpoints at a common block and require an agreeing registry. `cfg`: {rpc, rpc2, registry, chain}; `env`: {mkClient}. */
export async function openRegistry(cfg, env) {
  const readers = [cfg.rpc, cfg.rpc2].filter(Boolean).map((u) => new RegistryReader(env.mkClient(u), cfg.registry));
  const sources = new Sources(readers);
  const info = await sources.connect();
  if (sources.agreement.level === 'red') throw new CliError(sanitizeLine(sources.agreement.text, 400), 'DISAGREEMENT');
  if (cfg.chain !== null && info.chainId !== cfg.chain) {
    throw new CliError(`the RPC reports chain id ${info.chainId} but --chain is ${cfg.chain}`, 'CHAIN_MISMATCH');
  }
  if (!info.registryCode) throw new CliError('the registry code could not be fetched from the RPC (network or RPC error); retry', 'RPC_ERROR');
  if (info.registryCode.size === 0) throw new CliError('no contract code at --registry on this chain (wrong address or wrong chain)', 'NO_REGISTRY');
  const level = sources.agreement.level;
  const check = {
    sources: info.sources,
    level,
    chainId: info.chainId,
    block: info.block.number,
    blockTimestamp: info.block.timestamp,
    disputed: [], // what the endpoints answered differently about the bond of this command (noteDispute)
    text: level === 'single' ? 'single RPC source: not cross-checked (add --rpc2 for a second independent endpoint)' : sanitizeLine(sources.agreement.text, 300),
  };
  return { sources, info, check };
}

/**
 * Say it when the endpoints differ about a part of the bond that its creator controls. It is no refusal: a creator could else stop every commit
 * and reveal against the bond with a token or vault that answers two nodes differently.
 */
function noteDispute(ctx, view, warnings) {
  ctx.check.disputed = view.disputed ?? [];
  const differ = endpointsDifferText(view);
  if (differ) warnings.push(differ);
}

async function loadBondView(ctx, bondId, warnings, opts = {}) {
  const [view] = await ctx.sources.loadBonds([bondId], opts);
  if (!view.bond) throw new CliError(`bond #${bondId} could not be read: ${view.errors.join('; ')}`, 'RPC_ERROR');
  if (view.bond.state === STATE.NONE) throw new CliError(`bond #${bondId} does not exist (registry bondCount ${ctx.info.bondCount})`, 'NO_BOND');
  noteDispute(ctx, view, warnings);
  return view;
}

/** One read on every active endpoint; the answers must be identical. */
async function agreedCall(ctx, fn, args, to = ctx.sources.registry) {
  const data = encodeCall(fn, args);
  const answers = await Promise.all(ctx.sources.active.map((r) => r.rpc.ethCall(to, data, r.tag)));
  if (answers.some((a) => a !== answers[0])) throw new CliError('the RPC endpoints returned different answers to the same read: one of them is wrong or lying', 'DISAGREEMENT');
  return decodeOutputs(fn, answers[0])[0];
}

/**
 * The code at an address on every active endpoint: a hashCode result, or null when none answered. Different code is an error; an endpoint
 * that did not answer is a warning, because the read was then not cross-checked. `gap` says what stays unknown when none answered.
 */
async function agreedCode(ctx, warnings, label, address, gap) {
  const got = await Promise.all(ctx.sources.active.map((r) => r.codeInfo(address)));
  const known = got.filter(Boolean);
  if (known.some((c) => c.hash !== known[0].hash)) throw new CliError(`the RPC endpoints returned different ${label} code: one of them is wrong or lying`, 'DISAGREEMENT');
  if (known.length === 0) warnings.push(`the ${label} code could not be read from the RPC, so ${gap}`);
  else if (known.length < got.length) warnings.push(`the ${label} code came from one endpoint only: the other did not answer, so it was not cross-checked`);
  return known[0] ?? null;
}

/** What is known about verifier code by its hash: {name, claimKind}, both null for code that is neither built in nor in the trust list. */
export function knownVerifier(tiers, codehash) {
  const entry = phase1Verifier(codehash) ?? tiers.verifiers.find((v) => v.codehash === codehash.toLowerCase()) ?? null;
  return { name: entry ? entry.name : null, claimKind: claimKindForCodehash(tiers, codehash) };
}

/** Print-anyway valve: a failed legality check is an error unless --force, then it becomes a loud warning. */
function gate(cfg, warnings, ok, message) {
  if (!ok) enforce(cfg, warnings, [{ code: 'NOT_LEGAL', message }]);
}

/** Like gate(), for a command the registry would ACCEPT but that loses money: no "would revert" wording. */
function refuse(cfg, warnings, message, code) {
  enforce(cfg, warnings, [{ code, message }]);
}

/** --force, for every tool: without it the first problem is an error; with it each one becomes a warning. `cfg.toFile`: the output is a file. */
export function enforce(cfg, warnings, problems) {
  const [act, done] = cfg.toFile ? ['write the file', 'written'] : ['print the command', 'printed'];
  for (const { code, message } of problems) {
    if (!cfg.force) throw new CliError(`${message} (use --force to ${act} anyway)`, code);
    warnings.push(`${message} (${done} anyway because of --force${code === 'NOT_LEGAL' ? '; the registry would revert this today' : ''})`);
  }
}

/** 'ok' | 'changed' | 'unknown': the verifier code now against the hash pinned in the bond. */
function verifierState(view) {
  const c = view.verifierCode;
  if (!c) return 'unknown';
  return c.size > 0 && c.hash === view.bond.verifierCodehash.toLowerCase() ? 'ok' : 'changed';
}

/** verifier.validateClaim(claimParams), public data only. Only a clean `false` refuses: custom verifiers may not implement it. */
async function checkClaim(cfg, ctx, warnings, verifier, claimParams) {
  let valid;
  try {
    valid = await agreedCall(ctx, FN_VALIDATE_CLAIM, [claimParams], verifier);
  } catch (e) {
    if (e instanceof CliError && e.code === 'DISAGREEMENT') throw e;
    warnings.push(`the verifier's validateClaim(claimParams) could not be read (${describeFailure(e)}): make sure some proof can falsify these claimParams`);
    return;
  }
  if (valid === false) refuse(cfg, warnings, "the verifier's validateClaim(claimParams) returned false: no proof can ever falsify this bond, though the registry accepts it", 'UNFALSIFIABLE');
}

function offlineNote(cfg, warnings, what) {
  if (!cfg.rpc) warnings.push(`offline: ${what} was not checked on chain (pass --rpc to check it)`);
}

function result(command, cfg, ctx, extra = {}) {
  return {
    command,
    registry: cfg.registry,
    chainId: ctx ? ctx.info.chainId : (cfg.chain ?? cfg.backupChain ?? null),
    next: [],
    check: ctx ? ctx.check : null,
    warnings: [],
    lines: [],
    commands: [],
    ...extra,
  };
}

/* ------------------------------------------------------------------ claimant actions */

function normalizeCreate(r, flags) {
  const net = readNet(r, flags);
  return {
    ...net,
    input: {
      vault: r.address('vault') ?? undefined,
      verifier: r.address('verifier') ?? undefined,
      claimParams: flags['claim-params'] ?? '',
      specHash: flags['spec-hash'],
      metadataRef: flags['metadata-ref'] ?? '',
      unbondingDays: flags['unbonding-days'],
      trancheBps: flags['tranche-bps'] ?? '',
      commitDepositWei: flags['commit-deposit-wei'],
      assets: flags.assets,
      minSharesOut: flags['min-shares-out'] ?? '',
    },
  };
}

async function runCreate(cfg, env) {
  const warnings = [...cfg.warnings];
  const ctx = cfg.rpc ? await openRegistry(cfg, env) : null;
  const bounds = {};
  if (ctx) {
    for (const k of ['minCommitDeposit', 'maxCommitDeposit', 'maxTrancheBps']) if (typeof ctx.info[k] === 'bigint') bounds[k] = ctx.info[k];
  } else {
    warnings.push('offline: the commit deposit was not checked against the registry MIN_/MAX_COMMIT_DEPOSIT (pass --rpc to check it)');
  }
  const v = validateCreateBondInput(cfg.input, bounds);
  if (!v.ok) throw new UsageError(v.error);
  warnings.push(...v.warnings);
  if (/[(),"']/.test(v.value.metadataRef)) {
    warnings.push('metadata reference contains , ( ) or quotes: cast parses the createBond tuple argument and may split or reject it; prefer a plain URI such as ipfs://<cid>');
  }
  let verifierCode = null;
  if (ctx) {
    const vaultCode = await agreedCode(ctx, warnings, 'vault', v.value.vault, 'neither missing code (createBond reverts) nor EIP-7702 delegation (the holder of a key can change that code) was checked');
    if (vaultCode) {
      gate(cfg, warnings, vaultCode.size > 0, 'no contract code at the vault address on this chain (createBond would revert NotAContract)');
      if (vaultCode.delegate) {
        warnings.push(`the vault is an account that delegates its code to ${toChecksumAddress(vaultCode.delegate)} (EIP-7702): the registry accepts it, but the holder of its key can change that code at any time, and with it who can take the collateral`);
      }
    }
    verifierCode = await agreedCode(ctx, warnings, 'verifier', v.value.verifier,
      'neither missing code nor EIP-7702 delegation was checked (createBond reverts on both, after the approve is mined), and validateClaim(claimParams) was not asked: a bond it rejects can never be falsified');
    if (verifierCode) {
      const problem = verifierCodeProblem(verifierCode);
      gate(cfg, warnings, problem === null, problem);
      if (verifierCode.size > 0) await checkClaim(cfg, ctx, warnings, v.value.verifier, v.value.claimParams);
    }
  } else {
    warnings.push('offline: the code at the vault and verifier addresses was not read. createBond reverts for a verifier without code or with EIP-7702 delegated code, and the approve before it is then already mined (pass --rpc to check)');
    warnings.push(`offline: claimParams${v.value.claimParams === '0x' ? ' are EMPTY and' : ''} were not checked with the verifier's validateClaim; a bond it rejects can never be falsified (pass --rpc to check)`);
  }
  const res = result('claimant create', cfg, ctx);
  const built = buildCreateBondCommands({ registry: cfg.registry, validated: v.value, chainId: res.chainId });
  res.warnings = warnings;
  if (verifierCode && verifierCode.size > 0) {
    const { name, claimKind } = knownVerifier(loadTiersFile(env, null).tiers, verifierCode.hash);
    res.verifierCode = { ...verifierCode, name, claimKind };
    if (name !== null) res.lines.push(`verifier code: ${sanitizeLine(name, 60)}${claimKind ? ` (${claimKind} claims)` : ''}, code hash ${verifierCode.hash}`);
    else warnings.push(`UNKNOWN verifier code: hash ${verifierCode.hash} is not one this repository knows. Read its source before you bond: its code alone decides what falsifies the bond`);
  }
  res.commands = [{ title: 'Create a bond (approve the collateral, then createBond)', note: built.note, command: `${built.approveCmd}\n${built.createCmd}` }];
  res.params = {
    vault: v.value.vault,
    verifier: v.value.verifier,
    specHash: v.value.specHash,
    unbondingPeriod: v.value.unbondingPeriod,
    trancheBps: v.value.trancheBps,
    commitDepositWei: v.value.commitDepositWei,
    assets: v.value.assets,
    minSharesOut: v.value.minSharesOut,
  };
  return res;
}

function normalizeBondAction(r, flags) {
  return { ...readNet(r, flags), bondId: r.bond() };
}

/** harvest / skim / unbond / settle share one shape: load the bond over RPC (if given) and gate on its state. */
function bondActionRunner(command, build, check) {
  return async (cfg, env) => {
    const warnings = [...cfg.warnings];
    const ctx = cfg.rpc ? await openRegistry(cfg, env) : null;
    let ready = null;
    if (ctx) {
      const view = await loadBondView(ctx, cfg.bondId, warnings, yieldLoadOpts(ctx.info));
      const verdict = check(view, ctx, warnings);
      gate(cfg, warnings, verdict.ok, verdict.message);
      ready = verdict.ready ?? null;
      if (verdict.claimantOnly) warnings.push(`this action must be signed by the bond claimant ${toChecksumAddress(view.bond.claimant)}`);
    } else {
      offlineNote(cfg, warnings, 'the bond state');
    }
    const res = result(command, cfg, ctx, { bondId: cfg.bondId });
    res.warnings = warnings;
    res.commands = build({ registry: cfg.registry, bondId: cfg.bondId, ready, chainId: res.chainId });
    return res;
  };
}

const stateOk = (view, allowed, need, claimantOnly = false) => {
  const ok = allowed.includes(view.bond.state);
  return { ok, message: `bond #${view.id} is ${stateName(view.bond.state)}, but this action needs ${need}`, claimantOnly };
};

/** The keeper's legality engine (client/js/actions.js via legalActions) for one bond view. */
function bondActions(ctx, view, extra = {}) {
  const sl = view.slashable;
  return legalActions({
    bond: view.bond,
    metrics: view.metrics,
    challenged: view.challenged,
    yieldInfo: sl && typeof sl.ok === 'boolean' ? { liveOk: sl.ok, live: sl.assets, ...view.yieldReads } : undefined,
    constants: { yieldFeeBps: ctx.info.yieldFeeBps },
    verifier: verifierState(view),
    ...extra,
  });
}

/** Refuse when the engine says the action would revert; say so when it could not decide. */
function engineVerdict(ctx, view, warnings, action, claimantOnly = false) {
  const a = bondActions(ctx, view).find((x) => x.action === action);
  if (a.status === 'depends') warnings.push(`${a.reason}; not checked on chain`);
  return { ok: a.status !== 'blocked', message: `bond #${view.id}: ${a.reason}`, claimantOnly };
}

const stateThen = (allowed, need, action, claimantOnly) => (view, ctx, warnings) => {
  const s = stateOk(view, allowed, need, claimantOnly);
  return s.ok ? engineVerdict(ctx, view, warnings, action, claimantOnly) : s;
};

const runHarvest = bondActionRunner('claimant harvest', buildHarvest, stateThen([STATE.ACTIVE], 'ACTIVE', 'harvestYield', true));
const runSkim = bondActionRunner('claimant skim', buildSkim, stateThen([STATE.ACTIVE, STATE.UNBONDING], 'ACTIVE or UNBONDING', 'skimYield', false));
const runUnbond = bondActionRunner('claimant unbond', buildUnbond, (v) => stateOk(v, [STATE.ACTIVE], 'ACTIVE', true));
const runSettle = bondActionRunner('claimant settle', buildSettle, (v) => {
  const s = stateOk(v, [STATE.UNBONDING], 'UNBONDING');
  if (!s.ok) return s;
  const { ready, readyAt } = settleStatus(v.bond, v.metrics.now);
  return {
    ok: ready,
    ready,
    message: `bond #${v.id} cannot be settled yet: block.timestamp must be strictly greater than unbondReadyAt (${v.bond.unbondReadyAt}) and holdUntil (${v.bond.holdUntil}); earliest ${formatTimestamp(readyAt)} (${formatDuration(readyAt - v.metrics.now)} after the pinned block)`,
  };
});

function normalizeTopUp(r, flags) {
  const net = readNet(r, flags);
  return {
    ...net,
    bondId: r.bond(),
    assets: r.uint('assets', { positive: true, max: MAX_AMOUNT, maxLabel: 'MAX_AMOUNT (uint128 max)' }),
    minSharesOut: r.uint('min-shares-out') ?? 0n,
    asset: r.address('asset'),
  };
}

async function runTopUp(cfg, env) {
  const warnings = [...cfg.warnings];
  const ctx = cfg.rpc ? await openRegistry(cfg, env) : null;
  let asset = cfg.asset;
  if (ctx) {
    const view = await loadBondView(ctx, cfg.bondId, warnings, yieldLoadOpts(ctx.info));
    const verdict = stateThen([STATE.ACTIVE], 'ACTIVE', 'topUp', false)(view, ctx, warnings);
    gate(cfg, warnings, verdict.ok, verdict.message);
    const pinned = toChecksumAddress(view.bond.asset);
    if (asset !== null && asset !== pinned) throw new CliError(`--asset ${asset} is not the asset pinned in bond #${cfg.bondId} (${pinned})`, 'ASSET_MISMATCH');
    asset = pinned;
    if (view.tokenProblem) warnings.push(view.tokenProblem);
  } else {
    if (asset === null) throw new UsageError('--asset <address> is required without --rpc (the token to approve); with --rpc it is read from the bond');
    offlineNote(cfg, warnings, 'the bond state and its pinned asset');
  }
  const res = result('claimant topup', cfg, ctx, { bondId: cfg.bondId });
  res.warnings = warnings;
  res.commands = buildTopUp({ registry: cfg.registry, bondId: cfg.bondId, asset, assets: cfg.assets, minSharesOut: cfg.minSharesOut, chainId: res.chainId });
  return res;
}

function normalizeWithdrawShares(r, flags) {
  const net = readNet(r, flags);
  const all = flags.amount === 'all';
  return {
    ...net,
    vault: r.address('vault'),
    to: r.address('to'),
    from: r.address('from'),
    all,
    amount: all ? null : r.uint('amount', { positive: true }),
  };
}

function normalizeWithdrawEth(r, flags) {
  const net = readNet(r, flags);
  const all = flags.amount === 'all';
  return { ...net, to: r.address('to'), from: r.address('from'), all, amount: all ? null : r.uint('amount', { positive: true }) };
}

/** Shared by withdraw-shares / withdraw-eth: resolve the amount ("all" needs a read) and check it against the credit. */
async function resolveWithdrawAmount(cfg, ctx, warnings, fn, args, what) {
  if (cfg.all && (!ctx || cfg.from === null)) throw new UsageError('--amount all needs both --from <holder address> and --rpc (it reads the credit balance)');
  if (!ctx || cfg.from === null) {
    offlineNote(cfg, warnings, `the ${what} credit balance`);
    return cfg.amount;
  }
  const credit = await agreedCall(ctx, fn, args);
  if (cfg.all) {
    if (credit === 0n) gate(cfg, warnings, false, `${cfg.from} has no ${what} credit to withdraw`);
    return credit;
  }
  gate(cfg, warnings, cfg.amount <= credit, `${cfg.from} has only ${credit} ${what} credit but --amount is ${cfg.amount} (InsufficientCredit)`);
  return cfg.amount;
}

async function runWithdrawShares(cfg, env) {
  const warnings = [...cfg.warnings];
  const ctx = cfg.rpc ? await openRegistry(cfg, env) : null;
  const amount = await resolveWithdrawAmount(cfg, ctx, warnings, FN_SHARE_CREDITS, [cfg.vault, cfg.from], 'share');
  const res = result('claimant withdraw-shares', cfg, ctx);
  res.warnings = warnings;
  res.commands = buildWithdrawShares({ registry: cfg.registry, vault: cfg.vault, to: cfg.to, amount, holder: cfg.from, chainId: res.chainId });
  return res;
}

async function runWithdrawEth(cfg, env) {
  const warnings = [...cfg.warnings];
  const ctx = cfg.rpc ? await openRegistry(cfg, env) : null;
  const amount = await resolveWithdrawAmount(cfg, ctx, warnings, FN_ETH_CREDITS, [cfg.from], 'ETH');
  const res = result('claimant withdraw-eth', cfg, ctx);
  res.warnings = warnings;
  res.commands = buildWithdrawEth({ registry: cfg.registry, to: cfg.to, amount, holder: cfg.from, chainId: res.chainId });
  return res;
}

function normalizeSweep(r, flags) {
  return { ...readNet(r, flags), vault: r.address('vault') };
}

async function runSweep(cfg, env) {
  const warnings = [...cfg.warnings];
  const ctx = cfg.rpc ? await openRegistry(cfg, env) : null;
  if (ctx) {
    if (typeof ctx.info.feeSink !== 'string') throw new CliError('FEE_SINK could not be read from the registry', 'RPC_ERROR');
    const credit = await agreedCall(ctx, FN_SHARE_CREDITS, [cfg.vault, ctx.info.feeSink]);
    gate(cfg, warnings, credit > 0n, `FEE_SINK has no share credit for this vault (sweepFees reverts ZeroAmount)`);
  } else {
    offlineNote(cfg, warnings, 'the FEE_SINK share credit');
  }
  const res = result('claimant sweep', cfg, ctx);
  res.warnings = warnings;
  res.commands = buildSweep({ registry: cfg.registry, vault: cfg.vault, chainId: res.chainId });
  return res;
}

/* ------------------------------------------------------------------ hunter actions */

function readProofFile(env, path, format) {
  if (format === 'hex') {
    const text = String(readUserFile(env, path, 'utf8', '--proof-file', MAX_HEX_FILE_BYTES)).trim();
    if (!isHex(text)) throw new CliError('--proof-file (hex format) must contain 0x followed by an even number of hex digits', 'PROOF');
    return hexToBytes(text, MAX_PROOF_BYTES);
  }
  const buf = readUserFile(env, path, undefined, '--proof-file', MAX_PROOF_BYTES);
  if (buf.length > MAX_PROOF_BYTES) throw new CliError('--proof-file is larger than 1 MiB', 'PROOF');
  return new Uint8Array(buf);
}

function proofFormat(r) {
  const f = r.raw('proof-format') ?? 'raw';
  if (f !== 'raw' && f !== 'hex') throw new UsageError('--proof-format must be raw or hex');
  return f;
}

function normalizeCommit(r, flags) {
  const net = readNet(r, flags);
  let salt = null;
  if (flags.salt !== undefined) {
    if (!isHexN(flags.salt, 32)) throw new UsageError('--salt must be 32 bytes of hex (0x + 64 hex characters)');
    salt = flags.salt.toLowerCase();
  }
  return {
    ...net,
    bondId: r.bond(),
    hunter: r.address('hunter'),
    proofFile: flags['proof-file'],
    proofFormat: proofFormat(r),
    salt,
    out: flags.out,
    depositWei: r.uint('deposit-wei', { positive: true, max: MAX_UINT96, maxLabel: 'uint96 max' }),
  };
}

async function runCommit(cfg, env) {
  const warnings = [...cfg.warnings];
  const ctx = cfg.rpc ? await openRegistry(cfg, env) : null;
  const chainId = ctx ? ctx.info.chainId : cfg.chain;
  if (chainId === null) throw new UsageError('hunter commit needs --chain <id> or --rpc: the chain id is bound into the commit hash');
  let deposit = cfg.depositWei;
  let bond = null;
  if (ctx) {
    const view = await loadBondView(ctx, cfg.bondId, warnings);
    const b = view.bond;
    bond = b;
    gate(cfg, warnings, b.state === STATE.ACTIVE || b.state === STATE.UNBONDING, `bond #${cfg.bondId} is ${stateName(b.state)}, but commitChallenge needs ACTIVE or UNBONDING (NotSlashable)`);
    if (view.verifierCode && view.verifierCode.size > 0) {
      gate(cfg, warnings, view.verifierCode.hash === b.verifierCodehash.toLowerCase(), `the verifier code of bond #${cfg.bondId} changed since creation (VerifierCodeChanged): the bond can no longer be falsified`);
    } else if (!view.verifierCode) {
      warnings.push('the verifier code could not be fetched from the RPC; it was not checked against the code hash pinned in the bond');
    } else {
      gate(cfg, warnings, false, `the verifier of bond #${cfg.bondId} has no code on this chain (VerifierCodeChanged)`);
    }
    if (deposit !== null && deposit !== b.commitDepositWei) gate(cfg, warnings, false, `--deposit-wei ${deposit} differs from the bond commitDepositWei ${b.commitDepositWei} (WrongDeposit)`);
    deposit = b.commitDepositWei;
    if (verifierState(view) === 'ok') await checkClaim(cfg, ctx, warnings, toChecksumAddress(b.verifier), b.claimParams);
    const holdback = holdbackWarning(b, laterOf(view.metrics.now, wallClock(env)));
    if (holdback) warnings.push(holdback);
  } else if (deposit === null) {
    throw new UsageError('hunter commit needs --deposit-wei <n> or --rpc: msg.value must equal the bond commitDepositWei exactly');
  } else {
    offlineNote(cfg, warnings, 'the bond state, verifier code, commit deposit, claim and proof');
  }

  const proof = readProofFile(env, cfg.proofFile, cfg.proofFormat);
  const judged = judgeProof({ tiers: bond && loadTiersFile(env, null).tiers, bond, proof, proofFormat: cfg.proofFormat, proofFile: cfg.proofFile });
  if (proof.length > MAX_SHELL_PROOF_BYTES) {
    refuse(cfg, warnings, [`the proof is ${proof.length} bytes: the reveal command would not run, because Linux takes at most ${MAX_SHELL_PROOF_BYTES} proof bytes as one argument, and a commit that cannot be revealed loses its deposit`, ...judged.mistakes].join('; '), 'PROOF_SIZE');
  }
  enforce(cfg, warnings, judged.problems);
  warnings.push(...judged.warnings);
  const salt = cfg.salt ?? bytesToHex(env.random(32));
  const proofDigest = proofDigestOf(proof, salt);
  const commitHash = commitHashLocal({ chainId, registry: cfg.registry, bondId: cfg.bondId, hunter: cfg.hunter, proofDigest, salt });

  if (ctx) {
    // Cross-check the commit formula, registry address and chain id against the registry with a THROWAWAY vector: the real
    // proof, salt and digest never leave this process (the digest is blinded only while the salt is secret).
    const probe = crossCheckVector(env.random);
    const probeDigest = proofDigestOf(probe.proof, probe.salt);
    const want = commitHashLocal({ chainId, registry: cfg.registry, bondId: cfg.bondId, hunter: cfg.hunter, proofDigest: probeDigest, salt: probe.salt });
    const got = await ctx.sources.commitHashOnChain(cfg.bondId, cfg.hunter.toLowerCase(), probeDigest, probe.salt);
    if (String(got).toLowerCase() !== want) {
      throw new CliError('the registry commitHashOf disagrees with the local commit formula (wrong registry, wrong chain, or a different contract version): do not commit', 'COMMIT_FORMULA');
    }
  }

  const backup = buildCommitBackup({ chainId, registry: cfg.registry, bondId: cfg.bondId, hunter: cfg.hunter, proof, salt, proofDigest, commitHash });
  try {
    env.writeNewFile(cfg.out, JSON.stringify(backup, null, 2) + '\n');
  } catch (e) {
    if (e && e.code === 'EEXIST') throw new CliError('--out already exists: refusing to overwrite a commit backup (it may hold the only copy of a proof and salt); choose a new path', 'FILE');
    throw new CliError(`cannot write --out (${sanitizeLine(e && e.code ? String(e.code) : 'error', 20)})`, 'FILE');
  }

  const res = result('hunter commit', cfg, ctx, { bondId: cfg.bondId });
  res.chainId = chainId;
  res.warnings = warnings;
  res.hunter = cfg.hunter;
  res.commitHash = commitHash;
  res.backup = cfg.out;
  if (judged.check) res.proofCheck = judged.check;
  if (proof.length === 0) res.warnings.push('the proof is empty: only a verifier that ignores the proof (a state-only check such as OnChainInvariant) can accept it, and then ANY mature commit can race the first valid reveal');
  res.lines = [
    `commitHash ${commitHash}  (bond #${cfg.bondId}, hunter ${cfg.hunter}, chain ${chainId})`,
    `backup written to ${shellQuote(cfg.out)} (mode 0600; ${COMMIT_BACKUP_WARNING})`,
    ...(judged.check ? [proofCheckLine(judged.check)] : []),
  ];
  res.next = [
    `wait 600 s (COMMIT_MATURITY), then within 24 h run: node tools/popper-cli.mjs hunter reveal --backup ${shellQuote(cfg.out)} --rpc <url>`,
    'send the reveal it prints only when it reports the commit REVEALABLE: a reveal that reverts still publishes the proof',
  ];
  res.commands = buildCommit({ registry: cfg.registry, bondId: cfg.bondId, commitHash, depositWei: deposit, chainId });
  return res;
}

/** Load and fully re-verify a popper-commit-backup/v1 file: schema, field shapes, and BOTH derived hashes. */
function loadBackup(env, path) {
  let o;
  try {
    o = parseStrictJson(String(readUserFile(env, path, 'utf8', '--backup', MAX_HEX_FILE_BYTES)));
  } catch (e) {
    if (e instanceof CliError) throw e;
    if (e instanceof StrictJsonError && e.code === 'DUPLICATE') throw new CliError('--backup has a duplicate JSON key', 'BACKUP');
    throw new CliError('--backup is not valid JSON', 'BACKUP');
  }
  const bad = (why) => new CliError(`--backup is not a valid ${BACKUP_SCHEMA} file (${why})`, 'BACKUP');
  if (!o || typeof o !== 'object' || o.schema !== BACKUP_SCHEMA) throw bad('schema');
  const reg = parseAddress(o.registry);
  const hunter = parseAddress(o.hunter);
  if (!reg.ok || !hunter.ok) throw bad('registry or hunter address');
  if (typeof o.chainId !== 'string' || !/^[1-9][0-9]{0,19}$/.test(o.chainId)) throw bad('chainId');
  const bondId = parseBondId(o.bondId);
  if (bondId === null) throw bad('bondId');
  if (!isHexN(o.salt, 32) || !isHex(o.proofHex) || !isHexN(o.proofDigest, 32) || !isHexN(o.commitHash, 32)) throw bad('hex fields');
  const proof = hexToBytes(o.proofHex, MAX_PROOF_BYTES);
  const salt = o.salt.toLowerCase();
  const chainId = BigInt(o.chainId);
  const proofDigest = proofDigestOf(proof, salt);
  const commitHash = commitHashLocal({ chainId, registry: reg.address, bondId, hunter: hunter.address, proofDigest, salt });
  if (proofDigest !== o.proofDigest.toLowerCase() || commitHash !== o.commitHash.toLowerCase()) {
    throw bad('the stored digest or commit hash does not match its own proof, salt and addresses: the file is corrupted or edited');
  }
  return { chainId, registry: reg.checksum, bondId, hunter: hunter.checksum, proof, proofHex: bytesToHex(proof), salt, commitHash };
}

function normalizeRevealOrResolve(kind) {
  return (r, flags) => {
    const net = readNet(r, flags, { registryRequired: false });
    const mode = kind === 'reveal' ? revealModeProblem({ rpc: net.rpc, offline: flags.offline }, 'hunter reveal') : null;
    if (mode !== null) throw new UsageError(mode);
    const cfg = { ...net, backup: flags.backup ?? null, bondId: r.bond(), hunter: r.address('hunter'), proofFile: flags['proof-file'] ?? null, proofFormat: null, salt: null, commitHash: null };
    if (cfg.backup !== null) {
      for (const n of ['bond', 'hunter', 'proof-file', 'salt', 'commit-hash', 'proof-format']) {
        if (flags[n] !== undefined) throw new UsageError(`--backup already holds the commit fields: do not combine it with --${n}`);
      }
      return cfg;
    }
    const missing = (n) => new UsageError(`hunter ${kind} needs --backup <file> or the individual fields: --${n} is missing`);
    for (const n of ['registry', 'bond', 'hunter']) if (flags[n] === undefined) throw missing(n);
    if (kind === 'reveal') {
      for (const n of ['proof-file', 'salt']) if (flags[n] === undefined) throw missing(n);
      if (!isHexN(flags.salt, 32)) throw new UsageError('--salt must be 32 bytes of hex (0x + 64 hex characters)');
      cfg.salt = flags.salt.toLowerCase();
      cfg.proofFormat = proofFormat(r);
    } else {
      if (flags['commit-hash'] === undefined) throw missing('commit-hash');
      for (const n of ['proof-file', 'salt', 'proof-format']) {
        if (flags[n] !== undefined) throw new UsageError(`hunter resolve never needs --${n}: a resolve uses only public commit data`);
      }
      cfg.commitHash = r.hex32('commit-hash');
    }
    return cfg;
  };
}

/** Reconcile --registry / --chain with the values stored in a backup: a disagreement is a usage error, never a silent pick. */
function applyBackup(cfg, env) {
  if (cfg.backup === null) return null;
  const b = loadBackup(env, cfg.backup);
  if (cfg.registry !== null && cfg.registry !== b.registry) throw new UsageError('--registry differs from the registry stored in --backup');
  if (cfg.chain !== null && cfg.chain !== b.chainId) throw new UsageError('--chain differs from the chain id stored in --backup');
  cfg.registry = b.registry;
  cfg.backupChain = b.chainId; // not cfg.chain: an RPC mismatch keeps its "backup was made for" message
  cfg.bondId = b.bondId;
  cfg.hunter = b.hunter;
  return b;
}

/** Read one commit and its bond (public data only: getCommit + the bond) and judge it by the rule every tool shares. */
async function judgeOnChain(ctx, env, { bondId, hunter, commitHash }) {
  const { commitMaturity, revealWindow, block } = ctx.info;
  if (typeof commitMaturity !== 'bigint' || typeof revealWindow !== 'bigint') {
    throw new CliError('COMMIT_MATURITY / REVEAL_WINDOW could not be read from the registry', 'RPC_ERROR');
  }
  const commit = await ctx.sources.getCommit(hunter.toLowerCase(), commitHash);
  const [view] = await ctx.sources.loadBonds([bondId]);
  const bond = view.bond && view.bond.state !== STATE.NONE ? view.bond : null;
  const verifier = bond ? verifierState(view) : 'unknown';
  const partial = uncheckedReads(ctx.sources.agreement, view).length > 0;
  const asked = ctx.sources.configured.length;
  const judged = judgeReveal({
    commit, bondId, bond, verifier, commitMaturity, revealWindow, block, wallClock: wallClock(env),
    endpoints: { asked, answered: partial ? 1 : ctx.sources.active.length },
  });
  return { ...judged, bond, verifier, view };
}

/**
 * Everything a tool must know before it hands over a reveal with --rpc: judgeReveal, and the local proof check against the claim of the bond.
 * The proof stays in this process. `env`: {readFile, now}. @returns judgeReveal's result plus {bond, proofCheck}
 */
export async function checkReveal(ctx, env, { bondId, hunter, commitHash, proof }) {
  const judged = await judgeOnChain(ctx, env, { bondId, hunter, commitHash });
  noteDispute(ctx, judged.view, judged.warnings);
  let proofCheck = null;
  if (judged.verifier === 'ok') {
    proofCheck = checkProof(loadTiersFile(env, null).tiers, judged.bond, proof);
    if (proofCheck.status === 'bad') judged.problems.push(badProof(proofCheck.reason));
  }
  return { ...judged, proofCheck };
}

/** What belongs to the running process and is another file, or none, when a printed command opens it later. */
const PROCESS_PATH = /^\/(dev\/(stdin|fd)|proc)(\/|$)/;
const MAX_LINKS = 40; // Linux gives up after that many too

/** Does `path`, or a link on the way (the user's own included), lead through PROCESS_PATH? Every hop is looked at, not only the end. */
function leadsThroughProcess(path) {
  let at = '/';
  let rest = resolve(path).split('/').filter(Boolean);
  for (let links = 0; rest.length > 0 && links <= MAX_LINKS; ) {
    const next = join(at, rest[0]);
    rest = rest.slice(1);
    if (PROCESS_PATH.test(next)) return true;
    let target = null;
    try {
      target = readlinkSync(next);
    } catch (_) {
      /* not a link, or not accessible */
    }
    if (target === null) at = next;
    else {
      links++;
      if (target.startsWith('/')) at = '/';
      rest = [...target.split('/').filter(Boolean), ...rest];
    }
  }
  return false;
}

/** Can a printed command open `path` again later? Not a pipe, nor /dev/stdin or /dev/fd/N even when a file is behind it. */
export function isRereadable(path) {
  if (leadsThroughProcess(path)) return false;
  try {
    return statSync(path).isFile();
  } catch (_) {
    return true; // missing or not accessible: the read that follows says so
  }
}

/** Refuse a --backup that the printed reveal command could not read again. */
export function requireRereadable(path) {
  if (isRereadable(path)) return;
  throw new CliError('--backup must be a regular file, not a pipe or /dev/stdin: the printed command reads this path again when you run it. Save the backup in a file only you can read (umask 077) and use that path', 'FILE');
}

/** Where the money is after a reveal or a refunding resolve: it is CREDITED in the registry and must be pulled by the hunter. */
function collectSteps(cfg, chainId, vault) {
  const cli = 'node tools/popper-cli.mjs';
  const net = `--registry ${cfg.registry}${chainId !== null ? ` --chain ${chainId}` : ''} --rpc <url>`;
  return [
    `see what is credited: ${cli} status ${cfg.bondId} --who ${cfg.hunter} ${net}`,
    ...(vault ? [`pull the payout shares (vault ${vault}): ${cli} claimant withdraw-shares --vault ${vault} --to ${cfg.hunter} --amount all --from ${cfg.hunter} ${net}`] : []),
    `pull the deposit: ${cli} claimant withdraw-eth --to ${cfg.hunter} --amount all --from ${cfg.hunter} ${net}`,
  ];
}

async function runReveal(cfg, env) {
  const warnings = [...cfg.warnings];
  if (cfg.backup !== null) requireRereadable(cfg.backup);
  const backup = applyBackup(cfg, env);
  const ctx = cfg.rpc ? await openRegistry(cfg, env) : null;
  let proofHex;
  let salt;
  let commitHash = null;
  if (backup) {
    if (ctx && ctx.info.chainId !== backup.chainId) throw new CliError(`the RPC reports chain id ${ctx.info.chainId} but the backup was made for chain ${backup.chainId}`, 'CHAIN_MISMATCH');
    ({ proofHex, salt, commitHash } = backup);
  } else {
    const proof = readProofFile(env, cfg.proofFile, cfg.proofFormat);
    proofHex = bytesToHex(proof);
    salt = cfg.salt;
    const chainId = ctx ? ctx.info.chainId : cfg.chain;
    if (chainId !== null) {
      commitHash = commitHashLocal({ chainId, registry: cfg.registry, bondId: cfg.bondId, hunter: cfg.hunter, proofDigest: proofDigestOf(proof, salt), salt });
    }
  }
  const res = result('hunter reveal', cfg, ctx, { bondId: cfg.bondId });
  let vault = null;
  let claimParams = null;
  if (ctx) {
    if (commitHash === null) throw new CliError('cannot locate the commit', 'COMMIT_HASH');
    const checked = await checkReveal(ctx, env, { bondId: cfg.bondId, hunter: cfg.hunter, commitHash, proof: hexToBytes(proofHex, MAX_PROOF_BYTES) });
    enforce(cfg, warnings, checked.problems);
    warnings.push(...checked.warnings);
    res.commitStatus = checked.status;
    res.lines.push(`commit ${checked.status}: ${checked.summary}`);
    if (checked.proofCheck) {
      res.proofCheck = checked.proofCheck;
      res.lines.push(proofCheckLine(checked.proofCheck));
    }
    vault = checked.bond ? toChecksumAddress(checked.bond.vault) : null;
    claimParams = checked.bond?.claimParams ?? null;
  } else {
    warnings.push(REVEAL_NOT_CHECKED);
  }
  const proofBytes = (proofHex.length - 2) / 2;
  if (proofBytes > MAX_SHELL_PROOF_BYTES) {
    warnings.push(`the proof is ${proofBytes} bytes, more than Linux takes as one argument (${MAX_SHELL_PROOF_BYTES}), so the printed command fails with "Argument list too long". For up to ${MAX_EXPORT_PROOF_BYTES} bytes write the transaction to a file instead: node tools/popper-tx.mjs export revealAndFalsify --registry ${cfg.registry} --chain ${res.chainId ?? '<id>'} --backup <commit backup json> --out <new file> --rpc <url>`);
  }
  warnings.push(`the printed command ${backup ? 'reads the proof and the salt from the backup file' : 'contains the proof'}: once sent it is public. Sign it with the keystore of ${cfg.hunter}, the address the commit is bound to.`);
  res.warnings = warnings;
  res.hunter = cfg.hunter;
  if (commitHash) res.commitHash = commitHash;
  res.next = ['once the reveal is mined, the payout and your deposit are only credited to you in the registry:', ...collectSteps(cfg, res.chainId, vault ?? '<vault>')];
  res.commands = buildReveal({ registry: cfg.registry, bondId: cfg.bondId, proofHex, salt, backupPath: cfg.backup, claimParams, chainId: res.chainId });
  return res;
}

async function runResolve(cfg, env) {
  const warnings = [...cfg.warnings];
  const backup = applyBackup(cfg, env);
  const ctx = cfg.rpc ? await openRegistry(cfg, env) : null;
  const commitHash = backup ? backup.commitHash : cfg.commitHash;
  if (backup && ctx && ctx.info.chainId !== backup.chainId) throw new CliError(`the RPC reports chain id ${ctx.info.chainId} but the backup was made for chain ${backup.chainId}`, 'CHAIN_MISMATCH');
  const res = result('hunter resolve', cfg, ctx, { bondId: cfg.bondId });
  if (ctx) {
    const status = await judgeOnChain(ctx, env, { bondId: cfg.bondId, hunter: cfg.hunter, commitHash });
    noteDispute(ctx, status.view, warnings);
    if (status.bond && status.verifier === 'unknown') warnings.push('the verifier code could not be fetched from the RPC; verifier-change refunds were not checked');
    gate(cfg, warnings, status.canResolve, `commit ${status.status}: ${status.summary}`);
    res.commitStatus = status.status;
    res.lines.push(`commit ${status.status}: ${status.summary}`);
    if (status.status === 'REFUNDABLE') res.next = ['once mined, the deposit is credited to the hunter in the registry:', ...collectSteps(cfg, res.chainId, null)];
  } else {
    res.next = ['if this refunds (it does not forfeit), the hunter then pulls the deposit:', ...collectSteps(cfg, res.chainId, null).slice(-1)];
    offlineNote(cfg, warnings, 'whether the commit is refundable or forfeitable');
  }
  res.warnings = warnings;
  res.hunter = cfg.hunter;
  res.commitHash = commitHash;
  res.commands = buildResolve({ registry: cfg.registry, bondId: cfg.bondId, hunter: cfg.hunter, commitHash, chainId: res.chainId });
  return res;
}

/* ------------------------------------------------------------------ status */

function loadTiersFile(env, path) {
  try {
    const text = path ? env.readFile(path, 'utf8') : env.readFile(fileURLToPath(DEFAULT_TIERS_URL), 'utf8');
    return { tiers: parseTiers(JSON.parse(String(text))), warning: null };
  } catch (e) {
    return { tiers: EMPTY_TIERS, warning: `tiers file unavailable (${sanitizeLine(e && e.message ? e.message : 'error', 80)}): registry / verifier / vault trust classification is empty, so unaudited flags will show` };
  }
}

function normalizeStatus(r, flags) {
  const net = readNet(r, flags);
  if (net.rpc === null) throw new UsageError('status needs --rpc');
  return { ...net, bondId: r.bond(), who: r.address('who'), tiersPath: flags.tiers ?? null };
}

async function runStatus(cfg, env) {
  const warnings = [...cfg.warnings];
  const { tiers, warning } = loadTiersFile(env, cfg.tiersPath);
  if (warning) warnings.push(warning);
  const ctx = await openRegistry(cfg, env);
  const { info } = ctx;
  const view = await loadBondView(ctx, cfg.bondId, [], { ...claimLoadOpts(tiers), ...yieldLoadOpts(info) }); // a dispute is one of the flags below
  const b = view.bond;
  const m = view.metrics;

  // Credits that decide whether the pull-payment actions are legal. A failed read leaves the action at "depends", never at "ready".
  const tryRead = async (fn, args) => {
    try {
      return await agreedCall(ctx, fn, args);
    } catch (e) {
      if (e instanceof CliError && e.code === 'DISAGREEMENT') throw e;
      warnings.push(`could not read ${fn.name}: ${describeFailure(e)}`);
      return null;
    }
  };
  const feeCredit = typeof info.feeSink === 'string' ? await tryRead(FN_SHARE_CREDITS, [b.vault, info.feeSink]) : null;
  const shareCredit = cfg.who ? await tryRead(FN_SHARE_CREDITS, [b.vault, cfg.who]) : null;
  const ethCredit = cfg.who ? await tryRead(FN_ETH_CREDITS, [cfg.who]) : null;

  const regAssess = assessRegistry(tiers, { chainId: info.chainId, address: cfg.registry, code: info.registryCode });
  const assessed = assessBond(tiers, info.chainId, view, { forcedInclusionSeconds: regAssess.entry ? regAssess.entry.forcedInclusionSeconds : null, registry: cfg.registry });
  const actions = bondActions(ctx, view, { feeCredit, shareCredit, ethCredit, claimRejected: view.claim?.validated === false });
  const live = view.slashable && view.slashable.ok ? view.slashable.assets : null;
  const slashFee = typeof info.slashFeeBps === 'bigint' ? info.slashFeeBps : DEFAULT_SLASH_FEE_BPS;
  let payout = null;
  if (live !== null && (b.state === STATE.ACTIVE || b.state === STATE.UNBONDING)) {
    try {
      payout = computeHunterPayout(live, slashFee, b.trancheBps);
    } catch (_) {
      payout = null;
    }
  }
  const tok = view.token || { asset: null, decimals: null, symbol: null };
  const money = (v) => amountText(tok, v, assessed.vault.known);
  const res = result('status', cfg, ctx, { bondId: cfg.bondId });
  res.warnings = warnings;
  res.status = {
    state: stateName(b.state),
    claimant: toChecksumAddress(b.claimant),
    vault: toChecksumAddress(b.vault),
    verifier: toChecksumAddress(b.verifier),
    asset: toChecksumAddress(b.asset),
    symbol: tok.symbol,
    decimals: tok.decimals,
    createdAt: b.createdAt,
    unbondingPeriod: b.unbondingPeriod,
    unbondReadyAt: b.unbondReadyAt,
    holdUntil: b.holdUntil,
    closedAt: b.closedAt,
    challengeDeadline: b.challengeDeadline,
    trancheBps: b.trancheBps,
    commitDepositWei: b.commitDepositWei,
    shares: b.shares,
    principalAssets: b.principalAssets,
    baselineAssets: b.baselineAssets,
    liveAssets: live,
    drawdownBps: m.drawdownBps,
    daysUnbrokenSeconds: m.daysUnbrokenSeconds,
    settleReady: m.settleReady ?? null,
    challenged: view.challenged,
    specHash: b.specHash,
    verifierCodehash: b.verifierCodehash,
    hunterPayout: payout,
  };
  res.registryFlags = regAssess.flags;
  res.flags = assessed.flags;
  res.actions = actions;
  if (cfg.who) res.credits = { who: cfg.who, shares: shareCredit, eth: ethCredit };
  res.feeCredit = feeCredit;

  const L = res.lines;
  L.push(`Bond #${cfg.bondId}: ${stateName(b.state)}${view.challenged ? ' (CHALLENGED: a commit is inside its reveal window)' : ''}`);
  L.push(`  claimant   ${res.status.claimant}`);
  L.push(`  vault      ${res.status.vault}${assessed.vault.entry ? ' (' + sanitizeText(assessed.vault.entry.name, 60) + ')' : ' (not in the trust list)'}`);
  L.push(`  asset      ${res.status.asset}${tok.symbol ? ' ' + tok.symbol : ''}${tok.decimals !== null ? ' (' + tok.decimals + ' decimals)' : ''}`);
  L.push(`  verifier   ${res.status.verifier}  codehash ${shortHex(b.verifierCodehash, 10, 6)}${assessed.verifier.entry ? ' (' + sanitizeText(assessed.verifier.entry.name, 60) + ')' : ''}`);
  L.push(`  principal  ${money(b.principalAssets)}   live slashable ${live === null ? `unknown (${view.disputed.includes('slashable') ? 'the two endpoints differ' : 'vault view failed'})` : money(live)}${m.drawdownBps !== null ? '   drawdown ' + formatRatio(m.drawdownBps, 100n, 2) + '%' : ''}`);
  L.push(`  yield      baseline ${money(b.baselineAssets)}; recognized yield ${b.baselineAssets > b.principalAssets ? money(b.baselineAssets - b.principalAssets) : 'none'}; last skim ${formatTimestamp(b.lastSkimAt ?? 0n)}`);
  L.push(`  shares     ${b.shares}   burned tranche ${b.trancheBps} bps   commit deposit ${formatNative(b.commitDepositWei)}`);
  L.push(`  timeline   created ${formatTimestamp(b.createdAt)}; unbroken ${formatDays(m.daysUnbrokenSeconds)} d (${m.unbrokenLabel})`);
  L.push(`  unbonding  period ${formatDuration(b.unbondingPeriod)}; readyAt ${formatTimestamp(b.unbondReadyAt)}; holdUntil ${formatTimestamp(b.holdUntil)}${m.settleReady !== undefined ? '; settle ready ' + (m.settleReady ? 'yes' : 'no') : ''}`);
  if (payout) L.push(`  hunter     net payout if falsified now ${money(payout.hunter)} (fee ${slashFee} bps, tranche ${b.trancheBps} bps)`);
  L.push(`  block      ${info.block.number} at ${formatTimestamp(info.block.timestamp)}; chain ${info.chainId}; ${ctx.check.text}`);
  for (const f of [...regAssess.flags, ...assessed.flags]) L.push(`  [${f.level}] ${f.code}: ${sanitizeLine(f.text, 300)}`);
  L.push('Actions now (a registry check; claimant-only actions also need the claimant to sign):');
  for (const a of actions) L.push(`  ${a.status.padEnd(7)} ${a.cli.padEnd(25)} ${a.who.padEnd(13)} ${sanitizeLine(a.reason, 300)}`);
  return res;
}

/* ------------------------------------------------------------------ output */

function emitHuman(env, res) {
  const cmt = (s) => env.out(`# ${s}`);
  cmt(`popper-cli ${res.command}${res.bondId !== undefined ? ` (bond #${res.bondId})` : ''}  registry ${res.registry}${res.chainId !== null && res.chainId !== undefined ? `  chain ${res.chainId}` : ''}`);
  if (res.check) cmt(`read-only RPC check: block ${res.check.block}; ${res.check.text}`);
  for (const w of res.warnings) cmt(`WARNING: ${sanitizeLine(w, MAX_MESSAGE)}`);
  for (const l of res.lines) env.out(res.command === 'status' ? l : `# ${l}`);
  for (const n of res.next) cmt(`next: ${n}`);
  for (const c of res.commands) {
    env.out('');
    cmt(c.title);
    if (c.note) cmt(c.note);
    env.out(c.command);
  }
}

function emitJson(env, res) {
  const { lines, ...rest } = res;
  env.out(JSON.stringify({ ok: true, ...rest }, jsonReplacer));
}

/* ------------------------------------------------------------------ dispatch */

const HANDLERS = {
  'claimant create': [normalizeCreate, runCreate],
  'claimant topup': [normalizeTopUp, runTopUp],
  'claimant harvest': [normalizeBondAction, runHarvest],
  'claimant skim': [normalizeBondAction, runSkim],
  'claimant unbond': [normalizeBondAction, runUnbond],
  'claimant settle': [normalizeBondAction, runSettle],
  'claimant withdraw-shares': [normalizeWithdrawShares, runWithdrawShares],
  'claimant withdraw-eth': [normalizeWithdrawEth, runWithdrawEth],
  'claimant sweep': [normalizeSweep, runSweep],
  'hunter commit': [normalizeCommit, runCommit],
  'hunter reveal': [normalizeRevealOrResolve('reveal'), runReveal],
  'hunter resolve': [normalizeRevealOrResolve('resolve'), runResolve],
  status: [normalizeStatus, runStatus],
};

function describeError(e) {
  if (e instanceof UsageError) return { exit: 2, code: 'USAGE', message: e.message };
  if (e instanceof CliError) return { exit: 1, code: e.code, message: e.message };
  if (e instanceof SourceDisagreement) return { exit: 1, code: 'DISAGREEMENT', message: e.message };
  if (e instanceof RpcError) return { exit: 1, code: 'RPC_ERROR', message: describeFailure(e) };
  return { exit: 1, code: 'ERROR', message: describeFailure(e) };
}

export async function main(argv, io = {}) {
  const env = makeEnv(io);
  let json = argv.includes('--json');
  try {
    const parsed = parseArgs(argv);
    if (parsed.help) {
      env.out(USAGE);
      return 0;
    }
    json = parsed.json;
    const { key, spec, flags } = resolveSpec(parsed);
    const reader = makeFlagReader(flags, key, spec);
    const [normalize, run] = HANDLERS[key];
    if (parsed.offline && key !== 'hunter reveal') throw new UsageError(`--offline is not valid for "${key}"`);
    const cfg = { ...normalize(reader, { ...flags, offline: parsed.offline }), force: parsed.force, warnings: reader.warnings };
    const res = await run(cfg, env);
    if (json) emitJson(env, res);
    else emitHuman(env, res);
    return 0;
  } catch (e) {
    const d = describeError(e);
    const message = sanitizeLine(d.message, MAX_MESSAGE);
    if (json) env.out(JSON.stringify({ ok: false, error: { code: d.code, message } }));
    env.err(`error: ${message}` + (d.exit === 2 ? '\nrun with --help for usage' : ''));
    return d.exit;
  }
}

if (isMain(import.meta.url)) {
  ignoreClosedOutput();
  main(process.argv.slice(2)).then(
    (code) => void (process.exitCode = code),
    (e) => {
      process.stderr.write('error: ' + sanitizeLine(e && e.message ? e.message : String(e), 240) + '\n');
      process.exitCode = 1;
    },
  );
}
