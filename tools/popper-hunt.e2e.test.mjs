// popper-hunt.e2e.test.mjs - popper-hunt against the seeded registry (11 bonds) on a real anvil node.
// Run: node --test tools/popper-hunt.e2e.test.mjs (needs `anvil`, `forge`, `cast` on PATH and a forge build).
// Test keys below are anvil's public defaults; they only ever sign on the throwaway node started here.
// Licence: MIT.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { createServer } from 'node:net';
import { NOTICE } from './popper-hunt.mjs';
import { foundryTestEnv } from './lib/test-env.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(here, '..');
const ENV = foundryTestEnv();
const PK_CLAIMANT = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80'; // anvil account 0
const HUNTER = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8'; // anvil account 1
const BUILT = existsSync(join(ROOT, 'out', 'PopperRegistry.sol', 'PopperRegistry.json'));
const SKIP = !BUILT && !process.env.CI_REQUIRE_BUILD && 'no forge build (out/); CI_REQUIRE_BUILD=1 makes this fail';

const freePort = () => new Promise((res, rej) => {
  const s = createServer().on('error', rej);
  s.listen(0, '127.0.0.1', () => {
    const { port } = s.address();
    s.close(() => res(port));
  });
});

test('popper-hunt live: lists the seeded bonds, checks the invariant both ways and prints next steps that work', { skip: SKIP }, async () => {
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const dir = mkdtempSync(join(tmpdir(), 'popper-hunt-e2e-'));
  const anvil = spawn('anvil', ['--port', String(port), '--silent'], { stdio: 'ignore', env: ENV });
  try {
    const cast = (...a) => execFileSync('cast', [...a, '--rpc-url', url], { encoding: 'utf8', env: ENV, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    const t0 = Date.now();
    for (;;) {
      try {
        cast('chain-id');
        break;
      } catch (e) {
        if (Date.now() - t0 > 20_000) throw e;
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    const seedOut = execFileSync('forge', ['script', 'script/SeedLocal.s.sol', '--rpc-url', url, '--broadcast'], { cwd: ROOT, encoding: 'utf8', env: ENV, maxBuffer: 1 << 26 });
    const seed = JSON.parse(/SEED_JSON=(\{.*\})/.exec(seedOut)[1]);

    const node = (script, args) => spawnSync(process.execPath, [join(here, script), ...args], { encoding: 'utf8', env: ENV, cwd: dir });
    const NET = ['--registry', seed.registry, '--rpc', url, '--chain', '31337'];
    const hunt = (args) => {
      const r = node('popper-hunt.mjs', [...args, ...NET, '--json']);
      assert.equal(r.status, 0, r.stderr);
      return JSON.parse(r.stdout);
    };

    const all = hunt(['list']);
    assert.equal(all.bondCount, '11');
    assert.equal(all.bonds.length, 11);
    assert.deepEqual(all.unreadable, []);
    const by = (id) => all.bonds.find((b) => b.id === String(id));
    assert.deepEqual([by(2).state, by(4).state], ['UNBONDING', 'UNBONDING']);
    assert.deepEqual([7, 8, 9, 10, 11].map((i) => by(i).claimKind), ['canary', 'keyCompromise', 'signedRelease', 'onChainInvariant', 'canary']);
    assert.equal(by(7).validateClaim, true);
    assert.equal(by(1).claimKind, 'unknown');
    assert.ok(by(1).blocked.length === 0 && by(7).verifierCodeMatch === 'yes');
    // bond 7: 300,000 mUSD less the 3% slash fee, no tranche
    assert.equal(by(7).hunterPayout, String((BigInt(by(7).slashableAssets) * 9700n + 9999n) / 10000n));
    assert.equal(hunt(['list', '--kind', 'canary']).bonds.length, 2);

    // the metadata reference of bond 8, found by its creation timestamp and by an explicit block
    for (const extra of [[], ['--from-block', '0']]) {
      const eight = hunt(['inspect', '8', '--metadata', ...extra]);
      assert.deepEqual([eight.metadata.status, eight.metadata.reference], ['found', 'ipfs://seed-local'], eight.metadata.note);
      assert.match(eight.claim.specHash, /^0x[0-9a-f]{64}$/);
    }
    // the claimant and vault filters against real getBond answers
    const mine = hunt(['list', '--claimant', by(7).claimant.toLowerCase()]);
    assert.deepEqual(mine.bonds.map((b) => b.id), all.bonds.filter((b) => b.claimant === by(7).claimant).map((b) => b.id));
    assert.deepEqual(hunt(['list', '--claimant', HUNTER]).bonds, []);
    assert.ok(hunt(['list', '--vault', by(7).vault]).bonds.some((b) => b.id === '7'));

    const holds = hunt(['inspect', '10']);
    assert.equal(holds.predicate, 'holds');
    assert.match(holds.predicateReason, /isFalsified answered false/);
    cast('send', seed.vaultA, 'simulateLoss(uint256)', '2000000000000', '--private-key', PK_CLAIMANT);
    assert.equal(hunt(['inspect', '10']).predicate, 'violated');
    assert.equal(hunt(['inspect', '7']).predicate, null);

    // the printed next steps for the canary bond, run for real (the seed's canary secret is public test data)
    const seven = hunt(['inspect', '7']);
    const secretFile = join(dir, 'secret');
    writeFileSync(secretFile, 'seed-local canary secret');
    const fill = (cmd) => cmd
      .replace('<claim params>', seven.claim.claimParams)
      .replace('<secret file>', secretFile)
      .replaceAll('<proof file>', join(dir, 'proof.hex'))
      .replace('<backup file>', join(dir, 'backup.json'))
      .replace('<your address>', HUNTER)
      .replace('https://rpc.example.org', url)
      .split(' ')
      .slice(2);
    const [proof, commit] = seven.nextSteps.commands;
    const made = node('popper-claim.mjs', fill(proof));
    assert.equal(made.status, 0, made.stderr);
    const committed = node('popper-cli.mjs', fill(commit));
    assert.equal(committed.status, 0, committed.stderr);
    assert.match(committed.stdout, /commitChallenge/);

    await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'evm_increaseTime', params: [15 * 86400] }) });
    cast('send', seed.registry, 'settle(uint256)', '4', '--gas-limit', '3000000', '--private-key', PK_CLAIMANT);
    assert.equal(hunt(['list']).bonds.length, 10);
    assert.equal(hunt(['list', '--include-closed']).bonds.find((b) => b.id === '4').state, 'WITHDRAWN');

    const text = node('popper-hunt.mjs', ['inspect', '10', ...NET]);
    assert.equal(text.status, 0, text.stderr);
    assert.match(text.stdout, /predicate violated now/);
    assert.ok(text.stdout.trimEnd().endsWith(NOTICE));
  } finally {
    anvil.kill('SIGTERM');
    rmSync(dir, { recursive: true, force: true });
  }
});
