// popper-track.e2e.test.mjs - live Anvil: a real settle is tracked to final, a reverting call exits 1, a call that succeeds at
// an address without code (or on a token that only returns false) exits 1, and with automine off
// the tool reports pending and then mined while it is running. Sends use Anvil's public test key through `cast`; the tool
// itself only reads. Run: node --test tools/popper-track.e2e.test.mjs (needs anvil, forge, cast on PATH). Licence: MIT.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { createServer } from 'node:net';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildUnsignedTx } from '../client/js/tx-export.js';
import { buildExtensionTx } from '../client/js/ext-tx-export.js';
import { foundryTestEnv } from './lib/test-env.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(here, '..');
const CLI = resolve(here, 'popper-track.mjs');
const ENV = foundryTestEnv();
// Anvil's public default account 0 (worthless outside a local node).
const PK = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';

const freePort = () => new Promise((res, rej) => {
  const s = createServer().on('error', rej);
  s.listen(0, '127.0.0.1', () => {
    const { port } = s.address();
    s.close(() => res(port));
  });
});

/** The tool as a running child: `until(state)` resolves when that state line appears, `done` with exit code and lines. */
function track(args) {
  const child = spawn(process.execPath, [CLI, 'wait', ...args, '--json'], { env: ENV, stdio: ['ignore', 'pipe', 'pipe'] });
  const lines = [];
  const waiters = [];
  let buffer = '';
  let stderr = '';
  child.stderr.on('data', (d) => { stderr += d; });
  child.stdout.on('data', (d) => {
    buffer += d;
    for (let i = buffer.indexOf('\n'); i >= 0; i = buffer.indexOf('\n')) {
      lines.push(JSON.parse(buffer.slice(0, i)));
      buffer = buffer.slice(i + 1);
    }
    for (const w of waiters.slice()) w();
  });
  const done = new Promise((res) => child.on('close', (code) => res({ code, lines, stderr })));
  const until = (state) => new Promise((res, rej) => {
    const timer = setTimeout(() => rej(new Error(`no ${state} line in 30 s: ${stderr}`)), 30_000);
    const look = () => {
      const hit = lines.find((l) => l.state === state);
      if (!hit) return;
      clearTimeout(timer);
      waiters.splice(waiters.indexOf(look), 1);
      res(hit);
    };
    waiters.push(look);
    look();
  });
  return { child, done, until };
}

test('live: settle tracked to final, a revert exits 1, and pending becomes mined while waiting', async () => {
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const anvil = spawn('anvil', ['--port', String(port), '--silent'], { stdio: 'ignore', env: ENV });
  const children = [];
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
    const net = ['--registry', seed.registry, '--chain', '31337', '--rpc', url, '--poll-ms', '100'];
    const send = (action, params, registry = seed.registry) => {
      const tx = buildUnsignedTx({ action, chainId: 31337n, registry, params });
      return cast('send', tx.to, tx.data, '--value', tx.value, '--gas-limit', tx.gas, '--private-key', PK, '--async');
    };
    const run = (...a) => {
      const r = spawnSync(process.execPath, [CLI, 'wait', ...a, ...net, '--json'], { encoding: 'utf8', env: ENV, timeout: 60_000 });
      return { code: r.status, last: JSON.parse(r.stdout.trim().split('\n').at(-1)) };
    };

    // bond 4 is UNBONDING with a 14 day period
    cast('rpc', 'evm_increaseTime', String(15 * 86_400));
    cast('rpc', 'evm_mine');
    const settled = send('settle', { bondId: '4' });
    const early = run(settled, '--timeout-s', '1');
    assert.deepEqual([early.code, early.last.state, early.last.timedOut], [1, 'mined', true]);
    cast('rpc', 'anvil_mine', '11');
    const done = run(settled, '--timeout-s', '30');
    assert.deepEqual([done.code, done.last.state, done.last.status.calls[0].name, done.last.status.calls[0].args.bondId], [0, 'final', 'settle', '4']);

    // bond 1 is ACTIVE: settling it reverts
    const bad = send('settle', { bondId: '1' });
    cast('rpc', 'anvil_mine', '11');
    const reverted = run(bad, '--timeout-s', '30');
    assert.deepEqual([reverted.code, reverted.last.state, reverted.last.status.final, reverted.last.status.revertReason], [1, 'reverted', true, 'WrongState']);

    // status 1 and no log: nothing lives at that address. The same call on the real registry is confirmed by its event.
    const EMPTY = '0x00000000000000000000000000000000000abcde';
    const runAt = (registry, hash) => {
      const r = spawnSync(process.execPath, [CLI, 'wait', hash, '--registry', registry, '--chain', '31337', '--rpc', url, '--timeout-s', '30'], { encoding: 'utf8', env: ENV, timeout: 60_000 });
      return { code: r.status, text: r.stdout };
    };
    const commit = { bondId: '1', commitHash: '0x' + '33'.repeat(32), depositWei: '10000000000000000' };
    const nowhere = [send('commitChallenge', commit, EMPTY), send('settle', { bondId: '4' }, EMPTY)];
    // the same for a pool call: no pool there, so no Pledged event
    const pledge = buildExtensionTx({ action: 'hunt.pledge', chainId: 31337n, contract: EMPTY, params: { amount: '5' } });
    const noPool = cast('send', EMPTY, pledge.data, '--gas-limit', '200000', '--private-key', PK, '--async');
    const real = [send('commitChallenge', commit), send('approve', { token: seed.asset, amount: '5' })];
    // a token that answers false without reverting, and emits nothing
    const DUD = '0x00000000000000000000000000000000000decaf';
    cast('rpc', 'anvil_setCode', DUD, '0x600060005260206000f3');
    const dud = send('approve', { token: DUD, amount: '5' });
    // nothing to charge on a fresh bond: the real registry emits nothing
    const quiet = send('skimYield', { bondId: '7' });
    cast('rpc', 'anvil_mine', '11');
    for (const [registry, hash] of [...nowhere.map((h) => [EMPTY, h]), [seed.registry, dud], [seed.registry, noPool]]) {
      const r = runAt(registry, hash);
      assert.equal(r.code, 1, r.text);
      assert.match(r.text, /RESULT: mined and final, but what it did is not confirmed by any event \(exit 1\)/);
      assert.doesNotMatch(r.text, /commitment was posted|bond is closed|may now pull/);
    }
    for (const hash of real) {
      const r = runAt(seed.registry, hash);
      assert.equal(r.code, 0, r.text);
      assert.match(r.text, /commitment was posted|may now pull/);
    }
    const skim = run(quiet, '--timeout-s', '30');
    assert.deepEqual([skim.code, skim.last.state, skim.last.status.unconfirmed], [1, 'final', true]);
    assert.match(skim.last.status.notes.join(), /successful skim can be silent/);

    const missing = run('0x' + '44'.repeat(32), '--timeout-s', '1');
    assert.deepEqual([missing.code, missing.last.state], [1, 'not-found']);
    const wrong = spawnSync(process.execPath, [CLI, 'wait', settled, '--registry', seed.registry, '--chain', '1', '--rpc', url], { encoding: 'utf8', env: ENV });
    assert.equal(wrong.status, 1);
    assert.match(wrong.stdout, /RESULT: wrong chain \(exit 1\)/);

    cast('rpc', 'evm_setAutomine', 'false');
    const queued = send('initiateUnbond', { bondId: '1' });
    const live = track([queued, ...net, '--timeout-s', '60']);
    children.push(live.child);
    await live.until('pending');
    cast('rpc', 'evm_mine');
    await live.until('mined');
    cast('rpc', 'anvil_mine', '11');
    const end = await live.done;
    assert.equal(end.code, 0, end.stderr);
    assert.deepEqual(end.lines.filter((l) => l.event === 'state').map((l) => l.state), ['pending', 'mined', 'final']);
  } finally {
    for (const c of children) if (c.exitCode === null) c.kill('SIGTERM');
    anvil.kill('SIGTERM');
  }
});
