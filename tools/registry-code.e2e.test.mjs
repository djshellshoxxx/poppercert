// registry-code.e2e.test.mjs - client/js/code-check.js against a registry deployed on a local Anvil chain.
// Run: node --test tools/registry-code.e2e.test.mjs (needs `anvil`, `forge`, `cast`).
// The immutables read out of the code must equal what the registry's own getters answer. That also checks the generated mapping
// of immutable names to offsets against the running contract. Licence: MIT.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createServer } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyRegistryCode } from '../client/js/code-check.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ENV = { ...process.env, PATH: `${process.env.HOME}/.foundry/bin:${process.env.PATH || ''}` };
delete ENV.FOUNDRY_PROFILE; // the frozen bytecode is the default profile
const ready = existsSync(join(ROOT, 'out', 'PopperRegistry.sol', 'PopperRegistry.json')) &&
  ['anvil', 'forge', 'cast'].every((bin) => spawnSync(bin, ['--version'], { env: ENV }).status === 0);

const freePort = () => new Promise((res, rej) => {
  const s = createServer().on('error', rej).listen(0, '127.0.0.1', () => {
    const { port } = s.address();
    s.close(() => res(port));
  });
});

test('live: the deployed registry matches and its immutables equal its getters; other contracts do not match', { skip: !ready && !process.env.CI_REQUIRE_BUILD && 'needs forge build, anvil and cast' }, async () => {
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const anvil = spawn('anvil', ['--port', String(port), '--silent'], { stdio: 'ignore', env: ENV });
  let spawnError = null;
  anvil.on('error', (e) => (spawnError = e));
  try {
    const cast = (...a) => execFileSync('cast', [...a, '--rpc-url', url], { encoding: 'utf8', env: ENV, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    for (const deadline = Date.now() + 20_000; ; ) {
      if (spawnError) throw spawnError;
      try {
        cast('chain-id');
        break;
      } catch (e) {
        if (Date.now() > deadline) throw e;
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    const out = execFileSync('forge', ['script', 'script/SeedLocal.s.sol', '--rpc-url', url, '--broadcast'], { cwd: ROOT, encoding: 'utf8', env: ENV, maxBuffer: 1 << 26, stdio: ['ignore', 'pipe', 'pipe'] });
    const seed = JSON.parse(/SEED_JSON=(\{.*\})/.exec(out)[1]);

    const code = cast('code', seed.registry);
    const hash = cast('codehash', seed.registry);
    const r = verifyRegistryCode(code, hash);
    assert.deepEqual([r.ok, r.status, r.code, r.codeHashChecked], [true, 'MATCH', null, true]);
    const uint = (sig) => BigInt(cast('call', seed.registry, sig).split(' ')[0]);
    assert.deepEqual(r.immutables, {
      feeSink: cast('call', seed.registry, 'FEE_SINK()(address)').toLowerCase(),
      minCommitDeposit: uint('MIN_COMMIT_DEPOSIT()(uint256)'),
      maxCommitDeposit: uint('MAX_COMMIT_DEPOSIT()(uint256)'),
    });
    // Three different values, or a swapped mapping would go unnoticed.
    assert.equal(new Set([BigInt(r.immutables.feeSink), r.immutables.minCommitDeposit, r.immutables.maxCommitDeposit]).size, 3);

    for (const other of [seed.vaultA, seed.honestVerifier, seed.asset]) {
      const o = verifyRegistryCode(cast('code', other), cast('codehash', other));
      assert.deepEqual([o.ok, o.status, o.immutables], [false, 'MISMATCH', null]);
    }
    assert.equal(verifyRegistryCode(code, cast('codehash', seed.vaultA)).code, 'CODE_HASH');
    assert.equal(verifyRegistryCode(cast('code', '0x000000000000000000000000000000000000dEaD')).code, 'LENGTH', 'an address without code');
  } finally {
    anvil.kill('SIGTERM');
  }
});
