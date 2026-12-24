#!/usr/bin/env node
// popper-pools.mjs - zero-dependency, non-custodial, READ-ONLY command generator for the extension contracts: HuntPool,
// CoUnderwritingPool and PopperTrustGate.
//
// Same rules as popper-cli.mjs: it validates every input, optionally reads state over read-only JSON-RPC (eth_chainId,
// eth_getBlockByNumber, eth_getCode, eth_call, nothing else) to refuse what the contract would revert, and PRINTS `cast` commands
// for a person to review and run with their own keystore. It never holds a key, never signs, never sends. Printed commands use the
// placeholder RPC https://rpc.example.org and `--account <keystore>`; the RPC URL you pass is never echoed. The only file it writes
// is the hunt commit backup (--out, mode 0600, never overwritten). A proof, salt or proof digest never goes into an RPC call: the proof
// is checked locally (client/js/proof-check.js) against the bond claim, and the printed reveal reads it from the backup file with jq.
// The one verifier call it makes is isFalsified with an EMPTY proof, and only for a verifier known to ignore the proof.
// A reveal follows the rule every tool shares (tools/lib/reveal-rule.mjs): --rpc and a REVEALABLE commit, or an explicit --offline.
// The tool does not verify a pool's or gate's bytecode, and says so: use addresses you trust.
//
// Exit codes: 0 = ok, 1 = runtime / RPC / not-legal / policy-failed error, 2 = CLI usage or input error. Licence: MIT.

import { readFileSync, writeFileSync, chmodSync, statSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { UsageError, CliError, enforce, isRereadable } from './popper-cli.mjs';
import { judgeReveal, revealModeProblem, revealRiskHelp, REVEAL_NOT_CHECKED } from './lib/reveal-rule.mjs';
import { holdbackWarning } from './lib/cli-builders.mjs';
import { RpcClient, RpcError, validateRpcUrl } from '../client/js/rpc.js';
import { hashCode, describeFailure } from '../client/js/registry.js';
import { hostKey } from '../client/js/sources.js';
import { encode, encodeCall, decodeOutputs, describeRevert, signature, AbiError } from '../client/js/abi.js';
import { keccak256, keccak256Hex } from '../client/js/keccak.js';
import { parseAddress, toChecksumAddress, ZERO_ADDRESS } from '../client/js/address.js';
import { isHex, isHexN, hexToBytes, bytesToHex, concatBytes, utf8ToBytes } from '../client/js/bytes.js';
import { parseChainId } from '../client/js/config.js';
import { parseBondId, sanitizeLine, formatTimestamp, formatDuration } from '../client/js/format.js';
import { proofDigestOf, commitHashLocal, buildCommitBackup, crossCheckVector, COMMIT_BACKUP_WARNING, REVEAL_RISK } from '../client/js/commit.js';
import { checkProofLocally, rawProofMistakes } from '../client/js/proof-check.js';
import { BURN_ADDRESS } from '../client/js/actions.js';
import {
  PLACEHOLDER_RPC, GAS_CREATE_OR_VAULT, GAS_UNBOND, GAS_WITHDRAW_SHARES, GAS_WITHDRAW_ETH, MAX_AMOUNT, MAX_CLAIM_PARAMS, MAX_SHELL_PROOF_BYTES,
  MAX_UINT96, sendFlags, shellQuote,
} from '../client/js/claimant.js';
import { EMPTY_TIERS, parseTiers, claimKindForCodehash } from '../client/js/tiers.js';
import { STATE, stateName, DEFAULT_SLASH_FEE_BPS } from '../client/js/metrics.js';
import { PHASE1_BY_CODEHASH } from '../client/js/phase1.js';
import { REGISTRY_ABI, REGISTRY_ERRORS } from '../client/js/registry-abi.js';
import { HUNT_POOL_ABI, CO_POOL_ABI, TRUST_GATE_ABI, ERC20_ABI, EXTENSION_ERRORS, HUNT_COMMIT_ESCROW_CREATION_CODE } from '../client/js/extensions-abi.js';

export { UsageError, CliError };

/* ------------------------------------------------------------------ constants */

const MAX_UINT256 = (1n << 256n) - 1n;
const MAX_PROOF_BYTES = 1 << 20;
/** Longest printed error or warning: room for a command with a claim and a file path in it. */
const MAX_MESSAGE = 1000;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const MAX_JSON_BYTES = 4 << 20;
const MAX_POLICY_BYTES = 1 << 16;
const UINT_RE = /^(?:0|[1-9][0-9]{0,77})$/;
export const HUNT_BACKUP_SCHEMA = 'popper-hunt-backup/v1';
const DEFAULT_TIERS_URL = new URL('../client/tiers.json', import.meta.url);

/** A pledge or funding deadline further away than this is called out: pledgers and the sponsor have no early exit. */
const FAR_DEADLINE = 90n * 86_400n;
/** Verifiers that ignore the proof, so that one eth_call with an empty proof answers from state alone (by pinned codehash). */
const STATE_ONLY = Object.keys(PHASE1_BY_CODEHASH).filter((h) => PHASE1_BY_CODEHASH[h].claimKind === 'onChainInvariant');
const view = (name, inputs, outputs) => ({ type: 'function', name, stateMutability: 'view', inputs: inputs.map((type, i) => ({ name: `i${i}`, type })), outputs: outputs.map((type, i) => ({ name: `o${i}`, type })) });
const VAULT_ABI = [view('maxDeposit', ['address'], ['uint256'])];
const VERIFIER_ABI = [view('isFalsified', ['bytes', 'bytes'], ['bool'])];

/** Explicit gas limits (unused gas is refunded). Vault and registry calls need room for the SafeCalls gas floors. */
export const GAS = Object.freeze({
  APPROVE: 100_000,
  PLEDGE: 1_000_000,
  COMMIT: 2_000_000, // deploys the per-commit escrow, then commits on the registry
  REVEAL: 1_000_000, // base: verifier cap (300k), slash writes and the pool and escrow hops; see revealGas()
  REVEAL_PER_PROOF_BYTE: 50, // calldata floor (40 per non-zero byte) plus the copies through pool, escrow and registry
  RESOLVE: GAS_UNBOND,
  CLAIM_TOKEN: GAS_UNBOND,
  CLAIM_SHARES: GAS_WITHDRAW_SHARES,
  WITHDRAW_ETH: GAS_WITHDRAW_ETH,
  REFUND: 1_000_000,
  FUND: GAS_UNBOND,
  LAUNCH: GAS_CREATE_OR_VAULT,
  UNBOND: GAS_UNBOND,
  FINALIZE: GAS_CREATE_OR_VAULT,
  CLAIM_POOL: GAS_WITHDRAW_SHARES,
  WITHDRAW_STAKE: GAS_WITHDRAW_SHARES,
  CANCEL: 200_000,
});

export const revealGas = (proofBytes) => GAS.REVEAL + GAS.REVEAL_PER_PROOF_BYTE * proofBytes;

export const POOL_STATES = Object.freeze(['FUNDING', 'BONDED', 'UNBONDING', 'SETTLED_WITHDRAWN', 'SETTLED_FALSIFIED', 'CANCELED']);
const [FUNDING, BONDED, UNBONDING, SETTLED_WITHDRAWN, SETTLED_FALSIFIED, CANCELED] = [0n, 1n, 2n, 3n, 4n, 5n];
const TERMINAL = [SETTLED_WITHDRAWN, SETTLED_FALSIFIED, CANCELED];

/** PopperTrustGate FAIL_* bits (bit position, constant name, plain sentence). */
export const FAIL_BITS = Object.freeze([
  ['FAIL_NOT_ACTIVE', 'the policy requires an ACTIVE bond and this bond is not ACTIVE'],
  ['FAIL_NOT_OPEN', 'the bond does not exist or is already closed (falsified or withdrawn): nothing is at stake'],
  ['FAIL_VAULT_MISMATCH', 'the bond uses a different vault from the one the policy requires'],
  ['FAIL_VERIFIER_CODEHASH', 'the verifier code hash pinned in the bond is not the one the policy expects'],
  ['FAIL_VERIFIER_CHANGED', 'the bond has no pinned verifier (it does not exist), or the verifier code no longer matches the pinned hash: it cannot be falsified'],
  ['FAIL_PRINCIPAL_LOW', 'the nominal principal is below the policy minimum'],
  ['FAIL_LIVE_UNAVAILABLE', 'the live value of the stake could not be read from the vault'],
  ['FAIL_LIVE_LOW', 'the live value of the stake is below the policy minimum'],
  ['FAIL_SCD_LOW', 'the accumulated survival capital-seconds are below the policy minimum'],
  ['FAIL_UNBONDING_LOW', 'the unbonding period is shorter than the policy requires'],
  ['FAIL_TRANCHE_HIGH', 'the burned slash tranche is larger than the policy allows'],
  ['FAIL_CHALLENGED', 'someone has a commitment inside its reveal window against this bond (a challenge is pending)'],
  ['FAIL_CLAIM_HASH', 'the bonded claim (keccak256 of its claimParams) is not the one the policy expects'],
  ['FAIL_SPEC_HASH', 'the spec hash of the bond is not the one the policy expects'],
  ['FAIL_CLAIMANT_MISMATCH', 'the bond belongs to a different claimant from the one the policy requires'],
  ['FAIL_COMMIT_DEPOSIT_HIGH', 'the deposit a hunter must post is larger than the policy allows'],
  ['FAIL_VAULT_UNPINNED', 'the policy itself is unusable: it sets a minimum principal, live value or survival without requiredVault'],
]);

export function decodeFailMask(mask) {
  const out = [];
  for (let i = 0; i < 256; i++) {
    if ((mask >> BigInt(i)) & 1n) {
      const [name, text] = FAIL_BITS[i] ?? [`UNKNOWN_BIT_${i}`, 'unknown failure bit (a different gate version?)'];
      out.push({ bit: i, name, text });
    }
  }
  return out;
}

const INSIDER_HUNT =
  'limit: with an insider-provable verifier (CanaryPreimage, KeyCompromise, SignedRelease) whoever holds the secret or key, including the bond claimant, can falsify at will and take the side bounty and the slashed shares';
const INSIDER_POOL =
  'limit: with an insider-provable verifier (CanaryPreimage, KeyCompromise, SignedRelease) a sponsor holding the secret or key can falsify through another address; underwriters then lose ALL their collateral and recover only the premium';
const BREAK_EVEN =
  'limit: a self-slash costs 3% plus the burned tranche of the bond value (core T1): on an insider-provable claim, pledges worth more than that make it profitable, so do not pledge above it';
const DRAWDOWN =
  'limit: seniority is counted in vault SHARES, not value. A vault loss (lower assets per share) is borne pro rata by underwriters and sponsor alike; first loss does not protect against it';
const UNVERIFIED_POOL =
  'the bytecode of this pool was NOT verified: a look-alike contract can answer every read of this tool correctly and still keep whatever you send or approve to it, or the proof of a reveal without falsifying the bond. Take the address only from a source you trust';
const UNVERIFIED_GATE =
  'the bytecode at --gate and --registry was NOT verified: a look-alike contract can report a pass for any bond. Take both addresses only from a source you trust';
const UNCHALLENGED = 'a bond that is still open is only "not falsified so far"; it says nothing about whether the claim is true';

/* ------------------------------------------------------------------ flags */

const NET = ['rpc', 'rpc2', 'chain'];
const BOOL_FLAGS = new Set(['json', 'help', 'force', 'offline']);
const POLICY_KEYS = Object.freeze({
  'required-vault': ['requiredVault', 'address'],
  'verifier-codehash': ['expectedVerifierCodehash', 'bytes32'],
  'min-principal': ['minPrincipalAssets', 'uint256'],
  'min-live': ['minLiveSlashableAssets', 'uint256'],
  'min-survival': ['minSurvivalCapitalSeconds', 'uint256'],
  'min-unbonding': ['minUnbondingPeriod', 'uint40'],
  'max-tranche-bps': ['maxTrancheBps', 'uint16'],
  'require-active': ['requireActive', 'bool'],
  'require-unchallenged': ['requireUnchallenged', 'bool'],
  'require-verifier-intact': ['requireVerifierIntact', 'bool'],
  'claim-hash': ['expectedClaimHash', 'bytes32'],
  'spec-hash': ['expectedSpecHash', 'bytes32'],
  claimant: ['requiredClaimant', 'address'],
  'max-commit-deposit-wei': ['maxCommitDepositWei', 'uint96'],
});
const ZERO_HASH = '0x' + '00'.repeat(32);
/** Unset thresholds: the three safety switches default ON (fail closed), numeric limits and identity pins to 0 (no check), tranche uncapped. */
export const DEFAULT_POLICY = Object.freeze({
  requiredVault: ZERO_ADDRESS,
  expectedVerifierCodehash: ZERO_HASH,
  minPrincipalAssets: 0n,
  minLiveSlashableAssets: 0n,
  minSurvivalCapitalSeconds: 0n,
  minUnbondingPeriod: 0n,
  maxTrancheBps: 10_000n,
  requireActive: true,
  requireUnchallenged: true,
  requireVerifierIntact: true,
  expectedClaimHash: ZERO_HASH,
  expectedSpecHash: ZERO_HASH,
  requiredClaimant: ZERO_ADDRESS,
  maxCommitDepositWei: 0n,
});

const spec = (value, required = []) => ({ value: [...NET, ...value], required });
/** One entry per command: the value flags it accepts (--help names every one) and those it cannot do without. */
export const SPECS = {
  'hunt status': spec(['pool', 'from', 'nonce'], ['pool', 'rpc']),
  'hunt pledge': spec(['pool', 'amount', 'token', 'from'], ['pool', 'amount']),
  'hunt commit': spec(['pool', 'from', 'proof-file', 'proof-format', 'nonce', 'out', 'registry', 'bond', 'deposit-wei'], ['pool', 'from', 'proof-file', 'out']),
  'hunt reveal': spec(['backup', 'pool'], ['backup']),
  'hunt resolve': spec(['backup', 'pool', 'from', 'nonce']),
  'hunt claim-bounty': spec(['pool', 'to', 'from'], ['pool', 'to']),
  'hunt claim-shares': spec(['pool', 'to', 'amount', 'from'], ['pool', 'to', 'amount']),
  'hunt withdraw-eth': spec(['pool', 'nonce', 'to', 'amount', 'from'], ['pool', 'nonce', 'to', 'amount']),
  'hunt refund': spec(['pool', 'to', 'from'], ['pool', 'to']),
  'underwrite status': spec(['pool', 'from'], ['pool', 'rpc']),
  'underwrite fund': spec(['pool', 'first-loss', 'premium', 'asset', 'from'], ['pool']),
  'underwrite deposit': spec(['pool', 'amount', 'asset', 'claim-params', 'from'], ['pool', 'amount']),
  'underwrite withdraw': spec(['pool', 'amount', 'to', 'from'], ['pool', 'amount', 'to']),
  'underwrite launch': spec(['pool', 'claim-params', 'verifier', 'spec-hash', 'uri', 'min-shares', 'min-underwritten', 'from'], ['pool', 'claim-params', 'min-underwritten']),
  'underwrite unbond': spec(['pool', 'from'], ['pool']),
  'underwrite finalize': spec(['pool'], ['pool']),
  'underwrite claim': spec(['pool', 'to', 'from', 'role'], ['pool', 'to']),
  'underwrite refund': spec(['pool', 'to', 'from', 'role'], ['pool', 'to']),
  'gate check': spec(['gate', 'registry', 'bond', 'policy', ...Object.keys(POLICY_KEYS)], ['gate', 'registry', 'bond']),
  'gate decode': spec(['mask'], ['mask']),
};
const ALL_VALUE_FLAGS = new Set(Object.values(SPECS).flatMap((s) => s.value));
const GROUPS = {};
for (const k of Object.keys(SPECS)) {
  const [g, a] = k.split(' ');
  (GROUPS[g] ||= []).push(a);
}

export const USAGE = [
  'Popper extension pools CLI - zero-dep, non-custodial, read-only. Prints `cast` commands; never signs or sends.',
  '',
  'Usage: node tools/popper-pools.mjs <hunt|underwrite|gate> <action> [options]',
  '  hunt status          --pool <a> --rpc <url> [--from <a>] [--nonce 0x..]',
  '  hunt pledge          --pool <a> --amount <n> [--from <a>] [--token <a>]   (--token, the bounty token, is needed without --rpc)',
  '  hunt commit          --pool <a> --from <a> --proof-file <path|-> --out <new backup.json> [--proof-format raw|hex] [--nonce 0x..]',
  '                       [--registry <a>] [--bond <id>] [--deposit-wei <n>]   (these three and --chain are needed without --rpc)',
  '                       With --rpc the proof is first checked LOCALLY against the bond claim; one that cannot falsify is refused.',
  '  hunt reveal          --backup <backup.json> [--pool <a>]',
  '                       Needs --rpc (checks the commit is revealable) or an explicit --offline (nothing is checked): a reveal publishes',
  '                       the proof. The printed command reads the proof and the salt from the backup with jq; neither is printed. So',
  '                       --backup must be a regular file, not a pipe or /dev/stdin.',
  ...revealRiskHelp('                       '),
  '  hunt resolve         --backup <backup.json> | --pool <a> --from <committer> --nonce 0x..',
  '  hunt claim-bounty    --pool <a> --to <a> [--from <a>]',
  '  hunt claim-shares    --pool <a> --to <a> --amount <n|all> [--from <a>]',
  '  hunt withdraw-eth    --pool <a> --nonce 0x.. --to <a> --amount <n|all> [--from <a>]',
  '  hunt refund          --pool <a> --to <a> [--from <a>]',
  '  underwrite status    --pool <a> --rpc <url> [--from <a>]',
  '  underwrite fund      --pool <a> [--first-loss <n>] [--premium <n>] [--from <a>] [--asset <a>]     (sponsor)',
  '  underwrite deposit   --pool <a> --amount <n> [--claim-params 0x..] [--from <a>] [--asset <a>]',
  '                       --claim-params: checks a state-only claim before you deposit. --asset, the pool asset, is needed without --rpc.',
  '  underwrite withdraw  --pool <a> --amount <n|all> --to <a> [--from <a>]     (underwriter, only before the launch)',
  '  underwrite launch    --pool <a> --claim-params 0x.. --min-underwritten <n> [--min-shares <n>] [--uri <s>] [--from <a>]     (sponsor)',
  '                       [--verifier <a>] [--spec-hash 0x..]   (both are needed without --rpc)',
  '                       --min-underwritten: revert if less is underwritten when the launch is mined, 0 accepts any amount.',
  '  underwrite unbond    --pool <a> [--from <a>]',
  '  underwrite finalize  --pool <a>',
  '  underwrite claim     --pool <a> --to <a> [--from <a>] [--role underwriter|sponsor]',
  '  underwrite refund    --pool <a> --to <a> [--from <a>] [--role underwriter|sponsor]',
  '  gate check           --gate <a> --registry <a> --bond <id> [--policy <file.json> | policy flags]',
  `                       policy flags: ${Object.keys(POLICY_KEYS).slice(0, 7).map((k) => '--' + k).join(' ')}`,
  `                       ${Object.keys(POLICY_KEYS).slice(7).map((k) => '--' + k).join(' ')}`,
  '  gate decode          --mask <n>',
  '',
  'Common: --rpc <url> (read-only checks; refuses what the contract would revert), --rpc2 <url> (cross-check, different host),',
  '        --chain <id>, --offline (hunt reveal only), --force (print anyway), --json, --help. Amounts are integers in token base units;',
  '        "all" needs --rpc and --from (claim-shares: only --rpc). --from is the address that will SIGN the printed command.',
  '',
  'Addresses: this tool does NOT verify the bytecode at --pool or --gate. A look-alike contract can answer every read and keep what you',
  '        send, a revealed proof included, or pass any bond. Take these addresses only from a source you trust, such as your own deployment.',
  '        --to is refused when the contract would revert or the payout would be lost: the pool, its registry, vault, token and commit',
  '        escrow, and the burn address (without --rpc only the pool and the burn address are known).',
  '',
  `Every printed command uses ${PLACEHOLDER_RPC} and --account <keystore>; the RPC URL you pass is never printed.`,
  'Sends carry --chain <id> whenever the chain id is known (--rpc, --chain or --backup). The printed reveal needs jq.',
  'Exit codes: 0 = ok, 1 = runtime/RPC/not-legal/policy-failed error, 2 = CLI usage or input error.',
].join('\n');

/** Only what looks like the name of a flag is echoed: anything else may be a pasted secret. */
const unknownFlag = (token) => 'unknown argument' + (/^--[a-z][a-z0-9-]{0,30}$/.test(token) ? `: ${token}` : '');

export function parseArgs(argv) {
  const out = { group: null, action: null, flags: {}, json: false, help: false, force: false, offline: false };
  let i = 0;
  if (argv.length > 0 && !String(argv[0]).startsWith('-')) {
    out.group = String(argv[0]);
    i = 1;
    if (!Object.prototype.hasOwnProperty.call(GROUPS, out.group)) throw new UsageError(`unknown command, expected one of: ${Object.keys(GROUPS).join(', ')}`);
    if (argv.length > 1 && !String(argv[1]).startsWith('-')) {
      out.action = String(argv[1]);
      i = 2;
    }
  }
  const seen = new Set();
  for (; i < argv.length; i++) {
    const token = String(argv[i]) === '-h' ? '--help' : String(argv[i]);
    if (!token.startsWith('--')) throw new UsageError('unexpected argument (secrets are never accepted on the command line)');
    const key = token.slice(2);
    if (BOOL_FLAGS.has(key)) {
      if (seen.has(key)) throw new UsageError(`duplicate flag: --${key}`);
      seen.add(key);
      out[key] = true;
      continue;
    }
    if (!ALL_VALUE_FLAGS.has(key)) throw new UsageError(unknownFlag(token));
    if (seen.has(key)) throw new UsageError(`duplicate flag: --${key}`);
    if (i + 1 >= argv.length) throw new UsageError(`missing value for --${key}`);
    const v = String(argv[++i]).trim();
    if (v === '') throw new UsageError(`empty value for --${key}`);
    seen.add(key);
    out.flags[key] = v;
  }
  return out;
}

function addressValue(text, label, warnings, { allowZero = false } = {}) {
  const p = parseAddress(text);
  if (!p.ok) throw new UsageError(`${label}: ${p.error}`);
  if (!allowZero && p.address === ZERO_ADDRESS) throw new UsageError(`${label} must not be the zero address`);
  if (p.unchecksummed) warnings.push(`${label} has no EIP-55 checksum (all one case): verify every character; checksummed form ${p.checksum}`);
  return p.checksum;
}

function uintValue(text, label, { positive = false, max = MAX_UINT256 } = {}) {
  if (typeof text !== 'string' || !UINT_RE.test(text)) throw new UsageError(`${label} must be a non-negative decimal integer`);
  const v = BigInt(text);
  if (positive && v === 0n) throw new UsageError(`${label} must be greater than 0`);
  if (v > max) throw new UsageError(`${label} is too large`);
  return v;
}

function hex32Value(text, label) {
  if (typeof text !== 'string' || !isHexN(text, 32)) throw new UsageError(`${label} must be 32 bytes of hex (0x + 64 hex characters)`);
  return text.toLowerCase();
}

/** Typed, validated access to the flags of one command. */
function makeReader(flags, key) {
  const s = SPECS[key];
  for (const n of Object.keys(flags)) if (!s.value.includes(n)) throw new UsageError(`--${n} is not valid for "${key}"`);
  for (const n of s.required) if (flags[n] === undefined) throw new UsageError(`--${n} is required for "${key}"`);
  const warnings = [];
  const opt = (n, f) => (flags[n] === undefined ? null : f(flags[n]));
  return {
    warnings,
    raw: (n) => flags[n] ?? null,
    address: (n) => opt(n, (t) => addressValue(t, `--${n}`, warnings)),
    uint: (n, o) => opt(n, (t) => uintValue(t, `--${n}`, o)),
    hex32: (n) => opt(n, (t) => hex32Value(t, `--${n}`)),
    amountOrAll: (n) => opt(n, (t) => (t === 'all' ? 'all' : uintValue(t, `--${n}`, { positive: true }))),
  };
}

/* ------------------------------------------------------------------ I/O */

function makeEnv(io) {
  return {
    out: io.writeOut || ((l) => process.stdout.write(l + '\n')),
    err: io.writeErr || ((l) => process.stderr.write(l + '\n')),
    mkClient: io.mkClient || ((u) => new RpcClient(u)),
    // Reads are size-capped before the file is loaded ('-' is stdin).
    readFile:
      io.readFile ||
      ((p, max) => {
        if (p !== '-') {
          const st = statSync(p);
          if (!st.isFile()) throw Object.assign(new Error('not a file'), { code: 'ENOTFILE' });
          if (st.size > max) throw Object.assign(new Error('too large'), { code: 'E2BIG' });
        }
        return readFileSync(p === '-' ? 0 : p);
      }),
    writeNewFile:
      io.writeNewFile ||
      ((p, data) => {
        writeFileSync(p, data, { flag: 'wx', mode: 0o600 });
        chmodSync(p, 0o600);
      }),
    random: io.randomBytes || ((n) => new Uint8Array(randomBytes(n))),
    stateOnly: io.stateOnlyCodehashes || STATE_ONLY,
    now: io.now || Date.now,
  };
}

function readCapped(env, path, max, label) {
  let buf;
  try {
    buf = env.readFile(path, max);
  } catch (e) {
    throw new CliError(`cannot read ${label} (${sanitizeLine(e && e.code ? String(e.code) : 'error', 20)})`, 'FILE');
  }
  if (buf.length > max) throw new CliError(`${label} is too large`, 'FILE');
  return buf;
}

function readJson(env, path, max, label) {
  try {
    return JSON.parse(Buffer.from(readCapped(env, path, max, label)).toString('utf8'));
  } catch (e) {
    if (e instanceof CliError) throw e;
    throw new CliError(`${label} is not valid JSON`, 'FILE');
  }
}

/* ------------------------------------------------------------------ RPC session (read-only) */

const ALL_ERRORS = [...EXTENSION_ERRORS, ...REGISTRY_ERRORS];
const fnOf = (abi, name) => abi.find((i) => i.type === 'function' && i.name === name);

async function openSession(cfg, env, warnings) {
  let clients = [cfg.rpc, cfg.rpc2].filter(Boolean).map((u) => env.mkClient(u));
  const answers = await Promise.allSettled(clients.map((c) => c.chainId()));
  if (answers[0].status === 'rejected') throw answers[0].reason;
  if (answers[1]?.status === 'rejected') {
    enforce(cfg, warnings, [{ code: 'NOT_CROSS_CHECKED', message: `the second endpoint did not answer (${describeFailure(answers[1].reason)}), so nothing was cross-checked: retry, or drop --rpc2 to rely on one endpoint` }]);
    clients = clients.slice(0, 1);
  }
  const ids = answers.slice(0, clients.length).map((a) => a.value);
  if (ids.some((x) => x !== ids[0])) throw new CliError('the two RPC endpoints report different chains', 'DISAGREEMENT');
  if (cfg.chain !== null && ids[0] !== cfg.chain) throw new CliError(`the RPC reports chain id ${ids[0]} but --chain is ${cfg.chain}`, 'CHAIN_MISMATCH');
  const heads = await Promise.all(clients.map((c) => c.latestBlock()));
  const low = heads.reduce((a, b) => (b.number < a.number ? b : a));
  if (heads.some((h) => h.number - low.number > 3n)) throw new CliError('the two RPC endpoints disagree about the chain head', 'DISAGREEMENT');
  const blocks = await Promise.all(clients.map((c) => c.blockAt(low.numberHex)));
  if (blocks.some((b) => b.number !== low.number || b.hash !== blocks[0].hash || b.timestamp !== blocks[0].timestamp)) {
    throw new CliError('the RPC endpoints return different data for the same block', 'DISAGREEMENT');
  }
  const tag = low.numberHex;
  const same = (answers) => {
    if (answers.some((a) => a !== answers[0])) throw new CliError('the RPC endpoints returned different answers to the same read: one of them is wrong or lying', 'DISAGREEMENT');
    return answers[0];
  };
  const session = {
    chainId: ids[0],
    now: blocks[0].timestamp,
    block: blocks[0].number,
    check: {
      sources: clients.length,
      chainId: ids[0],
      block: blocks[0].number,
      blockTimestamp: blocks[0].timestamp,
      text: clients.length === 1 ? 'single RPC source: not cross-checked (add --rpc2 for a second independent endpoint)' : 'two RPC endpoints agree',
    },
    async code(address) {
      const hex = same(await Promise.all(clients.map((c) => c.getCode(address.toLowerCase(), tag))));
      return hashCode(hex);
    },
    async requireCode(address, label) {
      if ((await session.code(address)).size === 0) throw new CliError(`no contract code at ${label} on this chain (wrong address or wrong chain)`, 'NO_CODE');
    },
    /** All outputs of one view call, identical on every endpoint. */
    async call(to, abi, name, args = []) {
      const fn = fnOf(abi, name);
      let data;
      try {
        data = same(await Promise.all(clients.map((c) => c.ethCall(to.toLowerCase(), encodeCall(fn, args), tag))));
        return decodeOutputs(fn, data);
      } catch (e) {
        if (e instanceof RpcError && e.kind === 'revert') throw new CliError(`${name}() reverted: ${describeRevert(e.data, ALL_ERRORS)} (is this the right contract?)`, 'REVERT');
        if (e instanceof AbiError) throw new CliError(`${name}() returned malformed data (is this the right contract?)`, 'BAD_RETURN');
        throw e;
      }
    },
    async one(to, abi, name, args = []) {
      return (await session.call(to, abi, name, args))[0];
    },
    /** Several argument-less getters at once, as an object. */
    async many(to, abi, names) {
      const values = await Promise.all(names.map((n) => session.one(to, abi, n)));
      return Object.fromEntries(names.map((n, i) => [n, values[i]]));
    },
  };
  return session;
}

/* ------------------------------------------------------------------ shared helpers */

/** Print-anyway valve: a failed legality check is an error unless --force, then it becomes a loud warning. */
function gate(cfg, warnings, ok, message) {
  if (ok) return;
  if (cfg.force) {
    warnings.push(`${message} (printed anyway because of --force; the contract would revert this today)`);
    return;
  }
  throw new CliError(`${message} (use --force to print the command anyway)`, 'NOT_LEGAL');
}

/** A `cast send` line for the chain of `res` (pinned when known); the signature comes from the generated ABI so it can not drift from the contract. */
function send(res, to, abi, name, args, gasLimit, value = null) {
  const sig = signature(fnOf(abi, name));
  return `cast send ${to} "${sig}"${args.map((a) => ' ' + a).join('')}${value === null ? '' : ' --value ' + value} --gas-limit ${gasLimit}${sendFlags(res.chainId)}`;
}

const approveLine = (res, token, spender, amount) => send(res, token, ERC20_ABI, 'approve', [spender, amount], GAS.APPROVE);

function makeResult(command, cfg, ctx) {
  return { command, chainId: ctx ? ctx.chainId : cfg.chain, check: ctx ? ctx.check : null, warnings: [...cfg.warnings], lines: [], commands: [] };
}

/** A limit statement: part of the text and, for --json consumers, of `limits`. */
function limit(res, text) {
  res.lines.push(`  ${text}`);
  (res.limits ||= []).push(text);
}

function add(res, title, command, note = null) {
  res.commands.push({ title, ...(note ? { note } : {}), command });
}

/** Open the RPC session if --rpc was given (else warn that nothing was checked). */
async function maybeSession(cfg, env, res, what) {
  if (!cfg.rpc) {
    res.warnings.push(`offline: ${what} was not checked on chain (pass --rpc to check it)`);
    return null;
  }
  const ctx = await openSession(cfg, env, res.warnings);
  res.chainId = ctx.chainId;
  res.check = ctx.check;
  return ctx;
}

async function huntInfo(ctx, pool) {
  await ctx.requireCode(pool, '--pool');
  const p = await ctx.many(pool, HUNT_POOL_ABI, ['REGISTRY', 'BOND_ID', 'BOUNTY_TOKEN', 'DEADLINE', 'BOND_VAULT', 'winner', 'winningEscrow', 'bountyClaimed', 'holdUntil', 'totalPledged', 'poolRegistryShares', 'canRefund']);
  const registry = toChecksumAddress(p.REGISTRY);
  await ctx.requireCode(registry, 'the pool REGISTRY');
  return { ...p, registry, token: toChecksumAddress(p.BOUNTY_TOKEN), vault: toChecksumAddress(p.BOND_VAULT), won: p.winner !== ZERO_ADDRESS };
}

const getBond = (ctx, registry, bondId) => ctx.one(registry, REGISTRY_ABI, 'getBond', [bondId]);
const openBond = (b) => b.state === STATE.ACTIVE || b.state === STATE.UNBONDING;
const verifierIntact = async (ctx, b) => (await ctx.code(b.verifier)).hash === b.verifierCodehash.toLowerCase();
const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();

async function assertCanEnter(cfg, ctx, res, info, what) {
  gate(cfg, res.warnings, !info.won, `the pool is already won by ${info.won ? toChecksumAddress(info.winner) : ''} (AlreadyWon)`);
  gate(cfg, res.warnings, ctx.now <= info.DEADLINE, `the pool deadline ${formatTimestamp(info.DEADLINE)} has passed (DeadlinePassed)`);
  if (ctx.now <= info.DEADLINE && info.DEADLINE - ctx.now < 600n) res.warnings.push(`the pool deadline is ${formatDuration(info.DEADLINE - ctx.now)} away: ${what} must be MINED by then`);
  const b = await getBond(ctx, info.registry, info.BOND_ID);
  gate(cfg, res.warnings, openBond(b), `bond #${info.BOND_ID} is ${stateName(b.state)}: it can no longer be falsified (BondNotOpen / NotSlashable)`);
  gate(cfg, res.warnings, await verifierIntact(ctx, b), `the verifier code of bond #${info.BOND_ID} changed since creation (VerifierCodeChanged): it can no longer be falsified`);
  return b;
}

async function assertBalance(cfg, ctx, res, token, from, amount) {
  if (from === null) {
    res.warnings.push('no --from: the signer balance was not checked');
    return;
  }
  const bal = await ctx.one(token, ERC20_ABI, 'balanceOf', [from]);
  gate(cfg, res.warnings, bal >= amount, `${from} holds only ${bal} base units of ${token} but ${amount} is needed (the transfer would revert)`);
}

/** A read that may fail without failing the command: null when the contract reverts or returns something else. */
async function tryCall(ctx, to, abi, name, args) {
  try {
    return await ctx.call(to, abi, name, args);
  } catch (e) {
    if (e instanceof CliError && (e.code === 'REVERT' || e.code === 'BAD_RETURN')) return null;
    throw e;
  }
}

/**
 * Where a payout goes. The contracts refuse the zero address, themselves and sometimes the commit escrow; they pay every other address, also
 * a contract that can never pay out again. Without `ctx` only the pool and the burn address are known.
 * @param {{eth?: boolean, reverts?: Array<[string, string]>, stuck?: Array<[string, string]>}} known [address, what it is]: `reverts` makes
 *        the call revert, `stuck` keeps what it gets (ETH: it refuses it or keeps it)
 */
async function checkRecipient(cfg, ctx, res, { eth = false, reverts = [], stuck = [] } = {}) {
  const { to } = cfg;
  const is = ([address]) => same(address, to);
  const bad = [[cfg.pool, 'the pool itself (InvalidRecipient)'], ...reverts].find(is);
  gate(cfg, res.warnings, !bad, `--to must not be ${bad?.[1]}`);
  const lost = bad ? null : [[BURN_ADDRESS, 'the burn address'], ...stuck].find(is);
  if (lost) {
    enforce(cfg, res.warnings, [{ code: 'LOSES_FUNDS', message: `--to ${to} is ${lost[1]}: ${eth ? 'ETH' : 'tokens'} sent there can never be moved again, so the payout would be ${eth && lost[0] !== BURN_ADDRESS ? 'refused or ' : ''}lost` }]);
  }
  if (!ctx || bad || lost) return;
  const { size } = await ctx.code(to);
  if (size === 0 || size === 23) return; // a plain account, or one with an EIP-7702 delegation: its key can still sign
  res.warnings.push(`--to is a contract: ${eth ? 'the withdrawal reverts (EthTransferFailed) unless it accepts a plain ETH transfer' : 'make sure it can send ERC-20 tokens onward, or the payout is stuck in it'}`);
}

const bps = (n) => `${n / 100n}.${String(n % 100n).padStart(2, '0')}%`;

/** The self-slash break-even of this bond in numbers (POOL-5). `pledged` is the side bounty including what is about to be pledged. */
async function breakEven(ctx, info, b, pledged) {
  const live = await tryCall(ctx, info.registry, REGISTRY_ABI, 'slashableAssets', [info.BOND_ID]);
  const value = live && live[0] ? live[1] : b.principalAssets;
  const cost = (value * (DEFAULT_SLASH_FEE_BPS + b.trancheBps)) / 10_000n;
  const asset = toChecksumAddress(b.asset);
  const head = `break-even now: (3.00% + ${bps(b.trancheBps)} tranche) of ${value} (${live && live[0] ? 'live bond value' : 'nominal principal, live value unreadable'}) = ${cost} base units of ${asset}`;
  if (asset !== info.token) return `${head}; the bounty is another token (${info.token}), so compare ${pledged} base units of it at market value`;
  return `${head}; the side bounty is ${pledged}: ${pledged > cost ? 'ABOVE it, a self-slash by an insider pays' : 'not above it'}`;
}

function farDeadline(ctx, res, deadline, what, meaning) {
  if (deadline - ctx.now > FAR_DEADLINE) res.warnings.push(`the ${what} is ${formatDuration(deadline - ctx.now)} away (${formatTimestamp(deadline)}): ${meaning}`);
}

/** POOL-1: the premium is a lump sum split over whatever was underwritten. */
function smallTotal(res, premium, total) {
  if (premium > 0n && total < premium) {
    res.warnings.push(`only ${total} base units are underwritten against a premium of ${premium}: the premium is split over whatever is underwritten at launch, so a dust deposit can collect all of it`
      + ' when nobody else is in. Defence: launch with --min-underwritten, or the sponsor underwrites too (`underwrite deposit`) before launching, or fills MAX_UNDERWRITER_ASSETS');
  }
}

/** POOL-1: what --min-underwritten still lets through. Underwriters can leave until the launch is mined, so the total seen now is no promise. */
function lowMinimum(res, min, premium) {
  if (min === 0n && premium === 0n) {
    res.warnings.push('--min-underwritten is 0: there is no premium to lose, but a lone dust deposit can still take up to one whole vault share from the sponsor.'
      + ' That matters only when one share is worth a lot (check the vault totalSupply)');
  } else if (min === 0n) {
    res.warnings.push(`--min-underwritten is 0: ${premium === null ? 'if the pool holds a premium, ' : `the premium of ${premium} is exposed: `}`
      + 'one base unit deposited just before the launch, or left behind when a larger stake withdraws just before it, can collect the whole premium'
      + ' and up to one whole vault share of the sponsor. Set it to the total the premium is meant to buy');
  } else if (premium !== null && min < premium) {
    res.warnings.push(`--min-underwritten ${min} is below the premium of ${premium}: underwriters can withdraw until the launch is mined,`
      + ` and the launch still goes through with only ${min} left to share the premium`);
  }
}

/** POOL-8: vault.maxDeposit(registry), or null (with a warning) when the vault cannot say. */
async function vaultRoom(ctx, res, p) {
  const max = await tryCall(ctx, p.VAULT, VAULT_ABI, 'maxDeposit', [p.REGISTRY]);
  if (max === null) res.warnings.push('vault.maxDeposit(registry) could not be read: it was not checked that the vault can take the pooled collateral');
  return max === null ? null : max[0];
}

const overRoom = (total, room) => `${total} base units of pooled collateral exceed vault.maxDeposit(registry) = ${room}: launchBond would revert until capacity frees up`;

/** POOL-3: ask a verifier that ignores the proof whether the claim is false already. Only that kind: no proof is involved. */
async function alreadyFalse(ctx, env, res, verifier, claimParams) {
  const code = await ctx.code(verifier);
  if (!env.stateOnly.includes(code.hash)) return false;
  const out = await tryCall(ctx, verifier, VERIFIER_ABI, 'isFalsified', [claimParams, '0x']);
  if (!out || !out[0]) return false;
  res.warnings.push(`the claim is ALREADY FALSE at block ${ctx.block} (the pinned verifier returns true with an empty proof): once launched, whoever holds a mature commit takes the collateral,`
    + ' and underwriters can leave (`underwrite withdraw`) only until the launch is mined. Do not underwrite or launch it');
  return true;
}

/* ------------------------------------------------------------------ CREATE2 and the backup */

/** HuntPool.predictCommitter, computed locally: CREATE2 over (pool, keccak256(abi.encode(owner, nonce)), init code hash). */
export function predictEscrow({ pool, registry, bondId, owner, nonce }) {
  const salt = keccak256(encode([{ type: 'address' }, { type: 'bytes32' }], [owner, nonce]));
  const init = concatBytes(hexToBytes(HUNT_COMMIT_ESCROW_CREATION_CODE, 1 << 16), encode([{ type: 'address' }, { type: 'uint256' }, { type: 'address' }], [registry, bondId, owner]));
  const hash = keccak256(concatBytes(Uint8Array.of(0xff), hexToBytes(pool.toLowerCase()), salt, keccak256(init)));
  return toChecksumAddress(bytesToHex(hash.subarray(12)));
}

/** Load a hunt backup and re-derive everything in it: escrow (CREATE2), proof digest and commit hash. */
function loadBackup(env, path) {
  const o = readJson(env, path, MAX_JSON_BYTES, '--backup');
  const bad = (why) => new CliError(`--backup is not a valid ${HUNT_BACKUP_SCHEMA} file (${why})`, 'BACKUP');
  if (!o || typeof o !== 'object' || o.schema !== HUNT_BACKUP_SCHEMA) throw bad('schema');
  const [pool, registry, hunter, committer] = [o.pool, o.registry, o.hunter, o.committer].map((a) => parseAddress(a));
  if (![pool, registry, hunter, committer].every((p) => p.ok)) throw bad('addresses');
  if (typeof o.chainId !== 'string' || !/^[1-9][0-9]{0,19}$/.test(o.chainId)) throw bad('chainId');
  const bondId = parseBondId(o.bondId);
  if (bondId === null) throw bad('bondId');
  if (!isHexN(o.salt, 32) || !isHex(o.proofHex) || !isHexN(o.proofDigest, 32) || !isHexN(o.commitHash, 32) || !isHexN(o.commitNonce, 32)) throw bad('hex fields');
  const proof = hexToBytes(o.proofHex, MAX_PROOF_BYTES);
  const salt = o.salt.toLowerCase();
  const chainId = BigInt(o.chainId);
  const nonce = o.commitNonce.toLowerCase();
  const escrow = predictEscrow({ pool: pool.checksum, registry: registry.checksum, bondId, owner: committer.checksum, nonce });
  const proofDigest = proofDigestOf(proof, salt);
  const commitHash = commitHashLocal({ chainId, registry: registry.address, bondId, hunter: escrow, proofDigest, salt });
  if (escrow !== hunter.checksum || proofDigest !== o.proofDigest.toLowerCase() || commitHash !== o.commitHash.toLowerCase()) {
    throw bad('the stored escrow, digest or commit hash does not match its own fields: the file is corrupted or edited');
  }
  return { chainId, pool: pool.checksum, registry: registry.checksum, bondId, committer: committer.checksum, escrow, nonce, commitHash, proof };
}

/* ------------------------------------------------------------------ hunt actions */

async function huntStatus(cfg, env) {
  const res = makeResult('hunt status', cfg, null);
  const ctx = await maybeSession(cfg, env, res, 'the pool');
  const info = await huntInfo(ctx, cfg.pool);
  const b = await getBond(ctx, info.registry, info.BOND_ID);
  const intact = await verifierIntact(ctx, b);
  const status = {
    pool: cfg.pool,
    registry: info.registry,
    bondId: info.BOND_ID,
    bondState: stateName(b.state),
    verifier: toChecksumAddress(b.verifier),
    verifierIntact: intact,
    bountyToken: info.token,
    vault: info.vault,
    deadline: info.DEADLINE,
    holdUntil: info.holdUntil,
    totalPledged: info.totalPledged,
    winner: info.won ? toChecksumAddress(info.winner) : null,
    bountyClaimed: info.bountyClaimed,
    poolRegistryShares: info.poolRegistryShares,
    canRefund: info.canRefund,
    commitDepositWei: b.commitDepositWei,
  };
  const L = res.lines;
  L.push(`HuntPool ${cfg.pool}: bond #${info.BOND_ID} on ${info.registry} is ${stateName(b.state)}${intact ? '' : ' (VERIFIER CODE CHANGED: cannot be falsified)'}`);
  L.push(`  side bounty  ${info.totalPledged} base units of ${info.token}${info.bountyClaimed ? ' (claimed)' : ''}`);
  L.push(`  deadline     ${formatTimestamp(info.DEADLINE)} (pledges and commits close); holdUntil ${info.holdUntil === 0n ? 'none' : formatTimestamp(info.holdUntil)}`);
  L.push(`  winner       ${info.won ? `${status.winner}; shares still to pull ${info.poolRegistryShares}` : 'none yet'}`);
  L.push(`  refunds      ${info.canRefund ? 'open: pledgers can refund now' : 'NOT available: a refund needs canRefund() (the bond closed, the verifier changed after holdUntil, or both deadline and holdUntil passed, with no winner)'}`);
  if (cfg.from) {
    status.yourPledge = await ctx.one(cfg.pool, HUNT_POOL_ABI, 'pledges', [cfg.from]);
    L.push(`  your pledge  ${status.yourPledge}`);
  }
  if (cfg.nonce && cfg.from) {
    const escrow = await ctx.one(cfg.pool, HUNT_POOL_ABI, 'escrowOf', [cfg.from, cfg.nonce]);
    if (escrow === ZERO_ADDRESS) L.push('  your commit  none under this --nonce');
    else {
      const { commitHash } = await ctx.one(cfg.pool, HUNT_POOL_ABI, 'getPoolCommit', [cfg.from, cfg.nonce]);
      const c = await judgeCommit(ctx, env, info, escrow, commitHash, b, intact);
      status.commit = { escrow: toChecksumAddress(escrow), status: c.status, ethCredit: await ctx.one(cfg.pool, HUNT_POOL_ABI, 'ethCreditOf', [cfg.from, cfg.nonce]) };
      L.push(`  your commit  ${c.status}: ${c.summary} (escrow ${status.commit.escrow}, ETH credit ${status.commit.ethCredit} wei)`);
      // What `hunt reveal` would say beyond the summary: a window that ends now, or an old block.
      res.warnings.push(...c.problems.filter((p) => p.code !== 'NOT_LEGAL').map((p) => p.message), ...c.warnings);
    }
  }
  limit(res, UNVERIFIED_POOL);
  limit(res, 'pledges are locked until canRefund(); any commit posted before the deadline can push that up to about 24 h past it');
  limit(res, INSIDER_HUNT);
  limit(res, BREAK_EVEN);
  if (openBond(b)) limit(res, await breakEven(ctx, info, b, info.totalPledged));
  limit(res, UNCHALLENGED);
  L.push(`  block ${ctx.block} at ${formatTimestamp(ctx.now)}; ${ctx.check.text}`);
  res.status = status;
  return res;
}

/**
 * Judge one pool commit by the rule every tool shares. The registry records it under its escrow (the hunter there), never under the person
 * who sent it. Only public data is sent: the escrow and the commit hash. openSession and `same` already refused an endpoint that was silent
 * or disagreed, so every endpoint left has answered every read.
 */
async function judgeCommit(ctx, env, info, escrow, commitHash, bond, intact) {
  const [commit, commitMaturity, revealWindow] = await Promise.all([
    ctx.one(info.registry, REGISTRY_ABI, 'getCommit', [escrow, commitHash]),
    ctx.one(info.registry, REGISTRY_ABI, 'COMMIT_MATURITY'),
    ctx.one(info.registry, REGISTRY_ABI, 'REVEAL_WINDOW'),
  ]);
  const wallClock = BigInt(Math.floor(env.now() / 1000));
  const judged = judgeReveal({
    commit, bondId: info.BOND_ID, bond, verifier: intact ? 'ok' : 'changed', commitMaturity, revealWindow,
    block: { number: ctx.block, timestamp: ctx.now }, wallClock,
    endpoints: { asked: ctx.check.sources, answered: ctx.check.sources }, resolveWith: '`hunt resolve`',
  });
  if (judged.status === 'REVEALABLE' && (wallClock > ctx.now ? wallClock : ctx.now) > info.DEADLINE) {
    // The shared rule says that a missed window can be followed by a new commit. This pool takes none after its DEADLINE.
    const last = `the pool deadline ${formatTimestamp(info.DEADLINE)} has passed, so this pool takes no new commit (DeadlinePassed): if this window is missed,`
      + ' you can only commit on the registry itself (tools/popper-cli.mjs hunter commit), without the side bounty';
    const over = judged.problems.find((p) => p.code === 'WINDOW_OVER');
    if (over) over.message += `. But ${last}`;
    else judged.warnings.push(last);
  }
  return judged;
}

/* ------------------------------------------------------------------ the local proof check */

/** Will this proof falsify the claim of this bond? Pure: no part of the proof goes into an RPC call. An unreadable tiers.json only narrows it. */
function checkProof(env, bond, proof) {
  let tiers = EMPTY_TIERS;
  try {
    tiers = parseTiers(JSON.parse(Buffer.from(env.readFile(fileURLToPath(DEFAULT_TIERS_URL), MAX_JSON_BYTES)).toString('utf8')));
  } catch (_) {
    /* the Phase-1 verifiers are hardcoded in the client */
  }
  return checkProofLocally({ kind: claimKindForCodehash(tiers, bond.verifierCodehash), claimParams: bond.claimParams, proof });
}

const badProof = (why) => ({ code: 'BAD_PROOF', message: `the proof fails the local check, its reveal would revert and publish it (${why})` });

function showProofCheck(res, check) {
  res.proofCheck = check;
  res.lines.push(`local proof check: ${check.status.toUpperCase()}: ${check.reason}`);
}

/** Refuse a proof that cannot falsify, and a canary backup file in place of the secret in it. `bond` is null offline: nothing to check against. */
function assertProof(cfg, env, res, bond, proof) {
  const check = bond && checkProof(env, bond, proof);
  const mistakes = cfg.proofFormat === 'raw' ? rawProofMistakes(proof, { proofFile: shellQuote(cfg.proofFile), claimParams: bond?.claimParams }) : [];
  const hints = mistakes.map((m) => `${m.problem}: ${m.fix}${bond && m.fixedProof && checkProof(env, bond, m.fixedProof).status === 'ok' ? ' (the corrected bytes pass)' : ''}`);
  if (check?.status === 'bad') {
    enforce(cfg, res.warnings, [badProof([check.reason, ...hints].join('; '))]);
  } else if (check?.status !== 'ok' && !(bond && keccak256Hex(proof) === bond.claimParams.toLowerCase())) {
    // Not judged. (An unknown verifier may be bonded to the hash of these very bytes: then they are meant.)
    mistakes.forEach((m, i) => (m.code === 'CANARY_BACKUP' ? enforce(cfg, res.warnings, [{ code: 'BAD_PROOF', message: hints[i] }]) : res.warnings.push(hints[i])));
  }
  if (check) showProofCheck(res, check);
}

/* ------------------------------------------------------------------ hunt actions that send */

async function huntPledge(cfg, env) {
  const res = makeResult('hunt pledge', cfg, null);
  const ctx = await maybeSession(cfg, env, res, 'the pool state');
  let token = cfg.token;
  let numbers = null;
  if (ctx) {
    const info = await huntInfo(ctx, cfg.pool);
    if (token !== null && token !== info.token) throw new CliError(`--token ${token} is not the pool BOUNTY_TOKEN (${info.token})`, 'TOKEN_MISMATCH');
    token = info.token;
    const b = await assertCanEnter(cfg, ctx, res, info, 'the pledge');
    farDeadline(ctx, res, info.DEADLINE, 'pool deadline', 'there is no upper bound and no early exit, the money stays locked until then');
    if (openBond(b)) numbers = await breakEven(ctx, info, b, info.totalPledged + cfg.amount);
    gate(cfg, res.warnings, info.totalPledged + cfg.amount <= MAX_AMOUNT, 'the pool total would exceed MAX_AMOUNT (AmountTooLarge)');
    await assertBalance(cfg, ctx, res, token, cfg.from, cfg.amount);
  } else if (token === null) {
    throw new UsageError('--token <address> is required without --rpc (the token to approve)');
  }
  res.warnings.push(UNVERIFIED_POOL, INSIDER_HUNT, BREAK_EVEN, ...(numbers ? [numbers] : []), 'a pledge is locked until canRefund() is true; if someone wins, the whole pledge goes to the winner');
  add(res, 'Pledge to the side bounty (approve, then pledge)', `${approveLine(res, token, cfg.pool, cfg.amount)}\n${send(res, cfg.pool, HUNT_POOL_ABI, 'pledge', [cfg.amount], GAS.PLEDGE)}`);
  return res;
}

async function huntCommit(cfg, env) {
  const res = makeResult('hunt commit', cfg, null);
  const ctx = await maybeSession(cfg, env, res, 'the pool, the bond, the deposit, the escrow address and whether the proof can falsify the claim');
  let { registry, bondId, depositWei: deposit } = cfg;
  let chainId = cfg.chain;
  let bond = null;
  if (ctx) {
    chainId = ctx.chainId;
    const info = await huntInfo(ctx, cfg.pool);
    if (registry !== null && registry !== info.registry) throw new CliError(`--registry differs from the pool REGISTRY (${info.registry})`, 'POOL_MISMATCH');
    if (bondId !== null && bondId !== info.BOND_ID) throw new CliError(`--bond differs from the pool BOND_ID (${info.BOND_ID})`, 'POOL_MISMATCH');
    registry = info.registry;
    bondId = info.BOND_ID;
    bond = await assertCanEnter(cfg, ctx, res, info, 'the commit');
    if (deposit !== null && deposit !== bond.commitDepositWei) gate(cfg, res.warnings, false, `--deposit-wei ${deposit} differs from the bond commitDepositWei ${bond.commitDepositWei} (WrongDeposit)`);
    deposit = bond.commitDepositWei;
    const holdback = holdbackWarning(bond, ctx.now);
    if (holdback) res.warnings.push(holdback);
  } else {
    for (const [n, v] of [['registry', registry], ['bond', bondId], ['deposit-wei', deposit], ['chain', chainId]]) {
      if (v === null) throw new UsageError(`hunt commit needs --${n} without --rpc`);
    }
    res.warnings.push('offline: if --pool, --registry or --bond is wrong, or the pool was built with other compiler settings, this commit can never be revealed and the deposit is lost. Prefer --rpc.');
  }

  const nonce = cfg.nonce ?? bytesToHex(env.random(32));
  if (ctx) gate(cfg, res.warnings, (await ctx.one(cfg.pool, HUNT_POOL_ABI, 'escrowOf', [cfg.from, nonce])) === ZERO_ADDRESS, 'this --nonce already has a commit from this address (CommitExists)');
  const escrow = predictEscrow({ pool: cfg.pool, registry, bondId, owner: cfg.from, nonce });
  if (ctx) {
    const chain = toChecksumAddress(await ctx.one(cfg.pool, HUNT_POOL_ABI, 'predictCommitter', [cfg.from, nonce]));
    if (chain !== escrow) throw new CliError('the pool predictCommitter disagrees with the local CREATE2 computation (a different contract build or not a HuntPool): do not commit', 'CREATE2_MISMATCH');
  }

  let proof;
  if (cfg.proofFormat === 'hex') {
    const text = Buffer.from(readCapped(env, cfg.proofFile, 2 * MAX_PROOF_BYTES + 1024, '--proof-file')).toString('utf8').trim();
    if (!isHex(text)) throw new CliError('--proof-file (hex format) must contain 0x followed by an even number of hex digits', 'PROOF');
    proof = hexToBytes(text, MAX_PROOF_BYTES);
  } else {
    proof = new Uint8Array(readCapped(env, cfg.proofFile, MAX_PROOF_BYTES, '--proof-file'));
  }
  if (proof.length > MAX_SHELL_PROOF_BYTES) {
    const why = `the proof is ${proof.length} bytes: the printed reveal passes it as one command line argument, which fails above ${MAX_SHELL_PROOF_BYTES} bytes`;
    if (!cfg.force) throw new CliError(`${why}, so the deposit would pay for a reveal this tool cannot run (use --force if you will reveal by other means)`, 'PROOF');
    res.warnings.push(`${why} (printed anyway because of --force)`);
  }
  assertProof(cfg, env, res, bond, proof);
  const salt = bytesToHex(env.random(32));
  const proofDigest = proofDigestOf(proof, salt);
  const commitHash = commitHashLocal({ chainId, registry, bondId, hunter: escrow, proofDigest, salt });

  if (ctx) {
    // THROWAWAY vector only: the real proof, salt and digest never leave this process (D23).
    const probe = crossCheckVector(env.random);
    const probeDigest = proofDigestOf(probe.proof, probe.salt);
    const want = commitHashLocal({ chainId, registry, bondId, hunter: escrow, proofDigest: probeDigest, salt: probe.salt });
    const got = await ctx.one(cfg.pool, HUNT_POOL_ABI, 'commitHashFor', [cfg.from, nonce, probeDigest, probe.salt]);
    if (got.toLowerCase() !== want) throw new CliError('the pool commitHashFor disagrees with the local commit formula: do not commit', 'COMMIT_FORMULA');
  }

  const backup = {
    ...buildCommitBackup({ chainId, registry, bondId, hunter: escrow, proof, salt, proofDigest, commitHash }),
    schema: HUNT_BACKUP_SCHEMA,
    pool: cfg.pool,
    committer: cfg.from,
    commitNonce: nonce,
  };
  try {
    env.writeNewFile(cfg.out, JSON.stringify(backup, null, 2) + '\n');
  } catch (e) {
    if (e && e.code === 'EEXIST') throw new CliError('--out already exists: refusing to overwrite a commit backup (it may hold the only copy of a proof and salt); choose a new path', 'FILE');
    throw new CliError(`cannot write --out (${sanitizeLine(e && e.code ? String(e.code) : 'error', 20)})`, 'FILE');
  }
  if (proof.length === 0) res.warnings.push('the proof is empty: only a state-only verifier can accept it, and then ANY mature commit can race the first valid reveal');
  res.warnings.push(UNVERIFIED_POOL);
  res.commitHash = commitHash;
  res.commitNonce = nonce;
  res.escrow = escrow;
  res.backup = cfg.out;
  res.lines.push(
    `commitHash ${commitHash}  (bond #${bondId}, escrow ${escrow}, chain ${chainId})`,
    `backup written to ${shellQuote(cfg.out)} (mode 0600; ${COMMIT_BACKUP_WARNING})`,
    `next: wait 600 s after the commit is mined, then within 24 h run: node tools/popper-pools.mjs hunt reveal --backup ${shellQuote(cfg.out)} --rpc <url>`,
    'next: send the reveal it prints only when it reports the commit REVEALABLE: a reveal that reverts still publishes the proof',
  );
  add(res, 'Step 1 of 2 - post the blinded commitment through the pool', send(res, cfg.pool, HUNT_POOL_ABI, 'commitChallenge', [nonce, commitHash], GAS.COMMIT, deposit),
    `Sign with the keystore of ${cfg.from} (the escrow address is derived from the signer). --value is the bond commit deposit. The proof is not in this command.`);
  return res;
}

/** What the pool itself has against a reveal, beside the registry: another reveal that won, or no such commit. Its DEADLINE closes commits, not reveals. */
async function poolProblems(ctx, info, b, judged) {
  const no = (message) => ({ code: 'NOT_LEGAL', message });
  const problems = [];
  if (info.won && same(info.winningEscrow, b.escrow)) {
    problems.push(no('the pool is already won by this commit (AlreadyWon): collect with `hunt claim-bounty`, `hunt claim-shares` and `hunt withdraw-eth`'));
  } else if (info.won) {
    problems.push(no(`the pool is already won by ${toChecksumAddress(info.winner)} (AlreadyWon): another reveal came first${judged.canResolve ? `. ${judged.summary} Use \`hunt resolve\`.` : ''}`));
  }
  const escrow = await ctx.one(b.pool, HUNT_POOL_ABI, 'escrowOf', [b.committer, b.nonce]);
  if (escrow === ZERO_ADDRESS) return [...problems, no('the pool has no commit for this address and nonce (NoSuchCommit): send the commit first')];
  if (!same(escrow, b.escrow)) throw new CliError('the pool uses another escrow than the one this commit is bound to (a different contract build or not a HuntPool): do not reveal', 'CREATE2_MISMATCH');
  const { commitHash } = await ctx.one(b.pool, HUNT_POOL_ABI, 'getPoolCommit', [b.committer, b.nonce]);
  if (!same(commitHash, b.commitHash)) problems.push(no('the on-chain commit hash differs from this backup (NoSuchCommit): it belongs to another proof or salt'));
  return problems;
}

async function huntReveal(cfg, env) {
  const mode = revealModeProblem(cfg, 'hunt reveal');
  if (mode !== null) throw new UsageError(mode);
  if (!isRereadable(cfg.backup)) {
    throw new CliError('--backup must be a regular file, not a pipe or /dev/stdin: the printed command reads this path again when you run it. Save the backup in a file only you can read (umask 077) and use that path', 'FILE');
  }
  const res = makeResult('hunt reveal', cfg, null);
  const b = loadBackup(env, cfg.backup);
  if (cfg.pool !== null && cfg.pool !== b.pool) throw new UsageError('--pool differs from the pool stored in --backup');
  if (cfg.chain !== null && cfg.chain !== b.chainId) throw new UsageError('--chain differs from the chain id stored in --backup');
  if (cfg.rpc) {
    const ctx = await maybeSession(cfg, env, res);
    if (ctx.chainId !== b.chainId) throw new CliError(`the RPC reports chain id ${ctx.chainId} but the backup was made for chain ${b.chainId}`, 'CHAIN_MISMATCH');
    const info = await huntInfo(ctx, b.pool);
    if (info.registry !== b.registry || info.BOND_ID !== b.bondId) throw new CliError('the pool REGISTRY / BOND_ID differ from the backup', 'POOL_MISMATCH');
    const bond = await getBond(ctx, b.registry, b.bondId);
    const intact = await verifierIntact(ctx, bond);
    const judged = await judgeCommit(ctx, env, info, b.escrow, b.commitHash, bond, intact);
    const problems = [...(await poolProblems(ctx, info, b, judged)), ...judged.problems];
    const check = intact ? checkProof(env, bond, b.proof) : null;
    if (check?.status === 'bad') problems.push(badProof(check.reason));
    enforce(cfg, res.warnings, problems);
    res.warnings.push(...judged.warnings);
    res.commitStatus = judged.status;
    res.lines.push(`commit ${judged.status}: ${judged.summary}`);
    if (check) showProofCheck(res, check);
  } else {
    res.chainId = b.chainId;
    res.warnings.push(REVEAL_NOT_CHECKED);
  }
  if (b.proof.length > MAX_SHELL_PROOF_BYTES) res.warnings.push(`the proof is ${b.proof.length} bytes, more than Linux takes as one argument (${MAX_SHELL_PROOF_BYTES}): the printed command fails with "Argument list too long"`);
  res.warnings.push(REVEAL_RISK, 'once sent, the proof is public: use a private relay or private mempool where available', UNVERIFIED_POOL);
  const file = cfg.backup.startsWith('-') ? './' + cfg.backup : cfg.backup;
  const read = (k) => `"$(jq -r .${k} ${shellQuote(file)})"`;
  add(res, 'Step 2 of 2 - reveal and falsify through the pool (first valid reveal wins)',
    send(res, b.pool, HUNT_POOL_ABI, 'revealAndFalsify', [b.nonce, read('proofHex'), read('salt')], revealGas(b.proof.length)),
    `Sign with the keystore of ${b.committer}. Run from the directory where the backup path resolves; needs jq.`);
  return res;
}

async function huntResolve(cfg, env) {
  const res = makeResult('hunt resolve', cfg, null);
  let { pool, from, nonce } = cfg;
  let madeFor = null;
  if (cfg.backup !== null) {
    if (pool !== null || from !== null || nonce !== null) throw new UsageError('--backup already holds pool, committer and nonce: do not combine them');
    ({ pool, committer: from, nonce, chainId: madeFor } = loadBackup(env, cfg.backup));
    if (cfg.chain !== null && cfg.chain !== madeFor) throw new UsageError('--chain differs from the chain id stored in --backup');
    res.chainId = madeFor;
  } else if (pool === null || from === null || nonce === null) {
    throw new UsageError('hunt resolve needs --backup <file> or --pool, --from <committer> and --nonce');
  }
  const ctx = await maybeSession(cfg, env, res, 'whether the commit is refundable or forfeitable');
  if (ctx) {
    if (madeFor !== null && ctx.chainId !== madeFor) throw new CliError(`the RPC reports chain id ${ctx.chainId} but the backup was made for chain ${madeFor}`, 'CHAIN_MISMATCH');
    const info = await huntInfo(ctx, pool);
    const escrow = await ctx.one(pool, HUNT_POOL_ABI, 'escrowOf', [from, nonce]);
    if (escrow === ZERO_ADDRESS) {
      gate(cfg, res.warnings, false, 'the pool has no commit for this address and nonce (NoSuchCommit)');
    } else {
      const bond = await getBond(ctx, info.registry, info.BOND_ID);
      const { commitHash } = await ctx.one(pool, HUNT_POOL_ABI, 'getPoolCommit', [from, nonce]);
      const c = await judgeCommit(ctx, env, info, escrow, commitHash, bond, await verifierIntact(ctx, bond));
      gate(cfg, res.warnings, c.canResolve, `commit ${c.status}: ${c.summary}`);
      res.lines.push(`commit ${c.status}: ${c.summary}`);
    }
  }
  add(res, 'Resolve an unrevealed pool commit (permissionless)', send(res, pool, HUNT_POOL_ABI, 'resolveCommit', [from, nonce], GAS.RESOLVE),
    'Refund path: the deposit is credited to the escrow (then `hunt withdraw-eth`). Forfeit path: the window expired and the deposit is burned.');
  return res;
}

/** Contracts of a hunt pool that keep whatever ERC-20 tokens or vault shares they are sent: they pay out by their own ledgers only. */
const holders = (info) => [[info.registry, 'the registry'], [info.vault, 'the bond vault'], [info.token, 'the bounty token contract']];

function requireWinner(cfg, res, info, from) {
  gate(cfg, res.warnings, info.won && (from === null || same(from, info.winner)),
    info.won ? `${from} is not the pool winner ${toChecksumAddress(info.winner)} (NotWinner)` : 'the pool has no winner yet (NotWinner)');
  if (from === null) res.warnings.push('no --from: this must be signed by the pool winner');
}

async function huntClaimBounty(cfg, env) {
  const res = makeResult('hunt claim-bounty', cfg, null);
  const ctx = await maybeSession(cfg, env, res, 'the winner, the bounty and the recipient');
  const info = ctx && (await huntInfo(ctx, cfg.pool));
  await checkRecipient(cfg, ctx, res, info ? { stuck: [...holders(info), [info.winningEscrow, 'the winning commit escrow']] } : {});
  if (ctx) {
    requireWinner(cfg, res, info, cfg.from);
    gate(cfg, res.warnings, !info.bountyClaimed, 'the bounty was already claimed (BountyAlreadyClaimed)');
    gate(cfg, res.warnings, info.bountyClaimed || info.totalPledged > 0n, 'there is no bounty to claim (ZeroAmount)');
    res.lines.push(`bounty ${info.totalPledged} base units of ${info.token}`);
  }
  add(res, 'Claim the ERC-20 side bounty (winner only, once)', send(res, cfg.pool, HUNT_POOL_ABI, 'claimBounty', [cfg.to], GAS.CLAIM_TOKEN));
  return res;
}

async function huntClaimShares(cfg, env) {
  const res = makeResult('hunt claim-shares', cfg, null);
  let amount = cfg.amount;
  if (amount === 'all' && !cfg.rpc) throw new UsageError('--amount all needs --rpc');
  const ctx = await maybeSession(cfg, env, res, 'the winner, the share balance and the recipient');
  const info = ctx && (await huntInfo(ctx, cfg.pool));
  await checkRecipient(cfg, ctx, res, info ? {
    reverts: [[info.winningEscrow, 'the winning escrow (InvalidRecipient)'], [info.registry, 'the registry (ShareAccountingMismatch)']],
    stuck: holders(info),
  } : {});
  if (ctx) {
    requireWinner(cfg, res, info, cfg.from);
    if (amount === 'all') amount = info.poolRegistryShares;
    gate(cfg, res.warnings, amount > 0n && amount <= info.poolRegistryShares, `the pool holds ${info.poolRegistryShares} shares but ${amount} was asked (InsufficientCredit)`);
    res.lines.push(`vault shares of ${info.vault}: ${info.poolRegistryShares}`);
  }
  add(res, 'Claim the slashed vault shares (winner only)', send(res, cfg.pool, HUNT_POOL_ABI, 'claimRegistryShares', [cfg.to, amount], GAS.CLAIM_SHARES));
  return res;
}

async function huntWithdrawEth(cfg, env) {
  const res = makeResult('hunt withdraw-eth', cfg, null);
  let amount = cfg.amount;
  if (amount === 'all' && (!cfg.rpc || cfg.from === null)) throw new UsageError('--amount all needs both --from <committer> and --rpc');
  const ctx = await maybeSession(cfg, env, res, 'the ETH credit and the recipient');
  const info = ctx && (await huntInfo(ctx, cfg.pool));
  const escrow = ctx && cfg.from !== null ? await ctx.one(cfg.pool, HUNT_POOL_ABI, 'escrowOf', [cfg.from, cfg.nonce]) : null;
  await checkRecipient(cfg, ctx, res, info ? {
    eth: true, reverts: [[info.registry, 'the registry, which takes no plain ETH (EthTransferFailed)'], ...(escrow ? [[escrow, 'the escrow (InvalidRecipient)']] : [])],
    stuck: holders(info),
  } : { eth: true });
  if (ctx) {
    if (cfg.from === null) res.warnings.push('no --from: the commit credit was not checked; this must be signed by the committer');
    else {
      gate(cfg, res.warnings, escrow !== ZERO_ADDRESS, 'the pool has no commit for this address and nonce (NoSuchCommit)');
      const credit = await ctx.one(cfg.pool, HUNT_POOL_ABI, 'ethCreditOf', [cfg.from, cfg.nonce]);
      if (amount === 'all') amount = credit;
      gate(cfg, res.warnings, amount > 0n && amount <= credit, `the commit has ${credit} wei of credit but ${amount} was asked (InsufficientCredit)`);
    }
  }
  add(res, 'Withdraw the refunded or returned commit deposit (committer only)', send(res, cfg.pool, HUNT_POOL_ABI, 'withdrawEth', [cfg.nonce, cfg.to, amount], GAS.WITHDRAW_ETH));
  return res;
}

async function huntRefund(cfg, env) {
  const res = makeResult('hunt refund', cfg, null);
  const ctx = await maybeSession(cfg, env, res, 'canRefund(), your pledge and the recipient');
  const info = ctx && (await huntInfo(ctx, cfg.pool));
  await checkRecipient(cfg, ctx, res, info ? { stuck: holders(info) } : {});
  if (ctx) {
    const why = info.won
      ? 'the pool has a winner: pledges belong to the winner'
      : `the bond is still open; refunds open once it closes, or strictly after both the deadline ${formatTimestamp(info.DEADLINE)} and holdUntil ${info.holdUntil === 0n ? '(none)' : formatTimestamp(info.holdUntil)}`;
    gate(cfg, res.warnings, info.canRefund, `canRefund() is false: ${why} (RefundNotAvailable)`);
    if (cfg.from === null) res.warnings.push('no --from: your pledge was not checked');
    else {
      const mine = await ctx.one(cfg.pool, HUNT_POOL_ABI, 'pledges', [cfg.from]);
      gate(cfg, res.warnings, mine > 0n, `${cfg.from} has no pledge in this pool (NothingToRefund)`);
      res.lines.push(`your pledge ${mine} base units of ${info.token}`);
    }
  }
  add(res, 'Refund your pledge (only while canRefund() is true)', send(res, cfg.pool, HUNT_POOL_ABI, 'refundPledge', [cfg.to], GAS.REFUND));
  return res;
}

/* ------------------------------------------------------------------ underwrite actions */

async function poolInfo(ctx, pool) {
  await ctx.requireCode(pool, '--pool');
  const p = await ctx.many(pool, CO_POOL_ABI, [
    'REGISTRY', 'VAULT', 'ASSET', 'SPONSOR', 'VERIFIER', 'CLAIM_PARAMS_HASH', 'SPEC_HASH', 'MIN_FIRST_LOSS', 'MAX_UNDERWRITER_ASSETS', 'MIN_PREMIUM',
    'FUNDING_DEADLINE', 'TERM_SECONDS', 'TRANCHE_BPS', 'UNBONDING_PERIOD', 'COMMIT_DEPOSIT_WEI', 'state', 'bondId', 'launchedAt', 'initialBondShares',
    'sponsorFirstLoss', 'premiumAssets', 'totalUnderwritten', 'underwriterSharePool', 'sponsorSharePayout', 'sponsorClaimed', 'canCancel', 'canFinalize',
  ]);
  for (const k of ['REGISTRY', 'VAULT', 'ASSET', 'SPONSOR', 'VERIFIER']) p[k] = toChecksumAddress(p[k]);
  await ctx.requireCode(p.REGISTRY, 'the pool REGISTRY');
  if (p.state > CANCELED) throw new CliError('the pool reports an unknown state (is this a CoUnderwritingPool?)', 'BAD_RETURN');
  p.stateName = POOL_STATES[Number(p.state)];
  return p;
}

async function underwriteStatus(cfg, env) {
  const res = makeResult('underwrite status', cfg, null);
  const ctx = await maybeSession(cfg, env, res, 'the pool');
  const p = await poolInfo(ctx, cfg.pool);
  const status = { pool: cfg.pool, ...p };
  const L = res.lines;
  L.push(`CoUnderwritingPool ${cfg.pool}: ${p.stateName}`);
  L.push(`  sponsor      ${p.SPONSOR}; vault ${p.VAULT}; asset ${p.ASSET}; verifier ${p.VERIFIER}`);
  L.push(`  funding      first loss ${p.sponsorFirstLoss} (min ${p.MIN_FIRST_LOSS}); premium ${p.premiumAssets} (min ${p.MIN_PREMIUM}); underwritten ${p.totalUnderwritten} of ${p.MAX_UNDERWRITER_ASSETS}`);
  L.push(`  deadline     ${formatTimestamp(p.FUNDING_DEADLINE)}; term ${formatDuration(p.TERM_SECONDS)}; unbonding ${formatDuration(p.UNBONDING_PERIOD)}; burned tranche ${p.TRANCHE_BPS} bps`);
  if (p.state !== FUNDING && p.state !== CANCELED) {
    const b = await getBond(ctx, p.REGISTRY, p.bondId);
    status.bondState = stateName(b.state);
    L.push(`  bond         #${p.bondId} on ${p.REGISTRY}: ${status.bondState}; launched ${formatTimestamp(p.launchedAt)}; anyone may unbond from ${formatTimestamp(p.launchedAt + p.TERM_SECONDS)}`);
    if (b.state === STATE.UNBONDING) L.push(`  settles      strictly after ${formatTimestamp(b.unbondReadyAt > b.holdUntil ? b.unbondReadyAt : b.holdUntil)}`);
    if (!TERMINAL.includes(p.state)) L.push(`  finalize     ${p.canFinalize ? 'possible now' : 'not yet'}`);
  }
  if (cfg.from) {
    const stake = await ctx.one(cfg.pool, CO_POOL_ABI, 'underwrites', [cfg.from]);
    const [shares, assets] = await ctx.call(cfg.pool, CO_POOL_ABI, 'previewUnderwriterClaim', [cfg.from]);
    const withdrawable = p.state === FUNDING ? stake : 0n;
    status.you = { address: cfg.from, stake, withdrawable, claimShares: shares, claimAssets: assets };
    L.push(`  your stake   ${stake}; ${withdrawable > 0n ? 'you can take it back now with `underwrite withdraw`' : `claimable now as underwriter: ${shares} vault shares, ${assets} asset units`}`);
    if (same(cfg.from, p.SPONSOR)) {
      const [s, a] = await ctx.call(cfg.pool, CO_POOL_ABI, 'previewSponsorClaim');
      L.push(`  as sponsor   claimable now: ${s} vault shares, ${a} asset units`);
    }
  }
  limit(res, UNVERIFIED_POOL);
  limit(res, `underwriters risk 100% of their collateral on falsification and get back only their share of the premium; ${fundsRule(p)}`);
  limit(res, DRAWDOWN);
  limit(res, INSIDER_POOL);
  limit(res, UNCHALLENGED);
  L.push(`  block ${ctx.block} at ${formatTimestamp(ctx.now)}; ${ctx.check.text}`);
  res.status = status;
  return res;
}

/** The same for an underwriting pool. */
const coHolders = (p) => [[p.REGISTRY, 'the registry'], [p.VAULT, 'the vault'], [p.ASSET, 'the asset token contract']];

/** When the money comes back, for the state the pool is in. */
function fundsRule(p) {
  if (p.canCancel) {
    return 'the funding deadline passed without a launch: anyone can cancel (cancelFunding), then each depositor uses `underwrite refund`;'
      + ' an underwriter can also use `underwrite withdraw` without canceling';
  }
  if (p.state === FUNDING) {
    return 'underwriters can take their stake back (`underwrite withdraw`) until the launch is mined, not after it;'
      + ' first loss and premium stay locked until the pool is finalized (after a launch) or canceled (no launch by the funding deadline)';
  }
  if (p.state === CANCELED) return 'this pool was canceled unlaunched: deposits are returned by `underwrite refund`';
  if (TERMINAL.includes(p.state)) return 'this pool is settled: payouts not yet taken are pulled with `underwrite claim`';
  return 'funds stay locked until finalize()';
}

function requireFunding(cfg, ctx, res, p) {
  gate(cfg, res.warnings, p.state === FUNDING, `the pool is ${p.stateName}, but this needs FUNDING (WrongState)`);
  gate(cfg, res.warnings, ctx.now <= p.FUNDING_DEADLINE, `the funding deadline ${formatTimestamp(p.FUNDING_DEADLINE)} has passed (DeadlinePassed)`);
}

function requireSponsor(cfg, res, p, from) {
  if (from === null) res.warnings.push(`no --from: this must be signed by the sponsor ${p.SPONSOR}`);
  else gate(cfg, res.warnings, same(from, p.SPONSOR), `${from} is not the sponsor ${p.SPONSOR} (NotSponsor)`);
}

/** The pool asset: read with --rpc (and checked against --asset), else --asset is required. */
function assetFor(cfg, p) {
  if (p === null) {
    if (cfg.asset === null) throw new UsageError('--asset <address> is required without --rpc (the token to approve)');
    return cfg.asset;
  }
  if (cfg.asset !== null && cfg.asset !== p.ASSET) throw new CliError(`--asset ${cfg.asset} is not the pool ASSET (${p.ASSET})`, 'TOKEN_MISMATCH');
  return p.ASSET;
}

async function underwriteFund(cfg, env) {
  const res = makeResult('underwrite fund', cfg, null);
  const first = cfg.firstLoss ?? 0n;
  const premium = cfg.premium ?? 0n;
  if (first + premium === 0n) throw new UsageError('underwrite fund needs --first-loss and/or --premium greater than 0');
  const ctx = await maybeSession(cfg, env, res, 'the pool state');
  const p = ctx ? await poolInfo(ctx, cfg.pool) : null;
  const asset = assetFor(cfg, p);
  if (p) {
    requireFunding(cfg, ctx, res, p);
    requireSponsor(cfg, res, p, cfg.from);
    gate(cfg, res.warnings, p.sponsorFirstLoss + first + p.totalUnderwritten <= MAX_AMOUNT && p.premiumAssets + premium <= MAX_AMOUNT, 'the totals would exceed MAX_AMOUNT (AmountTooLarge)');
    await assertBalance(cfg, ctx, res, asset, cfg.from, first + premium);
    farDeadline(ctx, res, p.FUNDING_DEADLINE, 'funding deadline', 'there is no early exit for the sponsor, without a launch first loss and premium stay locked until then');
    const room = await vaultRoom(ctx, res, p);
    const total = p.sponsorFirstLoss + first + p.totalUnderwritten;
    if (room !== null && total > room) res.warnings.push(overRoom(total, room));
  }
  res.warnings.push(UNVERIFIED_POOL, 'first loss and premium are locked: they come back only through cancel (after the deadline without launch) or settlement; the premium goes to underwriters on settlement.'
    + ' Underwriters can leave before the launch, the sponsor cannot');
  add(res, 'Sponsor: fund first loss and premium (approve, then fundSponsor)', `${approveLine(res, asset, cfg.pool, first + premium)}\n${send(res, cfg.pool, CO_POOL_ABI, 'fundSponsor', [first, premium], GAS.FUND)}`);
  return res;
}

async function underwriteDeposit(cfg, env) {
  const res = makeResult('underwrite deposit', cfg, null);
  const ctx = await maybeSession(cfg, env, res, 'the pool state and cap');
  const p = ctx ? await poolInfo(ctx, cfg.pool) : null;
  const asset = assetFor(cfg, p);
  if (p) {
    requireFunding(cfg, ctx, res, p);
    gate(cfg, res.warnings, p.totalUnderwritten + cfg.amount <= p.MAX_UNDERWRITER_ASSETS, `only ${p.MAX_UNDERWRITER_ASSETS - p.totalUnderwritten} base units of room are left (CapExceeded)`);
    await assertBalance(cfg, ctx, res, asset, cfg.from, cfg.amount);
    farDeadline(ctx, res, p.FUNDING_DEADLINE, 'funding deadline', 'the sponsor may launch at any time until then; you can leave with `underwrite withdraw` only before that');
    smallTotal(res, p.premiumAssets, p.totalUnderwritten + cfg.amount);
    const room = await vaultRoom(ctx, res, p);
    const total = p.sponsorFirstLoss + p.totalUnderwritten + cfg.amount;
    if (room !== null && total > room) res.warnings.push(overRoom(total, room));
    if (cfg.claimParams !== null) {
      gate(cfg, res.warnings, bytesToHex(keccak256(hexToBytes(cfg.claimParams))) === p.CLAIM_PARAMS_HASH, 'keccak256(--claim-params) differs from the pinned CLAIM_PARAMS_HASH (ClaimParamsMismatch): this is not the claim of this pool');
      await alreadyFalse(ctx, env, res, p.VERIFIER, cfg.claimParams);
    } else if (env.stateOnly.includes((await ctx.code(p.VERIFIER)).hash)) {
      res.warnings.push('the verifier answers from chain state alone: pass --claim-params to check that the claim is not already false before you deposit');
    }
  }
  res.warnings.push(UNVERIFIED_POOL, 'underwriters risk 100% of this deposit if the bond is falsified. You can take it back with `underwrite withdraw` until the sponsor launches;'
    + ' from then on it stays locked until the pool is finalized. A sponsor who learns first that the claim is false can still launch', DRAWDOWN, INSIDER_POOL);
  res.warnings.push('the sponsor alone picks minShares at launch: a stake worth less than one vault share can pay out nothing (check the vault totalSupply before depositing)');
  add(res, 'Underwrite: deposit senior collateral (approve, then underwrite)', `${approveLine(res, asset, cfg.pool, cfg.amount)}\n${send(res, cfg.pool, CO_POOL_ABI, 'underwrite', [cfg.amount], GAS.FUND)}`);
  return res;
}

async function underwriteWithdraw(cfg, env) {
  const res = makeResult('underwrite withdraw', cfg, null);
  let amount = cfg.amount;
  if (amount === 'all' && (!cfg.rpc || cfg.from === null)) throw new UsageError('--amount all needs both --from <underwriter> and --rpc');
  const ctx = await maybeSession(cfg, env, res, 'the pool state and your stake and the recipient');
  const p = ctx && (await poolInfo(ctx, cfg.pool));
  await checkRecipient(cfg, ctx, res, p ? { stuck: coHolders(p) } : {});
  let tooLateToLaunch = false;
  if (ctx) {
    tooLateToLaunch = p.state === FUNDING && ctx.now > p.FUNDING_DEADLINE;
    // Unlike the other funding steps this one has no deadline: it works until somebody cancels the pool.
    const instead = p.state === CANCELED ? 'use `underwrite refund`' : 'a launched stake comes back only through settlement (`underwrite claim`)';
    gate(cfg, res.warnings, p.state === FUNDING, `the pool is ${p.stateName}, but this needs FUNDING (WrongState); ${instead}`);
    if (cfg.from === null) res.warnings.push('no --from: your stake was not checked');
    else {
      const stake = await ctx.one(cfg.pool, CO_POOL_ABI, 'underwrites', [cfg.from]);
      if (amount === 'all') amount = stake;
      gate(cfg, res.warnings, amount > 0n && amount <= stake, `${cfg.from} has a stake of ${stake} base units but ${amount} was asked (InsufficientStake)`);
      res.lines.push(`your stake ${stake} base units${amount <= stake ? `; ${stake - amount} stay in the pool` : ''}`);
    }
  }
  res.warnings.push(tooLateToLaunch
    ? 'the funding deadline has passed, so a launch is no longer possible: this reverts (WrongState) only if somebody cancels the pool first, then use `underwrite refund`'
    : 'this works only if it is mined before the launch: a sponsor who sees it pending can launch first, then it reverts (WrongState) and the stake is at risk until settlement');
  add(res, 'Underwriter: take back part or all of your own stake', send(res, cfg.pool, CO_POOL_ABI, 'withdrawUnderwriting', [amount, cfg.to], GAS.WITHDRAW_STAKE));
  return res;
}

async function underwriteLaunch(cfg, env) {
  const res = makeResult('underwrite launch', cfg, null);
  const ctx = await maybeSession(cfg, env, res, 'the sponsor, minimums and pinned claim');
  let { verifier, specHash } = cfg;
  const min = cfg.minUnderwritten;
  let premium = null;
  let smallest = ''; // the least this launch would bond (unknown offline), or null when nobody can leave without missing the minimum
  if (ctx) {
    const p = await poolInfo(ctx, cfg.pool);
    premium = p.premiumAssets;
    smallest = p.totalUnderwritten > min ? ` = ${p.sponsorFirstLoss + min} base units` : null;
    verifier ??= p.VERIFIER;
    specHash ??= p.SPEC_HASH;
    requireFunding(cfg, ctx, res, p);
    requireSponsor(cfg, res, p, cfg.from);
    gate(cfg, res.warnings, verifier === p.VERIFIER, `--verifier differs from the pinned verifier ${p.VERIFIER} (VerifierMismatch)`);
    gate(cfg, res.warnings, bytesToHex(keccak256(hexToBytes(cfg.claimParams))) === p.CLAIM_PARAMS_HASH, 'keccak256(--claim-params) differs from the pinned CLAIM_PARAMS_HASH (ClaimParamsMismatch)');
    gate(cfg, res.warnings, specHash === p.SPEC_HASH, '--spec-hash differs from the pinned SPEC_HASH (SpecHashMismatch)');
    gate(cfg, res.warnings, p.sponsorFirstLoss >= p.MIN_FIRST_LOSS, `first loss ${p.sponsorFirstLoss} is below the minimum ${p.MIN_FIRST_LOSS} (InsufficientFirstLoss)`);
    gate(cfg, res.warnings, p.premiumAssets >= p.MIN_PREMIUM, `premium ${p.premiumAssets} is below the minimum ${p.MIN_PREMIUM} (InsufficientPremium)`);
    const never = min > p.MAX_UNDERWRITER_ASSETS ? `; it can never be met, MAX_UNDERWRITER_ASSETS is ${p.MAX_UNDERWRITER_ASSETS}` : '';
    gate(cfg, res.warnings, p.totalUnderwritten >= min, `only ${p.totalUnderwritten} base units are underwritten but --min-underwritten is ${min} (InsufficientUnderwriting)${never}`);
    gate(cfg, res.warnings, (await ctx.code(verifier)).size > 0, 'the verifier has no code (createBond would revert NotAContract)');
    const total = p.sponsorFirstLoss + p.totalUnderwritten;
    smallTotal(res, p.premiumAssets, p.totalUnderwritten);
    const room = await vaultRoom(ctx, res, p);
    gate(cfg, res.warnings, room === null || total <= room, overRoom(total, room));
    // Only meaningful for the pinned claim: a mismatch is refused above.
    await alreadyFalse(ctx, env, res, verifier, cfg.claimParams);
    res.lines.push(`underwritten now: ${p.totalUnderwritten} of ${p.MAX_UNDERWRITER_ASSETS} base units; --min-underwritten ${min}`);
    res.lines.push(`bonds ${total} base units of ${p.ASSET}`);
  } else if (verifier === null || specHash === null) {
    throw new UsageError('underwrite launch needs --verifier and --spec-hash without --rpc');
  }
  lowMinimum(res, min, premium);
  if (cfg.minShares === 0n) {
    res.warnings.push('--min-shares is 0: the registry deposit-loss bound is the only protection against a bad vault entry price; a stake worth less than one share can round to nothing beside'
      + ' other stakes and gets a whole share, at your expense, when it is the only one (check the vault totalSupply)');
  } else if (smallest !== null) {
    res.warnings.push(`--min-shares ${cfg.minShares} counts shares for the whole deposit. Quote it for the first loss plus --min-underwritten${smallest}:`
      + ' quoted for a larger total, a small withdrawal before the launch makes it revert (SlippageExceeded). It is then a loose price bound if more is underwritten');
  }
  res.warnings.push(UNVERIFIED_POOL, 'launching bonds all pooled collateral; --uri is published in an event log, never stored and never checked');
  add(res, 'Sponsor: launch the bond with the pooled collateral', send(res, cfg.pool, CO_POOL_ABI, 'launchBond', [verifier, cfg.claimParams, specHash, shellQuote(cfg.uri), cfg.minShares, min], GAS.LAUNCH));
  return res;
}

async function underwriteUnbond(cfg, env) {
  const res = makeResult('underwrite unbond', cfg, null);
  const ctx = await maybeSession(cfg, env, res, 'the pool state and term');
  if (ctx) {
    const p = await poolInfo(ctx, cfg.pool);
    gate(cfg, res.warnings, p.state === BONDED, `the pool is ${p.stateName}, but this needs BONDED (WrongState)`);
    if (p.state === BONDED) {
      const b = await getBond(ctx, p.REGISTRY, p.bondId);
      gate(cfg, res.warnings, b.state === STATE.ACTIVE, `bond #${p.bondId} is ${stateName(b.state)}: the registry would reject unbonding (use \`underwrite finalize\`)`);
      const open = p.launchedAt + p.TERM_SECONDS;
      gate(cfg, res.warnings, ctx.now >= open || (cfg.from !== null && same(cfg.from, p.SPONSOR)), `before ${formatTimestamp(open)} only the sponsor ${p.SPONSOR} may unbond; pass --from if that is you (UnauthorizedOrTermActive)`);
    }
  }
  add(res, 'Start unbonding (irreversible; sponsor any time, anyone after the term)', send(res, cfg.pool, CO_POOL_ABI, 'initiateUnbond', [], GAS.UNBOND));
  return res;
}

async function underwriteFinalize(cfg, env) {
  const res = makeResult('underwrite finalize', cfg, null);
  const ctx = await maybeSession(cfg, env, res, 'whether the pool can be finalized');
  if (ctx) {
    const p = await poolInfo(ctx, cfg.pool);
    const active = p.state === BONDED || p.state === UNBONDING;
    gate(cfg, res.warnings, active, `the pool is ${p.stateName}, but finalize needs BONDED or UNBONDING (WrongState)`);
    if (active) {
      const b = await getBond(ctx, p.REGISTRY, p.bondId);
      const wait = b.state === STATE.UNBONDING ? `; it settles strictly after ${formatTimestamp(b.unbondReadyAt > b.holdUntil ? b.unbondReadyAt : b.holdUntil)}` : '; unbond it first';
      gate(cfg, res.warnings, p.canFinalize, `bond #${p.bondId} is ${stateName(b.state)}${wait} (NotFinalizable)`);
    }
  }
  add(res, 'Settle if ready and split the outcome (permissionless)', send(res, cfg.pool, CO_POOL_ABI, 'finalize', [], GAS.FINALIZE),
    'A paused or blocklisting vault delays this, and with it the premium claims.');
  return res;
}

/** claim (any terminal state) and refund (canceled or cancellable pool) share the role logic. */
async function underwriteClaimOrRefund(cfg, env, refund) {
  const res = makeResult(refund ? 'underwrite refund' : 'underwrite claim', cfg, null);
  const ctx = await maybeSession(cfg, env, res, 'the pool state and your stake and the recipient');
  const p = ctx && (await poolInfo(ctx, cfg.pool));
  await checkRecipient(cfg, ctx, res, p ? { stuck: coHolders(p) } : {});
  let role = cfg.role;
  let cancel = false;
  if (ctx) {
    if (refund) {
      cancel = p.state === FUNDING && ctx.now > p.FUNDING_DEADLINE;
      const open = `funding is open until ${formatTimestamp(p.FUNDING_DEADLINE)}; an underwriter can leave with \`underwrite withdraw\``;
      const why = p.state === FUNDING ? open : `the pool is ${p.stateName}; after a launch use \`underwrite claim\``;
      gate(cfg, res.warnings, cancel || p.state === CANCELED, `no refund: ${why} (refunds need a canceled or expired unlaunched pool)`);
    } else {
      gate(cfg, res.warnings, TERMINAL.includes(p.state), `the pool is ${p.stateName}: nothing can be claimed before it is finalized or canceled (WrongState)`);
    }
    const stake = cfg.from === null ? 0n : await ctx.one(cfg.pool, CO_POOL_ABI, 'underwrites', [cfg.from]);
    const sponsor = cfg.from !== null && same(cfg.from, p.SPONSOR);
    if (role === null && cfg.from !== null) {
      if (sponsor && stake > 0n) throw new UsageError('this address is both sponsor and underwriter: pass --role underwriter or --role sponsor');
      role = sponsor ? 'sponsor' : 'underwriter';
    }
    if (role === 'sponsor') {
      requireSponsor(cfg, res, p, cfg.from);
      gate(cfg, res.warnings, !p.sponsorClaimed, 'the sponsor payout was already claimed (AlreadyClaimed)');
    } else if (role === 'underwriter' && cfg.from === null) {
      res.warnings.push('no --from: your stake was not checked');
    } else if (role === 'underwriter') {
      gate(cfg, res.warnings, stake > 0n, `${cfg.from} has no underwriting stake (NothingToClaim)`);
      gate(cfg, res.warnings, !(await ctx.one(cfg.pool, CO_POOL_ABI, 'claimed', [cfg.from])), 'already claimed (AlreadyClaimed)');
    }
    if (role !== null) {
      let preview = null;
      if (cancel) preview = [0n, role === 'sponsor' ? p.sponsorFirstLoss + p.premiumAssets : stake];
      else if (TERMINAL.includes(p.state) && (role === 'sponsor' || cfg.from !== null)) {
        preview = await ctx.call(cfg.pool, CO_POOL_ABI, role === 'sponsor' ? 'previewSponsorClaim' : 'previewUnderwriterClaim', role === 'sponsor' ? [] : [cfg.from]);
      }
      if (preview) {
        res.preview = { vaultShares: preview[0], assets: preview[1] };
        res.lines.push(`you would receive ${preview[0]} vault shares and ${preview[1]} asset units`);
      }
    }
  }
  if (role === null) throw new UsageError('--role underwriter|sponsor is required when --from and --rpc do not decide it');
  if (cancel) add(res, 'Cancel the unlaunched pool (permissionless, once)', send(res, cfg.pool, CO_POOL_ABI, 'cancelFunding', [], GAS.CANCEL));
  const name = role === 'sponsor' ? 'claimSponsor' : 'claimUnderwriter';
  const note =
    refund && !ctx
      ? `If the pool is still FUNDING after its deadline, first send: ${send(res, cfg.pool, CO_POOL_ABI, 'cancelFunding', [], GAS.CANCEL)} (it reverts if already canceled)`
      : null;
  add(res, `${refund ? 'Take back your deposit' : 'Claim your payout'} as ${role} (pull payment, once)`, send(res, cfg.pool, CO_POOL_ABI, name, [cfg.to], GAS.CLAIM_POOL), note);
  return res;
}

/* ------------------------------------------------------------------ gate */

/** Validate a policy object (from a file or from flags) into the contract's struct. Unknown keys are refused. */
export function parsePolicy(obj, warnings = []) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new UsageError('the policy must be a JSON object');
  const fields = Object.values(POLICY_KEYS);
  for (const k of Object.keys(obj)) if (!fields.some(([name]) => name === k)) throw new UsageError(`unknown policy field: ${sanitizeLine(k, 60)}`);
  const out = { ...DEFAULT_POLICY };
  for (const [name, type] of fields) {
    if (!Object.prototype.hasOwnProperty.call(obj, name)) continue;
    let v = obj[name];
    const label = `policy ${name}`;
    if (type === 'bool') {
      if (v === 'true') v = true;
      if (v === 'false') v = false;
      if (typeof v !== 'boolean') throw new UsageError(`${label} must be true or false`);
      out[name] = v;
    } else if (type === 'address') {
      out[name] = addressValue(v, label, warnings, { allowZero: true });
    } else if (type === 'bytes32') {
      out[name] = hex32Value(v, label);
    } else {
      if (typeof v === 'number' && Number.isSafeInteger(v)) v = String(v);
      out[name] = uintValue(v, label, { max: (1n << BigInt(type.slice(4))) - 1n });
    }
  }
  return out;
}

async function gateCheck(cfg, env) {
  const res = makeResult('gate check', cfg, null);
  let raw = cfg.policyFlags;
  if (cfg.policyFile !== null) {
    if (Object.keys(raw).length) throw new UsageError('give the policy either with --policy <file> or with flags, not both');
    raw = readJson(env, cfg.policyFile, MAX_POLICY_BYTES, '--policy');
  }
  const policy = parsePolicy(raw, res.warnings);
  res.policy = policy;
  const unpinned = policy.requiredVault === ZERO_ADDRESS;
  const unusable = unpinned && (policy.minPrincipalAssets > 0n || policy.minLiveSlashableAssets > 0n || policy.minSurvivalCapitalSeconds > 0n);
  if (unusable) {
    res.warnings.push('the gate will FAIL this policy for every bond (FAIL_VAULT_UNPINNED): a minimum principal, live value or survival counts units'
      + ' of whatever token the claimant chose, so it needs --required-vault (requiredVault)');
  } else if (unpinned) {
    res.warnings.push('requiredVault is unset: ANY vault passes, including a worthless or hostile one');
  }
  if (policy.expectedVerifierCodehash === ZERO_HASH) res.warnings.push('expectedVerifierCodehash is unset: ANY verifier passes, including one that can never return true');
  if (policy.expectedClaimHash === ZERO_HASH) res.warnings.push('expectedClaimHash is unset: ANY claim passes, including one that nobody can ever falsify; pin it unless you have read the claim of this bond');
  if (policy.requireUnchallenged) res.warnings.push('requireUnchallenged is on: anyone can hold this check failed for one commit deposit per reveal window, with a random hash; do not put it on a path that must stay live');
  for (const [name] of Object.values(POLICY_KEYS)) res.lines.push(`policy ${name} = ${policy[name]}`);
  const ctx = await maybeSession(cfg, env, res, 'the bond against the policy');
  res.warnings.push(UNVERIFIED_GATE);
  const caveat = `a pass describes on-chain state at one block; ${UNCHALLENGED}`;
  if (!ctx) {
    res.limits = [caveat];
    const fn = fnOf(TRUST_GATE_ABI, 'evaluate');
    const tuple = '(' + fn.inputs[2].components.map((c) => policy[c.name]).join(',') + ')';
    add(res, 'Evaluate the policy (read only); then decode the mask with `gate decode --mask <n>`',
      `cast call ${cfg.gate} "${signature(fn)}(bool,uint256)" ${cfg.registry} ${cfg.bondId} ${shellQuote(tuple)} --rpc-url ${PLACEHOLDER_RPC}`);
    return res;
  }
  await ctx.requireCode(cfg.gate, '--gate');
  await ctx.requireCode(cfg.registry, '--registry');
  const [ok, mask] = await ctx.call(cfg.gate, TRUST_GATE_ABI, 'evaluate', [cfg.registry, cfg.bondId, policy]);
  if (ok !== (mask === 0n)) throw new CliError('the gate returned an inconsistent answer (ok does not match failMask): is this a PopperTrustGate?', 'BAD_RETURN');
  if (unusable && !decodeFailMask(mask).some((f) => f.name === 'FAIL_VAULT_UNPINNED')) {
    throw new CliError('the gate did not set FAIL_VAULT_UNPINNED for a policy with a minimum and no requiredVault: this is not the current PopperTrustGate', 'BAD_RETURN');
  }
  res.pass = ok;
  res.failMask = mask;
  res.failures = decodeFailMask(mask);
  res.lines.push(ok ? `PASS: bond #${cfg.bondId} meets every threshold of this policy at block ${ctx.block}` : `FAIL: bond #${cfg.bondId} does not meet the policy (failMask ${mask})`);
  for (const f of res.failures) res.lines.push(`  ${f.name}: ${f.text}`);
  limit(res, caveat);
  res.exitCode = ok ? 0 : 1;
  return res;
}

async function gateDecode(cfg) {
  const res = makeResult('gate decode', cfg, null);
  res.failMask = cfg.mask;
  res.failures = decodeFailMask(cfg.mask);
  if (cfg.mask === 0n) res.lines.push('mask 0: every check passed');
  for (const f of res.failures) res.lines.push(`${f.name}: ${f.text}`);
  return res;
}

/* ------------------------------------------------------------------ dispatch */

function claimParamsValue(text) {
  if (!isHex(text)) throw new UsageError('--claim-params must be 0x followed by an even number of hex digits');
  if (text.length > 2 + 2 * MAX_CLAIM_PARAMS) throw new UsageError(`--claim-params is over ${MAX_CLAIM_PARAMS} bytes: the registry would revert (ClaimParamsTooLarge)`);
  return text.toLowerCase();
}

/** Per command: pick and validate its flags, then run. */
const HANDLERS = {
  'hunt status': [
    (r) => {
      if (r.raw('nonce') !== null && r.raw('from') === null) throw new UsageError('--nonce needs --from <committer>: a commit is looked up by both');
      return { from: r.address('from'), nonce: r.hex32('nonce') };
    },
    huntStatus,
  ],
  'hunt pledge': [(r) => ({ amount: r.uint('amount', { positive: true, max: MAX_AMOUNT }), token: r.address('token'), from: r.address('from') }), huntPledge],
  'hunt commit': [
    (r) => {
      const proofFormat = r.raw('proof-format') ?? 'raw';
      if (proofFormat !== 'raw' && proofFormat !== 'hex') throw new UsageError('--proof-format must be raw or hex');
      let bondId = null;
      if (r.raw('bond') !== null) {
        bondId = parseBondId(r.raw('bond'));
        if (bondId === null) throw new UsageError('--bond must be a positive integer bond id');
      }
      return {
        from: r.address('from'),
        proofFile: r.raw('proof-file'),
        proofFormat,
        nonce: r.hex32('nonce'),
        out: backupPath(r, 'out'),
        registry: r.address('registry'),
        bondId,
        depositWei: r.uint('deposit-wei', { positive: true, max: MAX_UINT96 }),
      };
    },
    huntCommit,
  ],
  'hunt reveal': [(r) => ({ backup: backupPath(r, 'backup') }), huntReveal],
  'hunt resolve': [(r) => ({ backup: backupPath(r, 'backup'), from: r.address('from'), nonce: r.hex32('nonce') }), huntResolve],
  'hunt claim-bounty': [(r) => ({ to: r.address('to'), from: r.address('from') }), huntClaimBounty],
  'hunt claim-shares': [(r) => ({ to: r.address('to'), from: r.address('from'), amount: r.amountOrAll('amount') }), huntClaimShares],
  'hunt withdraw-eth': [(r) => ({ to: r.address('to'), from: r.address('from'), nonce: r.hex32('nonce'), amount: r.amountOrAll('amount') }), huntWithdrawEth],
  'hunt refund': [(r) => ({ to: r.address('to'), from: r.address('from') }), huntRefund],
  'underwrite status': [(r) => ({ from: r.address('from') }), underwriteStatus],
  'underwrite fund': [(r) => ({ firstLoss: r.uint('first-loss', { max: MAX_AMOUNT }), premium: r.uint('premium', { max: MAX_AMOUNT }), asset: r.address('asset'), from: r.address('from') }), underwriteFund],
  'underwrite deposit': [
    (r) => ({ amount: r.uint('amount', { positive: true, max: MAX_AMOUNT }), asset: r.address('asset'), claimParams: r.raw('claim-params') === null ? null : claimParamsValue(r.raw('claim-params')), from: r.address('from') }),
    underwriteDeposit,
  ],
  'underwrite withdraw': [(r) => ({ amount: r.amountOrAll('amount'), to: r.address('to'), from: r.address('from') }), underwriteWithdraw],
  'underwrite launch': [
    (r) => {
      const claimParams = claimParamsValue(r.raw('claim-params'));
      const uri = r.raw('uri') ?? '';
      if (utf8ToBytes(uri).length > 512 || uri.startsWith('-') || CONTROL_CHARS.test(uri)) throw new UsageError('--uri must be at most 512 bytes, without control characters or a leading "-"');
      return { claimParams, uri, verifier: r.address('verifier'), specHash: r.hex32('spec-hash'), minShares: r.uint('min-shares') ?? 0n, minUnderwritten: r.uint('min-underwritten'), from: r.address('from') };
    },
    underwriteLaunch,
  ],
  'underwrite unbond': [(r) => ({ from: r.address('from') }), underwriteUnbond],
  'underwrite finalize': [() => ({}), underwriteFinalize],
  'underwrite claim': [(r) => claimFlags(r), (c, e) => underwriteClaimOrRefund(c, e, false)],
  'underwrite refund': [(r) => claimFlags(r), (c, e) => underwriteClaimOrRefund(c, e, true)],
  'gate check': [
    (r) => {
      const bondId = parseBondId(r.raw('bond'));
      if (bondId === null) throw new UsageError('--bond must be a positive integer bond id');
      const policyFlags = {};
      for (const [flag, [name]] of Object.entries(POLICY_KEYS)) if (r.raw(flag) !== null) policyFlags[name] = r.raw(flag);
      return { gate: r.address('gate'), registry: r.address('registry'), bondId, policyFile: r.raw('policy'), policyFlags };
    },
    gateCheck,
  ],
  'gate decode': [(r) => ({ mask: r.uint('mask') }), gateDecode],
};

/** A backup is a real file: the printed reveal reads it again with jq, so stdin is not allowed. */
function backupPath(r, n) {
  if (r.raw(n) === '-') throw new UsageError(`--${n} must be a file path, not stdin`);
  // The path is echoed inside '#' comment lines of output that gets pasted into a shell.
  if (r.raw(n) !== null && CONTROL_CHARS.test(r.raw(n))) throw new UsageError(`--${n} must not contain control characters`);
  return r.raw(n);
}

function claimFlags(r) {
  const role = r.raw('role');
  if (role !== null && role !== 'underwriter' && role !== 'sponsor') throw new UsageError('--role must be underwriter or sponsor');
  return { to: r.address('to'), from: r.address('from'), role };
}

function readNet(r) {
  const url = (n) => {
    if (r.raw(n) === null) return null;
    try {
      return validateRpcUrl(r.raw(n)).toString();
    } catch (e) {
      throw new UsageError(`--${n}: ${sanitizeLine(e.message, 160)}`);
    }
  };
  const net = { rpc: url('rpc'), rpc2: url('rpc2'), chain: null };
  if (net.rpc2 !== null && net.rpc === null) throw new UsageError('--rpc2 needs --rpc');
  if (net.rpc2 !== null && hostKey(net.rpc2) === hostKey(net.rpc)) throw new UsageError('--rpc2 shares a host with --rpc: two URLs on one host are one source');
  if (r.raw('chain') !== null) {
    net.chain = parseChainId(r.raw('chain'));
    if (net.chain === null) throw new UsageError('--chain must be a positive chain id (decimal or 0x hex)');
  }
  return net;
}

const jsonReplacer = (_k, v) => (typeof v === 'bigint' ? v.toString() : v);

function emitHuman(env, res) {
  const cmt = (s) => env.out(`# ${s}`);
  cmt(`popper-pools ${res.command}${res.chainId !== null && res.chainId !== undefined ? `  chain ${res.chainId}` : ''}`);
  if (res.check) cmt(`read-only RPC check: block ${res.check.block}; ${res.check.text}`);
  for (const w of res.warnings) cmt(`WARNING: ${sanitizeLine(w, MAX_MESSAGE)}`);
  const plain = res.command.endsWith('status') || res.command.startsWith('gate');
  for (const l of res.lines) env.out(plain && !res.commands.length ? l : `# ${l}`);
  for (const c of res.commands) {
    env.out('');
    cmt(c.title);
    if (c.note) cmt(c.note);
    env.out(c.command);
  }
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
    if (parsed.group === null) throw new UsageError('a command is required: hunt, underwrite or gate');
    if (parsed.action === null || !GROUPS[parsed.group].includes(parsed.action)) {
      throw new UsageError(`${parsed.group} needs an action: ${GROUPS[parsed.group].join(', ')}`);
    }
    const key = `${parsed.group} ${parsed.action}`;
    const reader = makeReader(parsed.flags, key);
    const [normalize, run] = HANDLERS[key];
    if (parsed.offline && key !== 'hunt reveal') throw new UsageError(`--offline is not valid for "${key}"`);
    const pool = parsed.group === 'gate' ? {} : { pool: reader.address('pool') };
    const cfg = { ...readNet(reader), ...pool, ...normalize(reader), force: parsed.force, offline: parsed.offline, warnings: reader.warnings };
    const res = await run(cfg, env);
    const { exitCode = 0, lines, ...rest } = res;
    if (json) env.out(JSON.stringify({ ok: exitCode === 0, ...rest }, jsonReplacer));
    else emitHuman(env, res);
    return exitCode;
  } catch (e) {
    const usage = e instanceof UsageError;
    const code = usage ? 'USAGE' : e instanceof CliError ? e.code : e instanceof RpcError ? 'RPC_ERROR' : 'ERROR';
    const message = sanitizeLine(usage || e instanceof CliError ? e.message : describeFailure(e), MAX_MESSAGE);
    if (json) env.out(JSON.stringify({ ok: false, error: { code, message } }));
    env.err(`error: ${message}` + (usage ? '\nrun with --help for usage' : ''));
    return usage ? 2 : 1;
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
