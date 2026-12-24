// reveal-gas.anvil.test.js - claimant.js revealGasLimit against the real registry on a local anvil node: a reveal signed with exactly
// that limit falsifies the bond, for short and long claims and proofs, with a verifier that burns its whole 300,000 gas allowance and
// with every credit slot fresh (the dearest direct reveal). The fixed 500,000 it replaced runs out of gas at the long corners. Also checks
// that cast refuses a printed command whose --chain is not the chain of the RPC. Skipped only when the build, anvil, forge or cast is
// missing, unless CI_REQUIRE_BUILD is set (then that fails). The proofs are throwaway values on a private node. Licence: MIT.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { encodeCall } from '../js/abi.js';
import { bytesToHex, hexToBytes } from '../js/bytes.js';
import { keccak256Hex } from '../js/keccak.js';
import { GAS_REVEAL, revealGasLimit, buildPullWithdrawCommands } from '../js/claimant.js';
import { commitHashLocal, proofDigestOf } from '../js/commit.js';
import { REGISTRY_SLOTS } from '../js/storage-layout.js';
import { WRITE_ABI, buildUnsignedTx } from '../js/tx-export.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const ENV = { ...process.env, PATH: `${process.env.HOME}/.foundry/bin:${process.env.PATH || ''}` };
const missing = [
  ...(existsSync(join(ROOT, 'out', 'PopperRegistry.sol', 'PopperRegistry.json')) ? [] : ['PopperRegistry build']),
  ...['anvil', 'forge', 'cast'].filter((b) => spawnSync(b, ['--version'], { env: ENV }).status !== 0),
];
const skip = missing.length > 0 && !process.env.CI_REQUIRE_BUILD && 'missing: ' + missing.join(', ');
// Anvil's public default account 0 (worthless outside a local node).
const PK = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';

const BURNER = '0x' + 'bb'.repeat(20);
// loop: jumpdest; if (gas > 0x400) goto loop; return true. Leaves nothing back to the registry, so this is the cap, not the average.
const BURNER_CODE = '0x5b6104005a11600057600160005260206000f3';
const SALT = '0x' + 'cd'.repeat(32);
const hex = (n) => '0x' + BigInt(n).toString(16);

test('a reveal with revealGasLimit succeeds at every corner; a fixed 500,000 does not; cast refuses another chain', { skip, timeout: 240_000 }, async () => {
  assert.deepEqual(missing, [], 'CI_REQUIRE_BUILD is set, so nothing may be missing');
  const port = await new Promise((res, rej) => {
    const s = createServer().on('error', rej).listen(0, '127.0.0.1', () => {
      const { port: p } = s.address();
      s.close(() => res(p));
    });
  });
  const url = `http://127.0.0.1:${port}`;
  const anvil = spawn('anvil', ['--port', String(port), '--silent'], { stdio: 'ignore', env: ENV });
  const rpc = async (method, params = []) => {
    const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
    const j = await r.json();
    if (j.error) throw new Error(j.error.message);
    return j.result;
  };
  /** Send from an unlocked local account; resolves to true when the transaction succeeded. */
  const send = async (tx) => {
    const hash = await rpc('eth_sendTransaction', [tx]);
    for (let i = 0; i < 500; i++) {
      const r = await rpc('eth_getTransactionReceipt', [hash]);
      if (r) return r.status === '0x1';
      await new Promise((x) => setTimeout(x, 10));
    }
    throw new Error('no receipt');
  };
  try {
    for (let i = 0; ; i++) {
      try {
        await rpc('eth_chainId');
        break;
      } catch (e) {
        if (i > 200) throw e;
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    const seedOut = execFileSync('forge', ['script', 'script/SeedLocal.s.sol', '--rpc-url', url, '--broadcast'], { cwd: ROOT, encoding: 'utf8', env: ENV, maxBuffer: 1 << 26 });
    const seed = JSON.parse(/SEED_JSON=(\{.*\})/.exec(seedOut)[1]);
    const [claimant, , , hunter] = await rpc('eth_accounts');
    await rpc('anvil_setCode', [BURNER, BURNER_CODE]);
    assert.ok(await send({ from: claimant, to: seed.asset, gas: hex(200_000), data: encodeCall(WRITE_ABI.approve, [seed.registry, 1n << 200n]) }));

    const proofs = [new Uint8Array(0), new Uint8Array(1024).fill(0xaa), new Uint8Array(12_288).fill(0xaa), new Uint8Array(65_536).fill(0xaa), new Uint8Array(65_536)];
    const cases = [];
    let bondId = BigInt(seed.bondCount);
    for (const claimBytes of [0, 32, 512, 1024, 2048]) {
      const claimParams = '0x' + 'ab'.repeat(claimBytes);
      const create = [seed.vaultA, BURNER, claimParams, '0x' + '22'.repeat(32), '', 1_209_600n, 1_500n, 10n ** 16n, 1_000_000n, 0n];
      assert.ok(await send({ from: claimant, to: seed.registry, gas: hex(6_000_000), data: encodeCall(WRITE_ABI.createBond, [create]) }));
      bondId++;
      for (const proof of proofs) {
        const commitHash = commitHashLocal({ chainId: 31337n, registry: seed.registry, bondId, hunter, proofDigest: proofDigestOf(proof, SALT), salt: SALT });
        assert.ok(await send({ from: hunter, to: seed.registry, value: hex(10n ** 16n), gas: hex(500_000), data: encodeCall(WRITE_ABI.commitChallenge, [bondId, commitHash]) }));
        cases.push({ bondId, claimBytes, claimParams, proof });
      }
    }
    // first-time credits: a zero slot costs the most to write
    const slot = (key, base) => keccak256Hex(hexToBytes('0x' + BigInt(key).toString(16).padStart(64, '0') + BigInt(base).toString(16).padStart(64, '0')));
    for (const who of [seed.feeSink, '0x000000000000000000000000000000000000dEaD', hunter]) {
      await rpc('anvil_setStorageAt', [seed.registry, slot(who, slot(seed.vaultA, REGISTRY_SLOTS.shareCredits)), '0x' + '0'.repeat(64)]);
    }
    await rpc('evm_increaseTime', [700]);
    await rpc('evm_mine');

    const tooLow = [];
    let last = null;
    for (const c of cases) {
      const tx = buildUnsignedTx({ action: 'revealAndFalsify', chainId: 31337n, registry: seed.registry, params: { bondId: c.bondId, proof: c.proof, salt: SALT, claimParams: c.claimParams } });
      assert.equal(tx.gas, String(revealGasLimit(c)));
      // eth_call applies the transaction gas rules (intrinsic cost, calldata floor, cold access) and leaves the bond open for the next proof
      const at = (gas) => rpc('eth_call', [{ from: hunter, to: tx.to, data: tx.data, gas: hex(gas) }, 'latest']).then(() => true, () => false);
      const name = `claim ${c.claimBytes}, proof ${c.proof.length}${c.proof[0] ? '' : ' zero bytes'}`;
      assert.ok(await at(tx.gas), `${name}: ${tx.gas} is not enough`);
      assert.ok(revealGasLimit({ proof: c.proof }) >= Number(tx.gas), `${name}: an unknown claim must not lower the limit`);
      last = tx;
      if (!(await at(GAS_REVEAL))) tooLow.push([c.claimBytes, c.proof.length]);
    }
    for (const corner of [[1024, 0], [2048, 0], [2048, 1024], [32, 12_288]]) {
      assert.ok(tooLow.some((t) => t.join() === corner.join()), `the fixed limit was enough at ${corner}: this test no longer measures the dearest reveal`);
    }
    assert.ok(!tooLow.some(([claim, proof]) => claim <= 32 && proof <= 1024), 'GAS_REVEAL still covers a short claim and proof');

    // and once as a real transaction: the longest claim with the longest proof
    assert.ok(await send({ from: hunter, to: last.to, data: last.data, gas: hex(last.gas) }), 'the exported transaction falsifies the bond');

    // CLI-2: the printed command, with only the placeholders filled in, is refused by cast when --chain is not the chain of the RPC
    const run = (chainId) => {
      const line = buildPullWithdrawCommands({ registry: seed.registry, vault: seed.vaultA, chainId }).sweepFees
        .replace('https://rpc.example.org', url).replace('--account <keystore>', '--private-key ' + PK);
      return spawnSync('sh', ['-c', line], { env: ENV, encoding: 'utf8' });
    };
    const wrong = run(1n);
    assert.notEqual(wrong.status, 0, 'cast must not send to another chain');
    assert.equal(run(31337n).status, 0, wrong.stderr);
  } finally {
    anvil.kill('SIGTERM');
  }
});
