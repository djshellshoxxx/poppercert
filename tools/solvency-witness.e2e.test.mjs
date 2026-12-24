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

import { main, FN_IS_FALSIFIED, encodeProof } from './solvency-witness.mjs';
import { encodeCall, decodeOutputs, encode } from '../client/js/abi.js';
import { keccak256Hex } from '../client/js/keccak.js';
import { bytesToHex, hexToBytes } from '../client/js/bytes.js';
import { PLACEHOLDER_RPC } from '../client/js/claimant.js';
import { REGISTRY_ABI } from '../client/js/registry-abi.js';
import { STATE } from '../client/js/metrics.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ENV = { ...process.env, PATH: `${process.env.HOME}/.foundry/bin:${process.env.PATH || ''}` };
// Anvil's public default accounts (worthless outside a local node).
const PK_CLAIMANT = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const PK_HUNTER = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
const HUNTER = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
const DEPOSIT = 10n ** 15n; // MIN_COMMIT_DEPOSIT of the seeded registry
const PK_THIRD = '0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a';
const THIRD = '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC';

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

test('solvency witness live: protective entries survive skimYield and settle during maturity; a bare witness does not', async (t) => {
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
  const cast = (args, key) => sh('cast', ['send', '--rpc-url', url, '--private-key', key, '--json', '--gas-limit', '3000000', ...args]);
  const read = (to, signature, ...args) => sh('cast', ['call', to, signature, ...args, '--rpc-url', url]).trim();
  const warp = async (seconds) => {
    await rpc(url, 'evm_increaseTime', [seconds]);
    await rpc(url, 'evm_mine');
  };
  execFileSync('forge', ['build'], { cwd: ROOT, env: { ...ENV, FOUNDRY_PROFILE: 'extensions' }, stdio: 'ignore' });
  const seed = JSON.parse(sh('forge', ['script', 'script/SeedLocal.s.sol', '--rpc-url', url, '--broadcast']).split('SEED_JSON=')[1].split('\n')[0]);
  const artifact = JSON.parse(readFileSync(join(ROOT, 'out-extensions/RegistrySolvencyFalsifier.sol/RegistrySolvencyFalsifier.json'), 'utf8'));
  const verifier = JSON.parse(sh('cast', ['send', '--rpc-url', url, '--private-key', PK_CLAIMANT, '--json', '--create', artifact.bytecode.object])).contractAddress;
  const claim = bytesToHex(encode([{ type: 'address' }, { type: 'address' }], [seed.registry, seed.vaultA]));
  cast([seed.registry, 'createBond((address,address,bytes,bytes32,string,uint40,uint16,uint96,uint256,uint256))',
    `(${seed.vaultA},${verifier},${claim},${keccak256Hex(new TextEncoder().encode('dogfood'))},ipfs://dogfood,1209600,0,${DEPOSIT},1000000000,0)`], PK_CLAIMANT);
  const dogfood = String(BigInt(seed.bondCount) + 1n);

  // Bond 1, the largest in vault A, is unbonding, past its 30 day timelock and has unskimmed yield: skimYield and settle are open to anyone.
  cast([seed.registry, 'initiateUnbond(uint256)', '1'], PK_CLAIMANT);
  cast([seed.vaultA, 'simulateYield(uint256)', '50000000000'], PK_CLAIMANT);
  await warp(31 * 86_400);
  const bondShares = async () => {
    const data = encodeCall(REGISTRY_ABI.find((f) => f.name === 'getBond'), [1n]);
    return decodeOutputs(REGISTRY_ABI.find((f) => f.name === 'getBond'), await rpc(url, 'eth_call', [{ to: seed.registry, data }, 'latest']))[0].shares;
  };
  const listed = await bondShares();
  const slot = keccak256Hex(hexToBytes('0x' + seed.registry.slice(2).toLowerCase().padStart(64, '0') + '4'.padStart(64, '0')));
  await rpc(url, 'anvil_setStorageAt', [seed.vaultA, slot, '0x' + (listed - 1n).toString(16).padStart(64, '0')]);
  await rpc(url, 'evm_mine');

  let stdout = '';
  let stderr = '';
  const path = join(dir, 'protected.hex');
  const code = await main(['--rpc', url, '--registry', seed.registry, '--vault', seed.vaultA, '--from-block', '0', '--bond', dogfood,
    '--out', path, '--local-rpc', url, '--json'], { stdout: (s) => (stdout += s), stderr: (s) => (stderr += s) });
  assert.equal(code, 3, stderr);
  const report = JSON.parse(stdout);
  assert.equal(report.witness.simulated, true);
  assert.equal(report.witness.protective.needed, 1, stdout);
  assert.ok(report.witness.protective.added >= 3, stdout); // FEE_SINK, the claimant of bond 1, BURN_ADDRESS
  assert.deepEqual(report.witness.protective.omitted, []);
  const protectedProof = readFileSync(path, 'utf8').trim();
  const bare = encodeProof('shares', [{ type: 'bond', id: 1n, amount: listed }]);

  // Both hunters commit: the tool's witness with the printed popper-cli command, the bare one by hand.
  const backup = join(dir, 'backup.json');
  const command = report.commands.at(-1).command.replace(PLACEHOLDER_RPC, url).replace('<yourAddress>', HUNTER).replace('<new-backup.json>', backup);
  const send = (out, key) => {
    const lines = out.split('\n').filter((l) => l.startsWith('cast '));
    assert.equal(lines.length, 1, out);
    const script = join(dir, 'cmd.sh');
    writeFileSync(script, lines[0].replace(PLACEHOLDER_RPC, url).replace('--account <keystore>', `--private-key ${key}`));
    sh('bash', [script]);
  };
  const cli = spawnSync('bash', ['-c', command], { cwd: ROOT, env: ENV, encoding: 'utf8' });
  assert.equal(cli.status, 0, cli.stderr);
  send(cli.stdout, PK_HUNTER);
  const salt = '0x' + '5a'.repeat(32);
  const digest = keccak256Hex(hexToBytes(salt + bare.slice(2)));
  const commitHash = read(seed.registry, 'commitHashOf(uint256,address,bytes32,bytes32)(bytes32)', dogfood, THIRD, digest, salt);
  cast([seed.registry, 'commitChallenge(uint256,bytes32)', dogfood, commitHash, '--value', String(DEPOSIT)], PK_THIRD);

  // During maturity an attacker moves the listed shares away, gas only.
  const holds = async (proof) => {
    const data = encodeCall(FN_IS_FALSIFIED, [claim, proof]);
    return decodeOutputs(FN_IS_FALSIFIED, await rpc(url, 'eth_call', [{ to: verifier, data }, 'latest']))[0];
  };
  assert.equal(await holds(bare), true);
  await warp(100);
  cast([seed.registry, 'skimYield(uint256)', '1'], PK_THIRD);
  assert.ok((await bondShares()) < listed - 1n, 'the skim took more than the margin');
  assert.equal(await holds(bare), false, 'skimYield alone defeats the bare witness');
  assert.equal(await holds(protectedProof), true);
  cast([seed.registry, 'settle(uint256)', '1'], PK_THIRD);
  assert.equal(await bondShares(), 0n);
  assert.equal(await holds(protectedProof), true);
  await warp(501);

  const bareReveal = spawnSync('cast', ['call', seed.registry, 'revealAndFalsify(uint256,bytes,bytes32)', dogfood, bare, salt,
    '--from', THIRD, '--gas-limit', '1000000', '--rpc-url', url], { env: ENV, encoding: 'utf8' });
  assert.notEqual(bareReveal.status, 0);
  assert.match(bareReveal.stderr, new RegExp(`NotFalsified|${keccak256Hex(new TextEncoder().encode('NotFalsified()')).slice(2, 10)}`));
  const reveal = spawnSync('node', ['tools/popper-cli.mjs', 'hunter', 'reveal', '--backup', backup, '--rpc', url], { cwd: ROOT, env: ENV, encoding: 'utf8' });
  assert.equal(reveal.status, 0, reveal.stderr);
  send(reveal.stdout, PK_HUNTER);
  let err = '';
  const after = await main(['--rpc', url, '--registry', seed.registry, '--vault', seed.vaultA, '--from-block', '0', '--bond', dogfood],
    { stdout: () => {}, stderr: (s) => (err += s) });
  assert.equal(after, 1);
  assert.match(err, /FALSIFIED/);
});

test('solvency witness live: the largest protected plan reveals at the gas limit popper-cli prints, with and without a tranche', async (t) => {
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
  const cast = (args) => sh('cast', ['send', '--rpc-url', url, '--private-key', PK_CLAIMANT, '--json', '--gas-limit', '3000000', ...args]);
  execFileSync('forge', ['build'], { cwd: ROOT, env: { ...ENV, FOUNDRY_PROFILE: 'extensions' }, stdio: 'ignore' });
  const seed = JSON.parse(sh('forge', ['script', 'script/SeedLocal.s.sol', '--rpc-url', url, '--broadcast']).split('SEED_JSON=')[1].split('\n')[0]);
  const artifact = JSON.parse(readFileSync(join(ROOT, 'out-extensions/RegistrySolvencyFalsifier.sol/RegistrySolvencyFalsifier.json'), 'utf8'));
  const verifier = JSON.parse(sh('cast', ['send', '--rpc-url', url, '--private-key', PK_CLAIMANT, '--json', '--create', artifact.bytecode.object])).contractAddress;
  const claim = bytesToHex(encode([{ type: 'address' }, { type: 'address' }], [seed.registry, seed.vaultA]));

  // 70 hunters with a live commit on bond 1, at addresses without a zero byte (the dearest calldata): more than a witness holds.
  const getBond = REGISTRY_ABI.find((f) => f.name === 'getBond');
  const bond = async (id) => decodeOutputs(getBond, await rpc(url, 'eth_call', [{ to: seed.registry, data: encodeCall(getBond, [BigInt(id)]) }, 'latest']))[0];
  const commitFn = REGISTRY_ABI.find((f) => f.name === 'commitChallenge') ?? {
    type: 'function', name: 'commitChallenge', inputs: [{ name: 'bondId', type: 'uint256' }, { name: 'commitHash', type: 'bytes32' }], outputs: [],
  };
  const first = await bond(1);
  for (let n = 1; n <= 70; n++) {
    const from = '0x' + n.toString(16).padStart(2, '0').repeat(20);
    await rpc(url, 'anvil_impersonateAccount', [from]);
    await rpc(url, 'anvil_setBalance', [from, '0x' + (10n ** 18n).toString(16)]);
    await rpc(url, 'eth_sendTransaction', [{ from, to: seed.registry, gas: '0x2dc6c0', value: '0x' + first.commitDepositWei.toString(16), data: encodeCall(commitFn, [1n, keccak256Hex(hexToBytes(from))]) }]);
  }
  // Vault A is short of bond 1 by one share.
  const slot = keccak256Hex(hexToBytes('0x' + seed.registry.slice(2).toLowerCase().padStart(64, '0') + '4'.padStart(64, '0')));
  await rpc(url, 'anvil_setStorageAt', [seed.vaultA, slot, '0x' + (first.shares - 1n).toString(16).padStart(64, '0')]);
  await rpc(url, 'evm_mine');

  for (const trancheBps of [1500, 0]) {
    const snapshot = await rpc(url, 'evm_snapshot');
    // As in the runbook, the collateral (vault B) is not the vault the claim names (A): every credit slot of the slash is fresh.
    cast([seed.registry, 'createBond((address,address,bytes,bytes32,string,uint40,uint16,uint96,uint256,uint256))',
      `(${seed.vaultB},${verifier},${claim},${keccak256Hex(new TextEncoder().encode('dogfood'))},ipfs://dogfood,1209600,${trancheBps},${DEPOSIT},1000000000,0)`]);
    const id = String(BigInt(seed.bondCount) + 1n);
    let stdout = '';
    let stderr = '';
    const code = await main(['--rpc', url, '--registry', seed.registry, '--vault', seed.vaultA, '--from-block', '0', '--bond', id,
      '--out', join(dir, `proof-${trancheBps}.hex`), '--local-rpc', url, '--json'], { stdout: (s) => (stdout += s), stderr: (s) => (stderr += s) });
    assert.equal(code, 3, stderr);
    const report = JSON.parse(stdout);
    const w = report.witness;
    assert.equal(w.simulated, true, stdout);
    assert.ok(w.items >= 55 && w.protective.omitted.length > 0, stdout);
    assert.ok(w.revealGas <= w.revealGasLimit, `${w.revealGas} ${w.revealGasLimit}`);
    if (trancheBps > 0) assert.ok(w.revealGas > 500_000, `${w.revealGas}: the entries past a 500,000 budget are used`);
    assert.ok(!report.notes.some((n) => n.startsWith('REVEAL GAS LIMIT')));

    const backup = join(dir, `backup-${trancheBps}.json`);
    const run = (line) => {
      const r = spawnSync('bash', ['-c', line], { cwd: ROOT, env: ENV, encoding: 'utf8' });
      assert.equal(r.status, 0, r.stderr);
      return r.stdout;
    };
    const send = (out) => {
      const lines = out.split('\n').filter((l) => l.startsWith('cast '));
      assert.equal(lines.length, 1, out);
      const script = join(dir, 'cmd.sh');
      writeFileSync(script, lines[0].replace(PLACEHOLDER_RPC, url).replace('--account <keystore>', `--private-key ${PK_HUNTER} --json`));
      const receipt = JSON.parse(sh('bash', [script]));
      assert.equal(receipt.status, '0x1', JSON.stringify(receipt));
      return { line: lines[0], receipt };
    };
    send(run(report.commands.at(-1).command.replace(PLACEHOLDER_RPC, url).replace('<yourAddress>', HUNTER).replace('<new-backup.json>', backup)));
    await rpc(url, 'evm_increaseTime', [601]);
    await rpc(url, 'evm_mine');
    const reveal = send(run(`node tools/popper-cli.mjs hunter reveal --backup '${backup}' --rpc ${url}`));
    assert.ok(reveal.line.includes(` --gas-limit ${w.revealGasLimit} `), 'popper-cli prints the budget the tool used');
    assert.equal(sh('cast', ['call', seed.registry, 'isChallenged(uint256)(bool)', id, '--rpc-url', url]).trim(), 'false');
    assert.equal((await bond(id)).state, STATE.FALSIFIED);
    t.diagnostic(`tranche ${trancheBps} bps: ${w.items} items, ${w.proofBytes} proof bytes, model ${w.revealGas}, limit ${w.revealGasLimit}, gas used ${BigInt(reveal.receipt.gasUsed)}`);
    assert.equal(await rpc(url, 'evm_revert', [snapshot]), true);
  }
});
