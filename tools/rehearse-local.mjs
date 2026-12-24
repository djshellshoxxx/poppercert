#!/usr/bin/env node
// rehearse-local.mjs - runs the docs/base-sepolia-runbook.md flow on a throwaway local anvil (chain id 84532).
//
// Usage: node tools/rehearse-local.mjs [--out <dir>] [--json] [--host 127.0.0.1|localhost]
//
// LOCAL REHEARSAL ONLY. The output is NOT testnet evidence: it exercises commands, scripts and tools, not Base Sepolia's
// execution engine, gas pricing, sequencer, L1 contracts or independent RPC providers.
//
// Safety: it starts its own anvil on a free loopback port and takes no RPC URL, so it cannot be pointed at a real network.
// Unlike the read-only tools it does send transactions, but only to that node, through anvil's unlocked accounts: it holds
// no key. Forge runs inside a temporary copy of the project, so no broadcast/ or cache record lands in the checkout; anvil
// and cast run in an empty temporary directory. So no .env file of the checkout or the caller is read (Foundry loads one
// from its working directory), and deploy environment variables of the caller are not inherited. Only git runs in the checkout.
//
// Needs forge, cast, anvil (Foundry), an up to date `forge build` (out/) and git. jq is used when present.
// Exit codes: 0 = every step passed, 1 = a step failed, 2 = CLI usage error or unusable --out. Licence: MIT.

import { execFile, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { accessSync, constants, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMain } from './lib/is-main.mjs';
import { hexToBytes } from '../client/js/bytes.js';
import { commitHashLocal, proofDigestOf } from '../client/js/commit.js';
import { revealGasLimit } from '../client/js/claimant.js';
import { sanitizeLine } from '../client/js/format.js';
import { parseTiers } from '../client/js/tiers.js';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
export const LABEL = 'LOCAL REHEARSAL, NOT TESTNET EVIDENCE';
export const CHAIN_ID = 84532;
const RUNTIME_SHA256 = '14e0169692a85ad7a63ab623af80f202e4c3218d41fbf992d4cb3cdcff0d7f9d'; // runbook Step 1
const SRC_TREE = 'b795854cae81b53a6b9c5cf65d79faa7ce6612be';
const MIN_DEP = '5000000000000000';
const MAX_DEP = '1000000000000000000';
const DOGFOOD_ASSETS = '1000000000000000000000';
const TEST_ASSETS = '100000000000000000000';
const F_ASSUMED = 43200; // runbook Step 4b "historically ~12 h"; NOT verified by this rehearsal
const BURN = '0x000000000000000000000000000000000000dEaD';
const CREATE_SIG = 'createBond((address,address,bytes,bytes32,string,uint40,uint16,uint96,uint256,uint256))';
const PHASE1 = ['CanaryPreimageFalsifier', 'KeyCompromiseFalsifier', 'SignedReleaseFalsifier', 'OnChainInvariantFalsifier'];
const PROJECT_PARTS = ['foundry.toml', 'remappings.txt', 'src', 'script', 'extensions', 'lib', 'node_modules/@openzeppelin',
  'out', 'cache', 'out-extensions', 'cache-extensions'];

export class UsageError extends Error {}

export function parseArgs(argv) {
  const out = { out: null, json: false, host: '127.0.0.1', help: false };
  const seen = new Set();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') out.help = true;
    else if (a === '--json') out.json = true;
    else if (a === '--out' || a === '--host') {
      if (seen.has(a)) throw new UsageError(`duplicate flag: ${a}`);
      seen.add(a);
      const v = argv[++i];
      if (v === undefined || v === '' || v.startsWith('--')) throw new UsageError(`missing value for ${a}`);
      out[a.slice(2)] = v;
    } else if (!String(a).startsWith('--')) throw new UsageError('unexpected argument (secrets are never accepted on the command line)');
    // only what looks like a flag name is echoed: anything else may be a pasted secret
    else throw new UsageError('unknown argument' + (/^--[a-z][a-z0-9-]{0,30}$/.test(a) ? `: ${a}` : ''));
  }
  if (out.host !== '127.0.0.1' && out.host !== 'localhost') {
    throw new UsageError('--host must be a loopback host (127.0.0.1 or localhost): this tool never talks to any other network');
  }
  return out;
}

/** Child environment built from scratch: nothing like DEPLOY_SALT, FOUNDRY_*, ETH_* or a proxy leaks in from the caller. */
function childEnv(extra = {}) {
  return {
    HOME: homedir(),
    PATH: [join(homedir(), '.foundry', 'bin'), process.env.PATH || ''].join(delimiter),
    NO_PROXY: '127.0.0.1,localhost',
    FOUNDRY_OFFLINE: 'true',
    ...extra,
  };
}

/**
 * Runs programs without a shell, by default in `dir` (never the checkout: Foundry would load its .env), tracking them in
 * `live` so cleanup can kill what is still running. `run` resolves {code, stdout, stderr}; a spawn failure rejects.
 */
function runner(dir, live) {
  const run = (cmd, args, { cwd = dir, env = childEnv(), timeout = 60_000 } = {}) => new Promise((res, rej) => {
    const child = execFile(cmd, args, { cwd, env, timeout, maxBuffer: 1 << 24 }, (err, stdout, stderr) => {
      live.delete(child);
      // a killed or unspawnable child has no numeric exit code: keep the tail of what it printed, or a hang cannot be diagnosed
      if (err && typeof err.code !== 'number') rej(new Error(`${cmd} ${args[0]} ${args[1] ?? ''}: ${err.killed ? 'timed out' : err.code} ${String(stderr + stdout).slice(-400)}`));
      else res({ code: err ? err.code : 0, stdout, stderr });
    });
    live.add(child);
  });
  const must = async (cmd, args, opts) => {
    const r = await run(cmd, args, opts);
    if (r.code !== 0) throw new Error(`${cmd} ${args[0]} ${args[1] ?? ''} exited ${r.code}: ${sanitizeLine((r.stderr || r.stdout).slice(-600), 600)}`);
    return r.stdout.trim();
  };
  return { run, must };
}

/** The receipt of `cast send --json`: its first JSON line. cast 1.5.1 can log an ERROR line to stdout after it. */
function receiptOf(stdout) {
  const line = stdout.split('\n').find((l) => l.startsWith('{'));
  if (line === undefined) throw new Error(`cast send printed no receipt: ${sanitizeLine(stdout.slice(-300), 300)}`);
  return JSON.parse(line);
}

function assert(cond, message) {
  if (!cond) throw new Error(message);
}

function freePort() {
  return new Promise((res, rej) => {
    const s = createNetServer();
    s.on('error', rej);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => res(port));
    });
  });
}

/** Second loopback endpoint (another port, same node) so the two-RPC code paths run. It is not an independent source. */
function startForwarder(target) {
  const server = createHttpServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      try {
        const r = await fetch(target, { method: 'POST', headers: { 'content-type': 'application/json' }, body: Buffer.concat(chunks) });
        res.writeHead(r.status, { 'content-type': 'application/json' });
        res.end(await r.text());
      } catch (_) {
        res.writeHead(502).end();
      }
    });
  });
  return new Promise((res, rej) => {
    server.on('error', rej);
    server.listen(0, '127.0.0.1', () => res(server));
  });
}

/** JSON-RPC to the rehearsal node only (readiness, time warp, block and transaction facts). */
function rpcTo(url) {
  return async (method, params = []) => {
    const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
    const j = await r.json();
    if (j.error) throw new Error(`${method}: ${sanitizeLine(j.error.message, 200)}`);
    return j.result;
  };
}

async function startAnvil(host, cwd, started) {
  const port = await freePort();
  const url = `http://${host}:${port}`;
  const proc = spawn('anvil', ['--host', '127.0.0.1', '--port', String(port), '--chain-id', String(CHAIN_ID), '--silent'], { cwd, env: childEnv(), stdio: 'ignore' });
  let failed = false;
  proc.on('error', () => (failed = true));
  proc.on('exit', () => (failed = true));
  started.anvil = proc;
  const rpc = rpcTo(url);
  for (const t0 = Date.now(); ; ) {
    assert(!failed, 'anvil did not start (is Foundry installed?)');
    try {
      const [id, version] = [await rpc('eth_chainId'), await rpc('web3_clientVersion')];
      assert(Number(id) === CHAIN_ID && /^anvil/i.test(version), 'the node on the chosen port is not the anvil this tool started');
      // anvil's instant miner can leave a transaction that arrives while it is mining in the pool until the next one shows
      // up, which hangs a multi-transaction `forge script --broadcast` forever. Mine whenever something is left waiting.
      started.miner = setInterval(async () => {
        try {
          const pool = await rpc('txpool_status'); // a stranded transaction is reported as pending or as queued
          if (BigInt(pool.pending) + BigInt(pool.queued) > 0n) await rpc('evm_mine');
        } catch (_) {
          /* the node is shutting down */
        }
      }, 500);
      return { url, rpc };
    } catch (e) {
      if (Date.now() - t0 > 15_000) throw new Error('anvil not ready: ' + e.message);
      await new Promise((r) => setTimeout(r, 100));
    }
  }
}

/** Fields of the runbook Step 7 table, in order. */
export const ROW_FIELDS = Object.freeze([
  'Rehearsal date (UTC)', 'Git commit SHA', 'Toolchain versions', 'PopperRegistry runtime SHA-256 (jq -rj .deployedBytecode.object)',
  'Chain ID', 'Primary RPC / Secondary RPC (provider names only, no keys)', 'Deploy block number & timestamp',
  'Deploy mode (CREATE or CREATE2 + salt)', 'Throwaway testnet FEE_SINK (EOA / testnet Safe)', 'MIN_COMMIT_DEPOSIT / MAX_COMMIT_DEPOSIT',
  'PopperRegistry address & deploy tx hash', 'PopperRegistry on-chain cast codehash', ...PHASE1.map((n) => `${n} address & cast codehash`),
  'RegistrySolvencyFalsifier address & cast codehash', 'Source verification of the six contracts (service & result for each)', 'Strict report, SHA-256, pinned block number and hash',
  'Target PUSH0, EIP-6780 and EIP-7702 evidence', 'Cap-burning reveal, negative cases and vault view gas', 'Local fork observations only',
  'Precompile gas (0x01 ecrecover; 0x06/0x07/0x08 + 5-input Groth16)', 'OP Stack L1 OptimismPortal / SystemConfig & verified F',
  'Consecutive equal timestamps observed?', 'Dogfood Solvency Bond #1 tx hash & createBond gas used', 'Dry-run Bond #2 commitChallenge tx hash & gas used',
  'Dry-run Bond #2 revealAndFalsify (--gas-limit 500000) tx hash & gas used', 'Dry-run withdrawShares / withdrawEth / sweepFees tx hashes',
  'Dry-run Bond #3 initiateUnbond & settle tx hashes & gas used', 'tools/watch-bonds.mjs 2-RPC soak result', 'Local pinned client 2-RPC verdict (CONNECTION: GREEN + fail-closed RED)',
]);

export function toMarkdown(evidence) {
  const cell = (v) => String(v).replace(/\|/g, '\\|').replace(/\n/g, ' ');
  return [
    `# ${evidence.label}`,
    '',
    `Result: ${evidence.ok ? 'all local steps passed' : 'FAILED: ' + evidence.failure}`,
    '',
    '| Field | Recorded Value |',
    '|---|---|',
    ...evidence.rows.map((r) => `| ${cell(r.field)} | ${cell(r.value)} |`),
    '',
    '## Steps',
    '',
    ...evidence.steps.map((s) => `- ${s}`),
    '',
    '## Runbook observations',
    '',
    ...evidence.runbookNotes.map((n) => `- ${n}`),
    '',
    evidence.label,
    '',
  ].join('\n');
}

export async function rehearse({ host = '127.0.0.1', log = () => {} } = {}) {
  const values = new Map();
  const steps = [];
  const runbookNotes = []; // added only once the thing a note describes has happened
  const set = (field, value) => {
    assert(ROW_FIELDS.includes(field), 'unknown evidence field: ' + field);
    values.set(field, value);
  };
  const step = (text) => {
    steps.push(text);
    log(text);
  };
  const started = { anvil: null, miner: null, server: null, tmp: null, children: new Set() };
  const cleanup = () => {
    clearInterval(started.miner);
    for (const child of started.children) child.kill('SIGKILL');
    started.anvil?.kill('SIGKILL');
    started.server?.closeAllConnections();
    started.server?.close();
    if (started.tmp) rmSync(started.tmp, { recursive: true, force: true });
  };
  const onSignal = () => {
    cleanup();
    process.exit(1);
  };
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  for (const s of signals) process.once(s, onSignal);
  let failure = null;

  try {
    started.tmp = mkdtempSync(join(tmpdir(), 'popper-rehearsal-'));
    const empty = join(started.tmp, 'empty'); // working directory of everything that could pick up a .env
    mkdirSync(empty);
    const { run, must } = runner(empty, started.children);
    const git = (...args) => must('git', args, { cwd: REPO_ROOT });

    /* Step 1: build identity */
    const artifact = join(REPO_ROOT, 'out', 'PopperRegistry.sol', 'PopperRegistry.json');
    assert(existsSync(artifact), 'out/ is missing: run `forge build` first');
    const code = JSON.parse(readFileSync(artifact, 'utf8')).deployedBytecode.object;
    const sha = createHash('sha256').update(code).digest('hex');
    assert(sha === RUNTIME_SHA256, `PopperRegistry runtime SHA-256 is ${sha}, the runbook pins ${RUNTIME_SHA256}`);
    const commit = await git('rev-parse', 'HEAD');
    const tree = await git('rev-parse', 'HEAD:src');
    assert(tree === SRC_TREE, `src/ tree is ${tree}, the runbook pins ${SRC_TREE}`);
    const dirty = (await git('status', '--porcelain')) !== '';
    const forgeVersion = (await must('forge', ['--version'])).split('\n')[0];
    set('Rehearsal date (UTC)', new Date().toISOString().slice(0, 10));
    set('Git commit SHA', commit + (dirty ? ' (working tree has uncommitted changes)' : ''));
    set('Toolchain versions', `${sanitizeLine(forgeVersion, 80)} / solc 0.8.28 (shanghai, 20000 runs, bytecode_hash=none) / node ${process.version}`);
    set('PopperRegistry runtime SHA-256 (jq -rj .deployedBytecode.object)', sha);
    step('Step 1: runtime SHA-256 and src/ tree hash match the runbook (existing out/ was used; no clean rebuild, npm ci or ABI drift check)');

    const project = join(started.tmp, 'project');
    mkdirSync(project);
    for (const part of PROJECT_PARTS) {
      if (existsSync(join(REPO_ROOT, part))) cpSync(join(REPO_ROOT, part), join(project, part), { recursive: true });
    }

    const { url, rpc } = await startAnvil(host, empty, started);
    started.server = await startForwarder(url);
    const url2 = `http://${host}:${started.server.address().port}`;
    const accounts = await rpc('eth_accounts');
    const [deployer, hunter] = [accounts[0], accounts[1]];
    const feeSink = accounts[9];
    for (const u of [url, url2]) assert((await must('cast', ['chain-id', '--rpc-url', u])) === String(CHAIN_ID), 'chain id mismatch');
    set('Chain ID', `${CHAIN_ID} (local anvil impersonating the Base Sepolia chain id)`);
    set('Primary RPC / Secondary RPC (provider names only, no keys)', 'local anvil / loopback forwarder to the SAME anvil (not independent)');
    set('Throwaway testnet FEE_SINK (EOA / testnet Safe)', `${feeSink} (anvil account 9, ALLOW_CONTRACT_SINK=0)`);
    set('MIN_COMMIT_DEPOSIT / MAX_COMMIT_DEPOSIT', `${MIN_DEP} / ${MAX_DEP}`);

    const WATCH = join(REPO_ROOT, 'tools', 'watch-bonds.mjs');
    let watchArgs = [];
    /**
     * Follow mode as the runbook runs it, its NDJSON kept in memory in place of the runbook's `tee` file. The watcher asks
     * again when its two endpoints differ for a moment (on anvil they can while a block is being mined). When a difference outlasts that,
     * it exits and is restarted from the same block, as the loop in the runbook does.
     */
    const startWatcher = (extra) => {
      const records = [];
      let child;
      let stderr;
      let exit;
      let restarts = 0;
      const launch = () => {
        child = spawn(process.execPath, [WATCH, ...watchArgs, ...extra, '--json', '--poll-ms', '250'], { cwd: empty, env: childEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
        const own = child;
        started.children.add(own);
        let pending = '';
        stderr = '';
        exit = null;
        own.stdout.setEncoding('utf8').on('data', (d) => {
          const lines = (pending + d).split('\n');
          pending = lines.pop();
          for (const line of lines) if (line.startsWith('{')) records.push(JSON.parse(line));
        });
        own.stderr.on('data', (d) => (stderr = (stderr + d).slice(-600)));
        own.on('error', (e) => (exit = e.message));
        own.on('close', (code, signal) => {
          exit = code ?? signal;
          started.children.delete(own);
        });
      };
      launch();
      const until = async (done, what) => {
        for (const t0 = Date.now(); !done(); ) {
          if (exit !== null && !done()) {
            assert(exit === 1 && /DISAGREEMENT/.test(stderr) && restarts < 3, `the watcher exited ${exit} before ${what}: ${sanitizeLine(stderr, 400)}`);
            restarts++;
            launch();
          }
          assert(Date.now() - t0 < 60_000, `the watcher did not print ${what} within 60 s`);
          await new Promise((r) => setTimeout(r, 100));
        }
      };
      return {
        seen: (match, what) => until(() => records.some(match), what),
        stop: async () => {
          assert(exit === null, `the watcher had already exited ${exit}: ${sanitizeLine(stderr, 400)}`);
          child.kill('SIGINT');
          for (const t0 = Date.now(); exit === null; await new Promise((r) => setTimeout(r, 100))) {
            assert(Date.now() - t0 < 60_000, 'the watcher did not exit on SIGINT');
          }
          assert(exit === 0, `the watcher exited ${exit} on SIGINT: ${sanitizeLine(stderr, 400)}`);
          return { records, restarts };
        },
      };
    };

    /* cast helpers */
    const at = ['--rpc-url', url];
    const call = async (to, sig, ...args) => (await must('cast', ['call', to, sig, ...args, ...at])).split(/\s+/)[0];
    const send = async (from, to, sig, args, extra = []) => {
      const out = receiptOf(await must('cast', ['send', to, sig, ...args, ...extra, '--unlocked', '--from', from, '--json', ...at]));
      assert(BigInt(out.status) === 1n, `transaction reverted: ${sig}`);
      return { hash: out.transactionHash, gas: BigInt(out.gasUsed).toString() };
    };
    const castOut = (...args) => must('cast', args);

    /* Deployments go through the real scripts; broadcast records are kept inside the temporary project */
    const forgeScript = async (file, name, { env = {}, broadcast = true, mustFail = false } = {}) => {
      const r = await run('forge', ['script', `script/${file}:${name}`, ...at, '--unlocked', '--sender', deployer, ...(broadcast ? ['--broadcast', '--slow'] : [])], {
        cwd: project,
        env: childEnv({ EXPECTED_CHAIN_ID: String(CHAIN_ID), ...env }),
        timeout: 60_000,
      });
      if (mustFail) return r;
      assert(r.code === 0, `forge script ${name} failed: ${sanitizeLine((r.stderr || r.stdout).slice(-600), 600)}`);
      if (!broadcast) return r;
      const record = JSON.parse(readFileSync(join(project, 'broadcast', file, String(CHAIN_ID), 'run-latest.json'), 'utf8'));
      const created = new Map();
      for (const tx of record.transactions) {
        if (tx.contractName && tx.contractAddress) created.set(tx.contractName, { address: tx.contractAddress, hash: tx.hash });
      }
      return { record, created };
    };
    const need = (map, name) => {
      assert(map.has(name), `no ${name} in the broadcast record`);
      return map.get(name);
    };
    // Prerequisites, "Test vaults": two runs, a new worthless token and vault each. The claim names the first, the dogfood bond holds the second.
    const testVault = async () => {
      const made = await forgeScript('DeployTestVault.s.sol', 'DeployTestVault');
      const vault = need(made.created, 'WorthlessTestVault').address;
      const asset = need(made.created, 'WorthlessTestToken').address;
      assert((await call(vault, 'asset()(address)')).toLowerCase() === asset.toLowerCase(), 'vault asset mismatch');
      return { vault, asset };
    };
    const { vault, asset } = await testVault();
    const collateral = await testVault();
    assert(vault.toLowerCase() !== collateral.vault.toLowerCase(), 'the two test vaults are the same');
    step('Test vaults: DeployTestVault broadcast twice (TEST_VAULT and COLLATERAL_VAULT, each with its own worthless token)');

    const deployEnv = { FEE_SINK: feeSink, MIN_COMMIT_DEPOSIT: MIN_DEP, MAX_COMMIT_DEPOSIT: MAX_DEP };
    const before = await rpc('eth_blockNumber');
    const wrong = await forgeScript('Deploy.s.sol', 'Deploy', { env: { ...deployEnv, EXPECTED_CHAIN_ID: '1' }, broadcast: false, mustFail: true });
    assert(wrong.code !== 0 && /wrong chain/.test(wrong.stdout + wrong.stderr), 'Deploy.s.sol accepted a wrong EXPECTED_CHAIN_ID');
    await forgeScript('Deploy.s.sol', 'Deploy', { env: deployEnv, broadcast: false });
    assert((await rpc('eth_blockNumber')) === before, 'the dry run sent a transaction');
    const core = await forgeScript('Deploy.s.sol', 'Deploy', { env: deployEnv });
    const registry = need(core.created, 'PopperRegistry').address;
    const deployTx = need(core.created, 'PopperRegistry').hash;
    watchArgs = ['--rpc', url, '--rpc2', url2, '--registry', registry, '--forced-inclusion-s', String(F_ASSUMED)];
    const receipt = await rpc('eth_getTransactionReceipt', [deployTx]);
    const creation = JSON.parse(readFileSync(join(REPO_ROOT, 'out', 'PopperRegistry.sol', 'PopperRegistry.json'), 'utf8')).bytecode.object
      + (await castOut('abi-encode', 'constructor(address,uint256,uint256)', feeSink, MIN_DEP, MAX_DEP)).slice(2);
    assert((await rpc('eth_getTransactionByHash', [deployTx])).input === creation, 'the registry was not created from this build with the approved arguments');
    const deployBlock = BigInt(receipt.blockNumber);
    const block = await rpc('eth_getBlockByNumber', [receipt.blockNumber, false]);
    const codehash = async (a) => {
      const h = [];
      for (const u of [url, url2]) h.push(await castOut('codehash', a, '--rpc-url', u));
      assert(h[0] === h[1], 'codehash differs between endpoints');
      return h[0];
    };
    set('Deploy block number & timestamp', `${deployBlock} / ${BigInt(block.timestamp)}`);
    set('Deploy mode (CREATE or CREATE2 + salt)', 'CREATE');
    set('PopperRegistry address & deploy tx hash', `${registry} / ${deployTx}`);
    set('PopperRegistry on-chain cast codehash', await codehash(registry));
    const tiers = JSON.parse(readFileSync(join(REPO_ROOT, 'client', 'tiers.json'), 'utf8'));
    const pinned = (name) => tiers.verifiers.find((v) => v.name === name)?.codehash;
    const verifier = {};
    for (const name of PHASE1) {
      verifier[name] = need(core.created, name).address;
      const h = await codehash(verifier[name]);
      assert(h === pinned(name), `${name} codehash does not match client/tiers.json`);
      set(`${name} address & cast codehash`, `${verifier[name]} / ${h}`);
    }
    runbookNotes.push('Signing here uses anvil unlocked accounts (--unlocked --sender/--from) where the runbook uses --account or --ledger.',
      'forge script is run with --slow, as in the runbook: without it, forge 1.5.1 on anvil recorded transaction hashes under the wrong contract in run-latest.json, and sometimes left a transaction queued.');
    step('Step 2: wrong-chain guard refused, dry run sent nothing, Deploy.s.sol broadcast; the creation input is this build plus the arguments; verifier codehashes match client/tiers.json');

    /* Step 3: strict verification */
    const verified = await run(process.execPath, [join(REPO_ROOT, 'tools', 'verify-deployment.mjs'), '--rpc', url, '--rpc2', url2, '--registry', registry,
      '--chain', String(CHAIN_ID), '--fee-sink', feeSink, '--min-deposit', MIN_DEP, '--max-deposit', MAX_DEP,
      '--verifiers', PHASE1.map((n) => `${n}=${verifier[n]}`).join(','), '--strict', '--json']);
    assert(verified.code === 0, `verify-deployment --strict exited ${verified.code}: ${sanitizeLine((verified.stderr || verified.stdout).slice(-600), 600)}`);
    const report = JSON.parse(verified.stdout);
    const pinnedCodes = report.checks.filter((c) => c.id === 'verifier_bytecodes' && c.ok).flatMap((c) => c.verifiers);
    assert(report.strictOk === true && report.failed === 0 && report.warnings.length === 0 && String(report.summary.chainId) === String(CHAIN_ID)
      && report.summary.sources === 2 && /^0x[0-9a-fA-F]{64}$/.test(report.summary.blockHash) && pinnedCodes.length === 4, 'the strict report does not meet the runbook conditions');
    const reportFile = join(started.tmp, 'deployment.json');
    writeFileSync(reportFile, verified.stdout);
    const jqExpr = '.strictOk == true and .exitCode == 0 and .failed == 0 and .warnings == [] and .summary.chainId == "84532" and '
      + '.summary.sources == 2 and (.summary.blockHash | test("^0x[0-9a-fA-F]{64}$")) and ([.checks[] | select(.id == "verifier_bytecodes" and .ok) | .verifiers[]] | length == 4)';
    let jq = 'jq not installed';
    try {
      const r = await run('jq', ['-e', jqExpr, reportFile]);
      assert(r.code === 0, 'the runbook Step 3 jq expression rejects the report');
      jq = 'runbook jq expression true';
    } catch (e) {
      if (!/ENOENT/.test(e.message)) throw e;
    }
    set('Strict report, SHA-256, pinned block number and hash',
      `strictOk (${jq}) / ${createHash('sha256').update(verified.stdout).digest('hex')} / ${report.summary.block} / ${report.summary.blockHash}`);
    step('Step 3: verify-deployment --strict passed against two loopback endpoints');

    /* Step 4a: command syntax only. Anvil gas says nothing about Base Sepolia. */
    const word = (n) => n.toString(16).padStart(64, '0');
    const estimates = [];
    for (const [pre, data] of [[1, [1, 27, 1, 1].map(word).join('')], [6, [1, 2, 1, 2].map(word).join('')], [7, [1, 2, 2].map(word).join('')], [8, '0'.repeat(384)]]) {
      estimates.push(`0x0${pre}=${await castOut('estimate', `0x${pre.toString(16).padStart(40, '0')}`, '0x' + data, ...at)}`);
    }
    set('Precompile gas (0x01 ecrecover; 0x06/0x07/0x08 + 5-input Groth16)', `anvil estimates only, NOT Base: ${estimates.join(', ')}; Groth16 benchmark not run`);
    for (const f of ['Target PUSH0, EIP-6780 and EIP-7702 evidence', 'Cap-burning reveal, negative cases and vault view gas', 'Local fork observations only',
      'Consecutive equal timestamps observed?']) set(f, 'NOT PERFORMED (needs the target chain or a fork)');
    set('OP Stack L1 OptimismPortal / SystemConfig & verified F', `NOT PERFORMED (F = ${F_ASSUMED} s is assumed for the watcher, not verified)`);

    set('Source verification of the six contracts (service & result for each)',
      'NOT APPLICABLE on a local chain: no source verification service can see this node, so no source was verified');

    /* Step 5a: extension verifier and dogfood solvency bond */
    const ext = await forgeScript('DeployExtensions.s.sol', 'DeployExtensions', { env: { FOUNDRY_PROFILE: 'extensions' } });
    const solvency = need(ext.created, 'RegistrySolvencyFalsifier').address;
    const solvencyHash = await codehash(solvency);
    assert(solvencyHash === pinned('RegistrySolvencyFalsifier'), 'solvency codehash does not match client/tiers.json');
    set('RegistrySolvencyFalsifier address & cast codehash', `${solvency} / ${solvencyHash}`);
    const solvencyParams = await castOut('abi-encode', 'f(address,address)', registry, vault);
    assert((await call(solvency, 'validateClaim(bytes)(bool)', solvencyParams)) === 'true', 'solvency validateClaim is not true');
    const dogfoodSpec = await castOut('keccak', 'PopperRegistry Base Sepolia solvency invariant (design §11b)');
    const createBond = async (held, ver, claim, spec, uri, unbonding, tranche, assets, expectedId) => {
      const r = await send(deployer, registry, CREATE_SIG, [`(${held},${ver},${claim},${spec},${uri},${unbonding},${tranche},${MIN_DEP},${assets},0)`], ['--gas-limit', '3000000']);
      assert((await call(registry, 'bondCount()(uint256)')) === String(expectedId), `expected bond #${expectedId}`);
      return r;
    };
    await send(deployer, collateral.asset, 'faucet(address,uint256)', [deployer, DOGFOOD_ASSETS]);
    await send(deployer, collateral.asset, 'approve(address,uint256)', [registry, DOGFOOD_ASSETS]);
    const b1 = await createBond(collateral.vault, solvency, solvencyParams, dogfoodSpec, 'ipfs://base-sepolia-dogfood-solvency', 2592000, 0, DOGFOOD_ASSETS, 1);
    set('Dogfood Solvency Bond #1 tx hash & createBond gas used', `${b1.hash} / ${b1.gas}`);
    step('Step 5a: DeployExtensions (profile extensions) broadcast, codehash matches client/tiers.json; Bond #1 claims TEST_VAULT and holds COLLATERAL_VAULT');

    // Step 5b starts the continuous watcher first: UNBONDING_SOON is printed only while the bond is still UNBONDING.
    const watcher = startWatcher(['--from-block', String(deployBlock)]);
    await watcher.seen((r) => r.type === 'startup', 'its startup record');
    step('Step 5b: continuous watch-bonds watcher started before Bond #3');

    /* Step 5b: canary (#2) and unbond (#3) */
    const proofHex = await castOut('from-utf8', 'base-sepolia-dry-run-canary-secret');
    const canaryParams = await castOut('abi-encode', 'f(bytes32)', await castOut('keccak', proofHex));
    const canary = verifier.CanaryPreimageFalsifier;
    const approveTotal = (BigInt(TEST_ASSETS) * 2n).toString();
    await send(deployer, asset, 'faucet(address,uint256)', [deployer, approveTotal]);
    await send(deployer, asset, 'approve(address,uint256)', [registry, approveTotal]);
    await createBond(vault, canary, canaryParams, await castOut('keccak', 'Base Sepolia hunter dry-run canary'), 'ipfs://base-sepolia-dry-run-canary', 2592000, 500, TEST_ASSETS, 2);
    const settleParams = await castOut('abi-encode', 'f(bytes32)', await castOut('keccak', 'unrevealed-settle-dry-run'));
    await createBond(vault, canary, settleParams, await castOut('keccak', 'settle dry run'), 'ipfs://base-sepolia-settle-dry-run', 1209600, 0, TEST_ASSETS, 3);
    const unbond = await send(deployer, registry, 'initiateUnbond(uint256)', ['3'], ['--gas-limit', '500000']);

    // Commit hash computed offline, as the runbook requires: the RPC sees only the hash until the reveal.
    const salt = '0x' + randomBytes(32).toString('hex');
    const domain = await castOut('keccak', 'POPPER/Commit/v1');
    const digest = await castOut('keccak', await castOut('concat-hex', salt, proofHex));
    const encoded = await castOut('abi-encode', 'f(bytes32,uint256,address,uint256,address,bytes32,bytes32)', domain, String(CHAIN_ID), registry, '2', hunter, digest, salt);
    const commitHash = await castOut('keccak', encoded);
    const local = commitHashLocal({ chainId: BigInt(CHAIN_ID), registry, bondId: 2n, hunter, proofDigest: proofDigestOf(hexToBytes(proofHex), salt), salt });
    assert(local.toLowerCase() === commitHash.toLowerCase(), 'the runbook cast commit hash differs from client/js/commit.js');
    const commitTx = await send(hunter, registry, 'commitChallenge(uint256,bytes32)', ['2', commitHash], ['--value', MIN_DEP, '--gas-limit', '3000000']);
    set('Dry-run Bond #2 commitChallenge tx hash & gas used', `${commitTx.hash} / ${commitTx.gas}`);
    const warp = async (seconds) => {
      await rpc('evm_increaseTime', [Number(seconds)]);
      await rpc('evm_mine');
    };
    await warp(610);
    const pending = await castOut('call', registry, 'getCommit(address,bytes32)((uint256,uint96,uint40))', hunter, commitHash, ...at);
    assert(pending.startsWith('(2,'), 'getCommit does not show the commit for bond #2');
    // the runbook gives 500,000; popper-cli and the client print revealGasLimit, which must agree for this proof and claim
    assert(revealGasLimit({ proof: proofHex, claimParams: canaryParams }) === 500_000, 'revealGasLimit no longer gives the 500000 the runbook prints');
    const reveal = await send(hunter, registry, 'revealAndFalsify(uint256,bytes,bytes32)', ['2', proofHex, salt], ['--gas-limit', '500000']);
    assert(Number((await rpc('eth_getTransactionByHash', [reveal.hash])).gas) === 500000, 'the reveal did not use a 500000 gas limit');
    set('Dry-run Bond #2 revealAndFalsify (--gas-limit 500000) tx hash & gas used', `${reveal.hash} / ${reveal.gas} / 500,000`);

    const shares = await call(registry, 'shareCredits(address,address)(uint256)', vault, hunter);
    const eth = await call(registry, 'ethCredits(address)(uint256)', hunter);
    assert(BigInt(shares) > 0n && eth === MIN_DEP, 'hunter credits are not as expected after the reveal');
    const w1 = await send(hunter, registry, 'withdrawShares(address,address,uint256)', [vault, hunter, shares], ['--gas-limit', '1000000']);
    const w2 = await send(hunter, registry, 'withdrawEth(address,uint256)', [hunter, eth], ['--gas-limit', '300000']);
    const sweep = await send(deployer, registry, 'sweepFees(address)', [vault], ['--gas-limit', '1000000']);
    assert(BigInt(await call(vault, 'balanceOf(address)(uint256)', feeSink)) > 0n, 'FEE_SINK received no fee shares');
    assert(BigInt(await call(registry, 'shareCredits(address,address)(uint256)', vault, BURN)) > 0n, 'no burned tranche credit');
    set('Dry-run withdrawShares / withdrawEth / sweepFees tx hashes', `${w1.hash} / ${w2.hash} / ${sweep.hash}`);
    step('Step 5b: faucet, Bonds #2 and #3, offline commit, 610 s warp, 500000-gas reveal, withdrawals and sweepFees passed');

    /* Bond #3's unbonding period: warp into the warning window while the watcher runs, then past it */
    const bond3 = async () => {
      const r = await run(process.execPath, [join(REPO_ROOT, 'tools', 'popper-cli.mjs'), 'status', '3', '--registry', registry, '--rpc', url, '--rpc2', url2, '--json']);
      assert(r.code === 0, 'popper-cli status 3 failed: ' + sanitizeLine(r.stderr, 300));
      return JSON.parse(r.stdout).status;
    };
    const now = async () => BigInt((await rpc('eth_getBlockByNumber', ['latest', false])).timestamp);
    const readyAt = BigInt((await bond3()).unbondReadyAt);
    // Seen before the warp, as on a real chain: an event read for the first time inside the window carries the alert on the
    // event record instead, and no standalone alert follows.
    await watcher.seen((r) => r.event === 'UnbondingStarted' && String(r.bondId) === '3', 'the unbonding of bond #3');
    await warp(readyAt - (await now()) - 3600n);
    await watcher.seen((r) => r.alert === 'UNBONDING_SOON' && String(r.bondId) === '3', 'UNBONDING_SOON for bond #3');
    await warp(3700);
    const settle = await send(deployer, registry, 'settle(uint256)', ['3'], ['--gas-limit', '3000000']);
    const mine = await call(registry, 'shareCredits(address,address)(uint256)', vault, deployer);
    await send(deployer, registry, 'withdrawShares(address,address,uint256)', [vault, deployer, mine], ['--gas-limit', '1000000']);
    set('Dry-run Bond #3 initiateUnbond & settle tx hashes & gas used', `${unbond.hash} (${unbond.gas}) / ${settle.hash} (${settle.gas})`);
    step('Step 5b: UNBONDING_SOON observed, 14 days warped, settle and claimant withdrawal passed');

    /* Step 6a: stop the continuous watcher (cleanly), then the one-shot historical pass */
    await watcher.seen((r) => r.event === 'BondWithdrawn' && String(r.bondId) === '3', 'the settlement of bond #3');
    const { records: log6, restarts } = await watcher.stop();
    assert(log6.some((r) => r.type === 'shutdown'), 'the watcher wrote no shutdown record');
    const once = await run(process.execPath, [WATCH, ...watchArgs, '--from-block', String(deployBlock), '--once', '--json']);
    assert(once.code === 0, `watch-bonds --once exited ${once.code}: ${sanitizeLine(once.stderr.slice(-600), 600)}`);
    set('tools/watch-bonds.mjs 2-RPC soak result', `follow mode saw UNBONDING_SOON for bond #3 and shut down cleanly (${log6.length} records, ${restarts} restart(s) after a disagreement); `
      + `--once pass exit 0 (${once.stdout.trim().split('\n').length} records); time was warped, no soak period`);
    step('Step 6a: watcher stopped cleanly, watch-bonds --once passed');

    /* Step 6b: pin into a temporary client copy and ask the client code whether it recognises the registry */
    const pin = await run(process.execPath, [join(REPO_ROOT, 'client', 'tools', 'pin-registry.mjs'), '--rpc', url, '--rpc2', url2, '--registry', registry,
      '--chain', String(CHAIN_ID), '--name', 'PopperRegistry (local rehearsal)', '--source', LABEL]);
    assert(pin.code === 0, 'pin-registry failed: ' + sanitizeLine(pin.stderr, 400));
    const client = join(started.tmp, 'client');
    cpSync(join(REPO_ROOT, 'client'), client, { recursive: true });
    const local2 = JSON.parse(readFileSync(join(client, 'tiers.json'), 'utf8'));
    local2.registries.push({ ...JSON.parse(pin.stdout), forcedInclusionSeconds: F_ASSUMED });
    const tiersPath = join(client, 'tiers.json');
    writeFileSync(tiersPath, JSON.stringify(local2, null, 2));
    assert(parseTiers(local2).registries.length === 1, 'the pinned entry was ignored by the client parser');
    const status = async (id, path) => {
      const r = await run(process.execPath, [join(REPO_ROOT, 'tools', 'popper-cli.mjs'), 'status', id, '--registry', registry, '--rpc', url, '--rpc2', url2,
        '--tiers', path, '--json']);
      assert(r.code === 0, `popper-cli status ${id} failed: ${sanitizeLine(r.stderr, 300)}`);
      return JSON.parse(r.stdout);
    };
    const states = [];
    for (const id of ['1', '2', '3']) {
      const s = await status(id, tiersPath);
      assert(!s.registryFlags.some((f) => f.code === 'UNKNOWN_REGISTRY'), 'the pinned copy does not recognise the registry');
      states.push(s.status.state);
    }
    assert(states.join(',') === 'ACTIVE,FALSIFIED,WITHDRAWN', `unexpected bond states ${states.join(',')}`);
    const unpinned = await status('1', join(REPO_ROOT, 'client', 'tiers.json'));
    assert(unpinned.registryFlags.some((f) => f.code === 'UNKNOWN_REGISTRY'), 'the unpinned tiers.json recognised the registry');
    set('Local pinned client 2-RPC verdict (CONNECTION: GREEN + fail-closed RED)',
      `CLI check only: pinned copy recognises the registry (bonds ${states.join(', ')}), shipped tiers.json does not. Browser banner NOT PERFORMED`);
    runbookNotes.push('Step 6b says to edit tiers.json by hand; the rehearsal inserted the pin-registry entry programmatically and checked it with popper-cli status, not a browser.');
    step('Step 6b: pin-registry entry recognised from a temporary client copy, then removed');
  } catch (e) {
    failure = sanitizeLine(e && e.message ? e.message : String(e), 800);
  } finally {
    cleanup();
    for (const s of signals) process.removeListener(s, onSignal);
  }

  return {
    label: LABEL,
    ok: failure === null,
    failure,
    rows: ROW_FIELDS.map((field) => ({ field, value: values.get(field) ?? 'NOT REACHED' })),
    steps,
    runbookNotes,
  };
}

const USAGE = 'usage: node tools/rehearse-local.mjs [--out <dir>] [--json] [--host 127.0.0.1|localhost]';

/** Creates `dir` and checks both records can be written, so a long run cannot end with nowhere to put its evidence. */
function prepareOut(dir) {
  mkdirSync(dir, { recursive: true }); // throws if a path component is not a directory
  accessSync(dir, constants.W_OK);
  for (const name of ['rehearsal.json', 'rehearsal.md']) {
    // lstat: a dangling symlink also blocks a create-only write
    assert(!lstatSync(join(dir, name), { throwIfNoEntry: false }), `${name} already exists (records are never overwritten)`);
  }
}

export async function main(argv) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (e) {
    console.error(`error: ${e.message}\n${USAGE}`);
    return 2;
  }
  if (args.help) {
    console.log(USAGE);
    return 0;
  }
  if (args.out !== null) {
    try {
      prepareOut(args.out);
    } catch (e) {
      console.error(`error: unusable --out: ${sanitizeLine(e.message, 300)}`);
      return 2;
    }
  }
  try {
    const evidence = await rehearse({ host: args.host, log: (line) => console.error(line) });
    const json = JSON.stringify(evidence, null, 2) + '\n';
    // print first: the evidence and the real failure survive even if writing the files then fails
    process.stdout.write(args.json ? json : toMarkdown(evidence));
    if (!evidence.ok) console.error('error: ' + evidence.failure);
    if (args.out !== null) {
      // create-only: an earlier evidence record is never overwritten
      writeFileSync(join(args.out, 'rehearsal.json'), json, { flag: 'wx' });
      writeFileSync(join(args.out, 'rehearsal.md'), toMarkdown(evidence), { flag: 'wx' });
    }
    return evidence.ok ? 0 : 1;
  } catch (e) {
    console.error('error: ' + sanitizeLine(e && e.message ? e.message : String(e), 300));
    return 1;
  }
}

if (isMain(import.meta.url)) {
  main(process.argv.slice(2)).then((code) => void (process.exitCode = code));
}
