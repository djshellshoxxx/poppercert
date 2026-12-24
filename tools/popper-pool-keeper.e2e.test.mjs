// popper-pool-keeper.e2e.test.mjs - live Anvil walk of a real HuntPool: pledge, commit, maturity, deadline, resolve and refund,
// checking what the scan says is due at each step and that the commit lookup finds the nonce. The scan's printed commands are
// executed (only the placeholder RPC and `--account <keystore>` are swapped). No reveal is made anywhere. Needs anvil, forge,
// cast on PATH (builds the extensions profile itself). Licence: MIT.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { createServer } from 'node:net';

import { decodeOutputs } from '../client/js/abi.js';
import { REGISTRY_ABI } from '../client/js/registry-abi.js';

const here = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(here, '..');
const CLI = resolve(here, 'popper-pool-keeper.mjs');
const ENV = { ...process.env, PATH: `${process.env.HOME}/.foundry/bin:${process.env.PATH || ''}` };

// Anvil's public default accounts (worthless outside a local node).
const PK_PLEDGER = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const PK_HUNTER = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
const NONCE = '0x' + '07'.repeat(32);
const DEPOSIT = '10000000000000000';

const freePort = () => new Promise((res, rej) => {
  const s = createServer().on('error', rej);
  s.listen(0, '127.0.0.1', () => {
    const { port } = s.address();
    s.close(() => res(port));
  });
});

test('live: due actions through pledge, commit, deadline and refund, and the commit lookup', async () => {
  execFileSync('forge', ['build'], { cwd: ROOT, stdio: 'ignore', env: { ...ENV, FOUNDRY_PROFILE: 'extensions' } });
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const anvil = spawn('anvil', ['--port', String(port), '--silent'], { stdio: 'ignore', env: ENV });
  try {
    const cast = (...a) => execFileSync('cast', [...a, '--rpc-url', url], { encoding: 'utf8', env: ENV, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    const until = Date.now() + 20_000;
    for (;;) {
      try {
        cast('chain-id');
        break;
      } catch (e) {
        if (Date.now() > until) throw e;
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    const seedOut = execFileSync('forge', ['script', 'script/SeedLocal.s.sol', '--rpc-url', url, '--broadcast'], { cwd: ROOT, encoding: 'utf8', env: ENV, maxBuffer: 1 << 26 });
    const seed = JSON.parse(/SEED_JSON=(\{.*\})/.exec(seedOut)[1]);
    const { registry: REG, vaultA: VAULT, claimant: PLEDGER, hunter: HUNTER } = seed;
    const call = (...a) => cast('call', ...a);
    const send = (pk, ...a) => cast('send', ...a, '--private-key', pk);
    const warp = (seconds) => {
      cast('rpc', 'evm_increaseTime', String(seconds));
      cast('rpc', 'evm_mine');
    };
    const now = () => Number(cast('block', 'latest', '--field', 'timestamp'));
    const USD = call(VAULT, 'asset()(address)');
    const balance = () => BigInt(call(USD, 'balanceOf(address)(uint256)', PLEDGER).split(' ')[0]);

    const deploy = (lifetime) => {
      const code = JSON.parse(readFileSync(join(ROOT, 'out-extensions', 'HuntPool.sol', 'HuntPool.json'), 'utf8')).bytecode.object;
      const args = execFileSync('cast', ['abi-encode', 'f(address,uint256,address,uint40)', REG, '1', USD, String(now() + lifetime)], { encoding: 'utf8', env: ENV }).trim();
      const receipt = JSON.parse(execFileSync('cast', ['send', '--rpc-url', url, '--private-key', PK_PLEDGER, '--json', '--create', code + args.slice(2)], { encoding: 'utf8', env: ENV }));
      return receipt.contractAddress;
    };
    const pool = deploy(3600);

    const keeper = (args) => {
      const r = spawnSync(process.execPath, [CLI, ...args, '--rpc', url, '--chain', '31337', '--json'], { encoding: 'utf8', env: ENV });
      assert.equal(r.status, 0, `popper-pool-keeper ${args[0]} -> ${r.status}: ${r.stderr}${r.stdout}`);
      return JSON.parse(r.stdout);
    };
    const scan = (p = pool) => keeper(['scan', '--pools', p, '--registry', REG, '--accounts', `${PLEDGER},${HUNTER}`, '--from-block', '0', '--unsigned']).pools[0];
    const due = (s) => s.actions.map((a) => `${a.kind} ${a.action}`);
    const execute = (entry, pk) => {
      const script = entry.command.replace('https://rpc.example.org', url).replace('--account <keystore>', `--private-key ${pk}`);
      assert.ok(script !== entry.command && !script.includes('<'), entry.command);
      const out = execFileSync('bash', ['-c', script], { encoding: 'utf8', env: ENV });
      assert.match(out, /^status\s+1 \(success\)/m, script);
    };

    // pledge
    send(PK_PLEDGER, USD, 'approve(address,uint256)', pool, '500');
    send(PK_PLEDGER, pool, 'pledge(uint256)', '500');
    let s = scan();
    assert.deepEqual([s.phase, s.actions, s.reveals], ['OPEN', [], []]);

    // commit (an arbitrary hash: nothing here can or should be revealed)
    send(PK_HUNTER, pool, 'commitChallenge(bytes32,bytes32)', NONCE, '0x' + '31'.repeat(32), '--value', DEPOSIT, '--gas-limit', '2000000');
    s = scan();
    assert.deepEqual([s.actions, s.reveals], [[], []]);
    assert.match(s.later.join(), /maturing/);
    const found = keeper(['commits', '--pool', pool, '--committer', HUNTER, '--from-block', '0']).commits;
    assert.equal(found.length, 1);
    assert.equal(found[0].commitNonce, NONCE);
    assert.equal(found[0].escrow, call(pool, 'escrowOf(address,bytes32)(address)', HUNTER, NONCE));
    assert.equal(found[0].depositWei, DEPOSIT);
    assert.deepEqual(keeper(['commits', '--pool', pool, '--committer', PLEDGER, '--from-block', '0']).commits, []);

    // mature: one line naming popper-pools, nothing printable
    warp(601);
    s = scan();
    assert.deepEqual(s.actions, []);
    assert.equal(s.reveals.length, 1);
    assert.match(s.reveals[0].line, /node tools\/popper-pools\.mjs hunt reveal --backup <backup\.json>$/);

    // deadline and reveal window over: the burn is optional, the pledge is refundable
    warp(86_400 + 3600);
    s = scan();
    assert.equal(s.phase, 'REFUND');
    assert.deepEqual(due(s), ['due refundPledge', 'optional resolveCommit']);
    assert.deepEqual(s.reveals, []);
    const before = balance();
    execute(s.actions[0], PK_PLEDGER);
    assert.equal(balance(), before + 500n);
    s = scan();
    assert.deepEqual(due(s), ['optional resolveCommit']);
    execute(s.actions[0], PK_PLEDGER);
    assert.deepEqual(scan().actions, []);

    // refund path for a deposit: the verifier code changes, so the commit resolves back to the hunter
    const second = deploy(3600);
    send(PK_HUNTER, second, 'commitChallenge(bytes32,bytes32)', NONCE, '0x' + '32'.repeat(32), '--value', DEPOSIT, '--gas-limit', '2000000');
    const [{ verifier }] = decodeOutputs(REGISTRY_ABI.find((f) => f.name === 'getBond'), call(REG, 'getBond(uint256)', '1'));
    cast('rpc', 'anvil_setCode', verifier, '0x60006000fd');
    // The popper-pools commands that `commits` suggests are real ones, with the values it found.
    const suggested = (verb) => {
      const r = spawnSync(process.execPath, [CLI, 'commits', '--pool', second, '--committer', HUNTER, '--from-block', '0', '--rpc', url], { encoding: 'utf8', env: ENV });
      const line = r.stdout.split('\n').find((l) => l.includes(`popper-pools.mjs hunt ${verb} `));
      const args = line.slice(line.indexOf('tools/')).replace('<url>', url).split(' ');
      const run = spawnSync(process.execPath, args, { cwd: ROOT, encoding: 'utf8', env: ENV });
      assert.equal(run.status, 0, `${line}\n${run.stdout}${run.stderr}`);
    };
    suggested('resolve');
    s = scan(second);
    assert.deepEqual(due(s), ['due resolveCommit']);
    assert.equal(s.actions[0].tx.to.toLowerCase(), second.toLowerCase());
    execute(s.actions[0], PK_PLEDGER);
    s = scan(second);
    assert.deepEqual(due(s), ['due withdrawEth']);
    suggested('withdraw-eth');
    execute(s.actions[0], PK_HUNTER);
    assert.deepEqual(scan(second).actions, []);
  } finally {
    anvil.kill('SIGTERM');
  }
});
