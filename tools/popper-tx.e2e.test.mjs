// popper-tx.e2e.test.mjs - live Anvil: export unsigned transactions with popper-tx, sign exactly the exported fields with
// `cast send` (well-known Anvil key), then track the hashes with popper-tx until confirmed, plus reverted ones.
// Run: node --test tools/popper-tx.e2e.test.mjs (needs anvil, forge, cast on PATH). Licence: MIT.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync, spawnSync } from 'node:child_process';
import { createServer } from 'node:net';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildCommitBackup } from '../client/js/commit.js';
import { keccak256Hex } from '../client/js/keccak.js';

const here = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(here, '..');
const CLI = resolve(here, 'popper-tx.mjs');
const ENV = { ...process.env, PATH: `${process.env.HOME}/.foundry/bin:${process.env.PATH || ''}` };
// Anvil's public default account 0 (worthless outside a local node).
const PK = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';

// Anvil's public default account 1, the hunter.
const HUNTER_PK = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
const HUNTER = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
const freePort = () => new Promise((res, rej) => {
  const s = createServer().on('error', rej);
  s.listen(0, '127.0.0.1', () => {
    const { port } = s.address();
    s.close(() => res(port));
  });
});

test('live: exported fields sign and confirm; reverts are reported as reverted', async () => {
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const anvil = spawn('anvil', ['--port', String(port), '--silent'], { stdio: 'ignore', env: ENV });
  try {
    const cast = (...a) => execFileSync('cast', [...a, '--rpc-url', url], { encoding: 'utf8', env: ENV, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    for (let i = 0; ; i++) {
      try {
        cast('chain-id');
        break;
      } catch (e) {
        if (i > 100) throw e;
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    const seedOut = execFileSync('forge', ['script', 'script/SeedLocal.s.sol', '--rpc-url', url, '--broadcast'], { cwd: ROOT, encoding: 'utf8', env: ENV, maxBuffer: 1 << 26 });
    const seed = JSON.parse(/SEED_JSON=(\{.*\})/.exec(seedOut)[1]);
    const net = ['--registry', seed.registry, '--chain', '31337'];
    /** `exit` is the exit code that this call must have; `ok` in the JSON is true with 0 only. */
    const popper = (exit, ...a) => {
      const r = spawnSync(process.execPath, [CLI, ...a, '--json'], { encoding: 'utf8', env: ENV });
      assert.equal(r.status, exit, `popper-tx ${a.join(' ')}: ${r.stderr}`);
      const body = JSON.parse(r.stdout);
      if (a[0] === 'status') assert.equal(body.ok, exit === 0);
      return body;
    };
    const exported = (action, ...flags) => popper(0, 'export', action, ...net, ...flags);
    // sign exactly what was exported
    const send = (tx, key = PK) => cast('send', tx.to, tx.data, '--value', tx.value, '--gas-limit', tx.gas, '--private-key', key, '--async');
    const statusExits = (exit, hash, ...extra) => popper(exit, 'status', hash, ...net, '--rpc', url, ...extra).status;
    const status = (...a) => statusExits(0, ...a);

    send(exported('approve', '--token', seed.asset, '--amount', '1000000'));
    const topUpHash = send(exported('topUp', '--bond', '1', '--assets', '1000000'));
    const early = statusExits(3, topUpHash, '--confirmations', '3');
    assert.equal(early.state, 'succeeded');
    assert.equal(early.final, false);
    cast('rpc', 'anvil_mine', '3');
    const done = status(topUpHash, '--confirmations', '3');
    assert.deepEqual([done.state, done.final, done.crossChecked, done.calls[0].name, done.calls[0].args.bondId], ['succeeded', true, false, 'topUp', '1']);

    const create = () => send(exported('createBond', '--vault', seed.vaultA, '--verifier', seed.honestVerifier, '--spec-hash', '0x' + '22'.repeat(32),
      '--unbonding-days', '30', '--commit-deposit-wei', '10000000000000000', '--assets', '1000000'));
    // the topUp consumed the whole allowance, so this one reverts inside the token
    const unapproved = statusExits(4, create(), '--confirmations', '1');
    assert.equal(unapproved.state, 'reverted');
    assert.ok(unapproved.revertReason);
    send(exported('approve', '--token', seed.asset, '--amount', '1000000'));
    const create2 = create();
    const created = status(create2, '--confirmations', '1');
    assert.equal(created.state, 'succeeded');
    assert.equal(created.bondId, cast('call', seed.registry, 'bondCount()(uint256)').split(/\s+/)[0]);

    const commit = status(send(exported('commitChallenge', '--bond', '1', '--commit-hash', '0x' + '33'.repeat(32), '--deposit-wei', '10000000000000000')), '--confirmations', '1');
    assert.equal(commit.state, 'succeeded');
    assert.match(commit.meaning[0], /NOT a falsification/);

    const bad = statusExits(4, send(exported('settle', '--bond', '1')), '--confirmations', '1');
    assert.deepEqual([bad.state, bad.final, bad.revertReason], ['reverted', true, 'WrongState']);

    assert.equal(statusExits(3, '0x' + '44'.repeat(32)).state, 'not-found');

    // a 10 KB reveal: the exported gas limit has to carry the proof, or it is published for nothing
    const dir = mkdtempSync(join(tmpdir(), 'popper-tx-'));
    try {
      const proof = new Uint8Array(10_000).fill(0xaa);
      send(exported('approve', '--token', seed.asset, '--amount', '1000000'));
      send(exported('createBond', '--vault', seed.vaultA, '--verifier', seed.honestVerifier, '--claim-params', keccak256Hex(proof),
        '--spec-hash', '0x' + '22'.repeat(32), '--unbonding-days', '30', '--commit-deposit-wei', '10000000000000000', '--assets', '1000000'));
      const bondId = BigInt(cast('call', seed.registry, 'bondCount()(uint256)').split(/\s+/)[0]);
      const backup = buildCommitBackup({ chainId: 31337n, registry: seed.registry, bondId, hunter: HUNTER, proof, salt: '0x' + 'cd'.repeat(32) });
      writeFileSync(join(dir, 'backup.json'), JSON.stringify(backup), { mode: 0o600 });
      send(exported('commitChallenge', '--bond', String(bondId), '--commit-hash', backup.commitHash, '--deposit-wei', '10000000000000000'), HUNTER_PK);
      // before maturity the export refuses and leaves no file; after it the exported transaction falsifies the bond
      const reveal = ['revealAndFalsify', '--backup', join(dir, 'backup.json'), '--out', join(dir, 'reveal.json'), '--rpc', url];
      const early = spawnSync(process.execPath, [CLI, 'export', ...reveal, ...net], { encoding: 'utf8', env: ENV });
      assert.equal(early.status, 1);
      assert.match(early.stderr, /commit MATURING.*left until 20\d\d-/);
      assert.equal(existsSync(join(dir, 'reveal.json')), false);
      cast('rpc', 'evm_increaseTime', '700');
      cast('rpc', 'evm_mine');
      assert.equal(exported(...reveal, '--bond', String(bondId)).checked.status, 'REVEALABLE');
      const revealed = status(send(JSON.parse(readFileSync(join(dir, 'reveal.json'), 'utf8')), HUNTER_PK), '--confirmations', '1');
      assert.deepEqual([revealed.state, revealed.revertReason, revealed.calls[0].args.proofBytes], ['succeeded', null, '10000']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  } finally {
    anvil.kill('SIGTERM');
  }
});
