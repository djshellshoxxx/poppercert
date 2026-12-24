// popper-ext-tx.e2e.test.mjs - live Anvil: what popper-ext-tx exports does the same thing as what popper-pools prints.
// Run: node --test tools/popper-ext-tx.e2e.test.mjs (needs anvil, forge, cast, jq on PATH; builds the extensions profile itself).
//
// Every step is run twice from the same snapshot: once with the command popper-pools prints (only the placeholder RPC and
// `--account <keystore>` are swapped for the local node and a public Anvil key), once with the exported JSON sent by `cast send`
// at the same block times. Target, calldata, value and the resulting state have to match. The one reveal here, needed to get
// a pool into the won state, is popper-pools' own: popper-ext-tx has none. Licence: MIT.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { createServer } from 'node:net';

import { PLACEHOLDER_RPC } from '../client/js/claimant.js';

const here = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(here, '..');
const POOLS = resolve(here, 'popper-pools.mjs');
const CLI = resolve(here, 'popper-ext-tx.mjs');
const ENV = { ...process.env, PATH: `${process.env.HOME}/.foundry/bin:${process.env.PATH || ''}` };

// Anvil's public default accounts (worthless outside a local node).
const PK_PLEDGER = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80'; // account 0
const PK_HUNTER = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d'; // account 1
const TO = '0x00000000000000000000000000000000000beef1';
const BURN = '0x000000000000000000000000000000000000dEaD'; // where the registry credits a forfeited deposit
const PLEDGE = '1000000';
const DAY = 86_400;

const freePort = () => new Promise((res, rej) => {
  const s = createServer().on('error', rej);
  s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => res(port)); });
});

async function rpc(url, method, params = []) {
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  const j = await r.json();
  if (j.error) throw new Error(`${method}: ${JSON.stringify(j.error)}`);
  return j.result;
}

test('live: exported pool transactions match the popper-pools commands, from pledge to claim and refund', async (t) => {
  execFileSync('forge', ['build'], { cwd: ROOT, stdio: 'ignore', env: { ...ENV, FOUNDRY_PROFILE: 'extensions' } });
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const workDir = mkdtempSync(join(tmpdir(), 'popper-ext-tx-e2e-'));
  const anvil = spawn('anvil', ['--port', String(port), '--silent'], { stdio: 'ignore', env: ENV });

  try {
    for (const end = Date.now() + 30_000; ;) {
      try { await rpc(url, 'eth_chainId'); break; } catch (e) {
        if (Date.now() > end) throw e;
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    const seedOut = execFileSync('forge', ['script', 'script/SeedLocal.s.sol', '--rpc-url', url, '--broadcast'], { cwd: ROOT, encoding: 'utf8', env: ENV, maxBuffer: 1 << 26, stdio: ['ignore', 'pipe', 'pipe'] });
    const seed = JSON.parse(/SEED_JSON=(\{.*\})/.exec(seedOut)[1]);
    const PLEDGER = seed.claimant;
    const HUNTER = seed.hunter;

    const cast = (...args) => execFileSync('cast', args, { encoding: 'utf8', env: ENV, cwd: workDir, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    const call = (...args) => cast('call', ...args, '--rpc-url', url);
    const now = async () => Number((await rpc(url, 'eth_getBlockByNumber', ['latest', false])).timestamp);
    const warp = async (seconds) => {
      await rpc(url, 'evm_increaseTime', [seconds]);
      await rpc(url, 'evm_mine', []);
    };
    const TOKEN = call(seed.vaultA, 'asset()(address)');

    const deployPool = async (bondId, lifetime) => {
      const code = JSON.parse(readFileSync(join(ROOT, 'out-extensions', 'HuntPool.sol', 'HuntPool.json'), 'utf8')).bytecode.object;
      const args = cast('abi-encode', 'f(address,uint256,address,uint40)', seed.registry, String(bondId), TOKEN, String((await now()) + lifetime));
      const receipt = JSON.parse(cast('send', '--rpc-url', url, '--private-key', PK_PLEDGER, '--json', '--create', code + args.slice(2)));
      assert.equal(receipt.status, '0x1');
      return cast('to-check-sum-address', receipt.contractAddress);
    };
    const winPool = await deployPool(3, 30 * DAY); // bond 3: proof "the black swan"
    const refundPool = await deployPool(1, 5 * DAY);

    const node = (file, args) => {
      const r = spawnSync(process.execPath, [file, ...args], { encoding: 'utf8', env: ENV, cwd: workDir });
      assert.equal(r.status, 0, `${args.join(' ')}: ${r.stderr || r.stdout}`);
      return r;
    };
    const pools = (args) => JSON.parse(node(POOLS, [...args, '--rpc', url, '--chain', '31337', '--json']).stdout.trim());
    const runPrinted = (body, pk) => {
      for (const c of body.commands) {
        assert.ok(c.command.includes(PLACEHOLDER_RPC));
        const script = c.command.replaceAll(PLACEHOLDER_RPC, url).replaceAll('--account <keystore>', `--private-key ${pk}`);
        const r = spawnSync('bash', ['-c', `set -euo pipefail\n${script}`], { encoding: 'utf8', env: ENV, cwd: workDir });
        assert.equal(r.status, 0, `${script}\n${r.stderr}`);
        assert.equal((r.stdout.match(/^status\s+1 \(success\)/gm) || []).length, (script.match(/\bcast send\b/g) || []).length, r.stdout);
      }
    };
    const exported = (action, contract, fields) => {
      const r = node(CLI, ['export', action, '--contract', contract, '--chain', '31337', ...fields, '--json']);
      assert.match(r.stderr, /NOT checked the contract at --contract/);
      return JSON.parse(r.stdout.trim());
    };

    const sentSince = async (from) => {
      const out = [];
      const head = Number(await rpc(url, 'eth_blockNumber'));
      for (let n = from + 1; n <= head; n++) {
        const block = await rpc(url, 'eth_getBlockByNumber', ['0x' + n.toString(16), true]);
        for (const x of block.transactions) out.push({ to: x.to.toLowerCase(), data: x.input, value: String(BigInt(x.value)), time: Number(block.timestamp) });
      }
      return out;
    };

    /** Everything these actions can change, as the chain reports it. */
    const state = async (pool, nonce, escrow) => {
      const c = (to, sig, ...args) => call(to, sig, ...args);
      const balance = async (who) => BigInt(await rpc(url, 'eth_getBalance', [who, 'latest'])).toString();
      return {
        totalPledged: c(pool, 'totalPledged()(uint256)'),
        pledge: c(pool, 'pledges(address)(uint256)', PLEDGER),
        winner: c(pool, 'winner()(address)'),
        bountyClaimed: c(pool, 'bountyClaimed()(bool)'),
        holdUntil: c(pool, 'holdUntil()(uint256)'),
        shares: c(pool, 'poolRegistryShares()(uint256)'),
        escrowOf: c(pool, 'escrowOf(address,bytes32)(address)', HUNTER, nonce),
        poolCredit: c(pool, 'ethCreditOf(address,bytes32)(uint256)', HUNTER, nonce),
        registryCredit: c(seed.registry, 'ethCredits(address)(uint256)', escrow),
        burnCredit: c(seed.registry, 'ethCredits(address)(uint256)', BURN),
        allowance: c(TOKEN, 'allowance(address,address)(uint256)', PLEDGER, pool),
        tokens: [PLEDGER, pool, TO].map((a) => c(TOKEN, 'balanceOf(address)(uint256)', a)),
        toShares: c(seed.vaultA, 'balanceOf(address)(uint256)', TO),
        eth: [await balance(TO), await balance(seed.registry), await balance(escrow)],
      };
    };

    /**
     * Run the popper-pools command, note what it sent and what changed, go back, send the exported transactions at the same
     * block times and compare. `sameCall: false` is for the direct escrow path, which popper-pools does not have.
     */
    const same = async (name, { body, pk, txs, pool, nonce, escrow, sameCall = true }) => {
      const snapshot = await rpc(url, 'evm_snapshot');
      const before = await state(pool, nonce, escrow);
      const start = Number(await rpc(url, 'eth_blockNumber'));
      runPrinted(body, pk);
      const printed = await sentSince(start);
      const after = await state(pool, nonce, escrow);
      assert.notDeepEqual(after, before, `${name}: the popper-pools command changed nothing`);
      assert.equal(await rpc(url, 'evm_revert', [snapshot]), true);
      assert.deepEqual(await state(pool, nonce, escrow), before);
      assert.equal(txs.length, printed.length, name);
      for (const [i, x] of txs.entries()) {
        if (sameCall) assert.deepEqual({ to: x.to.toLowerCase(), data: x.data, value: x.value }, { to: printed[i].to, data: printed[i].data, value: printed[i].value }, name);
        await rpc(url, 'evm_setNextBlockTimestamp', [printed[i].time]);
        // Gas limits come from the export; a Safe batch carries none, so the single export of the same call supplies it.
        const r = JSON.parse(cast('send', x.to, x.data, '--value', x.value, '--gas-limit', x.gas, '--rpc-url', url, '--private-key', pk, '--json'));
        assert.equal(r.status, '0x1', `${name}: exported transaction ${i} reverted`);
      }
      assert.deepEqual(await state(pool, nonce, escrow), after, `${name}: different resulting state`);
    };

    const ZERO = '0x' + '0'.repeat(40);
    const ZERO32 = '0x' + '0'.repeat(64);
    const pledge = async (pool) => {
      const batch = JSON.parse(node(CLI, ['export', 'hunt.pledge', '--contract', pool, '--chain', '31337', '--amount', PLEDGE, '--safe', '--token', TOKEN]).stdout);
      const gas = [exported('hunt.approve', pool, ['--token', TOKEN, '--amount', PLEDGE]).gas, exported('hunt.pledge', pool, ['--amount', PLEDGE]).gas];
      await same('pledge', {
        body: pools(['hunt', 'pledge', '--pool', pool, '--amount', PLEDGE, '--from', PLEDGER]), pk: PK_PLEDGER,
        txs: batch.transactions.map((x, i) => ({ ...x, gas: gas[i] })), pool, nonce: ZERO32, escrow: ZERO,
      });
    };

    const proof = join(workDir, 'proof.bin');
    const commit = async (pool, backup) => {
      // popper-pools makes the salt, nonce and hash; the export takes the two public values from its backup.
      const body = pools(['hunt', 'commit', '--pool', pool, '--from', HUNTER, '--proof-file', proof, '--out', backup]);
      const saved = JSON.parse(readFileSync(backup, 'utf8'));
      const deposit = String(pools(['hunt', 'status', '--pool', pool]).status.commitDepositWei);
      const tx = exported('hunt.commit', pool, ['--commit-nonce', saved.commitNonce, '--commit-hash', saved.commitHash, '--deposit-wei', deposit]);
      await same('commit', { body, pk: PK_HUNTER, txs: [tx], pool, nonce: saved.commitNonce, escrow: saved.hunter });
      // `same` leaves the state of the exported transaction in place: the exported commit is the one on chain now.
      return saved;
    };

    await t.test('pledge (a Safe batch of approve and pledge) on both pools', async () => {
      writeFileSync(proof, 'the black swan'); // SeedLocal's claim for bond 3
      await pledge(winPool);
      await pledge(refundPool);
    });

    let won;
    let lapsed;
    await t.test('commit through the pool', async () => {
      won = await commit(winPool, join(workDir, 'won.json'));
      lapsed = await commit(refundPool, join(workDir, 'lapsed.json'));
    });

    await t.test('claims on the won pool: bounty, shares, and the deposit through the pool and straight from the escrow', async () => {
      await warp(700);
      runPrinted(pools(['hunt', 'reveal', '--backup', join(workDir, 'won.json')]), PK_HUNTER);
      const base = { pool: winPool, nonce: won.commitNonce, escrow: won.hunter, pk: PK_HUNTER };
      await same('claim bounty', { ...base, body: pools(['hunt', 'claim-bounty', '--pool', winPool, '--to', TO, '--from', HUNTER]), txs: [exported('hunt.claimBounty', winPool, ['--to', TO])] });
      const shares = call(winPool, 'poolRegistryShares()(uint256)').split(/\s+/)[0];
      await same('claim shares', { ...base, body: pools(['hunt', 'claim-shares', '--pool', winPool, '--to', TO, '--amount', 'all', '--from', HUNTER]), txs: [exported('hunt.claimShares', winPool, ['--to', TO, '--amount', shares])] });
      const credit = call(winPool, 'ethCreditOf(address,bytes32)(uint256)', HUNTER, won.commitNonce).split(/\s+/)[0];
      const withdraw = () => pools(['hunt', 'withdraw-eth', '--pool', winPool, '--nonce', won.commitNonce, '--to', TO, '--amount', 'all', '--from', HUNTER]);
      const snapshot = await rpc(url, 'evm_snapshot');
      await same('withdraw through the pool', { ...base, body: withdraw(), txs: [exported('hunt.withdrawEth', winPool, ['--commit-nonce', won.commitNonce, '--to', TO, '--amount', credit])] });
      assert.equal(await rpc(url, 'evm_revert', [snapshot]), true);
      // popper-pools has no direct escrow withdrawal: only the outcome is compared with its pool path.
      await same('withdraw from the escrow', { ...base, body: withdraw(), txs: [exported('escrow.withdrawEth', won.hunter, ['--to', TO, '--amount', credit])], sameCall: false });
    });

    await t.test('resolve the lapsed commit, then refund the pledge', async () => {
      const base = { pool: refundPool, nonce: lapsed.commitNonce, escrow: lapsed.hunter };
      await warp(DAY + 601); // the reveal window is over: resolving burns the deposit
      await same('resolve', { ...base, pk: PK_HUNTER, body: pools(['hunt', 'resolve', '--backup', join(workDir, 'lapsed.json')]), txs: [exported('hunt.resolve', refundPool, ['--committer', HUNTER, '--commit-nonce', lapsed.commitNonce])] });
      await warp(5 * DAY);
      await same('refund', { ...base, pk: PK_PLEDGER, body: pools(['hunt', 'refund', '--pool', refundPool, '--to', TO, '--from', PLEDGER]), txs: [exported('hunt.refund', refundPool, ['--to', TO])] });
    });
  } finally {
    anvil.kill('SIGTERM');
    rmSync(workDir, { recursive: true, force: true });
  }
});
