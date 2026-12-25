// popper-keeper.e2e.test.mjs - live Anvil test of the trust rule for multi-bond reads: somebody creates a real bond on a hostile
// vault (hand-assembled bytecode, no Solidity file) whose convertToShares burns all gas, which a node reports as an error that
// is not a revert. The keeper must list that bond as not checked and still offer every other bond's actions.
// (tools/popper-cli.e2e.test.mjs runs the printed commands of honest bonds.) Needs anvil, forge and cast. Licence: MIT.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { createServer } from 'node:net';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { WRITE_ABI } from '../client/js/tx-export.js';
import { encodeCall, selector } from '../client/js/abi.js';
import { RpcClient } from '../client/js/rpc.js';
import { KEEPER_ABI } from './popper-keeper.mjs';
import { foundryTestEnv } from './lib/test-env.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(here, '..');
const KEEPER = resolve(here, 'popper-keeper.mjs');
const ENV = foundryTestEnv();
const PK = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80'; // anvil's public account 0, the seed's claimant
const DAY = 86_400;

const freePort = () => new Promise((res, rej) => {
  const s = createServer().on('error', rej);
  s.listen(0, '127.0.0.1', () => {
    const { port } = s.address();
    s.close(() => res(port));
  });
});

/** Creation code of a "vault" that is honest until its bond exists: slot 0 is the share supply, slot 1 invented yield. */
function hostileVault(asset) {
  const sel = (name, ...types) => selector({ type: 'function', name, inputs: types.map((type) => ({ type })) }).slice(2);
  const arg = '600435'; // calldataload(4)
  const ret = '60005260206000f3'; // mstore(0, top) return(0, 32)
  const loop = (at) => '61' + at.toString(16).padStart(4, '0') + '56'; // jump to its own start until the gas is gone
  const cases = [
    [sel('asset'), () => '73' + asset.slice(2).toLowerCase() + ret],
    [sel('balanceOf', 'address'), () => '600054' + ret],
    [sel('deposit', 'uint256', 'address'), () => `${arg}8060005401600055${ret}`],
    [sel('convertToAssets', 'uint256'), () => `${arg}60015401${ret}`],
    [sel('convertToShares', 'uint256'), loop],
    [sel('previewWithdraw', 'uint256'), loop],
  ];
  const head = '60003560e01c';
  const fallback = '60006000fd';
  let at = (head.length + fallback.length) / 2 + cases.length * 11;
  let jumps = '';
  let bodies = '';
  for (const [s, body] of cases) {
    const code = '5b' + body(at);
    jumps += '8063' + s + '1461' + at.toString(16).padStart(4, '0') + '57';
    bodies += code;
    at += code.length / 2;
  }
  const runtime = head + jumps + fallback + bodies;
  const size = (runtime.length / 2).toString(16).padStart(4, '0');
  return `0x61${size}80600a3d393df3${runtime}`;
}

test('live: a bond on a vault that burns all gas is not checked, every other bond reads as before', async () => {
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const anvil = spawn('anvil', ['--port', String(port), '--silent'], { stdio: 'ignore', env: ENV });
  try {
    const cast = (...a) => execFileSync('cast', [...a, '--rpc-url', url], { encoding: 'utf8', env: ENV, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    for (const until = Date.now() + 20_000; ;) {
      try {
        cast('chain-id');
        break;
      } catch (e) {
        if (Date.now() > until) throw e;
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    const seedOut = execFileSync('forge', ['script', 'script/SeedLocal.s.sol', '--rpc-url', url, '--broadcast'], { cwd: ROOT, encoding: 'utf8', env: ENV, maxBuffer: 1 << 26 });
    const { registry: REG, vaultA, claimant, honestVerifier } = JSON.parse(/SEED_JSON=(\{.*\})/.exec(seedOut)[1]);
    const send = (...a) => cast('send', ...a, '--private-key', PK);
    const count = () => BigInt(cast('call', REG, 'bondCount()(uint256)').split(' ')[0]);
    const USD = cast('call', vaultA, 'asset()(address)');
    const honest = count();

    const receipt = JSON.parse(execFileSync('cast', ['send', '--rpc-url', url, '--private-key', PK, '--json', '--create', hostileVault(USD)], { encoding: 'utf8', env: ENV }));
    const vault = receipt.contractAddress;
    const { createBond } = WRITE_ABI;
    const p = {
      vault, verifier: honestVerifier, claimParams: '0x' + '11'.repeat(32), specHash: '0x' + '22'.repeat(32), unbondingPeriod: BigInt(14 * DAY), trancheBps: 0n,
      commitDepositWei: 10n ** 16n, assets: 1_000_000n, minShares: 1n, metadataRef: '',
    };
    assert.deepEqual(createBond.inputs[0].components.map((c) => c.name).sort(), Object.keys(p).sort());
    send(USD, 'approve(address,uint256)', REG, String(p.assets));
    send(REG, encodeCall(createBond, [p]));
    const id = count();
    assert.equal(id, honest + 1n);

    send(vaultA, 'simulateYield(uint256)', '2000000000');
    cast('rpc', 'anvil_setStorageAt', vault, '0x1', '0x' + (1000n).toString(16).padStart(64, '0')); // "yield" on the hostile vault
    cast('rpc', 'evm_increaseTime', String(20 * DAY));
    cast('rpc', 'evm_mine');

    // What the node says about the burn: an answer to this one call, and not a revert.
    await assert.rejects(new RpcClient(url).ethCall(vault, encodeCall(KEEPER_ABI.convertToShares, [5n])), (e) => e.kind === 'rpc');

    const keeper = (...extra) => {
      const r = spawnSync(process.execPath, [KEEPER, '--rpc', url, '--registry', REG, '--chain', '31337', '--once', '--json', '--unsigned', '--include-optional', '--accounts', claimant, ...extra], { encoding: 'utf8', env: ENV });
      assert.equal(r.status, 0, r.stderr + r.stdout);
      return r.stdout.trim().split('\n').map((l) => JSON.parse(l));
    };
    const all = keeper();
    const without = keeper('--to-id', String(honest));
    const others = (recs) => recs.filter((r) => r.bondId !== String(id) && r.type !== 'scan' && r.type !== 'summary');
    assert.deepEqual(others(all), others(without));
    assert.ok(others(all).filter((r) => r.type === 'action' && r.action === 'skimYield').length >= 3);
    const mine = all.filter((r) => r.bondId === String(id));
    assert.deepEqual(mine.map((r) => [r.type, r.action ?? r.actions.join()]), [['action', 'initiateUnbond'], ['notChecked', 'skimYield,harvestYield']]);
    assert.deepEqual([mine[1].read, mine[1].reason], ['convertToShares', 'failed']);
    assert.equal(all.at(-1).notChecked, 1);
    assert.equal(without.at(-1).notChecked, 0);
  } finally {
    anvil.kill('SIGTERM');
  }
});
