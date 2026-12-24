// solvency-witness.e2e.test.mjs - live anvil test: seed script/SeedLocal.s.sol, deploy RegistrySolvencyFalsifier from
// out-extensions, show no shortfall, force one, build the witness, and falsify the dogfood bond with the printed commands.
// Run: node --test tools/solvency-witness.e2e.test.mjs (needs anvil, forge, cast; forge compiles the contracts itself).
// Licence: MIT.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { createServer } from 'node:net';

import { main, FN_IS_FALSIFIED } from './solvency-witness.mjs';
import { encodeCall, decodeOutputs, encode } from '../client/js/abi.js';
import { keccak256Hex } from '../client/js/keccak.js';
import { bytesToHex, hexToBytes } from '../client/js/bytes.js';
import { PLACEHOLDER_RPC } from '../client/js/claimant.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ENV = { ...process.env, PATH: `${process.env.HOME}/.foundry/bin:${process.env.PATH || ''}` };
// Anvil's public default accounts (worthless outside a local node).
const PK_CLAIMANT = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const PK_HUNTER = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
const HUNTER = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
const DEPOSIT = 10n ** 15n; // MIN_COMMIT_DEPOSIT of the seeded registry

const freePort = () => new Promise((res, rej) => {
  const s = createServer();
  s.on('error', rej);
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

test('solvency witness live: healthy, forced share and ETH shortfalls, and a real falsification of the dogfood bond', async (t) => {
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const dir = mkdtempSync(join(tmpdir(), 'solvency-e2e-'));
  const anvil = spawn('anvil', ['--port', String(port), '--silent'], { stdio: 'ignore', env: ENV });
  t.after(() => {
    anvil.kill();
    rmSync(dir, { recursive: true, force: true });
  });
  for (let i = 0; ; i++) {
    try {
      await rpc(url, 'eth_chainId');
      break;
    } catch (e) {
      if (i > 200) throw e;
      await new Promise((r) => setTimeout(r, 50));
    }
  }

  const sh = (cmd, args) => execFileSync(cmd, args, { cwd: ROOT, env: ENV, encoding: 'utf8', maxBuffer: 1 << 26 });
  const cast = (args, key) => sh('cast', ['send', '--rpc-url', url, '--private-key', key, '--json', ...args]);
  execFileSync('forge', ['build'], { cwd: ROOT, env: { ...ENV, FOUNDRY_PROFILE: 'extensions' }, stdio: 'ignore' });
  const seedOut = sh('forge', ['script', 'script/SeedLocal.s.sol', '--rpc-url', url, '--broadcast']);
  const seed = JSON.parse(seedOut.split('SEED_JSON=')[1].split('\n')[0]);
  const artifact = JSON.parse(readFileSync(join(ROOT, 'out-extensions/RegistrySolvencyFalsifier.sol/RegistrySolvencyFalsifier.json'), 'utf8'));
  const verifier = JSON.parse(cast(['--create', artifact.bytecode.object], PK_CLAIMANT)).contractAddress;

  // The dogfood bond: claimParams pins this registry and vault A.
  const claim = bytesToHex(encode([{ type: 'address' }, { type: 'address' }], [seed.registry, seed.vaultA]));
  cast([seed.registry, 'createBond((address,address,bytes,bytes32,string,uint40,uint16,uint96,uint256,uint256))',
    `(${seed.vaultA},${verifier},${claim},${keccak256Hex(new TextEncoder().encode('dogfood'))},ipfs://dogfood,1209600,0,${DEPOSIT},1000000000,0)`,
    '--gas-limit', '3000000'], PK_CLAIMANT);
  const bondId = String(BigInt(seed.bondCount) + 1n);

  const run = async (ledger, out, extra = []) => {
    let stdout = '';
    let stderr = '';
    const code = await main(['--rpc', url, '--registry', seed.registry, ...ledger, '--from-block', '0', '--bond', bondId,
      '--out', join(dir, out), '--json', ...extra], { stdout: (s) => (stdout += s), stderr: (s) => (stderr += s) });
    return { code, stderr, report: stdout ? JSON.parse(stdout) : null, path: join(dir, out) };
  };
  const isFalsified = async (proof) => {
    const data = encodeCall(FN_IS_FALSIFIED, [claim, proof]);
    return decodeOutputs(FN_IS_FALSIFIED, await rpc(url, 'eth_call', [{ to: verifier, data }, 'latest']))[0];
  };
  const shares = ['--vault', seed.vaultA];
  const eth = ['--eth'];

  // Healthy: both ledgers, including bond yield fee shares and the seeded open commit.
  const healthyShares = await run(shares, 'h1.hex');
  assert.equal(healthyShares.code, 0, healthyShares.stderr);
  assert.equal(healthyShares.report.surplus, '0');
  assert.equal(healthyShares.report.coverage.coversDeployment, true);
  const healthyEth = await run(eth, 'h2.hex');
  assert.equal(healthyEth.code, 0, healthyEth.stderr);
  assert.equal(healthyEth.report.liabilities, String(10n ** 16n));
  assert.equal(healthyEth.report.coverage.openCommits, 1);

  // Force a share shortfall: MockVault.balanceOf is mapping slot 4.
  const slot = keccak256Hex(hexToBytes('0x' + seed.registry.slice(2).toLowerCase().padStart(64, '0') + '4'.padStart(64, '0')));
  const original = await rpc(url, 'eth_getStorageAt', [seed.vaultA, slot, 'latest']);
  assert.equal(BigInt(original), BigInt(healthyShares.report.balance), 'balanceOf slot');
  const setShares = (v) => rpc(url, 'anvil_setStorageAt', [seed.vaultA, slot, '0x' + BigInt(v).toString(16).padStart(64, '0')]);
  await setShares(BigInt(original) / 2n);
  await rpc(url, 'evm_mine');
  const short = await run(shares, 'shares.hex', ['--local-rpc', url]);
  assert.equal(short.code, 3, short.stderr);
  assert.equal(short.report.witness.simulated, true);
  assert.equal(statSync(short.path).mode & 0o777, 0o600);
  const shareProof = readFileSync(short.path, 'utf8').trim();
  assert.equal(await isFalsified(shareProof), true);
  await setShares(original);
  assert.equal(await isFalsified(shareProof), false, 'healthy state: the same witness proves nothing');
  assert.ok(!short.report.notes.some((n) => n.startsWith('WARNING')), 'the real verifier matches client/tiers.json');

  // The printed instructions, run literally: fork the pinned block, then re-run after the head has moved.
  await setShares(BigInt(original) / 2n);
  await rpc(url, 'evm_mine');
  const first = await run(shares, 'first.hex');
  assert.equal(first.code, 3, first.stderr);
  const [forkCmd, rerunCmd] = first.report.commands.map((c) => c.command);
  await setShares(BigInt(original) / 4n);
  await rpc(url, 'evm_mine');
  const forkPort = String(await freePort());
  const forkArgs = forkCmd.replace(PLACEHOLDER_RPC, url).replace('--port 8545', `--port ${forkPort}`).split(' ');
  assert.equal(forkArgs.shift(), 'anvil');
  const fork = spawn('anvil', [...forkArgs, '--silent'], { stdio: 'ignore', env: ENV });
  t.after(() => fork.kill());
  for (let i = 0; ; i++) {
    try {
      await rpc(`http://127.0.0.1:${forkPort}`, 'eth_chainId');
      break;
    } catch (e) {
      if (i > 200) throw e;
      await new Promise((r) => setTimeout(r, 50));
    }
  }
  const rerunLocal = rerunCmd.replace(PLACEHOLDER_RPC, url).replace(':8545', `:${forkPort}`).replace(/--out \S+/, `--out ${join(dir, 'rerun.hex')}`);
  const rerun = spawnSync('bash', ['-c', `${rerunLocal} --json`], { cwd: ROOT, env: ENV, encoding: 'utf8' });
  assert.equal(rerun.status, 3, rerun.stderr);
  assert.equal(JSON.parse(rerun.stdout).witness?.simulated, true, rerun.stdout);
  await setShares(original);
  await rpc(url, 'evm_mine');

  // Force an ETH shortfall below the commit-deposit floor: found, but not provable.
  const ethBalance = BigInt(healthyEth.report.balance);
  await rpc(url, 'anvil_setBalance', [seed.registry, '0x' + (ethBalance - DEPOSIT / 2n).toString(16)]);
  await rpc(url, 'evm_mine');
  const belowFloor = await run(eth, 'floor.hex');
  assert.equal(belowFloor.code, 3, belowFloor.stderr);
  assert.equal(belowFloor.report.witness, null);

  await rpc(url, 'anvil_setBalance', [seed.registry, '0x0']);
  await rpc(url, 'evm_mine');
  const shortEth = await run(eth, 'eth.hex', ['--local-rpc', url]);
  assert.equal(shortEth.code, 3, shortEth.stderr);
  assert.equal(shortEth.report.witness.simulated, true);
  const ethProof = readFileSync(shortEth.path, 'utf8').trim();
  assert.equal(await isFalsified(ethProof), true);
  await rpc(url, 'anvil_setBalance', [seed.registry, '0x' + ethBalance.toString(16)]);
  assert.equal(await isFalsified(ethProof), false);

  // End to end: the printed hunter commit command (popper-cli), then reveal, falsifies the dogfood bond for ETH.
  await rpc(url, 'anvil_setBalance', [seed.registry, '0x0']);
  const printed = shortEth.report.commands.at(-1).command;
  const backup = join(dir, 'backup.json');
  const local = printed.replace(PLACEHOLDER_RPC, url).replace('<yourAddress>', HUNTER).replace('<new-backup.json>', backup);
  const cli = spawnSync('bash', ['-c', local], { cwd: ROOT, env: ENV, encoding: 'utf8' });
  assert.equal(cli.status, 0, cli.stderr);
  const send = (stdout) => {
    const script = join(dir, 'cmd.sh');
    const lines = stdout.split('\n').filter((l) => l && !l.startsWith('#') && l.startsWith('cast '));
    assert.equal(lines.length, 1, stdout);
    writeFileSync(script, lines[0].replace(PLACEHOLDER_RPC, url).replace('--account <keystore>', `--private-key ${PK_HUNTER}`));
    sh('bash', [script]);
  };
  send(cli.stdout);
  await rpc(url, 'evm_increaseTime', [601]);
  await rpc(url, 'evm_mine');
  const reveal = spawnSync('node', ['tools/popper-cli.mjs', 'hunter', 'reveal', '--backup', backup, '--rpc', url], { cwd: ROOT, env: ENV, encoding: 'utf8' });
  assert.equal(reveal.status, 0, reveal.stderr);
  send(reveal.stdout);
  const state = sh('cast', ['call', seed.registry, 'isChallenged(uint256)(bool)', bondId, '--rpc-url', url]).trim();
  assert.equal(state, 'false');
  // The slash only moved the bond's shares into credits: still no shortfall. The bond itself can no longer be named.
  let out = '';
  const after = await main(['--rpc', url, '--registry', seed.registry, ...shares, '--from-block', '0', '--json'], { stdout: (s) => (out += s) });
  assert.equal(after, 0, out);
  assert.equal(JSON.parse(out).surplus, '0');
  const gone = await run(shares, 'gone.hex');
  assert.equal(gone.code, 1);
  assert.match(gone.stderr, /FALSIFIED/);
});
