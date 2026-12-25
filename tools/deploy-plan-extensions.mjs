#!/usr/bin/env node
// deploy-plan-extensions.mjs - plan-only helper for script/DeployExtensions.s.sol (run and runHuntPool) and
// script/DeployTestVault.s.sol. It prints text. It never runs forge, reads a key, touches the network, signs or sends.
//
// Reads a JSON config, validates it (mirroring what the scripts and the HuntPool constructor require, as far as that can
// be done offline) and prints, per target, the environment the script reads, a simulation command, a broadcast command and,
// for each instance verify-extension has a kind for, the tools/verify-extension.mjs command that checks it afterwards. What
// the plan cannot know (addresses, transaction hashes) is left as a named shell variable with a line on where it comes from.
// tools/deploy-plan-extensions.e2e.test.mjs runs the printed commands against a local anvil chain.
// Only Base Sepolia (84532) and local anvil (31337) get a plan. Every other chain is refused.
// CoUnderwritingPool is left out on purpose, as in the deploy script.
// Each plan starts with an unset line for the names the script reads and the build settings forge takes from the
// environment (tools/lib/build-env.mjs), and each command sets its profile. A .env file in the project root and
// ~/.foundry/foundry.toml are read by forge itself and are not cleared by that. This tool reads neither.
// A bond that has not been falsified is not proof that its claim is true. The extensions are unaudited.
//
// Usage:
//   node tools/deploy-plan-extensions.mjs --config <file.json> [--target extensions|hunt-pool|test-vault] [--json]
//
// Exit codes: 0 = config valid (plan printed), 1 = config invalid, 2 = CLI usage error or unreadable file.
// In no audit wave: needs an owner decision before real use.
// Licence: MIT.

import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseAddress, ZERO_ADDRESS } from '../client/js/address.js';
import { parseBondId } from '../client/js/format.js';
import { isMain } from './lib/is-main.mjs';
import { BUILD_NOTE, BUILD_OVERRIDE_ENV } from './lib/build-env.mjs';

export const MAX_UINT40 = (1n << 40n) - 1n;
/** PopperRegistry constants. HuntPool reads them from the registry and needs deadline + both to fit uint40. */
export const COMMIT_MATURITY_S = 600n;
export const REVEAL_WINDOW_S = 86_400n;
const ALLOWED_CHAIN_IDS = Object.freeze([31337, 84532]);
const MAX_CONFIG_BYTES = 64 * 1024;
export const NOTICE = 'Nothing here is deployed by this tool. Signing and broadcasting need separate explicit authorisation. The extensions are unaudited.';
const NEEDS_OWNER = 'In no audit wave: needs an owner decision before real use.';

const SECTION = Object.freeze({ extensions: 'extensions', 'hunt-pool': 'huntPool', 'test-vault': 'testVault' });
export const TARGETS = Object.freeze(Object.keys(SECTION));
const SECTION_KEYS = Object.freeze({
  extensions: ['deployTrustGate', 'deploySalt'],
  huntPool: ['registry', 'bondId', 'bountyToken', 'deadline', 'deploySalt'],
  testVault: ['deploySalt'],
});
const TOP_KEYS = Object.freeze(['_comments', 'chainId', 'rpcEnvVar', ...Object.values(SECTION)]);

/** One entry per instance a target creates that verify-extension has a kind for. `variable` holds its address. */
const INSTANCES = Object.freeze({
  extensions: [
    { kind: 'solvency-falsifier', contract: 'RegistrySolvencyFalsifier', variable: 'SOLVENCY_FALSIFIER' },
    { kind: 'trust-gate', contract: 'PopperTrustGate', variable: 'TRUST_GATE' },
  ],
  'hunt-pool': [{ kind: 'hunt-pool', contract: 'HuntPool', variable: 'HUNT_POOL' }],
  'test-vault': [],
});
/** The shell variables the printed verify-extension commands expand, apart from the RPC URL. */
const VERIFY_ENV = Object.freeze([
  'REGISTRY', 'RPC_URL_2', 'BOND_VAULT', ...Object.values(INSTANCES).flat().flatMap((i) => [i.variable, `${i.variable}_DEPLOY_TX`]),
]);
const VERIFY_BUILD = 'FOUNDRY_PROFILE=extensions forge build';

/** Every environment name each entry point reads (the test compares this with the .s.sol files). */
const SCRIPT_ENV = Object.freeze({
  extensions: ['DEPLOY_TRUST_GATE', 'EXPECTED_CHAIN_ID', 'DEPLOY_SALT'],
  'hunt-pool': ['HUNT_REGISTRY', 'HUNT_BOND_ID', 'HUNT_BOUNTY_TOKEN', 'HUNT_DEADLINE', 'EXPECTED_CHAIN_ID', 'DEPLOY_SALT'],
  'test-vault': ['EXPECTED_CHAIN_ID', 'DEPLOY_SALT'],
});

const ENV_NAME = /^[A-Z_][A-Z0-9_]{0,63}$/;
// the override names are reserved too: the unset line would clear the RPC URL the command is about to use. So are the names
// the verify commands expand: the URL would be passed as an address, a hash or the second endpoint.
const RESERVED_ENV = new Set(['DEPLOYER_ACCOUNT', 'FOUNDRY_PROFILE', 'PATH', 'HOME', ...Object.values(SCRIPT_ENV).flat(), ...VERIFY_ENV, ...BUILD_OVERRIDE_ENV]);
const BYTES32 = /^0x[0-9a-fA-F]{64}$/;

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** JSON.parse that refuses duplicate keys. Messages are fixed text: the parser's own message can quote the file. */
export function parseConfigText(text) {
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error('config is not valid JSON');
  }
  // The text is valid JSON from here on, so a string followed by ':' is a key of the innermost open object.
  const open = [];
  for (const m of text.matchAll(/("(?:[^"\\]|\\.)*")(\s*:)?|[{}]/g)) {
    if (m[0] === '{') open.push(new Set());
    else if (m[0] === '}') open.pop();
    else if (m[2] !== undefined) {
      const key = JSON.parse(m[1]);
      const seen = open[open.length - 1];
      if (seen.has(key)) throw new Error('config has a duplicate JSON key');
      seen.add(key);
    }
  }
  return value;
}

/** Validate one present section. Returns the script env (without EXPECTED_CHAIN_ID), or pushes errors. */
function checkSection(name, s, now, errors, warnings) {
  const before = errors.length;
  if (!isObject(s)) {
    errors.push(`${name}: must be an object`);
    return null;
  }
  if (Object.keys(s).some((k) => !SECTION_KEYS[name].includes(k))) {
    errors.push(`${name}: unknown key (allowed: ${SECTION_KEYS[name].join(', ')})`);
  }
  const env = {};
  if (name === 'extensions') {
    if (typeof s.deployTrustGate !== 'boolean') errors.push('extensions.deployTrustGate: must be true or false');
    env.DEPLOY_TRUST_GATE = s.deployTrustGate === true ? '1' : '0';
  }
  if (name === 'huntPool') {
    const address = (key) => {
      const p = parseAddress(s[key]);
      // Exact match with the checksum form: these become immutable, so no unchecksummed or padded input.
      if (!p.ok || s[key] !== p.checksum) errors.push(`huntPool.${key}: must be an address with its EIP-55 checksum`);
      else if (p.address === ZERO_ADDRESS) errors.push(`huntPool.${key}: zero address is refused`);
      return s[key];
    };
    env.HUNT_REGISTRY = address('registry');
    const id = parseBondId(s.bondId);
    if (id === null) errors.push('huntPool.bondId: must be a positive bond id as a decimal string');
    env.HUNT_BOND_ID = s.bondId;
    env.HUNT_BOUNTY_TOKEN = address('bountyToken');
    if (!Number.isSafeInteger(s.deadline) || s.deadline <= 0) {
      errors.push('huntPool.deadline: must be unix seconds as an integer');
    } else {
      const deadline = BigInt(s.deadline);
      if (deadline > MAX_UINT40) errors.push('huntPool.deadline: exceeds uint40');
      else if (deadline <= now) errors.push('huntPool.deadline: must be in the future');
      else if (deadline + COMMIT_MATURITY_S + REVEAL_WINDOW_S > MAX_UINT40) {
        errors.push('huntPool.deadline: deadline plus commit maturity and reveal window exceeds uint40');
      } else if (deadline <= now + COMMIT_MATURITY_S + REVEAL_WINDOW_S) {
        warnings.push('huntPool.deadline: less than one maturity plus reveal window away; hunters get very little time');
      }
      env.HUNT_DEADLINE = String(s.deadline);
    }
  }
  if (s.deploySalt !== undefined) {
    if (typeof s.deploySalt === 'string' && BYTES32.test(s.deploySalt)) env.DEPLOY_SALT = s.deploySalt.toLowerCase();
    else errors.push(`${name}.deploySalt: must be a 0x-prefixed 32-byte hex string when present`);
  }
  return errors.length === before ? env : null;
}

/** The read-only checks to run once the broadcast is mined. Empty for the test vault: verify-extension has no kind for it. */
function verifyPlan(target, env, chainId, rpcEnvVar) {
  const instances = INSTANCES[target].filter((i) => i.kind !== 'trust-gate' || env.DEPLOY_TRUST_GATE === '1');
  if (instances.length === 0) return { build: null, commands: [], placeholders: [] };
  const hunt = target === 'hunt-pool';
  // forge names the run record after the function it ran
  const record = `broadcast/DeployExtensions.s.sol/${chainId}/${hunt ? 'runHuntPool' : 'run'}-latest.json`;
  const placeholders = [
    { name: 'RPC_URL_2', source: 'a second RPC endpoint for the same chain, on another host and run by someone else; --strict needs it' },
  ];
  if (!hunt) {
    placeholders.push({ name: 'REGISTRY', source: 'the address of the registry you deployed or pinned; this config names none' });
  }
  for (const { contract, variable } of instances) {
    placeholders.push(
      { name: variable, source: `the address forge logs after "${contract}" in the broadcast run; it is contractAddress in ${record}` },
      { name: `${variable}_DEPLOY_TX`, source: `the hash of the transaction that created ${variable}: the entry of ${record} with that contractAddress` },
    );
  }
  if (hunt) {
    placeholders.push({
      name: 'BOND_VAULT',
      source: `the "vault" line of: node tools/popper-cli.mjs status ${env.HUNT_BOND_ID} --registry ${env.HUNT_REGISTRY} --rpc "$${rpcEnvVar}"`,
    });
  }
  // every immutable of HuntPool (--registry stands for REGISTRY). The other two contracts have none.
  const expect = hunt
    ? [`BOND_ID=${env.HUNT_BOND_ID}`, `BOUNTY_TOKEN=${env.HUNT_BOUNTY_TOKEN}`, `DEADLINE=${env.HUNT_DEADLINE}`,
      'BOND_VAULT="$BOND_VAULT"', `COMMIT_MATURITY=${COMMIT_MATURITY_S}`, `REVEAL_WINDOW=${REVEAL_WINDOW_S}`]
    : [];
  const commands = instances.map(({ kind, contract, variable }) => ({
    kind,
    contract,
    command: [
      'node tools/verify-extension.mjs', `--kind ${kind}`, `--address "$${variable}"`,
      `--registry ${hunt ? env.HUNT_REGISTRY : '"$REGISTRY"'}`, `--rpc "$${rpcEnvVar}"`, '--rpc2 "$RPC_URL_2"', `--chain ${chainId}`,
      `--deploy-tx "$${variable}_DEPLOY_TX"`, ...expect.map((e) => `--expect ${e}`), '--strict',
    ].join(' '),
  }));
  return { build: VERIFY_BUILD, commands, placeholders };
}

function targetPlan(target, sectionEnv, chainId, rpcEnvVar) {
  const env = { ...sectionEnv, EXPECTED_CHAIN_ID: String(chainId) };
  const vault = target === 'test-vault';
  const hunt = target === 'hunt-pool';
  const script = vault ? 'script/DeployTestVault.s.sol:DeployTestVault' : 'script/DeployExtensions.s.sol:DeployExtensions';
  // The profile is set on the command itself, so a FOUNDRY_PROFILE left in the shell cannot change the build.
  const command = `FOUNDRY_PROFILE=${vault ? 'default' : 'extensions'} forge script ${script}` +
    `${hunt ? ' --sig "runHuntPool()"' : ''} --rpc-url "$${rpcEnvVar}" --account "$DEPLOYER_ACCOUNT" -vvv`;
  const codehash = `cast codehash <address> --rpc-url "$${rpcEnvVar}" against the codehash the script logs only says the address holds ` +
    'the code that run simulated. It compares nothing with this repository, the constructor arguments or the storage.';
  const notes = [
    'forge also reads a .env file in the project root. Make sure it sets none of the names above.',
    vault
      ? 'The script self-checks run in a simulation. verify-extension has no kind for the test token or the test vault, so this plan ' +
        'has no check of them against this repository.'
      : 'The script self-checks run in a simulation. Check what is on chain with the verify-extension commands of this plan before ' +
        'relying on anything. A pass means the code matches the local build of this repository, which is unaudited.',
    `Extra, and a narrower check: ${codehash}`,
  ];
  if (target === 'extensions') {
    notes.push('These contracts are not bound to a registry: verify-extension compares --registry with nothing for them.');
  }
  if (hunt) {
    notes.push(
      'This offline check has not checked: that registry and token have code, that the bond exists and is ACTIVE or UNBONDING, ' +
        'that it has a vault and that its verifier code is unchanged. The dry run is where the constructor checks those.',
      'The deadline must still be in the future when the transaction is mined.',
      'A bond that has not been falsified is not proof that its claim is true.',
    );
  }
  if (vault) notes.push('The test vault and token are for local and testnet rehearsal only. They are worthless by construction.');
  return {
    target,
    title: vault ? 'worthless test asset and vault' : hunt ? 'one HuntPool instance' : 'RegistrySolvencyFalsifier (and PopperTrustGate if enabled)',
    deployMode: env.DEPLOY_SALT === undefined ? 'CREATE' : 'CREATE2',
    // Clear every name the script reads before exporting, so an earlier run's values cannot leak into this one, and the
    // build overrides, so that a leftover in the shell cannot change the bytecode that is deployed.
    unsetEnv: [...SCRIPT_ENV[target], ...BUILD_OVERRIDE_ENV],
    env,
    buildNote: BUILD_NOTE,
    requiredManual: ['DEPLOYER_ACCOUNT (keystore name)', `${rpcEnvVar} (RPC URL, not committed)`],
    dryRun: { command, note: 'simulation only: no --broadcast' },
    // --slow, as in deploy-plan: forge then waits for each transaction before it sends the next. Without it a hash can be filed
    // under the wrong contract in the run record, which is where the --deploy-tx values are read from.
    broadcast: { allowed: true, command: `${command} --broadcast --slow`, reason: 'testnet or local chain; explicit operator approval still required' },
    verify: verifyPlan(target, env, chainId, rpcEnvVar),
    notes,
    notice: NOTICE,
  };
}

/**
 * Validate a parsed config. `now` (unix seconds, BigInt) is required so the clock is never guessed.
 * The whole file is validated even when `target` picks one section.
 * @returns {{ok: boolean, errors: string[], warnings: string[], plan: object|null}}
 */
export function buildPlan(config, { now, target } = {}) {
  if (typeof now !== 'bigint') throw new TypeError('now must be a BigInt of unix seconds');
  const errors = [];
  const warnings = [];
  const fail = () => ({ ok: false, errors, warnings, plan: null });
  if (!isObject(config)) {
    errors.push('config must be a JSON object');
    return fail();
  }
  if (Object.keys(config).some((k) => !TOP_KEYS.includes(k))) errors.push(`unknown top-level key (allowed: ${TOP_KEYS.join(', ')})`);
  const notes = config._comments;
  if (notes !== undefined && !(isObject(notes) && Object.entries(notes).every(([k, v]) => TOP_KEYS.includes(k) && typeof v === 'string'))) {
    errors.push('_comments: must map known top-level keys to strings');
  }
  const { chainId, rpcEnvVar } = config;
  if (!ALLOWED_CHAIN_IDS.includes(chainId)) errors.push('chainId: only 84532 (Base Sepolia) and 31337 (local) are accepted');
  if (typeof rpcEnvVar !== 'string' || !ENV_NAME.test(rpcEnvVar) || RESERVED_ENV.has(rpcEnvVar)) {
    errors.push('rpcEnvVar: must be an environment variable name (A-Z 0-9 _) that the scripts and forge do not already use');
  }
  if (target !== undefined && !TARGETS.includes(target)) errors.push('unknown target');

  const envs = new Map();
  for (const t of TARGETS) {
    if (Object.hasOwn(config, SECTION[t])) envs.set(t, checkSection(SECTION[t], config[SECTION[t]], now, errors, warnings));
  }
  if (envs.size === 0) errors.push(`config needs at least one of: ${Object.values(SECTION).join(', ')}`);
  else if (TARGETS.includes(target) && !envs.has(target)) errors.push(`config has no ${SECTION[target]} section for that target`);
  if (errors.length) return fail();

  const picked = [...envs.keys()].filter((t) => target === undefined || t === target);
  const plan = { chainId: String(chainId), targets: picked.map((t) => targetPlan(t, envs.get(t), chainId, rpcEnvVar)) };
  return { ok: true, errors, warnings, plan };
}

/** Render a plan as plain text. Every target block ends with the notice. */
export function formatPlan(plan) {
  const out = [];
  for (const t of plan.targets) {
    out.push(`Extension deployment plan: ${t.target}, ${t.title} (chainId ${plan.chainId}, ${t.deployMode})`, '');
    out.push('Environment (clear stale values first, then export; values below are validated):');
    out.push(`  unset ${t.unsetEnv.join(' ')}`);
    for (const [k, v] of Object.entries(t.env)) out.push(`  export ${k}=${v}`);
    out.push(`  # ${t.buildNote}`);
    for (const m of t.requiredManual) out.push(`  # set manually: ${m}`);
    out.push('', 'Dry run (simulation, no broadcast):', `  ${t.dryRun.command}`);
    out.push('', 'Broadcast (run only after explicit operator approval of these inputs):', `  ${t.broadcast.command}`, '');
    if (t.verify.commands.length) {
      out.push('Once the broadcast is mined, check what it created (read-only; same shell, from the repository root):');
      for (const p of t.verify.placeholders) out.push(`  # set ${p.name}: ${p.source}`);
      out.push(`  ${t.verify.build}`);
      for (const c of t.verify.commands) out.push(`  ${c.command}`);
      out.push('');
    }
    for (const n of t.notes) out.push(`Note: ${n}`);
    out.push(t.notice, '');
  }
  return out.join('\n');
}

const USAGE = `Usage: node tools/deploy-plan-extensions.mjs --config <file.json> [--target <name>] [--json]
  --config <file>   extension deployment config (see deploy/extensions.example.json)
  --target <name>   ${TARGETS.join(' | ')} (default: every section in the file)
  --json            print the plan or errors as JSON
  --help            show this help
Prints text only: no forge, no keys, no network. Chains other than 84532 and 31337 are refused.
CoUnderwritingPool is not covered.
After the broadcast command a plan prints the tools/verify-extension.mjs command for each instance (none for the test vault),
with shell variables for what it cannot know.
Each plan starts with an unset line for the names the script reads and the build settings forge takes from the environment.
Note: ${BUILD_NOTE}.
Exit: 0 config valid, 1 config invalid, 2 usage error or unreadable file.
${NEEDS_OWNER}
`;

/** Strict argv parser. Messages never repeat what was typed. */
function parseArgs(argv) {
  const opts = { config: null, target: undefined, json: false, help: false };
  const seen = new Set();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] === '-h' ? '--help' : argv[i];
    if (!['--help', '--json', '--config', '--target'].includes(a)) throw new Error('unknown argument (see --help)');
    if (seen.has(a)) throw new Error('an option was given twice');
    seen.add(a);
    if (a === '--help') opts.help = true;
    else if (a === '--json') opts.json = true;
    else {
      const v = argv[++i];
      if (v === undefined || v.startsWith('--')) throw new Error(`${a} requires a value`);
      opts[a.slice(2)] = v;
    }
  }
  if (opts.target !== undefined && !TARGETS.includes(opts.target)) throw new Error(`--target must be one of: ${TARGETS.join(', ')}`);
  if (!opts.help && !opts.config) throw new Error('--config is required');
  return opts;
}

/** Read a regular file of bounded size as strict UTF-8. `usage` marks "could not read it at all". */
function readConfig(path) {
  let bytes = null;
  let fd;
  try {
    // O_NONBLOCK so that a FIFO cannot hang the tool before the file type check.
    fd = openSync(resolve(path), constants.O_RDONLY | constants.O_NONBLOCK);
    const st = fstatSync(fd);
    if (st.isFile()) {
      if (st.size > MAX_CONFIG_BYTES) throw Object.assign(new Error('config file is too large'), { invalid: true });
      bytes = readFileSync(fd);
    }
  } catch (e) {
    if (e.invalid) throw e;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  if (bytes === null) throw Object.assign(new Error('cannot read config file'), { usage: true });
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new Error('config is not valid UTF-8');
  }
  return parseConfigText(text);
}

export function main(argv, io = {}) {
  const out = io.out || ((s) => process.stdout.write(s));
  const err = io.err || ((s) => process.stderr.write(s));
  const now = io.now || (() => BigInt(Math.floor(Date.now() / 1000)));
  let json = argv.includes('--json');
  /** Under --json every failure is exactly one line on stdout, shaped as deploy-plan's: `error` plus the list. */
  const jsonFail = (error, errors = [error], warnings = []) => out(JSON.stringify({ ok: false, error, errors, warnings, plan: null }) + '\n');
  const refuse = (message, code) => {
    if (json) jsonFail(message);
    err(`${message}\n`);
    return code;
  };

  let opts;
  try {
    opts = parseArgs(argv);
  } catch (e) {
    const code = refuse(e.message, 2);
    err(USAGE);
    return code;
  }
  json = opts.json;
  if (opts.help) {
    out(USAGE);
    return 0;
  }
  let config;
  try {
    config = readConfig(opts.config);
  } catch (e) {
    // Only this file's own fixed messages reach here; anything else stays generic.
    return refuse(e.message.startsWith('config') || e.message.startsWith('cannot') ? e.message : 'cannot load config', e.usage ? 2 : 1);
  }
  const res = buildPlan(config, { now: now(), target: opts.target });
  if (json) {
    if (res.ok) out(JSON.stringify(res, null, 2) + '\n');
    else jsonFail('config invalid', res.errors, res.warnings);
  } else if (!res.ok) err(`config invalid:\n${res.errors.map((e) => `  - ${e}`).join('\n')}\n`);
  // Warnings go first, so the printed plan still ends with the notice.
  if (!json && res.warnings.length) (res.ok ? out : err)(`Warnings:\n${res.warnings.map((w) => `  - ${w}`).join('\n')}\n\n`);
  if (!json && res.ok) out(formatPlan(res.plan));
  return res.ok ? 0 : 1;
}

if (isMain(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
