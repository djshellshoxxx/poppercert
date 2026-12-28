// gen-abi.test.js - the committed registry-abi.js must match the Foundry artifacts (skipped if `forge build` has
// not been run, since out/ is not committed; with CI_REQUIRE_BUILD set a missing out/ FAILS instead of skipping, so CI
// can never go green on an unchecked ABI).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { VERIFIER_ABI } from '../js/registry-abi.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const built = existsSync(join(root, 'out', 'PopperRegistry.sol', 'PopperRegistry.json'));

test('registry-abi.js is up to date with out/PopperRegistry.sol', { skip: !built && !process.env.CI_REQUIRE_BUILD && 'run forge build first' }, () => {
  const out = execFileSync('node', [join(root, 'client', 'tools', 'gen-abi.mjs'), '--check'], { encoding: 'utf8' });
  assert.match(out, /up to date/);
});

const extensionArtifact = join(root, 'out-extensions', 'RegistrySolvencyFalsifier.sol', 'RegistrySolvencyFalsifier.json');
test('registrySolvency extension uses the same read-only validateClaim ABI as the client', {
  skip: !existsSync(extensionArtifact) && !process.env.CI_REQUIRE_BUILD && 'run FOUNDRY_PROFILE=extensions forge build first',
}, () => {
  const extension = JSON.parse(readFileSync(extensionArtifact, 'utf8')).abi.find((item) => item.type === 'function' && item.name === 'validateClaim');
  const client = VERIFIER_ABI.find((item) => item.type === 'function' && item.name === 'validateClaim');
  assert.ok(extension, 'extension artifact exposes validateClaim');
  assert.deepEqual(extension.inputs.map(({ type }) => type), client.inputs.map(({ type }) => type));
  assert.deepEqual(extension.outputs.map(({ type }) => type), client.outputs.map(({ type }) => type));
  assert.equal(extension.stateMutability, 'view');
});

// The command line. Each case runs a COPY of the generator in a temp tree, so a regression can never rewrite the real
// client/js/registry-abi.js. The tree has no out/ unless a test copies it in.
const SENTINEL = '// sentinel: must not be rewritten\n';
function withCopy(fn) {
  const tmp = mkdtempSync(join(tmpdir(), 'gen-abi-'));
  try {
    cpSync(join(root, 'client', 'js'), join(tmp, 'client', 'js'), { recursive: true });
    mkdirSync(join(tmp, 'client', 'tools'));
    for (const f of ['gen-abi.mjs', 'phase1.mjs']) cpSync(join(root, 'client', 'tools', f), join(tmp, 'client', 'tools', f));
    cpSync(join(root, 'client', 'package.json'), join(tmp, 'client', 'package.json'));
    const out = join(tmp, 'client', 'js', 'registry-abi.js');
    writeFileSync(out, SENTINEL);
    const run = (...args) => spawnSync(process.execPath, [join(tmp, 'client', 'tools', 'gen-abi.mjs'), ...args], { encoding: 'utf8', cwd: tmp });
    fn({ tmp, out, run });
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

test('gen-abi: --help and -h print usage, exit 0 and write nothing, even without a forge build', () => {
  withCopy(({ out, run }) => {
    for (const flag of ['--help', '-h']) {
      const r = run(flag);
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stdout, /usage: node client\/tools\/gen-abi\.mjs/);
      assert.match(r.stdout, /--check/);
      assert.equal(readFileSync(out, 'utf8'), SENTINEL);
    }
  });
});

test('gen-abi: unknown, misspelt, repeated or combined arguments exit 2, write nothing and are not echoed', () => {
  withCopy(({ out, run }) => {
    const cases = [['--chek'], ['check'], ['--write'], ['--check=1'], [''], ['--check', '--check'], ['--check', '--bogus'], ['--help', '--check'], ['SECRETVALUE']];
    for (const args of cases) {
      const r = run(...args);
      assert.equal(r.status, 2, JSON.stringify(args) + ' ' + r.stderr);
      assert.match(r.stderr, /usage:/);
      assert.equal(r.stdout, '');
      assert.doesNotMatch(r.stderr, /SECRETVALUE|chek/);
      assert.equal(readFileSync(out, 'utf8'), SENTINEL);
    }
  });
});

test('gen-abi: no argument still writes, byte-identical to the committed file, and --check then passes', { skip: !built && !process.env.CI_REQUIRE_BUILD && 'run forge build first' }, () => {
  withCopy(({ tmp, out, run }) => {
    cpSync(join(root, 'out'), join(tmp, 'out'), { recursive: true });
    const stale = run('--check');
    assert.equal(stale.status, 1);
    assert.match(stale.stderr, /stale/);
    assert.equal(readFileSync(out, 'utf8'), SENTINEL);
    const w = run();
    assert.equal(w.status, 0, w.stderr);
    assert.equal(readFileSync(out, 'utf8'), readFileSync(join(root, 'client', 'js', 'registry-abi.js'), 'utf8'));
    assert.equal(run('--check').status, 0);
  });
});
