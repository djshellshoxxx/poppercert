// deploy-plan-extensions.e2e.test.mjs - rehearses the extension deployment path on a local Anvil: the plan of
// tools/deploy-plan-extensions.mjs, script/DeployExtensions.s.sol (run and runHuntPool), then the printed
// verify-extension commands, once with CREATE and once with CREATE2. Needs anvil, forge and cast. Licence: MIT.
// Run: node --test tools/deploy-plan-extensions.e2e.test.mjs
//
// The rule: the unset lines, export lines and commands are taken from the text the tool prints and run in bash from the
// repository root, as printed. The only substitutions are these:
//   1. `--account "$DEPLOYER_ACCOUNT"` becomes `--unlocked --sender <anvil account 0>`: no key is used.
//   2. RPC_URL (the config's rpcEnvVar) is the local anvil URL, and RPC_URL_2 a relay to the same node on a second port.
//      On loopback another port counts as another host, so --strict can run. It is of course not an independent source.
//   3. forge files its run record under a temporary directory (FOUNDRY_BROADCAST) instead of broadcast/ in the checkout, so
//      the record paths the plan prints are read from there.
// The other shell variables are filled by following the plan's own "# set NAME:" lines: the contract name forge logs an
// address after, the record file and the popper-cli command are all taken from that text.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile, spawn } from 'node:child_process';

import { toChecksumAddress } from '../client/js/address.js';
import { foundryTestEnv } from './lib/test-env.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(here, '..');
const PLANNER = resolve(here, 'deploy-plan-extensions.mjs');
// Anvil's public default account 0, unlocked in the node.
const SENDER = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';
const DAY = 86_400n;
const BOND = '3'; // an open bond of script/SeedLocal.s.sol
const SALT = '0x' + '07'.repeat(32);

const freePort = () => new Promise((res, rej) => {
  const s = createServer().on('error', rej);
  s.listen(0, '127.0.0.1', () => {
    const { port } = s.address();
    s.close(() => res(port));
  });
});

async function rpc(url, method, params = []) {
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  const j = await r.json();
  if (j.error) throw new Error(`${method}: ${JSON.stringify(j.error)}`);
  return j.result;
}

/** Never execFileSync here: the relay runs in this process and has to answer while a child waits for it. */
const exec = (file, args, env) => new Promise((done) => {
  execFile(file, args, { cwd: ROOT, encoding: 'utf8', env, maxBuffer: 1 << 26, timeout: 300_000 },
    (e, stdout, stderr) => done({ code: e ? e.code ?? 1 : 0, stdout, stderr, all: stdout + stderr }));
});

/** The parts of one target's printed block that a shell runs. */
function printed(text) {
  const lines = text.split('\n').filter((l) => l.startsWith('  ') && !l.startsWith('  #')).map((l) => l.slice(2));
  const pick = (re) => lines.filter((l) => re.test(l));
  return {
    shell: pick(/^(unset|export) /),
    source: Object.fromEntries([...text.matchAll(/^  # set ([A-Z0-9_]+): (.*)$/gm)].map((m) => [m[1], m[2]])),
    forge: pick(/ forge script /),
    build: pick(/ forge build$/),
    verify: pick(/^node tools\/verify-extension\.mjs /),
  };
}

const ready = ['out', 'out-extensions'].every((d) => existsSync(join(ROOT, d)));

test('live: the printed plan deploys both extension targets and its verify-extension commands pass', { skip: !ready && !process.env.CI_REQUIRE_BUILD && 'needs forge build and FOUNDRY_PROFILE=extensions forge build' }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'deploy-plan-ext-e2e-'));
  const records = join(dir, 'broadcast');
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const base = foundryTestEnv({ FOUNDRY_BROADCAST: records });
  const anvil = spawn('anvil', ['--port', String(port), '--silent'], { stdio: 'ignore', env: base });
  const relay = createHttpServer(async (req, res) => {
    const parts = [];
    for await (const p of req) parts.push(p);
    const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: Buffer.concat(parts) });
    res.end(await r.text());
  });
  try {
    for (const until = Date.now() + 20_000; ;) {
      try {
        await rpc(url, 'eth_chainId');
        break;
      } catch (e) {
        if (Date.now() > until) throw e;
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    await new Promise((r) => relay.listen(0, '127.0.0.1', r));
    const env = { ...base, RPC_URL: url };
    const verifyEnv = { ...env, RPC_URL_2: `http://127.0.0.1:${relay.address().port}` };

    const seeded = await exec('forge', ['script', 'script/SeedLocal.s.sol', '--rpc-url', url, '--broadcast'], env);
    assert.equal(seeded.code, 0, seeded.all);
    const seed = JSON.parse(/SEED_JSON=(\{.*\})/.exec(seeded.stdout)[1]);
    const registry = toChecksumAddress(seed.registry.toLowerCase());
    const asset = await exec('cast', ['call', '--rpc-url', url, seed.vaultA, 'asset()(address)'], env);
    assert.equal(asset.code, 0, asset.all);
    const token = toChecksumAddress(asset.stdout.trim().toLowerCase());
    const now = BigInt((await rpc(url, 'eth_getBlockByNumber', ['latest', false])).timestamp);
    const deadline = now + 30n * DAY;

    for (const mode of ['CREATE', 'CREATE2']) {
      await t.test(`${mode}: plan, DeployExtensions, verify-extension`, async (tt) => {
        const salt = mode === 'CREATE2' ? { deploySalt: SALT } : {};
        const config = join(dir, `${mode}.json`);
        writeFileSync(config, JSON.stringify({
          chainId: 31337,
          rpcEnvVar: 'RPC_URL',
          extensions: { deployTrustGate: true, ...salt },
          huntPool: { registry, bondId: BOND, bountyToken: token, deadline: Number(deadline), ...salt },
        }));

        for (const target of ['extensions', 'hunt-pool']) {
          await tt.test(target, async () => {
            const plan = await exec(process.execPath, [PLANNER, '--config', config, '--target', target], env);
            assert.equal(plan.code, 0, plan.all);
            const p = printed(plan.stdout);
            const [dry, broadcast] = p.forge.map((c) => c.replace('--account "$DEPLOYER_ACCOUNT"', `--unlocked --sender ${SENDER}`));
            assert.equal(p.forge.length, 2);
            assert.ok(p.forge.every((c) => c.includes('--account "$DEPLOYER_ACCOUNT"')));

            // Leftovers of an earlier shell, which the printed unset line has to clear: either would change what is deployed.
            const stale = { ...env, DEPLOY_SALT: '0x' + 'ee'.repeat(32), FOUNDRY_OPTIMIZER_RUNS: '1' };
            const shell = (commands, e) => exec('bash', ['-c', ['set -eu', ...p.shell, ...commands].join('\n')], e);
            const simulated = await shell([dry], stale);
            assert.equal(simulated.code, 0, simulated.all);
            const sent = await shell([broadcast], stale);
            assert.equal(sent.code, 0, sent.all);
            assert.match(sent.stdout, new RegExp(`deploy mode: ${mode}\\s*$`, 'm'));

            const recordIn = (source) => JSON.parse(readFileSync(join(records, / broadcast\/(\S+\.json)/.exec(source)[1]), 'utf8'));
            const filled = { ...verifyEnv };
            const instances = target === 'hunt-pool'
              ? [['HuntPool', 'HUNT_POOL']]
              : [['RegistrySolvencyFalsifier', 'SOLVENCY_FALSIFIER'], ['PopperTrustGate', 'TRUST_GATE']];
            for (const [contract, variable] of instances) {
              assert.equal(/ logs after "([A-Za-z]+)"/.exec(p.source[variable])[1], contract);
              const address = new RegExp(`^\\s*${contract} (0x[0-9a-fA-F]{40})\\s*$`, 'm').exec(sent.stdout)?.[1];
              assert.ok(address, `forge did not log an address after ${contract}\n${sent.stdout}`);
              assert.ok(recordIn(p.source[variable]).transactions.some((x) => x.contractAddress?.toLowerCase() === address.toLowerCase()));
              const entry = recordIn(p.source[`${variable}_DEPLOY_TX`]).transactions.filter((x) => x.contractAddress?.toLowerCase() === address.toLowerCase());
              assert.equal(entry.length, 1, `one transaction of the run record created ${contract}`);
              filled[variable] = address;
              filled[`${variable}_DEPLOY_TX`] = entry[0].hash;
            }
            if (target === 'extensions') filled.REGISTRY = registry;
            else {
              const status = await exec('bash', ['-c', /^the "vault" line of: (node tools\/popper-cli\.mjs status .*)$/.exec(p.source.BOND_VAULT)[1]], env);
              assert.equal(status.code, 0, status.all);
              filled.BOND_VAULT = /^\s*vault\s+(0x[0-9a-fA-F]{40})/m.exec(status.stdout)[1];
            }

            assert.deepEqual(p.build, ['FOUNDRY_PROFILE=extensions forge build']);
            const built = await shell(p.build, filled);
            assert.equal(built.code, 0, built.all);
            assert.equal(p.verify.length, instances.length);
            for (const command of p.verify) {
              const r = await shell([command], filled);
              assert.equal(r.code, 0, `${command}\n${r.all}`);
              assert.match(r.stdout, mode === 'CREATE2' ? /\[PASS\] Creation transaction: CREATE2 through the standard factory/ : /\[PASS\] Creation transaction: CREATE by/);
              assert.doesNotMatch(r.stdout, /\[WARN\]|NOT CHECKED/);
              assert.match(r.stdout, /^Result: PASS:/m);
            }

            // One flipped expectation has to fail: the deadline of the pool, the chain for the contracts without immutables.
            const [from, to, why] = target === 'hunt-pool'
              ? [`DEADLINE=${deadline}`, `DEADLINE=${deadline + 1n}`, /\[FAIL\] Expected values: DEADLINE is/]
              : ['--chain 31337', '--chain 1', /\[FAIL\] Sources: wrong chain/];
            assert.ok(p.verify[0].includes(from));
            const flipped = await shell([p.verify[0].replace(from, to)], filled);
            assert.equal(flipped.code, 1, flipped.all);
            assert.match(flipped.stdout, why);
          });
        }
      });
    }
  } finally {
    relay.close();
    relay.closeAllConnections();
    anvil.kill('SIGTERM');
    rmSync(dir, { recursive: true, force: true });
  }
});
