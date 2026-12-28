// readiness-pipeline.e2e.test.mjs - does the output of one testnet-readiness tool get accepted by the next one?
//
// LOCAL ANVIL ONLY. One throwaway chain (chain id 84532, the Base Sepolia number, so the planner and the scripts behave as
// they would there; it is NOT Base Sepolia and nothing here is testnet evidence). The registry and the four Phase-1
// verifiers are deployed by script/Deploy.s.sol from a temporary copy of the project, through anvil's unlocked public test
// accounts, so no key is held and no broadcast/ record lands in the checkout. Chain used by every step below:
//   deploy-plan -> Deploy.s.sol -> build-manifest -> verify-deployment -> deploy-evidence -> pin-registry -> code-check
//   -> target-probe, then the negatives for the chain as a whole.
// The "second endpoint" is a loopback forwarder to the same node: it exercises the two-source code paths and is not an
// independent source. Needs forge, anvil and a `forge build` (out/); skips without them unless CI_REQUIRE_BUILD is set.
// Licence: MIT.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { toChecksumAddress } from '../client/js/address.js';
import { verifyRegistryCode } from '../client/js/code-check.js';
import { parseTiers } from '../client/js/tiers.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CHAIN = 84532;
const MIN_DEP = 5_000_000_000_000_000n;
const MAX_DEP = 1_000_000_000_000_000_000n;
const PHASE1 = ['CanaryPreimageFalsifier', 'KeyCompromiseFalsifier', 'SignedReleaseFalsifier', 'OnChainInvariantFalsifier'];
const VERIFIER_ENV = ['CANARY_VERIFIER', 'KEY_VERIFIER', 'RELEASE_VERIFIER', 'INVARIANT_VERIFIER'];
const PATH = [join(homedir(), '.foundry', 'bin'), process.env.PATH || ''].join(delimiter);

const have = (cmd) => {
  try {
    execFileSync(cmd, ['--version'], { env: { ...process.env, PATH }, stdio: 'ignore' });
    return true;
  } catch (_) {
    return false;
  }
};
const ready = have('forge') && have('anvil') && existsSync(join(ROOT, 'out', 'PopperRegistry.sol', 'PopperRegistry.json'));

/** Built from scratch so no DEPLOY_SALT, FOUNDRY_*, ETH_* or proxy setting of the caller reaches forge or a tool. */
// RUST_LOG=off: Foundry can print a log line after the JSON of `cast send --json` (CI sets the same)
const childEnv = (extra = {}) => ({ HOME: homedir(), PATH, NO_PROXY: '127.0.0.1,localhost', FOUNDRY_OFFLINE: 'true', RUST_LOG: 'off', ...extra });

/** Asynchronous on purpose: the forwarder lives in this process, so a synchronous spawn would starve it. */
const exec = (cmd, args, { cwd = ROOT, env = childEnv() } = {}) => new Promise((res, rej) => {
  execFile(cmd, args, { cwd, env, timeout: 90_000, maxBuffer: 1 << 24 }, (err, stdout, stderr) => {
    if (err && typeof err.code !== 'number') rej(new Error(`${cmd} ${args[0]}: ${err.killed ? 'timed out' : err.code}`));
    else res({ code: err ? err.code : 0, stdout, stderr });
  });
});

/** Run a repository tool the way an operator would. */
const node = (script, args) => exec(process.execPath, [join(ROOT, script), ...args]);

async function toolJson(script, args, code = 0) {
  const r = await node(script, args);
  assert.equal(r.code, code, `${script} exited ${r.code}: ${(r.stderr || r.stdout).slice(-600)}`);
  return { ...r, json: JSON.parse(r.stdout) };
}

const freePort = () => new Promise((res, rej) => {
  const s = createNetServer().on('error', rej);
  s.listen(0, '127.0.0.1', () => {
    const { port } = s.address();
    s.close(() => res(port));
  });
});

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

/**
 * Turn a command line printed by deploy-plan into argv: quoted words stay together, $NAMES are filled in. Leading
 * NAME=value assignments are returned apart as `assigned`, for the child's environment, as a shell would do it. A trailing
 * `> file` is returned apart as `redirect`: the test captures stdout itself instead of running a shell.
 */
function argvOfPrinted(command, vars, program = 'node') {
  const words = command.match(/"[^"]*"|\S+/g).map((w) => w.replace(/^"|"$/g, '').replace(/\$([A-Z_][A-Z0-9_]*)/g, (_, n) => {
    assert.ok(Object.hasOwn(vars, n), `the printed command uses $${n}, which the plan does not list`);
    return vars[n];
  }));
  const assigned = {};
  while (/^[A-Z_][A-Z0-9_]*=/.test(words[0] ?? '')) {
    const word = words.shift();
    assigned[word.slice(0, word.indexOf('='))] = word.slice(word.indexOf('=') + 1);
  }
  assert.equal(words[0], program);
  const at = words.indexOf('>');
  if (at >= 0) assert.equal(words.length, at + 2, 'a redirection ends the command');
  return { assigned, argv: words.slice(1, at < 0 ? undefined : at), redirect: at < 0 ? null : words[at + 1] };
}

/**
 * The two commands the plan prints for after a deployment, as argv. The verify command sends its report to a file and
 * the pin command reads that same file with --report. Here the report lives in the temp directory, so its path is put in.
 */
function followUps(planned, vars) {
  const verify = argvOfPrinted(planned.followUp.verify, vars);
  const pin = argvOfPrinted(planned.followUp.pin, vars);
  assert.equal(verify.argv[0], 'tools/verify-deployment.mjs');
  assert.equal(pin.argv[0], 'client/tools/pin-registry.mjs');
  assert.ok(verify.redirect, 'the printed verify command writes its report to a file');
  assert.equal(pin.argv[pin.argv.indexOf('--report') + 1], verify.redirect, 'both printed commands name the same report file');
  // the evidence bundle counts only the pin tool's JSON answer, so the plan has to print that form and send it to a file
  assert.ok(pin.argv.includes('--json') && pin.redirect, 'the printed pin command writes its JSON answer to a file');
  const swap = (argv, over) => argv.slice(1).map((w, i, all) => (Object.hasOwn(over, all[i - 1]) ? over[all[i - 1]] : w));
  return {
    reportName: verify.redirect,
    /** argv of the printed verify command; `over` replaces the value of the named options */
    verifyArgs: (over = {}) => swap(verify.argv, over),
    /** argv of the printed pin command (it ends in --json); the test captures stdout where the plan names a file */
    pinArgs: (report) => swap(pin.argv, { '--report': report }),
  };
}

test('live: the readiness tools accept each other\'s output on one local chain', { skip: !ready && !process.env.CI_REQUIRE_BUILD && 'needs forge, anvil and out/' }, async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), 'popper-pipeline-'));
  const file = (name, text) => {
    writeFileSync(join(tmp, name), text);
    return join(tmp, name);
  };
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const anvil = spawn('anvil', ['--port', String(port), '--chain-id', String(CHAIN), '--silent'], { cwd: tmp, env: childEnv(), stdio: 'ignore' });
  let server = null;
  let miner = null;
  // t.diagnostic keeps a trimmed transcript in the test output; docs/guides/testnet-readiness.md quotes it.
  const note = (label, text) => t.diagnostic(`${label}: ${String(text).trim().slice(0, 900)}`);
  try {
    const rpc = async (method, params = []) => {
      const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
      const j = await r.json();
      if (j.error) throw new Error(`${method}: ${j.error.message}`);
      return j.result;
    };
    for (const t0 = Date.now(); ; ) {
      try {
        assert.equal(Number(await rpc('eth_chainId')), CHAIN);
        break;
      } catch (e) {
        if (Date.now() - t0 > 15_000) throw new Error('anvil not ready: ' + e.message);
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    // anvil can leave a transaction that arrives while it is mining in the pool, which hangs forge (see rehearse-local.mjs).
    miner = setInterval(async () => {
      try {
        const pool = await rpc('txpool_status');
        if (BigInt(pool.pending) + BigInt(pool.queued) > 0n) await rpc('evm_mine');
      } catch (_) {
        /* node shutting down */
      }
    }, 500);
    server = await startForwarder(url);
    const url2 = `http://127.0.0.1:${server.address().port}`;
    const accounts = (await rpc('eth_accounts')).map(toChecksumAddress);
    const [deployer, feeSink, otherSink] = [accounts[0], accounts[9], accounts[8]];

    const project = join(tmp, 'project');
    for (const part of ['foundry.toml', 'remappings.txt', 'src', 'script', 'extensions', 'lib', 'node_modules/@openzeppelin', 'out', 'cache']) {
      if (existsSync(join(ROOT, part))) cpSync(join(ROOT, part), join(project, part), { recursive: true });
    }
    /**
     * Run a forge command exactly as the plan printed it. The one swap: anvil's unlocked public account stands in for the
     * keystore, so no key is held.
     */
    const forge = async (command, env) => {
      const { assigned, argv } = argvOfPrinted(command, { RPC_URL: url, DEPLOYER_ACCOUNT: 'keystore-name' }, 'forge');
      const at = argv.indexOf('--account');
      assert.ok(at >= 0, 'the printed forge command names an account');
      argv.splice(at, 2, '--unlocked', '--sender', deployer);
      const r = await exec('forge', argv, { cwd: project, env: childEnv({ ...env, ...assigned }) });
      assert.equal(r.code, 0, `forge script failed: ${(r.stderr || r.stdout).slice(-600)}`);
      return r.stdout;
    };
    /** Deploy and read back addresses and transaction hashes, checked against the receipts. */
    const deploy = async (env) => {
      await forge(planned.broadcast.command, env);
      const path = join(project, 'broadcast', 'Deploy.s.sol', String(CHAIN), 'run-latest.json');
      const record = JSON.parse(readFileSync(path, 'utf8'));
      const made = new Map();
      for (const tx of record.transactions) {
        const receipt = await rpc('eth_getTransactionReceipt', [tx.hash]);
        assert.equal(receipt.status, '0x1');
        assert.equal(toChecksumAddress(receipt.contractAddress), toChecksumAddress(tx.contractAddress));
        made.set(tx.contractName, { address: toChecksumAddress(receipt.contractAddress), hash: tx.hash });
      }
      for (const name of ['PopperRegistry', ...PHASE1]) assert.ok(made.has(name), `no ${name} in the broadcast record`);
      return { made, recordPath: path, registry: made.get('PopperRegistry') };
    };

    let planned;
    let dryRunLog;
    let core;
    let vars;
    let follow;
    let strictArgs;
    let goodReport;
    let reportFile;
    let buildCheck;
    let pinEntry;

    await t.test('0. deploy-plan output drives the dry run and the broadcast of Deploy.s.sol', async () => {
      const config = file('config.json', JSON.stringify({
        name: 'Local pipeline', chainId: CHAIN, feeSink, minCommitDeposit: String(MIN_DEP), maxCommitDeposit: String(MAX_DEP),
        allowContractSink: false, rpcEnvVar: 'RPC_URL',
      }));
      const r = await toolJson('tools/deploy-plan.mjs', ['--config', config, '--json']);
      assert.equal(r.json.ok, true);
      planned = r.json.plan;
      assert.equal(planned.unsetEnv[0], 'DEPLOY_SALT');
      assert.ok(planned.unsetEnv.includes('FOUNDRY_EVM_VERSION'));
      assert.equal(planned.broadcast.allowed, true);
      const env = { ...planned.env, ...planned.neutralEnv };
      // the operator's shell still names another profile: the printed commands must build the default one all the same
      env.FOUNDRY_PROFILE = 'realvault';
      dryRunLog = await forge(planned.dryRun.command, env);
      assert.equal(Number(await rpc('eth_blockNumber')), 0, 'the dry run sent a transaction');
      core = await deploy(env);
      note('plan env', JSON.stringify(env));
      note('deployed', [...core.made].map(([n, d]) => `${n} ${d.address}`).join(', '));
      vars = { RPC_URL: url, RPC_URL_2: url2, REGISTRY: core.registry.address, DEPLOY_TX: core.registry.hash };
      PHASE1.forEach((n, i) => (vars[VERIFIER_ENV[i]] = core.made.get(n).address));
    });

    await t.test('a. build-manifest --check passes', async () => {
      const r = await toolJson('tools/build-manifest.mjs', ['--check', '--json']);
      assert.equal(r.json.ok, true);
      buildCheck = file('build-check.json', r.stdout);
      note('build-manifest', r.stdout);
    });

    await t.test('b. the verify command printed by the plan, with --deploy-tx and --fee-sink-kind, is strictOk', async () => {
      follow = followUps(planned, vars);
      strictArgs = follow.verifyArgs();
      // run as printed: the plan itself must carry the strict flags, nothing is added here
      for (const flag of ['--deploy-tx', '--fee-sink-kind', '--strict', '--json']) assert.ok(strictArgs.includes(flag), `the printed verify command has no ${flag}`);
      assert.equal(strictArgs[strictArgs.indexOf('--fee-sink-kind') + 1], 'eoa');
      const r = await toolJson('tools/verify-deployment.mjs', strictArgs);
      goodReport = r.json;
      assert.equal(goodReport.strictOk, true);
      assert.deepEqual(goodReport.warnings, []);
      assert.equal(goodReport.failed, 0);
      assert.equal(goodReport.summary.chainId, String(CHAIN));
      assert.equal(goodReport.summary.sources, 2);
      assert.equal(goodReport.summary.registry.toLowerCase(), core.registry.address.toLowerCase());
      assert.match(goodReport.summary.registryCodehash, /^0x[0-9a-f]{64}$/);
      assert.equal(goodReport.summary.feeSink.kind, 'eoa');
      assert.equal(goodReport.summary.deployment.mode, 'CREATE');
      assert.equal(goodReport.summary.artifacts.pinned, true);
      reportFile = file(follow.reportName, r.stdout);
      note('verify-deployment', `strictOk=${goodReport.strictOk} checks=${goodReport.checks.map((c) => `${c.id}:${c.ok}`).join(' ')}`);
    });

    await t.test('c. deploy-evidence takes the report as it is, and a changed stored file fails verify', async () => {
      const dir = join(tmp, 'bundle');
      const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim();
      const tool = 'tools/deploy-evidence.mjs';
      await toolJson(tool, ['init', '--dir', dir, '--commit', commit, '--chain', String(CHAIN), '--registry', core.registry.address, '--json']);
      const add = async (role, path) => (await toolJson(tool, ['add', '--dir', dir, '--role', role, path, '--json'])).json;
      const added = await add('deployment-report', reportFile);
      assert.equal(added.record.role, 'deployment-report');
      // the other outputs an operator would file next to it
      await add('build-check', buildCheck);
      await add('dry-run-log', file('dry-run.txt', dryRunLog));
      const last = await add('broadcast-receipts', core.recordPath);
      const verified = (await toolJson(tool, ['verify', '--dir', dir, '--json'])).json;
      assert.equal(verified.ok, true);
      assert.equal(verified.records, 4);
      assert.equal(verified.head, last.head);
      const headed = (await toolJson(tool, ['verify', '--dir', dir, '--head', last.head, '--json'])).json;
      assert.equal(headed.headChecked, true);
      await toolJson(tool, ['verify', '--dir', dir, '--head', '0'.repeat(64), '--json'], 1);
      const status = (await toolJson(tool, ['status', '--dir', dir, '--json'])).json;
      const row = status.decisions.find((d) => d.id === 'verification-and-pinning');
      assert.equal(row.state, 'open');
      assert.ok(!row.missing.some((m) => m.role === 'deployment-report' || m.role === 'broadcast-receipts'));
      assert.ok(row.missing.some((m) => m.role === 'pin-check'));
      note('evidence status', status.decisions.map((d) => `${d.id}=${d.state}`).join(', '));
      note('evidence head', last.head);

      const copy = join(tmp, 'bundle-tampered');
      cpSync(dir, copy, { recursive: true });
      const stored = join(copy, 'evidence', readdirSync(join(copy, 'evidence')).find((n) => n.includes('deployment-report')));
      const original = readFileSync(stored, 'utf8');
      const changed = original.replace(/("strictOk":\s*)true/, '$1false');
      assert.notEqual(changed, original);
      writeFileSync(stored, changed);
      const broken = (await toolJson(tool, ['verify', '--dir', copy, '--head', last.head, '--json'], 1)).json;
      assert.ok(broken.problems.some((p) => p.kind === 'modified'));
      note('tampered bundle', broken.problems.map((p) => `${p.kind} ${p.detail}`).join('; '));
    });

    await t.test('d. pin-registry accepts that report and refuses a failed one; the client parses the entry', async () => {
      // the command as the plan prints it: the JSON answer, with the entry inside
      const wrapped = await node('client/tools/pin-registry.mjs', follow.pinArgs(reportFile));
      assert.equal(wrapped.code, 0, wrapped.stderr);
      const answer = JSON.parse(wrapped.stdout);
      assert.equal(answer.ok, true);
      assert.equal(answer.reportChecked, true);
      // without --json the tool prints the bare entry, which is the same entry
      const r = await node('client/tools/pin-registry.mjs', follow.pinArgs(reportFile).filter((w) => w !== '--json'));
      assert.equal(r.code, 0, r.stderr);
      pinEntry = JSON.parse(r.stdout);
      assert.deepEqual(answer.entry, pinEntry);
      assert.equal(pinEntry.address, core.registry.address);
      assert.equal(pinEntry.chainId, CHAIN);
      assert.equal(pinEntry.codehash, goodReport.summary.registryCodehash);
      assert.equal(pinEntry.audited, false);
      assert.match(r.stderr, /matches the strict deployment report/);
      note('pin-registry stderr', r.stderr);
      note('pin entry', r.stdout);

      const tiers = JSON.parse(readFileSync(join(ROOT, 'client', 'tiers.json'), 'utf8'));
      tiers.registries = [...(tiers.registries ?? []), pinEntry];
      const parsed = parseTiers(tiers);
      assert.ok(JSON.stringify(parsed, (_, v) => (v instanceof Map ? [...v] : typeof v === 'bigint' ? String(v) : v)).toLowerCase()
        .includes(core.registry.address.toLowerCase()), 'the client dropped the pin entry');

      // the entry goes back into the bundle from step c: the bare entry is kept but not counted, the --json output counts
      const bundle = join(tmp, 'bundle');
      const addPin = async (name, text) => (await toolJson('tools/deploy-evidence.mjs', ['add', '--dir', bundle, '--role', 'pin-check', file(name, text), '--json'])).json;
      const pinning = async () => {
        const status = (await toolJson('tools/deploy-evidence.mjs', ['status', '--dir', bundle, '--json'])).json;
        const row = status.decisions.find((d) => d.id === 'verification-and-pinning');
        return { missing: row.missing.map((m) => m.role), notCounted: status.notCounted };
      };
      assert.equal((await addPin('pin-entry.json', r.stdout)).record.role, 'pin-check');
      const bare = await pinning();
      assert.ok(bare.missing.includes('pin-check'));
      assert.match(bare.notCounted[0].reason, /bare entry does not show/);
      await addPin('pin-check.json', wrapped.stdout);
      const counted = await pinning();
      // the build check filed in step c is the real tool's output, so only the bare entry is left uncounted
      assert.ok(!counted.missing.includes('pin-check') && !counted.missing.includes('build-check'));
      assert.deepEqual(counted.notCounted.map((n) => n.role), ['pin-check']);

      // one failed check in an otherwise clean-looking report
      const doctored = structuredClone(goodReport);
      doctored.checks[doctored.checks.length - 1].ok = false;
      const bad = await node('client/tools/pin-registry.mjs', follow.pinArgs(file('one-failed.json', JSON.stringify(doctored))));
      assert.equal(bad.code, 1);
      assert.deepEqual(Object.keys(JSON.parse(bad.stdout)), ['ok', 'error'], 'a refusal carries no entry');
      assert.equal(JSON.parse(bad.stdout).ok, false);
      assert.match(bad.stderr, /it has a failed check/);
      // and filed as pin-check, the refusal is kept and not counted
      await addPin('pin-refused.json', bad.stdout);
      const after = await pinning();
      assert.ok(!after.missing.includes('pin-check'));
      assert.equal(after.notCounted.filter((n) => n.role === 'pin-check').length, 2);
    });

    await t.test('e. the node\'s runtime code passes verifyRegistryCode with the constructor values', async () => {
      const code = await rpc('eth_getCode', [core.registry.address, 'latest']);
      const r = verifyRegistryCode(code, goodReport.summary.registryCodehash);
      assert.equal(r.ok, true, r.code);
      assert.equal(r.codeHashChecked, true);
      assert.deepEqual(r.immutables, { feeSink: feeSink.toLowerCase(), minCommitDeposit: MIN_DEP, maxCommitDeposit: MAX_DEP });
    });

    await t.test('f. target-probe fails on a local node, and deploy-evidence refuses that report as probe evidence', async () => {
      const r = await node('tools/target-probe.mjs', ['--rpc', url, '--rpc2', url2, '--chain', String(CHAIN), '--registry', core.registry.address,
        '--account', feeSink, '--json']);
      const probe = JSON.parse(r.stdout);
      assert.equal(probe.tool, 'target-probe');
      assert.equal(probe.chainId, String(CHAIN));
      const failed = probe.items.filter((i) => i.result === 'fail').map((i) => i.id);
      note('target-probe', `exit=${r.code} counts=${JSON.stringify(probe.counts)} failed=${failed.join(',') || 'none'}`);
      for (const i of probe.items.filter((x) => x.result === 'fail')) note(`  ${i.id}`, i.detail);
      // A plain anvil has no L1Block predeploy, which a chain with this id is expected to have.
      assert.ok(failed.includes('opstack.l1block'));
      assert.equal(probe.ok, false);
      assert.equal(r.code, 1);

      const dir = join(tmp, 'bundle');
      const probeFile = file('probe.json', r.stdout);
      const refused = await toolJson('tools/deploy-evidence.mjs', ['add', '--dir', dir, '--role', 'target-probe-report', probeFile, '--json'], 1);
      assert.match(refused.json.error, /refused as target-probe-report: the probe has failed items/);
      note('evidence refusal', refused.json.error);
      // it can still be kept, without counting for any readiness row
      await toolJson('tools/deploy-evidence.mjs', ['add', '--dir', dir, '--role', 'note', probeFile, '--json']);
    });

    await t.test('g. a wrong --deploy-tx fails the strict run, and pin-registry refuses that report', async () => {
      const wrong = [['another real transaction', core.made.get(PHASE1[0]).hash], ['an unknown hash', '0x' + '11'.repeat(32)]];
      for (const [label, hash] of wrong) {
        const r = await toolJson('tools/verify-deployment.mjs', follow.verifyArgs({ '--deploy-tx': hash }), 1);
        assert.equal(r.json.strictOk, false, label);
        assert.deepEqual(r.json.checks.filter((c) => !c.ok).map((c) => c.id), ['deploy_tx'], label);
        note(`wrong tx (${label})`, r.json.checks.find((c) => c.id === 'deploy_tx').detail);
        const pinned = await node('client/tools/pin-registry.mjs', follow.pinArgs(file('wrong-tx.json', r.stdout)));
        assert.equal(pinned.code, 1);
        assert.deepEqual(Object.keys(JSON.parse(pinned.stdout)), ['ok', 'error'], 'a refusal carries no entry');
        assert.match(pinned.stderr, /strictOk is not true/);
      }
    });

    await t.test('g. a second registry with another fee sink does not pass anything pinned to the first', async () => {
      const second = await deploy({ ...planned.env, ...planned.neutralEnv, FEE_SINK: otherSink });
      assert.notEqual(second.registry.address, core.registry.address);
      const secondVars = { ...vars, REGISTRY: second.registry.address, DEPLOY_TX: second.registry.hash };
      PHASE1.forEach((n, i) => (secondVars[VERIFIER_ENV[i]] = second.made.get(n).address));

      // the approved plan still names the first sink, so the strict run of the second deployment fails
      const followSecond = followUps(planned, secondVars);
      const against = await toolJson('tools/verify-deployment.mjs', followSecond.verifyArgs(), 1);
      assert.equal(against.json.strictOk, false);
      assert.deepEqual(against.json.checks.filter((c) => !c.ok).map((c) => c.id), ['constants_and_immutables', 'deploy_tx']);
      note('second registry vs the plan', against.json.checks.filter((c) => !c.ok).map((c) => `${c.id}: ${c.detail}`).join(' | '));

      // the first report does not pin the second address
      const pinned = await node('client/tools/pin-registry.mjs', followSecond.pinArgs(reportFile));
      assert.equal(pinned.code, 1);
      assert.deepEqual(Object.keys(JSON.parse(pinned.stdout)), ['ok', 'error'], 'a refusal carries no entry');
      assert.match(pinned.stderr, /different deployment \(registry address, registry code hash mismatch\)/);
      note('second registry pin', pinned.stderr);

      // even a clean report of the second one (verified against its own sink) does not fit the first one's bundle
      const clean = await toolJson('tools/verify-deployment.mjs', followSecond.verifyArgs({ '--fee-sink': otherSink }));
      assert.equal(clean.json.strictOk, true);
      const refused = await toolJson('tools/deploy-evidence.mjs', ['add', '--dir', join(tmp, 'bundle'), '--role', 'deployment-report',
        file('second.json', clean.stdout), '--json'], 1);
      assert.match(refused.json.error, /it is for a different registry/);
    });
  } finally {
    clearInterval(miner);
    server?.closeAllConnections();
    server?.close();
    anvil.kill('SIGKILL');
    rmSync(tmp, { recursive: true, force: true });
  }
});
