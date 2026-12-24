#!/usr/bin/env node
// deploy-plan.mjs - plan-only deployment helper for script/Deploy.s.sol. Never sends a transaction.
//
// Reads a JSON config, validates it, and prints the environment, the forge dry-run command, the broadcast command
// (only for testnet chains on the allowlist), and the follow-up verification steps. It performs no network access,
// reads no private keys and signs nothing. The operator runs the printed commands by hand.
//
// Usage:
//   node tools/deploy-plan.mjs --config deploy/base-sepolia.example.json [--json]
//   node tools/deploy-plan.mjs --help
//
// Exit codes: 0 = config valid (plan printed), 1 = config invalid, 2 = CLI usage error.
// Licence: MIT.

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseAddress, ZERO_ADDRESS } from '../client/js/address.js';

export const MAX_UINT96 = (1n << 96n) - 1n;
/** Q1 (design §12, audit-prep §7): Base commit-deposit bounds, 0.005 ether and 1 ether. */
export const BASE_MIN_COMMIT_DEPOSIT = 5000000000000000n;
export const BASE_MAX_COMMIT_DEPOSIT = 1000000000000000000n;
/** Chains whose bounds must equal the Q1 Base values. */
export const BASE_CHAIN_IDS = Object.freeze([8453n, 84532n]);
/** Only these chains may receive a printed --broadcast command. Pre-mainnet gates block everything else. */
export const BROADCAST_TESTNET_CHAIN_IDS = Object.freeze([84532n]);
export const BLOCKED_MESSAGE = 'BLOCKED: pre-mainnet gates (docs/audit-prep.md section 7)';

const KNOWN_KEYS = Object.freeze([
  'name', 'chainId', 'feeSink', 'minCommitDeposit', 'maxCommitDeposit', 'allowContractSink', 'deploySalt', 'rpcEnvVar',
]);
const SAFE_NAME = /^[A-Za-z0-9 ._()-]{1,64}$/;
const ENV_NAME = /^[A-Z_][A-Z0-9_]{0,63}$/;
const BYTES32 = /^0x[0-9a-fA-F]{64}$/;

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
    if (!KNOWN_KEYS.includes(k)) errors.push(`unknown key "${k}"`);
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
  const unsetEnv = salt === null ? ['DEPLOY_SALT'] : [];
  const neutralEnv = config.allowContractSink ? {} : { ALLOW_CONTRACT_SINK: '0' };

  const rpc = `"$${config.rpcEnvVar}"`;
  const base = `forge script script/Deploy.s.sol:Deploy --rpc-url ${rpc} --account "$DEPLOYER_ACCOUNT" -vvv`;
  const dryRun = base;

  const broadcastAllowed = BROADCAST_TESTNET_CHAIN_IDS.includes(chainId);
  if (!broadcastAllowed) warnings.push(BLOCKED_MESSAGE);
  const broadcast = broadcastAllowed
    ? { allowed: true, command: `${base} --broadcast`, reason: 'testnet chain on allowlist; explicit operator approval still required' }
    : { allowed: false, command: null, reason: BLOCKED_MESSAGE };

  const verifiers = 'CanaryPreimageFalsifier=$CANARY_VERIFIER,KeyCompromiseFalsifier=$KEY_VERIFIER,' +
    'SignedReleaseFalsifier=$RELEASE_VERIFIER,OnChainInvariantFalsifier=$INVARIANT_VERIFIER';
  const verify = [
    'node tools/verify-deployment.mjs',
    `--rpc ${rpc}`, '--rpc2 "$RPC_URL_2"', '--registry "$REGISTRY"', `--chain ${chainId}`,
    `--fee-sink ${feeSink}`, `--min-deposit ${minDep}`, `--max-deposit ${maxDep}`,
    `--verifiers "${verifiers}"`, '--strict --json',
  ].join(' ');
  const pin = [
    'node client/tools/pin-registry.mjs',
    `--rpc ${rpc}`, '--rpc2 "$RPC_URL_2"', '--registry "$REGISTRY"', `--chain ${chainId}`,
    `--name "${config.name}"`,
  ].join(' ');

  const plan = {
    name: config.name,
    chainId: chainId.toString(),
    deployMode: salt !== null ? 'CREATE2' : 'CREATE',
    env,
    unsetEnv,
    neutralEnv,
    requiredManual: ['DEPLOYER_ACCOUNT (keystore name, or use --ledger)', `${config.rpcEnvVar} (RPC URL, not committed)`],
    dryRun: { command: dryRun, note: 'simulation only: no --broadcast' },
    broadcast,
    followUp: { verify, pin, registryEnv: 'REGISTRY, CANARY_VERIFIER, KEY_VERIFIER, RELEASE_VERIFIER, INVARIANT_VERIFIER, RPC_URL_2' },
  };
  return { ok: true, errors, warnings, plan };
}

/** Render a plan as plain text lines. */
export function formatPlan(plan) {
  const out = [];
  out.push(`Deployment plan: ${plan.name} (chainId ${plan.chainId}, ${plan.deployMode})`);
  out.push('');
  out.push('Required environment (export before running; values below are validated):');
  for (const [k, v] of Object.entries({ ...plan.env, ...plan.neutralEnv })) out.push(`  export ${k}=${v}`);
  for (const k of plan.unsetEnv) out.push(`  unset ${k}`);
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

/** Parse argv (without node and script). Throws on unknown or incomplete flags. */
export function parseArgs(argv) {
  const opts = { config: null, json: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') opts.help = true;
    else if (a === '--json') opts.json = true;
    else if (a === '--config') {
      const v = argv[++i];
      if (v === undefined || v.startsWith('--')) throw new Error('--config requires a file path');
      opts.config = v;
    } else throw new Error(`unknown argument: ${a}`);
  }
  return opts;
}

export function main(argv, io = { out: (s) => process.stdout.write(s), err: (s) => process.stderr.write(s) }) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (e) {
    io.err(`${e.message}\n${USAGE}`);
    return 2;
  }
  if (opts.help) {
    io.out(USAGE);
    return 0;
  }
  if (!opts.config) {
    io.err(`--config is required\n${USAGE}`);
    return 2;
  }
  let config;
  try {
    config = JSON.parse(readFileSync(resolve(opts.config), 'utf8'));
  } catch (e) {
    const msg = e.code === 'ENOENT' || e.code === 'EISDIR' ? `cannot read config: ${opts.config}` : `config is not valid JSON: ${e.message}`;
    if (opts.json) io.out(JSON.stringify({ ok: false, errors: [msg], warnings: [], plan: null }, null, 2) + '\n');
    else io.err(`${msg}\n`);
    return e.code === 'ENOENT' || e.code === 'EISDIR' ? 2 : 1;
  }
  const res = buildPlan(config);
  if (opts.json) {
    io.out(JSON.stringify(res, (_k, v) => (typeof v === 'bigint' ? v.toString() : v), 2) + '\n');
  } else if (!res.ok) {
    io.err(`config invalid:\n${res.errors.map((e) => `  - ${e}`).join('\n')}\n`);
    if (res.warnings.length) io.err(`warnings:\n${res.warnings.map((w) => `  - ${w}`).join('\n')}\n`);
  } else {
    io.out(formatPlan(res.plan));
    if (res.warnings.length) io.out(`Warnings:\n${res.warnings.map((w) => `  - ${w}`).join('\n')}\n`);
  }
  return res.ok ? 0 : 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
