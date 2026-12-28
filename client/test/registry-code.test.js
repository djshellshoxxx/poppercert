// registry-code.test.js - the generated registry fingerprint matches the frozen forge artifact, and its generator fails closed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FROZEN_TEMPLATE_SHA256, IMMUTABLES, RUNTIME_LENGTH, TEMPLATE_MASKED_KECCAK } from '../js/registry-code.js';
import { renderRegistryCode } from '../tools/gen-registry-code.mjs';

const ARTIFACT = fileURLToPath(new URL('../../out/PopperRegistry.sol/PopperRegistry.json', import.meta.url));
const GEN = fileURLToPath(new URL('../tools/gen-registry-code.mjs', import.meta.url));
const FILE = fileURLToPath(new URL('../js/registry-code.js', import.meta.url));
const needsBuild = { skip: !existsSync(ARTIFACT) && !process.env.CI_REQUIRE_BUILD && 'run forge build first' };
const gen = (...args) => spawnSync(process.execPath, [GEN, ...args], { encoding: 'utf8' });

test('registry-code.js is up to date with out/PopperRegistry.sol', needsBuild, () => {
  const r = gen('--check');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /up to date/);
});

test('the generator refuses unknown arguments and leaves the file alone', () => {
  const before = readFileSync(FILE, 'utf8');
  for (const args of [['--bogus'], ['--chek'], ['--check', '--write'], ['--write', '--write'], ['']]) {
    const r = gen(...args);
    assert.equal(r.status, 2, JSON.stringify(args));
    assert.match(r.stderr, /^usage: /);
  }
  assert.equal(readFileSync(FILE, 'utf8'), before);
});

test('the generator also runs through a symlinked path instead of silently passing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gen-registry-code-'));
  try {
    const link = join(dir, 'gen.mjs');
    symlinkSync(GEN, link);
    const r = spawnSync(process.execPath, [link, '--chek'], { encoding: 'utf8' });
    assert.equal(r.status, 2);
    assert.match(r.stderr, /^usage: /);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('--help prints the usage and the audit note', () => {
  const r = gen('--help');
  assert.equal(r.status, 0);
  assert.match(r.stdout, /In no audit wave: needs an owner decision before real use\.\n$/);
});

test('the generator refuses anything but the frozen build', needsBuild, () => {
  const good = () => JSON.parse(readFileSync(ARTIFACT, 'utf8'));
  assert.equal(renderRegistryCode(good()), readFileSync(FILE, 'utf8'));
  const flipped = good();
  flipped.deployedBytecode.object = flipped.deployedBytecode.object.replace(/^0x60/, '0x61');
  const newline = good();
  newline.deployedBytecode.object += '\n';
  for (const bad of [flipped, newline, {}, null]) assert.throws(() => renderRegistryCode(bad), /not the frozen build/);
});

test('the generator refuses an artifact whose immutables cannot be mapped to the three getters', needsBuild, () => {
  const good = JSON.parse(readFileSync(ARTIFACT, 'utf8'));
  const ids = Object.keys(good.deployedBytecode.immutableReferences);
  const withRefs = (edit) => {
    const a = structuredClone(good);
    edit(a.deployedBytecode.immutableReferences);
    return a;
  };
  for (const edit of [(r) => delete r[ids[0]], (r) => (r[ids[0]][0].start += 1), (r) => r[ids[0]].push({ ...r[ids[1]][0] })]) {
    assert.throws(() => renderRegistryCode(withRefs(edit)), /cannot map the immutables/);
  }
  assert.throws(() => renderRegistryCode({ deployedBytecode: { object: good.deployedBytecode.object } }), /cannot map the immutables/);
  // Renumbered ids in another order give the same file: the mapping follows the getters, not the order.
  const refs = good.deployedBytecode.immutableReferences;
  const renumbered = withRefs((r) => ids.forEach((id, i) => { delete r[id]; r[String(9 - i)] = refs[id]; }));
  assert.equal(renderRegistryCode(renumbered), renderRegistryCode(good));
});

test('the generated constants are well formed and immutable', () => {
  assert.equal(RUNTIME_LENGTH, 21361);
  assert.equal(FROZEN_TEMPLATE_SHA256, '14e0169692a85ad7a63ab623af80f202e4c3218d41fbf992d4cb3cdcff0d7f9d');
  assert.match(TEMPLATE_MASKED_KECCAK, /^0x[0-9a-f]{64}$/);
  assert.deepEqual(IMMUTABLES.map((i) => i.name), ['FEE_SINK', 'MIN_COMMIT_DEPOSIT', 'MAX_COMMIT_DEPOSIT']);
  const ranges = IMMUTABLES.flatMap((i) => i.offsets.map((o) => [o, o + i.length])).sort((a, b) => a[0] - b[0]);
  ranges.forEach(([from, to], i) => assert.ok(to - from === 32 && from > (i ? ranges[i - 1][1] : 0) && to <= RUNTIME_LENGTH));
  assert.ok(Object.isFrozen(IMMUTABLES) && IMMUTABLES.every((i) => Object.isFrozen(i) && Object.isFrozen(i.offsets)));
});
