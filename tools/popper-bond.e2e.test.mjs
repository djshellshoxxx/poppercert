// popper-bond.e2e.test.mjs - live Anvil: preflight a createBond / topUp, sign exactly the unsigned transactions it printed with
// `cast send` (well-known Anvil key), check that its blockers match a real revert, and redeem vault shares after settle and
// withdrawShares. A second test watches a claimant's new bond with `mine --watch` while another account commits against it and
// the claimant unbonds and settles. Run: node --test tools/popper-bond.e2e.test.mjs (needs anvil, forge, cast and out/). Licence: MIT.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync, spawnSync } from 'node:child_process';
import { createServer } from 'node:net';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { foundryTestEnv } from './lib/test-env.mjs';
import { validate } from '../client/js/json-schema.js';

const here = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(here, '..');
const CLI = resolve(here, 'popper-bond.mjs');
const ENV = foundryTestEnv();
// Anvil's public default account 0 (the seeded claimant) and an account with no seeded tokens. Worthless outside a local node.
const PK = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const CLAIMANT = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';
const BROKE = '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC';
const DELEGATED = '0x000000000000000000000000000000000000de1e';
const VAULT_IMPL = '0x000000000000000000000000000000000000ca9d';

/**
 * Test-only runtime code for `anvil_setCode`: maxDeposit(address) answers `cap`, every other call is delegatecalled to
 * `impl` (the seeded mock vault's own code, so its storage stays where it is). The seeded vaults report no cap.
 */
function cappedVault(impl, cap) {
  const word = cap.toString(16).padStart(64, '0');
  const code = (capAt, okAt) => '5f3560e01c63402d267d1460' + capAt + '57' // selector == maxDeposit(address)
    + '365f5f375f5f365f73' + impl.slice(2) + '5af4' + '3d5f5f3e60' + okAt + '57' + '3d5ffd' // delegate, bubble a revert
    + '5b3d5ff3' // ok: return
    + '5b7f' + word + '5f5260205ff3'; // cap
  const draft = code('00', '00');
  const capAt = draft.indexOf('5b7f' + word) / 2;
  const okAt = draft.indexOf('5b3d5ff3') / 2;
  return '0x' + code(capAt.toString(16).padStart(2, '0'), okAt.toString(16).padStart(2, '0'));
}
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

    // the vault deposit cap, read live for the registry. The mock does not enforce it on deposit; a real capped vault would.
    const original = cast('code', seed.vaultA);
    cast('rpc', 'anvil_setCode', VAULT_IMPL, original);
    cast('rpc', 'anvil_setCode', seed.vaultA, cappedVault(VAULT_IMPL, 999_999n));
    assert.equal(uint(seed.vaultA, 'maxDeposit(address)(uint256)', seed.registry), 999_999n);
    assert.equal(uint(seed.vaultA, 'balanceOf(address)(uint256)', seed.registry) > 0n, true); // delegated reads still work
    for (const capped of [create(), bond('preflight', 'topup', '--registry', seed.registry, '--from', CLAIMANT, '--bond', newId, '--assets', '1000000', '--unsigned')]) {
      assert.equal(capped.status, 1, capped.stderr);
      assert.deepEqual(capped.json.blockers.map((b) => b.code), ['DepositCapExceeded']);
      assert.equal(capped.json.facts.maxDeposit, '999999');
      assert.equal(capped.json.transactions, undefined);
    }
    cast('rpc', 'anvil_setCode', seed.vaultA, original);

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

const HUNTER_PK = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d'; // anvil public account 1
const SCHEMA = () => JSON.parse(readFileSync(resolve(ROOT, 'docs/schemas/bond-watch.schema.json'), 'utf8'));

test('live: mine lists the claimant\'s new bond and --watch reports a commit, unbonding, settle ready and the credit', { skip: !built && !process.env.CI_REQUIRE_BUILD && 'needs a forge build and anvil' }, async () => {
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const anvil = spawn('anvil', ['--port', String(port), '--silent'], { stdio: 'ignore', env: ENV });
  let watch = null;
  try {
    const cast = (...a) => execFileSync('cast', [...a, '--rpc-url', url], { encoding: 'utf8', env: ENV, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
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
    const send = (key, to, sig, args, ...extra) => {
      const receipt = JSON.parse(cast('send', to, sig, ...args, '--gas-limit', '3000000', '--private-key', key, '--json', ...extra));
      assert.equal(receipt.status, '0x1', sig);
    };
    cast('send', seed.asset, 'approve(address,uint256)', seed.registry, '1000000', '--private-key', PK);
    send(PK, seed.registry, 'createBond((address,address,bytes,bytes32,string,uint40,uint16,uint96,uint256,uint256))',
      [`(${seed.vaultA},${seed.canaryVerifier},0x${'22'.repeat(32)},0x${'33'.repeat(32)},"",2592000,0,10000000000000000,1000000,0)`]);
    const id = cast('call', seed.registry, 'bondCount()(uint256)').split(/\s+/)[0];

    const argv = [CLI, 'mine', '--claimant', CLAIMANT, '--registry', seed.registry, '--rpc', url, '--json'];
    const schema = SCHEMA();
    const listed = spawnSync(process.execPath, argv, { encoding: 'utf8', env: ENV, timeout: 30_000 });
    assert.equal(listed.status, 0, listed.stderr);
    const list = JSON.parse(listed.stdout);
    assert.deepEqual(validate(schema, list).errors, []);
    const mine = list.bonds.find((b) => b.bondId === id);
    assert.equal(mine.state, 'ACTIVE');
    assert.equal(mine.challengeOpen, false);
    assert.match(mine.next.command, /initiateUnbond/);

    watch = spawn(process.execPath, [...argv, '--watch', '--interval', '1'], { env: ENV, stdio: ['ignore', 'pipe', 'pipe'] });
    const exited = new Promise((r) => watch.on('exit', (code) => r(code)));
    let buffered = '';
    let stderr = '';
    const lines = [];
    watch.stderr.on('data', (d) => { stderr += d; });
    watch.stdout.on('data', (d) => {
      buffered += d;
      const parts = buffered.split('\n');
      buffered = parts.pop();
      lines.push(...parts.filter(Boolean).map((l) => JSON.parse(l)));
    });
    const seen = async (what, match) => {
      const until = Date.now() + 30_000;
      while (!lines.some(match)) {
        if (Date.now() > until || watch.exitCode !== null) assert.fail(`no ${what}: ${stderr} ${JSON.stringify(lines)}`);
        await new Promise((r) => setTimeout(r, 100));
      }
      return lines.find(match);
    };
    const event = (name) => seen(name, (l) => l.type === 'event' && l.event === name && !l.atStart && (l.bondId === id || l.bondIds?.includes(id)));
    await seen('status line', (l) => l.type === 'status');

    send(HUNTER_PK, seed.registry, 'commitChallenge(uint256,bytes32)', [id, '0x' + '44'.repeat(32)], '--value', '10000000000000000');
    assert.equal((await event('CHALLENGED')).challengeOpen, true);
    send(PK, seed.registry, 'initiateUnbond(uint256)', [id]);
    await event('UNBONDING');
    cast('rpc', 'evm_increaseTime', String(31 * 86400));
    cast('rpc', 'evm_mine');
    assert.match((await event('SETTLE_READY')).command, /"settle\(uint256\)"/);
    send(PK, seed.registry, 'settle(uint256)', [id]);
    assert.match((await event('CREDIT_WAITING')).command, /withdrawShares/);

    watch.kill('SIGINT');
    assert.equal(await exited, 0, stderr);
    for (const l of lines) assert.deepEqual(validate(schema, l).errors, [], JSON.stringify(l));
    for (const name of ['CHALLENGED', 'UNBONDING', 'SETTLE_READY']) {
      assert.equal(lines.filter((l) => l.event === name && l.bondId === id).length, 1, name);
    }
  } finally {
    watch?.kill('SIGKILL');
    anvil.kill('SIGTERM');
  }
});
