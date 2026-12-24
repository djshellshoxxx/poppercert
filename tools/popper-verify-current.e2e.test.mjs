// popper-verify-current.e2e.test.mjs - live Anvil: export a certificate, change the bond with cast, check it again.
// Run: node --test tools/popper-verify-current.e2e.test.mjs (needs `anvil`, `forge`, `cast`). Every key here is one of anvil's
// public test keys and the canary "secret" is the seed script's public test value. Licence: MIT.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { createServer } from 'node:net';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ENV = { ...process.env, PATH: `${process.env.HOME}/.foundry/bin:${process.env.PATH || ''}` };
// anvil account 0 (the seeded claimant), public and worthless
const PK_CLAIMANT = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';

const freePort = () => new Promise((res, rej) => {
  const s = createServer().on('error', rej).listen(0, '127.0.0.1', () => {
    const { port } = s.address();
    s.close(() => res(port));
  });
});

test('popper-verify-current live: SAME_STATE, CHANGED after a commit, a top-up and an unbonding, CLOSED after a falsification', async () => {
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const dir = mkdtempSync(join(tmpdir(), 'popper-current-e2e-'));
  const anvil = spawn('anvil', ['--port', String(port), '--silent'], { stdio: 'ignore', env: ENV });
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
    const out = execFileSync('forge', ['script', 'script/SeedLocal.s.sol', '--rpc-url', url, '--broadcast'], { cwd: ROOT, encoding: 'utf8', env: ENV, maxBuffer: 1 << 26 });
    const seed = JSON.parse(/SEED_JSON=(\{.*\})/.exec(out)[1]);
    const REG = seed.registry;
    const send = (key, ...args) => cast('send', '--gas-limit', '3000000', '--private-key', key, REG, ...args);
    const tool = (name, ...args) => spawnSync(process.execPath, [join(ROOT, 'tools', name), ...args], { encoding: 'utf8', env: ENV, cwd: dir });
    const exportBond = (id) => {
      const file = `bond-${id}.json`;
      const r = tool('popper-cert.mjs', 'export', String(id), '--registry', REG, '--rpc', url, '--confirmations', '0', '--out', file);
      assert.equal(r.status, 0, r.stderr);
      const number = JSON.parse(readFileSync(join(dir, file), 'utf8')).block.number;
      return { file, hash: cast('block', number, '--field', 'hash') };
    };
    const current = ({ file, hash }) => {
      cast('rpc', 'evm_mine');
      const r = tool('popper-verify-current.mjs', '--cert', file, '--registry', REG, '--block-hash', hash, '--rpc', url, '--confirmations', '0', '--json');
      assert.ok(r.stdout, r.stderr);
      return { code: r.status, ...JSON.parse(r.stdout) };
    };

    const one = exportBond(1);
    const canary = exportBond(7);

    const same = current(one);
    assert.deepEqual([same.code, same.currentState.status, same.currentState.changed], [0, 'SAME_STATE', []], JSON.stringify(same));
    assert.match(same.currentState.blockHash, /^0x[0-9a-f]{64}$/);

    // a hunter commits to the canary bond: the stored reveal deadline moves
    const salt = '0x' + '5a'.repeat(32);
    const proof = '0x' + Buffer.from('seed-local canary secret').toString('hex');
    const hunter = seed.hunter;
    const digest = execFileSync('cast', ['keccak', salt + proof.slice(2)], { encoding: 'utf8', env: ENV }).trim();
    const commit = cast('call', REG, 'commitHashOf(uint256,address,bytes32,bytes32)(bytes32)', '7', hunter, digest, salt);
    send(seed.hunterKey, 'commitChallenge(uint256,bytes32)', '7', commit, '--value', '10000000000000000');
    const committed = current(canary);
    assert.deepEqual([committed.code, committed.currentState.status, committed.currentState.changed], [1, 'CHANGED', ['challengeDeadline']], JSON.stringify(committed));
    assert.match(committed.warnings.join(), /reveal window is still open/);

    send(PK_CLAIMANT, 'topUp(uint256,uint256,uint256)', '1', '1000000000', '0');
    const topped = current(one);
    assert.equal(topped.currentState.status, 'CHANGED', JSON.stringify(topped));
    for (const field of ['shares', 'principalAssets', 'scdAccum', 'scdCheckpoint']) assert.ok(topped.currentState.changed.includes(field), field);

    send(PK_CLAIMANT, 'initiateUnbond(uint256)', '1');
    const unbonding = current(one);
    assert.equal(unbonding.currentState.status, 'CHANGED');
    assert.ok(unbonding.currentState.changed.includes('state') && unbonding.currentState.changed.includes('unbondReadyAt'));

    cast('rpc', 'evm_increaseTime', '660');
    cast('rpc', 'evm_mine');
    send(seed.hunterKey, 'revealAndFalsify(uint256,bytes,bytes32)', '7', proof, salt);
    const closed = current(canary);
    assert.deepEqual([closed.code, closed.currentState.status], [1, 'CLOSED'], JSON.stringify(closed));
    for (const field of ['state', 'closedAt', 'shares']) assert.ok(closed.currentState.changed.includes(field), field);

    // a trusted hash that is not the certificate's block: refused before any look at the present
    const wrong = current({ file: one.file, hash: '0x' + '00'.repeat(32) });
    assert.deepEqual([wrong.code, wrong.ok, wrong.currentState.status], [1, false, 'UNKNOWN']);
  } finally {
    anvil.kill('SIGTERM');
    rmSync(dir, { recursive: true, force: true });
  }
});
