// popper-bond.e2e.test.mjs - live Anvil: preflight a createBond / topUp, sign exactly the unsigned transactions it printed with
// `cast send` (well-known Anvil key), check that its blockers match a real revert, and redeem vault shares after settle and
// withdrawShares. Run: node --test tools/popper-bond.e2e.test.mjs (needs anvil, forge, cast and out/). Licence: MIT.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync, spawnSync } from 'node:child_process';
import { createServer } from 'node:net';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(here, '..');
const CLI = resolve(here, 'popper-bond.mjs');
const ENV = { ...process.env, PATH: `${process.env.HOME}/.foundry/bin:${process.env.PATH || ''}` };
// Anvil's public default account 0 (the seeded claimant) and an account with no seeded tokens. Worthless outside a local node.
const PK = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const CLAIMANT = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';
const BROKE = '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC';
const DELEGATED = '0x000000000000000000000000000000000000de1e';
const built = existsSync(resolve(ROOT, 'out/PopperRegistry.sol/PopperRegistry.json')) && spawnSync('anvil', ['--version'], { env: ENV }).status === 0;

const freePort = () => new Promise((res, rej) => {
  const s = createServer().on('error', rej);
  s.listen(0, '127.0.0.1', () => {
    const { port } = s.address();
    s.close(() => res(port));
  });
});

test('live: preflight, send the unsigned plan, hit the blockers, redeem', { skip: !built && !process.env.CI_REQUIRE_BUILD && 'needs a forge build and anvil' }, async () => {
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const anvil = spawn('anvil', ['--port', String(port), '--silent'], { stdio: 'ignore', env: ENV });
  try {
    const cast = (...a) => execFileSync('cast', [...a, '--rpc-url', url], { encoding: 'utf8', env: ENV, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    const uint = (...a) => BigInt(cast('call', ...a).split(/\s+/)[0]);
    const deadline = Date.now() + 15_000;
    for (;;) {
      try {
        cast('chain-id');
        break;
      } catch (e) {
        if (Date.now() > deadline) throw e;
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    const seedOut = execFileSync('forge', ['script', 'script/SeedLocal.s.sol', '--rpc-url', url, '--broadcast'], { cwd: ROOT, encoding: 'utf8', env: ENV, maxBuffer: 1 << 26 });
    const seed = JSON.parse(/SEED_JSON=(\{.*\})/.exec(seedOut)[1]);
    const bond = (...a) => {
      const r = spawnSync(process.execPath, [CLI, ...a, '--rpc', url, '--json'], { encoding: 'utf8', env: ENV, timeout: 30_000 });
      return { status: r.status, json: JSON.parse(r.stdout), stderr: r.stderr };
    };
    const send = (tx) => {
      const receipt = JSON.parse(cast('send', tx.to, tx.data, '--value', tx.value, '--gas-limit', tx.gas, '--private-key', PK, '--json'));
      assert.equal(receipt.status, '0x1', tx.description);
    };
    const create = (over = {}, extra = ['--unsigned']) => {
      const f = {
        registry: seed.registry, from: CLAIMANT, vault: seed.vaultA, verifier: seed.canaryVerifier, 'claim-params': '0x' + '22'.repeat(32),
        'spec-hash': '0x' + '33'.repeat(32), 'unbonding-days': '30', 'commit-deposit-wei': '10000000000000000', assets: '1000000', 'min-shares-out': '1', ...over,
      };
      return bond('preflight', 'create', ...Object.entries(f).flatMap(([k, v]) => ['--' + k, v]), ...extra);
    };
    const count = () => uint(seed.registry, 'bondCount()(uint256)');

    // (a) clean: the seed left a maximal allowance, so just createBond
    const before = count();
    const clean = create({ kind: 'canary' });
    assert.equal(clean.status, 0, clean.stderr);
    assert.deepEqual(clean.json.blockers, []);
    assert.deepEqual(clean.json.facts.notChecked, []);
    assert.deepEqual(clean.json.transactions.map((t) => t.action), ['createBond']);
    clean.json.transactions.forEach(send);
    assert.equal(count(), before + 1n);
    const newId = count().toString();

    // (b) short allowance: approve first, and the pair works as printed
    cast('send', seed.asset, 'approve(address,uint256)', seed.registry, '0', '--private-key', PK);
    const short = create();
    assert.equal(short.status, 0, short.stderr);
    assert.deepEqual(short.json.transactions.map((t) => t.action), ['approve', 'createBond']);
    short.json.transactions.forEach(send);
    assert.equal(count(), before + 2n);

    // short balance
    const broke = create({ from: BROKE });
    assert.equal(broke.status, 1);
    assert.ok(broke.json.blockers.some((b) => b.code === 'InsufficientBalance'));
    assert.equal(broke.json.transactions, undefined);
    // codeless and delegated verifiers, and the registry really does refuse the delegated one
    const codeless = create({ verifier: BROKE });
    assert.ok(codeless.json.blockers.some((b) => b.code === 'NotAContract'));
    cast('rpc', 'anvil_setCode', DELEGATED, '0xef0100' + seed.canaryVerifier.slice(2));
    const delegated = create({ verifier: DELEGATED });
    assert.equal(delegated.status, 1);
    assert.ok(delegated.json.blockers.some((b) => b.code === 'DelegatedVerifier'), JSON.stringify(delegated.json.blockers));
    cast('send', seed.asset, 'approve(address,uint256)', seed.registry, '1000000', '--private-key', PK);
    assert.throws(() => cast('call', seed.registry, 'createBond((address,address,bytes,bytes32,string,uint40,uint16,uint96,uint256,uint256))',
      `(${seed.vaultA},${DELEGATED},0x${'22'.repeat(32)},0x${'33'.repeat(32)},"",2592000,0,10000000000000000,1000000,0)`, '--from', CLAIMANT, '--gas-limit', '3000000'),
      (e) => /0x89c7fea4|DelegatedVerifier/.test(String(e.stderr))); // DelegatedVerifier()

    // topUp of the new bond with the allowance just set
    const top = bond('preflight', 'topup', '--registry', seed.registry, '--from', CLAIMANT, '--bond', newId, '--assets', '1000000', '--min-shares-out', '1', '--unsigned');
    assert.equal(top.status, 0, top.stderr);
    assert.deepEqual(top.json.transactions.map((t) => t.action), ['topUp']);
    top.json.transactions.forEach(send);

    const terms = bond('terms', newId, '--registry', seed.registry);
    assert.equal(terms.status, 0, terms.stderr);
    assert.equal(terms.json.kind, 'canary');
    assert.equal(terms.json.conditions.at(-1).id, 'not-proof');

    // (c) redeem after settle + withdrawShares (seed bond 4 is unbonding with the 14 day minimum)
    cast('rpc', 'evm_increaseTime', String(15 * 86400));
    cast('rpc', 'evm_mine');
    cast('send', seed.registry, 'settle(uint256)', String(seed.settleBond), '--gas-limit', '3000000', '--private-key', PK);
    const credit = uint(seed.registry, 'shareCredits(address,address)(uint256)', seed.vaultA, CLAIMANT);
    assert.ok(credit > 0n);
    cast('send', seed.registry, 'withdrawShares(address,address,uint256)', seed.vaultA, CLAIMANT, String(credit), '--gas-limit', '1000000', '--private-key', PK);
    const assetsBefore = uint(seed.asset, 'balanceOf(address)(uint256)', CLAIMANT);
    const redeem = bond('redeem', '--vault', seed.vaultA, '--owner', CLAIMANT);
    assert.equal(redeem.status, 0, redeem.stderr);
    assert.equal(redeem.json.shares, credit.toString());
    send(redeem.json.transaction);
    assert.equal(uint(seed.vaultA, 'balanceOf(address)(uint256)', CLAIMANT), 0n);
    assert.equal(uint(seed.asset, 'balanceOf(address)(uint256)', CLAIMANT) - assetsBefore, BigInt(redeem.json.previewAssets));
    assert.equal(bond('redeem', '--vault', seed.vaultA, '--owner', CLAIMANT).status, 1); // nothing left
  } finally {
    anvil.kill('SIGTERM');
  }
});
