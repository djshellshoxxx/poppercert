// popper-verify-full.e2e.test.mjs - live Anvil: every tool that makes evidence for a certificate, then one offline report call
// with all of it, and the ways it has to refuse. Needs anvil, forge, cast and a forge build; skipped without the build unless
// CI_REQUIRE_BUILD is set. Licence: MIT.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { createServer } from 'node:net';
import { canonicalJson } from '../client/js/certificate.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ENV = { ...process.env, PATH: `${process.env.HOME}/.foundry/bin:${process.env.PATH || ''}` };
const ready = existsSync(join(ROOT, 'out', 'PopperRegistry.sol', 'PopperRegistry.json'));

const freePort = () => new Promise((res, rej) => {
  const s = createServer().on('error', rej).listen(0, '127.0.0.1', () => {
    const { port } = s.address();
    s.close(() => res(port));
  });
});

test('one report call with every piece of evidence from the real tools', { skip: !ready && !process.env.CI_REQUIRE_BUILD && 'no forge build' }, async () => {
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const dir = mkdtempSync(join(tmpdir(), 'popper-verify-full-'));
  const anvil = spawn('anvil', ['--port', String(port), '--silent'], { stdio: 'ignore', env: ENV });
  try {
    const cast = (...a) => execFileSync('cast', [...a, '--rpc-url', url], { encoding: 'utf8', env: ENV, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 1 << 24 });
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
    const { registry: REG, vaultA: vault } = JSON.parse(/SEED_JSON=(\{.*\})/.exec(seedOut)[1]);
    const node = (script, ...args) => spawnSync(process.execPath, [join(ROOT, 'tools', script), ...args], { encoding: 'utf8', env: ENV, cwd: dir, timeout: 60_000 });
    const ok = (script, ...args) => {
      const r = node(script, ...args);
      assert.equal(r.status, 0, `${script}: ${r.stdout}${r.stderr}`);
      return r.stdout.trim();
    };
    const save = (name, text) => writeFileSync(join(dir, name), text);

    // certificates of two bonds at block N, and the code of the registry and of a vault at N, straight from cast
    const N = cast('block-number').trim();
    for (const id of ['1', '2']) ok('popper-cert.mjs', 'export', id, '--registry', REG, '--rpc', url, '--block', N, '--out', `cert-${id}.json`);
    save('registry.hex', cast('code', REG, '--block', N));
    save('vault.hex', cast('code', vault, '--block', N));

    const getter = (sig) => cast('call', REG, sig, '--block', N).trim().split(' ')[0]; // cast adds "[1e15]" after large numbers
    const getters = {
      feeSink: getter('FEE_SINK()(address)').toLowerCase(),
      minCommitDeposit: getter('MIN_COMMIT_DEPOSIT()(uint256)'),
      maxCommitDeposit: getter('MAX_COMMIT_DEPOSIT()(uint256)'),
    };

    // later: an anchor from the new head back to N, a look at both bonds now, two manifests
    for (let i = 0; i < 6; i++) cast('rpc', 'evm_mine');
    const head = cast('block-number').trim();
    const trusted = cast('block', head, '--field', 'hash').trim();
    const hashAtN = cast('block', N, '--field', 'hash').trim();
    ok('popper-anchor.mjs', 'collect', '--rpc', url, '--from-block', head, '--to-block', N, '--out', 'anchor.json');
    ok('popper-anchor.mjs', 'collect', '--rpc', url, '--from-block', head, '--to-block', String(BigInt(N) + 1n), '--out', 'anchor-short.json');
    for (const id of ['1', '2']) {
      save(`now-${id}.json`, ok('popper-verify-current.mjs', '--cert', `cert-${id}.json`, '--registry', REG, '--block-hash', hashAtN, '--rpc', url, '--confirmations', '0', '--json'));
    }
    ok('popper-cert-manifest.mjs', 'build', 'cert-1.json', 'cert-2.json', '--out', 'manifest.json');
    ok('popper-cert-manifest.mjs', 'build', 'cert-2.json', '--out', 'manifest-2.json');
    const manifestId = ok('popper-cert-manifest.mjs', 'id', 'manifest.json');
    const manifestId2 = ok('popper-cert-manifest.mjs', 'id', 'manifest-2.json');

    anvil.kill('SIGTERM'); // everything from here on is offline
    const flags = { '--anchor': 'anchor.json', '--trusted-hash': trusted, '--registry-code': 'registry.hex', '--current': 'now-1.json', '--manifest': 'manifest.json', '--manifest-id': manifestId };
    const report = (over = {}, file = 'cert-1.json') => {
      const argv = ['report', file, '--registry', REG, '--chain', '31337', ...Object.entries({ ...flags, ...over }).flat()];
      const r = node('popper-verify.mjs', ...argv, '--json');
      assert.ok(r.stdout, r.stderr);
      const text = node('popper-verify.mjs', ...argv);
      assert.equal(text.status, r.status);
      return { code: r.status, json: r.stdout, text: text.stdout, ...JSON.parse(r.stdout) };
    };

    const good = report();
    assert.equal(good.code, 0, good.text);
    assert.deepEqual([good.ok, good.status, good.failure, good.evidenceProblems], [true, 'PROVEN', null, []]);
    assert.deepEqual([good.authenticity.block.number, good.authenticity.block.hash], [N, hashAtN]);
    assert.deepEqual(good.registryCode, { status: 'MATCH', code: null, immutables: getters });
    assert.deepEqual(good.anchor, { kind: 'PARENT_CHAIN', fromNumber: head, fromHash: trusted, depth: String(BigInt(head) - BigInt(N)) });
    assert.deepEqual([good.currentState.status, good.currentState.changed], ['SAME_STATE', []]);
    assert.deepEqual(good.manifest, { status: 'LISTED', manifestId, code: null });
    assert.equal(good.claim.status, 'NOT_PROVEN');
    assert.equal(report().json, good.json, 'the same inputs give the same bytes');

    // the code of another contract: the proof still stands, the identity does not
    let r = report({ '--registry-code': 'vault.hex' });
    assert.deepEqual([r.code, r.registryCode.status, r.failure.code, r.authenticity.provenAgainstTrustedHash], [1, 'MISMATCH', 'REGISTRY_CODE', true]);
    // an anchor that ends at another block
    r = report({ '--anchor': 'anchor-short.json' });
    assert.deepEqual([r.code, r.failure.class, r.authenticity.status], [1, 'ANCHOR_MISMATCH', 'INVALID']);
    // the current state of another bond
    r = report({ '--current': 'now-2.json' });
    assert.deepEqual([r.code, r.failure.class, r.failure.code, r.currentState.status], [1, 'EVIDENCE_INVALID', 'EVIDENCE_OTHER_CERTIFICATE', 'NOT_CHECKED']);
    // an authentic manifest without this certificate, and a manifest under the wrong id
    r = report({ '--manifest': 'manifest-2.json', '--manifest-id': manifestId2 });
    assert.deepEqual([r.code, r.manifest.status, r.failure.class], [1, 'NOT_LISTED', 'EVIDENCE_CONTRADICTS']);
    r = report({ '--manifest-id': manifestId2 });
    assert.deepEqual([r.code, r.manifest.status, r.failure.class], [1, 'NOT_AUTHENTIC', 'EVIDENCE_CONTRADICTS']);
    // a tampered certificate with all the genuine evidence
    const cert = JSON.parse(readFileSync(join(dir, 'cert-1.json'), 'utf8'));
    cert.registryProof.storageProof[1].value = '0x' + '00'.repeat(31) + '01';
    save('tampered.json', canonicalJson(cert));
    r = report({}, 'tampered.json');
    assert.deepEqual([r.code, r.ok, r.status, r.failure.class], [1, false, 'INVALID', 'PROOF_INVALID']);
    assert.deepEqual([r.registryCode.status, r.currentState.status, r.manifest.status, r.evidenceProblems.length], ['NOT_CHECKED', 'NOT_CHECKED', 'NOT_CHECKED', 3]);
    assert.ok(!/\bPROVEN\b/.test(r.text.split('\n')[0]), r.text);
  } finally {
    anvil.kill('SIGTERM');
    rmSync(dir, { recursive: true, force: true });
  }
});
