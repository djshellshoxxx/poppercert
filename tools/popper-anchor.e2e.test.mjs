// popper-anchor.e2e.test.mjs - live Anvil round trip: a certificate made at block N is verified by a reader who only trusts a
// later block hash. Also runs the EIP-2935 bytecode itself, so the slot rule and the proof path of block-anchor.js are checked
// against something that shares no code with them. Needs `anvil`, `forge`, `cast`. Licence: MIT.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:net';
import { RpcClient } from '../client/js/rpc.js';
import { bigintToBytes, bytesToHex } from '../client/js/bytes.js';
import { encodeHeader } from '../client/js/certificate.js';
import { HISTORY_CONTRACT, HISTORY_SPEC_CODE_HASH, deriveByHistoryContract, historySlot } from '../client/js/block-anchor.js';
import { foundryTestEnv } from './lib/test-env.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ENV = foundryTestEnv();
const ready = existsSync(join(ROOT, 'out', 'PopperRegistry.sol', 'PopperRegistry.json')) && spawnSync('anvil', ['--version'], { env: ENV }).status === 0;
const skip = !ready && !process.env.CI_REQUIRE_BUILD && 'needs Foundry and a finished forge build';
const quantity = (n) => '0x' + n.toString(16);

const freePort = () => new Promise((res, rej) => {
  const s = createServer().on('error', rej).listen(0, '127.0.0.1', () => {
    const { port } = s.address();
    s.close(() => res(port));
  });
});

test('live: an old certificate verifies with a hash derived from a newer trusted block', { skip }, async (t) => {
  const url = `http://127.0.0.1:${await freePort()}`;
  const dir = mkdtempSync(join(tmpdir(), 'popper-anchor-e2e-'));
  // This chain mines more than 8191 blocks. anvil keeps only the newest states in memory and writes the older ones to disk,
  // by default under ~/.foundry/anvil/tmp, where a killed anvil leaves about 2 GB behind. --cache-path puts them into dir.
  const cache = join(dir, 'anvil-cache');
  mkdirSync(cache);
  const anvil = spawn('anvil', ['--port', new URL(url).port, '--silent', '--cache-path', cache], { stdio: 'ignore', env: ENV });
  const rpc = new RpcClient(url);
  const tool = (name, ...args) => spawnSync(process.execPath, [join(ROOT, 'tools', name), ...args], { encoding: 'utf8', cwd: dir, timeout: 60_000 });
  try {
    for (const deadline = Date.now() + 20_000; ;) {
      try {
        await rpc.chainId();
        break;
      } catch (e) {
        if (Date.now() > deadline) throw e;
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    const seedOut = execFileSync('forge', ['script', 'script/SeedLocal.s.sol', '--rpc-url', url, '--broadcast'], { cwd: ROOT, encoding: 'utf8', env: ENV, maxBuffer: 1 << 26 });
    const { registry } = JSON.parse(/SEED_JSON=(\{.*\})/.exec(seedOut)[1]);

    await t.test('export at N, mine on, collect from the new head back to N, verify with the derived hash', async () => {
      const n = (await rpc.latestBlock()).number;
      const exported = tool('popper-cert.mjs', 'export', '1', '--registry', registry, '--rpc', url, '--block', String(n), '--out', 'cert.json');
      assert.equal(exported.status, 0, exported.stderr);
      await rpc.request('anvil_mine', ['0x28']);
      const head = await rpc.latestBlock();
      assert.equal(head.number, n + 40n);

      const range = ['--from-block', String(head.number), '--to-block', String(n), '--out', 'anchor.json'];
      const made = tool('popper-anchor.mjs', 'collect', '--rpc', url, ...range);
      assert.equal(made.status, 0, made.stderr);
      assert.ok(!readFileSync(join(dir, 'anchor.json'), 'utf8').includes('127.0.0.1'));
      assert.equal(tool('popper-anchor.mjs', 'collect', '--rpc', url, ...range).status, 1, 'never overwrites');

      const derived = tool('popper-anchor.mjs', 'verify', 'anchor.json', '--trusted-hash', head.hash, '--json');
      assert.equal(derived.status, 0, derived.stderr);
      const { blockHash, blockNumber, anchor } = JSON.parse(derived.stdout);
      assert.equal(blockNumber, String(n));
      assert.equal(blockHash, (await rpc.blockAt(quantity(n))).hash);
      assert.deepEqual(anchor, { kind: 'PARENT_CHAIN', fromNumber: String(head.number), fromHash: head.hash, depth: 40 });

      const verify = (hash) => tool('popper-cert.mjs', 'verify', 'cert.json', '--registry', registry, '--block-hash', hash);
      const good = verify(blockHash);
      assert.equal(good.status, 0, good.stdout + good.stderr);
      assert.match(good.stdout, /^PROVEN/);
      assert.equal(verify(head.hash).status, 1, 'the newer hash itself does not fit the certificate');
      assert.equal(tool('popper-anchor.mjs', 'verify', 'anchor.json', '--trusted-hash', blockHash).status, 1);
    });

    await t.test('history contract: the EIP-2935 bytecode, called as the system address, stores where the proof looks', async () => {
      // Anvil does not make the system call itself, so the test does: SYSTEM_ADDRESS sends the parent hash in the next block.
      const system = '0xfffffffffffffffffffffffffffffffffffffffe';
      const runtime = '0x3373fffffffffffffffffffffffffffffffffffffffe14604657602036036042575f35600143038111604257611fff81430311604257611fff9006545f5260205ff35b5f5ffd5b5f35611fff60014303065500';
      await rpc.request('anvil_setCode', [HISTORY_CONTRACT, runtime]);
      await rpc.request('anvil_impersonateAccount', [system]);
      await rpc.request('anvil_setBalance', [system, '0xde0b6b3a7640000']);
      // 8192 blocks, past 8191 so that the ring has wrapped. In chunks: one call for all of them can outlast the RPC
      // client's 12 s limit on a busy machine.
      for (let i = 0; i < 8; i++) await rpc.request('anvil_mine', ['0x400']);
      const parent = await rpc.latestBlock();
      assert.ok(parent.number > 8191n);
      execFileSync('cast', ['send', '--unlocked', '--from', system, '--rpc-url', url, HISTORY_CONTRACT, parent.hash], { env: ENV, stdio: ['ignore', 'pipe', 'pipe'] });
      await rpc.request('anvil_mine', ['0x3']);
      const head = await rpc.latestBlock();
      const block = await rpc.request('eth_getBlockByNumber', [quantity(head.number), false]);
      const proof = (target) => rpc.request('eth_getProof', [HISTORY_CONTRACT, [bytesToHex(bigintToBytes(historySlot(target), 32))], quantity(head.number)]);
      const input = async (target) => {
        const p = await proof(target);
        return {
          trustedBlockHash: head.hash, headerRlp: bytesToHex(encodeHeader(block)), targetBlockNumber: target, expectedHistoryCodeHash: HISTORY_SPEC_CODE_HASH,
          accountProof: p.accountProof, storageProof: p.storageProof[0].proof,
        };
      };
      const r = deriveByHistoryContract(await input(parent.number));
      assert.deepEqual([r.ok, r.blockHash, r.blockNumber, r.depth], [true, parent.hash, parent.number, 4], r.message);
      assert.equal(deriveByHistoryContract(await input(parent.number + 1n)).code, 'NOT_STORED');
    });
  } finally {
    const gone = new Promise((resolve) => anvil.once('exit', resolve));
    anvil.kill('SIGTERM');
    await Promise.race([gone, new Promise((resolve) => setTimeout(resolve, 5000).unref())]); // no file is written after this
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});
