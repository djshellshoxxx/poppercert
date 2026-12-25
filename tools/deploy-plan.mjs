#!/usr/bin/env node
// deploy-plan.mjs - plan-only deployment helper for script/Deploy.s.sol. Never sends a transaction.
//
// Reads a JSON config, validates it, and prints the environment, the forge dry-run command, the broadcast command
// (only for testnet chains on the allowlist), and the follow-up verification steps. It performs no network access,
// reads no private keys and signs nothing. The operator runs the printed commands by hand.
//
// What the printed forge commands build must be the checkout's default profile, because the registry is immutable. The
// profile is set on each command and the FOUNDRY_* and DAPP_* build overrides are listed to be unset. A .env file in the
// project root and ~/.foundry/foundry.toml are read by forge itself and are not cleared by that. This tool reads neither.
//
// Usage:
//   node tools/deploy-plan.mjs --config deploy/base-sepolia.example.json [--json]
//   node tools/deploy-plan.mjs --help
//
// Exit codes: 0 = config valid (plan printed), 1 = config invalid, 2 = CLI usage error.
// Licence: MIT.

import { readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseAddress, ZERO_ADDRESS } from '../client/js/address.js';
import { isMain } from './lib/is-main.mjs';
import { BUILD_NOTE, BUILD_OVERRIDE_ENV } from './lib/build-env.mjs';

export { BUILD_OVERRIDE_ENV };

export const MAX_UINT96 = (1n << 96n) - 1n;
/** Q1 (design §12, audit-prep §7): Base commit-deposit bounds, 0.005 ether and 1 ether. */
export const BASE_MIN_COMMIT_DEPOSIT = 5000000000000000n;
export const BASE_MAX_COMMIT_DEPOSIT = 1000000000000000000n;
/** Chains whose bounds must equal the Q1 Base values. */
export const BASE_CHAIN_IDS = Object.freeze([8453n, 84532n]);
/** Only these chains may receive a printed --broadcast command. Pre-mainnet gates block everything else. */
export const BROADCAST_TESTNET_CHAIN_IDS = Object.freeze([84532n]);
export const BLOCKED_MESSAGE = 'BLOCKED: pre-mainnet gates (docs/audit-prep.md section 7)';
/** Nobody is known to hold the keys of these, so fees sent there stay there. */
const BURN_ADDRESS = 0xdeadn;
const isPrecompile = (n) => (n >= 1n && n <= 10n) || n === 0x100n;
/** Where the printed verify command writes its JSON and the printed pin command reads it back. */
const REPORT_FILE = 'deployment-report.json';
const PIN_FILE = 'pin-check.json';
const PIN_NOTE = `The pin command reads ${REPORT_FILE}: with --report the pin tool refuses to print an entry without a clean report for this deployment. `
  + `It writes ${PIN_FILE}: the "entry" member is the registries entry for client/tiers.json, and the whole file is what tools/deploy-evidence.mjs counts for the role pin-check.`;

const KNOWN_KEYS = Object.freeze([
  'name', 'chainId', 'feeSink', 'minCommitDeposit', 'maxCommitDeposit', 'allowContractSink', 'deploySalt', 'rpcEnvVar',
]);
const SAFE_NAME = /^[A-Za-z0-9 ._()-]{1,64}$/;
const ENV_NAME = /^[A-Z_][A-Z0-9_]{0,63}$/;
const BYTES32 = /^0x[0-9a-fA-F]{64}$/;
/**
 * Names rpcEnvVar may not take: the unset and export lines would clear or overwrite the RPC URL the commands are about to
 * use (every name the script reads, and the build overrides), the verify and pin commands expand the next group, so the URL
 * would be passed as an address or a hash, and the forge commands or the shell use the others.
 * docs/schemas/deploy-config.schema.json repeats the list and client/test/schema-inputs.test.js holds the two together.
 */
const RESERVED_ENV = new Set([
  'DEPLOYER_ACCOUNT', 'FOUNDRY_PROFILE', 'PATH', 'HOME',
  'FEE_SINK', 'MIN_COMMIT_DEPOSIT', 'MAX_COMMIT_DEPOSIT', 'EXPECTED_CHAIN_ID', 'ALLOW_CONTRACT_SINK', 'DEPLOY_SALT',
  'REGISTRY', 'RPC_URL_2', 'DEPLOY_TX', 'FEE_SINK_KIND', 'CANARY_VERIFIER', 'KEY_VERIFIER', 'RELEASE_VERIFIER', 'INVARIANT_VERIFIER',
  ...BUILD_OVERRIDE_ENV,
]);
/** A real config is a few hundred bytes. */
const MAX_CONFIG_BYTES = 64 * 1024;

/**
 * True when valid JSON text names a key twice (JSON.parse silently keeps the last one). A config is flat, so one set of
 * keys is enough: a nested object is refused by buildPlan anyway.
 */
function hasRepeatedKey(text) {
  const seen = new Set();
  // every string in turn, so a quote or colon inside one is never taken for a key
  for (const [, str, colon] of text.matchAll(/("[^"\\]*(?:\\.[^"\\]*)*")(\s*:)?/g)) {
    if (colon === undefined) continue;
    const key = JSON.parse(str);
    if (seen.has(key)) return true;
    seen.add(key);
  }
  return false;
}

/** Parse a deposit given as a decimal string (preferred, exact) or a safe-integer JSON number. */
function parseDeposit(v) {
  if (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0) return BigInt(v);
  if (typeof v === 'string' && /^(0|[1-9][0-9]*)$/.test(v)) return BigInt(v);
  return null;
}

/**
 * Validate a parsed config object.
 * @returns {{ok: boolean, errors: string[], warnings: string[], plan: object|null}}
 */
export function buildPlan(config) {
  const errors = [];
  const warnings = [];
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    return { ok: false, errors: ['config must be a JSON object'], warnings, plan: null };
  }
  for (const k of Object.keys(config)) {
    // only a short identifier is echoed: anything else in the file may be a secret pasted into the wrong place
    if (!KNOWN_KEYS.includes(k)) errors.push(/^[A-Za-z_][A-Za-z0-9_]{0,39}$/.test(k) ? `unknown key "${k}"` : 'unknown key (name not shown)');
  }

  // name
  if (typeof config.name !== 'string' || !SAFE_NAME.test(config.name)) {
    errors.push('name: 1-64 characters from A-Z a-z 0-9 space . _ ( ) -');
  }

  // chainId
  let chainId = null;
  if (typeof config.chainId === 'number' && Number.isSafeInteger(config.chainId) && config.chainId > 0) {
    chainId = BigInt(config.chainId);
  } else {
    errors.push('chainId: must be a positive integer');
  }

  // feeSink: EIP-55 via client/js/address.js, nonzero
  let feeSink = null;
  const sink = typeof config.feeSink === 'string' ? parseAddress(config.feeSink) : { ok: false, error: 'must be a string' };
  if (!sink.ok) {
    errors.push(`feeSink: ${sink.error}`);
  } else if (sink.address === ZERO_ADDRESS) {
    errors.push('feeSink: zero address is refused');
  } else {
    feeSink = sink.checksum;
    if (sink.unchecksummed) warnings.push('feeSink: all-lowercase address carries no EIP-55 checksum; verify it against the source');
    // warned, not refused: the constructor accepts them and the sink is the owner's choice
    const n = BigInt(sink.address);
    if (n === BURN_ADDRESS) {
      warnings.push('feeSink: WARNING: this is the usual burn address. Every fee sent there is lost for good and the registry cannot change its sink.');
    } else if (isPrecompile(n)) {
      warnings.push('feeSink: WARNING: this is a precompile address, not an account. Fees sent to it can likely never be spent and the registry cannot change its sink.');
    }
  }

  // deposit bounds
  const minDep = parseDeposit(config.minCommitDeposit);
  const maxDep = parseDeposit(config.maxCommitDeposit);
  if (minDep === null) errors.push('minCommitDeposit: decimal wei string or safe integer');
  if (maxDep === null) errors.push('maxCommitDeposit: decimal wei string or safe integer');
  if (minDep !== null && maxDep !== null) {
    if (minDep === 0n) errors.push('minCommitDeposit: must be > 0');
    if (maxDep < minDep) errors.push('maxCommitDeposit: must be >= minCommitDeposit');
    if (maxDep > MAX_UINT96) errors.push('maxCommitDeposit: must be <= uint96 max');
    if (chainId !== null && BASE_CHAIN_IDS.includes(chainId)) {
      if (minDep !== BASE_MIN_COMMIT_DEPOSIT || maxDep !== BASE_MAX_COMMIT_DEPOSIT) {
        errors.push('Base bounds: min must be 5000000000000000 and max 1000000000000000000 (design §12 Q1)');
      }
    }
  }

  // allowContractSink
  if (typeof config.allowContractSink !== 'boolean') errors.push('allowContractSink: must be true or false');

  // deploySalt (optional)
  let salt = null;
  if (config.deploySalt !== undefined) {
    if (typeof config.deploySalt === 'string' && BYTES32.test(config.deploySalt)) salt = config.deploySalt;
    else errors.push('deploySalt: must be a 0x-prefixed 32-byte hex string when present');
  }

  // rpcEnvVar
  if (typeof config.rpcEnvVar !== 'string' || !ENV_NAME.test(config.rpcEnvVar)) {
    errors.push('rpcEnvVar: must be an environment variable name (A-Z 0-9 _)');
  } else if (RESERVED_ENV.has(config.rpcEnvVar)) {
    errors.push('rpcEnvVar: the script, the printed commands, forge or the shell already use this name, so the RPC URL would be cleared, overwritten or mixed up with another value: pick another');
  }

  if (errors.length) return { ok: false, errors, warnings, plan: null };

  const env = {
    FEE_SINK: feeSink,
    MIN_COMMIT_DEPOSIT: minDep.toString(),
    MAX_COMMIT_DEPOSIT: maxDep.toString(),
    EXPECTED_CHAIN_ID: chainId.toString(),
  };
  if (config.allowContractSink) env.ALLOW_CONTRACT_SINK = '1';
  if (salt !== null) env.DEPLOY_SALT = salt.toLowerCase();

  // A value left in the operator's shell must not override the config. Any DEPLOY_SALT, even an empty one, selects CREATE2.
  const unsetEnv = [...(salt === null ? ['DEPLOY_SALT'] : []), ...BUILD_OVERRIDE_ENV];
  const neutralEnv = config.allowContractSink ? {} : { ALLOW_CONTRACT_SINK: '0' };

  const rpc = `"$${config.rpcEnvVar}"`;
  // the profile is set on the command itself, so a FOUNDRY_PROFILE left in the shell cannot change the build
  const base = `FOUNDRY_PROFILE=default forge script script/Deploy.s.sol:Deploy --rpc-url ${rpc} --account "$DEPLOYER_ACCOUNT" -vvv`;
  const dryRun = base;

  const broadcastAllowed = BROADCAST_TESTNET_CHAIN_IDS.includes(chainId);
  if (!broadcastAllowed) warnings.push(BLOCKED_MESSAGE);
  const broadcast = broadcastAllowed
    // --slow: forge then waits for each transaction before it sends the next. Without it forge 1.5.1 sends them side by
    // side and can file a transaction hash under the wrong contract in its run record, which the DEPLOY_TX check reads.
    ? { allowed: true, command: `${base} --broadcast --slow`, reason: 'testnet chain on allowlist; explicit operator approval still required' }
    : { allowed: false, command: null, reason: BLOCKED_MESSAGE };

  const verifiers = 'CanaryPreimageFalsifier=$CANARY_VERIFIER,KeyCompromiseFalsifier=$KEY_VERIFIER,' +
    'SignedReleaseFalsifier=$RELEASE_VERIFIER,OnChainInvariantFalsifier=$INVARIANT_VERIFIER';
  const verify = [
    'node tools/verify-deployment.mjs',
    `--rpc ${rpc}`, '--rpc2 "$RPC_URL_2"', '--registry "$REGISTRY"', `--chain ${chainId}`,
    `--fee-sink ${feeSink}`, `--min-deposit ${minDep}`, `--max-deposit ${maxDep}`,
    `--verifiers "${verifiers}"`, '--deploy-tx "$DEPLOY_TX"',
    // a contract sink is allowed by the config, not known from it: the operator says which it is
    `--fee-sink-kind ${config.allowContractSink ? '"$FEE_SINK_KIND"' : 'eoa'}`,
    `--strict --json > ${REPORT_FILE}`,
  ].join(' ');
  const pin = [
    'node client/tools/pin-registry.mjs',
    `--rpc ${rpc}`, '--rpc2 "$RPC_URL_2"', '--registry "$REGISTRY"', `--chain ${chainId}`,
    `--name "${config.name}"`, `--report ${REPORT_FILE}`,
    // deploy-evidence keeps a bare entry without counting it: only the JSON answer says whether a report was checked
    `--json > ${PIN_FILE}`,
  ].join(' ');

  const plan = {
    name: config.name,
    chainId: chainId.toString(),
    deployMode: salt !== null ? 'CREATE2' : 'CREATE',
    env,
    unsetEnv,
    neutralEnv,
    buildNote: BUILD_NOTE,
    requiredManual: ['DEPLOYER_ACCOUNT (keystore name, or use --ledger)', `${config.rpcEnvVar} (RPC URL, not committed)`],
    dryRun: { command: dryRun, note: 'simulation only: no --broadcast' },
    broadcast,
    followUp: {
      verify,
      pin,
      pinNote: PIN_NOTE,
      registryEnv: 'REGISTRY, CANARY_VERIFIER, KEY_VERIFIER, RELEASE_VERIFIER, INVARIANT_VERIFIER, RPC_URL_2, ' +
        'DEPLOY_TX (hash of the transaction whose receipt created the registry)' +
        (config.allowContractSink ? ', FEE_SINK_KIND (eoa or contract)' : ''),
    },
  };
  return { ok: true, errors, warnings, plan };
}

/** Render a plan as plain text lines. */
export function formatPlan(plan) {
  const out = [];
  out.push(`Deployment plan: ${plan.name} (chainId ${plan.chainId}, ${plan.deployMode})`);
  out.push('');
  out.push('Required environment (run the unset line first, then export; values below are validated):');
  out.push(`  unset ${plan.unsetEnv.join(' ')}`);
  for (const [k, v] of Object.entries({ ...plan.env, ...plan.neutralEnv })) out.push(`  export ${k}=${v}`);
  out.push(`  # ${plan.buildNote}`);
  for (const m of plan.requiredManual) out.push(`  # set manually: ${m}`);
  out.push('');
  out.push('Dry run (simulation, no broadcast):');
  out.push(`  ${plan.dryRun.command}`);
  out.push('');
  if (plan.broadcast.allowed) {
    out.push('Broadcast (run only after explicit operator approval of these inputs):');
    out.push(`  ${plan.broadcast.command}`);
  } else {
    out.push(plan.broadcast.reason);
  }
  out.push('');
  out.push('After deployment, verify before pinning (read-only):');
  out.push(`  ${plan.followUp.verify}`);
  out.push(`  # ${plan.followUp.pinNote}`);
  out.push(`  ${plan.followUp.pin}`);
  out.push(`  Registry env: ${plan.followUp.registryEnv}`);
  return out.join('\n') + '\n';
}

const USAGE = `Usage: node tools/deploy-plan.mjs --config <file.json> [--json]
  --config <file>  deployment config (see deploy/README.md)
  --json           print the plan or errors as JSON
  --help           show this help
Exit: 0 config valid, 1 config invalid, 2 usage error.
`;

/** Parse argv (without node and script). Throws on unknown, repeated or incomplete flags; never echoes a token. */
export function parseArgs(argv) {
  const opts = { config: null, json: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') {
      if (opts.help) throw new Error('--help given twice');
      opts.help = true;
    } else if (a === '--json') {
      if (opts.json) throw new Error('--json given twice');
      opts.json = true;
    } else if (a === '--config') {
      if (opts.config !== null) throw new Error('--config given twice');
      const v = argv[++i];
      if (v === undefined || v.startsWith('--')) throw new Error('--config requires a file path');
      opts.config = v;
    } else throw new Error(`unknown argument at position ${i + 1}`);
  }
  return opts;
}

export function main(argv, io = { out: (s) => process.stdout.write(s), err: (s) => process.stderr.write(s) }) {
  /** Under --json every failure is exactly one line on stdout; `errors` repeats `error` for existing readers. */
  const jsonFail = (error, extra = {}) => io.out(JSON.stringify({ ok: false, error, errors: [error], warnings: [], plan: null, ...extra }) + '\n');
  const usage = (message, json) => {
    if (json) jsonFail(message);
    io.err(`${message}\n${USAGE}`);
    return 2;
  };
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (e) {
    return usage(e.message, argv.includes('--json'));
  }
  if (opts.help) {
    io.out(USAGE);
    return 0;
  }
  if (!opts.config) return usage('--config is required', opts.json);
  const fail = (msg, code) => {
    if (opts.json) jsonFail(msg);
    else io.err(`${msg}\n`);
    return code;
  };
  let config;
  try {
    const path = resolve(opts.config);
    // a device or pipe has no size to check and may never end
    const stat = statSync(path);
    if (!stat.isFile()) return fail('cannot read config', 2);
    if (stat.size > MAX_CONFIG_BYTES) return fail('config is too large', 1);
    const text = readFileSync(path, 'utf8');
    config = JSON.parse(text);
    if (hasRepeatedKey(text)) return fail('config has a repeated key', 1);
  } catch (e) {
    // neither the path nor the parser's message is shown: both can carry a secret
    const msg = e instanceof SyntaxError ? 'config is not valid JSON' : 'cannot read config';
    return fail(msg, e.code === 'ENOENT' || e.code === 'EISDIR' ? 2 : 1);
  }
  const res = buildPlan(config);
  if (opts.json) {
    if (res.ok) io.out(JSON.stringify(res, null, 2) + '\n');
    else jsonFail('config invalid', { errors: res.errors, warnings: res.warnings });
  } else if (!res.ok) {
    io.err(`config invalid:\n${res.errors.map((e) => `  - ${e}`).join('\n')}\n`);
    if (res.warnings.length) io.err(`warnings:\n${res.warnings.map((w) => `  - ${w}`).join('\n')}\n`);
  } else {
    // above the plan: a warning about an immutable value must be read before any command is copied
    if (res.warnings.length) io.out(`Warnings:\n${res.warnings.map((w) => `  - ${w}`).join('\n')}\n\n`);
    io.out(formatPlan(res.plan));
  }
  return res.ok ? 0 : 1;
}

if (isMain(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
