// popper-verify.e2e.test.mjs - live Anvil: a certificate exported by the real popper-cert CLI from the seeded registry, checked
// by popper-verify against the block hash that cast reports. Needs anvil, forge, cast and a forge build; skipped without the
// build unless CI_REQUIRE_BUILD is set. Licence: MIT.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { createServer } from 'node:net';
import { canonicalJson } from '../client/js/certificate.js';
import { PHASE1_BY_CODEHASH } from '../client/js/phase1.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ENV = { ...process.env, PATH: `${process.env.HOME}/.foundry/bin:${process.env.PATH || ''}` };
const ready = existsSync(join(ROOT, 'out', 'PopperRegistry.sol', 'PopperRegistry.json'));

const freePort = () => new Promise((res, rej) => {
  const s = createServer().on('error', rej).listen(0, '127.0.0.1', () => {
    const { port } = s.address();
    s.close(() => res(port));
  });
});

test('popper-verify reports on a certificate from a live seeded registry', { skip: !ready && !process.env.CI_REQUIRE_BUILD && 'no forge build' }, async () => {
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const anvil = spawn('anvil', ['--port', String(port), '--silent'], { stdio: 'ignore', env: ENV });
  try {
    const cast = (...a) => execFileSync('cast', [...a, '--rpc-url', url], { encoding: 'utf8', env: ENV, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    for (const deadline = Date.now() + 20_000; ; ) {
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
    const node = (script, args, input) => spawnSync(process.execPath, [join(ROOT, 'tools', script), ...args], { encoding: 'utf8', env: ENV, input: input ?? '', timeout: 60_000 });

    const block = cast('block-number');
    const hash = cast('block', block, '--field', 'hash');
    const exported = node('popper-cert.mjs', ['export', '1', '--registry', seed.registry, '--rpc', url, '--block', block]);
    assert.equal(exported.status, 0, exported.stderr);
    const text = exported.stdout;

    const report = (input, blockHash = hash) => {
      const r = node('popper-verify.mjs', ['report', '-', '--registry', seed.registry, '--block-hash', blockHash, '--chain', '31337', '--json'], input);
      return { status: r.status, report: JSON.parse(r.stdout) };
    };
    const good = report(text);
    assert.equal(good.status, 0, JSON.stringify(good.report));
    const r = good.report;
    assert.deepEqual([r.format, r.ok, r.status, r.failure], ['popper-verification-report/v1', true, 'PROVEN', null]);
    assert.equal(r.authenticity.block.hash, hash);
    assert.equal(r.authenticity.block.number, block);
    assert.equal(r.historicalState.bondState, 'ACTIVE');
    assert.equal(r.historicalState.vault.address, seed.vaultA.toLowerCase());
    assert.equal(r.chainBinding.status, 'MATCHED');
    assert.equal(r.claim.status, 'NOT_PROVEN');
    assert.equal(r.currentState.status, 'NOT_CHECKED');
    // identity against the chain itself: the code hash cast sees, looked up in the generated Phase-1 table
    const codeHash = cast('codehash', r.verifierIdentity.address);
    assert.deepEqual([r.verifierIdentity.creationCodeHash, r.verifierIdentity.liveCodeHash], [codeHash, codeHash]);
    assert.equal(r.verifierIdentity.status, Object.hasOwn(PHASE1_BY_CODEHASH, codeHash) ? 'PINNED' : 'UNKNOWN');
    assert.equal(node('popper-verify.mjs', ['inspect', '-'], text).status, 0);

    const edit = (fn) => {
      const cert = JSON.parse(text);
      fn(cert);
      return canonicalJson(cert);
    };
    const tampered = report(edit((c) => (c.registryProof.storageProof[1].value = '0x' + '00'.repeat(31) + '01')));
    assert.deepEqual([tampered.status, tampered.report.failure.class], [1, 'PROOF_INVALID']);
    const wrong = report(text, '0x' + 'ab'.repeat(32));
    assert.deepEqual([wrong.status, wrong.report.failure.class], [1, 'ANCHOR_MISMATCH']);
    const later = report(edit((c) => (c.format = 'popper-certificate/v9')));
    assert.deepEqual([later.status, later.report.failure.class], [1, 'UNSUPPORTED_VERSION']);
  } finally {
    anvil.kill('SIGTERM');
  }
});
