// popper-ext-tx.e2e.test.mjs - live Anvil: what popper-ext-tx exports does the same thing as what popper-pools prints.
// Run: node --test tools/popper-ext-tx.e2e.test.mjs (needs anvil, forge, cast, jq on PATH; builds the extensions profile itself).
//
// Every step is run twice from the same snapshot: once with the command popper-pools prints (only the placeholder RPC and
// `--account <keystore>` are swapped for the local node and a public Anvil key), once with the exported JSON sent by `cast send`
// at the same block times. Target, calldata, value and the resulting state have to match. The one reveal here, needed to get
// a pool into the won state, is popper-pools' own: popper-ext-tx has none.
//
// CoUnderwritingPool is done with two pools of the same configuration instead: one is driven by the printed commands, the other by
// the exported transactions, and after every step both have to be in the same state. Licence: MIT.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { createServer } from 'node:net';

import { keccak256Hex } from '../client/js/keccak.js';
import { hexToBytes, utf8ToBytes } from '../client/js/bytes.js';
import { MAX_CLAIM_PARAMS, PLACEHOLDER_RPC } from '../client/js/claimant.js';
import { foundryTestEnv } from './lib/test-env.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(here, '..');
const POOLS = resolve(here, 'popper-pools.mjs');
const CLI = resolve(here, 'popper-ext-tx.mjs');
const ENV = foundryTestEnv();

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

/** A fresh anvil with the seeded registry. Everything is stopped and removed when `body` is done. */
async function withSeed(body) {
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
    const cast = (...args) => execFileSync('cast', args, { encoding: 'utf8', env: ENV, cwd: workDir, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    const call = (...args) => cast('call', ...args, '--rpc-url', url);
    const now = async () => Number((await rpc(url, 'eth_getBlockByNumber', ['latest', false])).timestamp);
    const warp = async (seconds) => {
      await rpc(url, 'evm_increaseTime', [seconds]);
      await rpc(url, 'evm_mine', []);
    };
    const deploy = (name, ctor, args) => {
      const code = JSON.parse(readFileSync(join(ROOT, 'out-extensions', `${name}.sol`, `${name}.json`), 'utf8')).bytecode.object;
      const receipt = JSON.parse(cast('send', '--rpc-url', url, '--private-key', PK_PLEDGER, '--json', '--create', code + cast('abi-encode', ctor, ...args).slice(2)));
      assert.equal(receipt.status, '0x1');
      return cast('to-check-sum-address', receipt.contractAddress);
    };
    const node = (file, args) => {
      const r = spawnSync(process.execPath, [file, ...args], { encoding: 'utf8', env: ENV, cwd: workDir });
      assert.equal(r.status, 0, `${args.join(' ')}: ${r.stderr || r.stdout}`);
      return r;
    };
    const pools = (args) => JSON.parse(node(POOLS, [...args, '--rpc', url, '--chain', '31337', '--json']).stdout.trim());
    const runPrinted = (printed, pk) => {
      for (const c of printed.commands) {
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
    await body({ url, workDir, seed, cast, call, now, warp, deploy, node, pools, runPrinted, exported, sentSince });
  } finally {
    anvil.kill('SIGTERM');
    rmSync(workDir, { recursive: true, force: true });
  }
}

test('live: exported pool transactions match the popper-pools commands, from pledge to claim and refund', async (t) => {
  await withSeed(async ({ url, workDir, seed, cast, call, now, warp, deploy, node, pools, runPrinted, exported, sentSince }) => {
    const PLEDGER = seed.claimant;
    const HUNTER = seed.hunter;

    const TOKEN = call(seed.vaultA, 'asset()(address)');

    const deployPool = async (bondId, lifetime) => deploy('HuntPool', 'f(address,uint256,address,uint40)', [seed.registry, String(bondId), TOKEN, String((await now()) + lifetime)]);
    const winPool = await deployPool(3, 30 * DAY); // bond 3: proof "the black swan"
    const refundPool = await deployPool(1, 5 * DAY);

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
  });
});

test('live: exported co-pool transactions leave a pool in the state the popper-pools commands leave its twin in', async (t) => {
  await withSeed(async ({ url, seed, cast, call, now, warp, deploy, node, pools, runPrinted, exported, sentSince }) => {
    const SPONSOR = seed.claimant;
    const UW = seed.hunter;
    const PK_SPONSOR = PK_PLEDGER;
    const PK_UW = PK_HUNTER;
    const ASSET = call(seed.vaultA, 'asset()(address)');
    const [ONE, KEEP] = [1_000_000n, 3_000n];
    const units = (n) => String(BigInt(n) * ONE);
    cast('send', ASSET, 'mint(address,uint256)', UW, units(1_000_000), '--rpc-url', url, '--private-key', PK_SPONSOR);
    const claimParams = keccak256Hex(utf8ToBytes('underwritten proof'));
    const specHash = keccak256Hex(utf8ToBytes('underwritten spec'));
    const coPool = (deadline, params = claimParams) => deploy('CoUnderwritingPool', 'f((address,address,address,address,bytes32,bytes32,uint256,uint256,uint256,uint40,uint40,uint16,uint40,uint96))', [
      `(${seed.registry},${seed.vaultA},${SPONSOR},${seed.honestVerifier},${keccak256Hex(hexToBytes(params))},${specHash},${units(1_000)},${units(10_000)},${units(100)},${deadline},${30 * DAY},500,${14 * DAY},10000000000000000)`,
    ]);
    // One recipient per pool, never used before: what arrives there came from that pool.
    const pair = async (n) => {
      const deadline = (await now()) + 5 * DAY;
      const to = (side) => cast('to-check-sum-address', '0x' + `${side}${n}`.padStart(40, 'c'));
      return { printed: { pool: coPool(deadline), to: to('1') }, exported: { pool: coPool(deadline), to: to('2') } };
    };

    const num = (to, sig, ...args) => call(to, sig, ...args).split(/\s+/)[0];
    /** The pool as the chain reports it, without bondId and launchedAt, which can not be equal for two pools. */
    const state = ({ pool, to }) => ({
      ...Object.fromEntries(['state()(uint8)', 'initialBondShares()(uint256)', 'sponsorFirstLoss()(uint256)', 'premiumAssets()(uint256)', 'totalUnderwritten()(uint256)', 'totalBondedAssets()(uint256)',
        'underwriterSharePool()(uint256)', 'sponsorSharePayout()(uint256)', 'sponsorPremiumRefund()(uint256)', 'sponsorClaimed()(bool)'].map((sig) => [sig, num(pool, sig)])),
      stake: num(pool, 'underwrites(address)(uint256)', UW),
      claimed: num(pool, 'claimed(address)(bool)', UW),
      allowances: [SPONSOR, UW].map((who) => num(ASSET, 'allowance(address,address)(uint256)', who, pool)),
      assets: [pool, to].map((who) => num(ASSET, 'balanceOf(address)(uint256)', who)),
      shares: [pool, to].map((who) => num(seed.vaultA, 'balanceOf(address)(uint256)', who)),
    });

    /** Send one exported transaction, after checking that its gas limit leaves headroom over the least limit that works. */
    const send = async (x, action, pk, from) => {
      const least = BigInt(await rpc(url, 'eth_estimateGas', [{ from, to: x.to, data: x.data, value: '0x0' }]));
      assert.ok(least * 5n <= BigInt(x.gas) * 4n, `${action}: needs ${least}, exported ${x.gas}`);
      const r = JSON.parse(cast('send', x.to, x.data, '--value', x.value, '--gas-limit', x.gas, '--rpc-url', url, '--private-key', pk, '--json'));
      assert.equal(r.status, '0x1', `${action} reverted`);
    };

    /** The printed command on one pool, the exports `actions` ([action, fields]) on its twin; then both have to look the same. */
    const step = async (twins, by, printedArgs, actions, { safe = false } = {}) => {
      const [pk, from] = by === 'sponsor' ? [PK_SPONSOR, SPONSOR] : [PK_UW, UW];
      const before = state(twins.printed);
      const start = Number(await rpc(url, 'eth_blockNumber'));
      runPrinted(pools(['underwrite', printedArgs[0], '--pool', twins.printed.pool, ...printedArgs.slice(1)]), pk);
      const printed = await sentSince(start);
      const { pool } = twins.exported;
      let txs = actions.map(([action, fields]) => exported(action, pool, fields));
      if (safe) {
        // The batch has no gas field: the single exports of the same calls supply it.
        const [action, fields] = actions.at(-1);
        const batch = JSON.parse(node(CLI, ['export', action, '--contract', pool, '--chain', '31337', ...fields, '--safe', '--token', ASSET]).stdout);
        assert.deepEqual(batch.transactions, txs.map(({ to, value, data }) => ({ to, value, data })));
        txs = batch.transactions.map((x, i) => ({ ...x, gas: txs[i].gas }));
      }
      const twin = (hex) => hex.toLowerCase().replaceAll(twins.printed.pool.slice(2).toLowerCase(), pool.slice(2).toLowerCase()).replaceAll(twins.printed.to.slice(2).toLowerCase(), twins.exported.to.slice(2).toLowerCase());
      assert.deepEqual(txs.map((x) => [x.to.toLowerCase(), x.data, x.value]), printed.map((x) => [twin(x.to), twin(x.data), x.value]), printedArgs[0]);
      for (const [i, x] of txs.entries()) await send(x, actions[i][0], pk, from);
      const after = state(twins.printed);
      assert.notDeepEqual(after, before, `${printedArgs[0]}: the popper-pools command changed nothing`);
      assert.deepEqual(state(twins.exported), after, `${printedArgs[0]}: different resulting state`);
      return after;
    };

    const fund = (twins, opts) => step(twins, 'sponsor', ['fund', '--first-loss', units(1_000), '--premium', units(100), '--from', SPONSOR],
      [['co.approve', ['--token', ASSET, '--amount', units(1_100)]], ['co.fundSponsor', ['--first-loss', units(1_000), '--premium', units(100)]]], opts);
    const deposit = (twins, opts) => step(twins, 'underwriter', ['deposit', '--amount', units(5_000), '--from', UW],
      [['co.approve', ['--token', ASSET, '--amount', units(5_000)]], ['co.underwrite', ['--assets', units(5_000)]]], opts);

    await t.test('full life: fund, underwrite, withdraw a part, launch, unbond, finalize, both claims', async () => {
      const twins = await pair(1);
      await fund(twins);
      await deposit(twins);
      await step(twins, 'underwriter', ['withdraw', '--amount', units(2_000), '--to', twins.printed.to, '--from', UW], [['co.withdrawUnderwriting', ['--assets', units(2_000), '--to', twins.exported.to]]]);
      const min = units(KEEP);
      const launched = await step(twins, 'sponsor', ['launch', '--claim-params', claimParams, '--uri', 'ipfs://pool-spec', '--min-shares', '1', '--min-underwritten', min, '--from', SPONSOR],
        [['co.launchBond', ['--verifier', seed.honestVerifier, '--claim-params', claimParams, '--spec-hash', specHash, '--uri', 'ipfs://pool-spec', '--min-shares', '1', '--min-underwritten', min]]]);
      assert.equal(launched['state()(uint8)'], '1');
      assert.notEqual(num(twins.printed.pool, 'bondId()(uint256)'), num(twins.exported.pool, 'bondId()(uint256)'));
      await step(twins, 'sponsor', ['unbond', '--from', SPONSOR], [['co.initiateUnbond', []]]);
      await warp(14 * DAY + 60);
      const settled = await step(twins, 'underwriter', ['finalize'], [['co.finalize', []]]);
      assert.equal(settled['state()(uint8)'], '3');
      await step(twins, 'underwriter', ['claim', '--to', twins.printed.to, '--from', UW], [['co.claimUnderwriter', ['--to', twins.exported.to]]]);
      const end = await step(twins, 'sponsor', ['claim', '--to', twins.printed.to, '--from', SPONSOR], [['co.claimSponsor', ['--to', twins.exported.to]]]);
      assert.equal(end['sponsorClaimed()(bool)'], 'true');
      assert.ok(BigInt(end.shares[1]) > 0n);
    });

    await t.test('unlaunched pool, deposits as Safe batches: cancel, then both sides take their money back', async () => {
      const twins = await pair(2);
      await fund(twins, { safe: true });
      await deposit(twins, { safe: true });
      await warp(5 * DAY + 60);
      await step(twins, 'underwriter', ['refund', '--to', twins.printed.to, '--from', UW], [['co.cancelFunding', []], ['co.claimUnderwriter', ['--to', twins.exported.to]]]);
      const end = await step(twins, 'sponsor', ['refund', '--to', twins.printed.to, '--from', SPONSOR], [['co.claimSponsor', ['--to', twins.exported.to]]]);
      assert.deepEqual([end['state()(uint8)'], end.assets], ['5', ['0', units(6_100)]]);
    });

    await t.test('the launch gas limit also covers the longest claimParams and reference', async () => {
      const params = '0x' + 'ab'.repeat(MAX_CLAIM_PARAMS);
      const pool = coPool((await now()) + 5 * DAY, params);
      for (const [pk, from, action, fields] of [
        [PK_SPONSOR, SPONSOR, 'co.approve', ['--token', ASSET, '--amount', units(1_100)]],
        [PK_SPONSOR, SPONSOR, 'co.fundSponsor', ['--first-loss', units(1_000), '--premium', units(100)]],
        [PK_SPONSOR, SPONSOR, 'co.launchBond', ['--verifier', seed.honestVerifier, '--claim-params', params, '--spec-hash', specHash, '--uri', 'x'.repeat(256), '--min-underwritten', '0']],
      ]) await send(exported(action, pool, fields), action, pk, from);
      assert.equal(num(pool, 'state()(uint8)'), '1');
    });
  });
});
