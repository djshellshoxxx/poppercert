// gen-extensions-code.test.js - the generated extension fingerprints equal what tools/lib/ext-attest.mjs works with on the real
// artifacts, the committed module is what the generator writes, and the generator fails closed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { EXTENSION_CODE } from '../js/extensions-code.js';
import { verifyExtensionCode } from '../js/ext-code-check.js';
import { encode } from '../js/abi.js';
import { bytesToHex, hexToBytes } from '../js/bytes.js';
import { keccak256Hex } from '../js/keccak.js';
import { buildTemplates, renderExtensionsCode, templateOf } from '../tools/gen-extensions-code.mjs';
import { KINDS, attestCode, attestImmutables, immutableOfType, listImmutables, loadExtensionArtifact } from '../../tools/lib/ext-attest.mjs';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const GEN = join(ROOT, 'client', 'tools', 'gen-extensions-code.mjs');
const FILE = join(ROOT, 'client', 'js', 'extensions-code.js');
const needsBuild = { skip: !existsSync(join(ROOT, 'out-extensions', 'HuntPool.sol', 'HuntPool.json')) && !process.env.CI_REQUIRE_BUILD && 'run FOUNDRY_PROFILE=extensions forge build first' };
const gen = (...args) => spawnSync(process.execPath, [GEN, ...args], { encoding: 'utf8' });

test('extensions-code.js is what the generator writes', needsBuild, () => {
  assert.equal(renderExtensionsCode(buildTemplates()), readFileSync(FILE, 'utf8'));
  const r = gen('--check');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /up to date/);
});

test('the kinds are those of verify-extension, with the same contract and registry binding', () => {
  assert.deepEqual(Object.entries(EXTENSION_CODE).map(([k, t]) => [k, t.contract, t.registry !== null]), Object.entries(KINDS).map(([k, t]) => [k, t.contract, t.bound]));
});

test('length, masked hash, names, types and offsets are those of ext-attest on the real artifacts', needsBuild, () => {
  for (const [kind, t] of Object.entries(EXTENSION_CODE)) {
    const artifact = loadExtensionArtifact(t.contract);
    const { object, immutableReferences: refs = {} } = artifact.deployedBytecode;
    const named = listImmutables(artifact);
    assert.deepEqual(t.immutables.map(({ name, type }) => ({ name, type })), named.map(({ name, type }) => ({ name, type })), kind);
    assert.equal(t.registry, immutableOfType(named, 'IPopperRegistry')?.name ?? null, kind);
    assert.equal(t.runtimeLength, hexToBytes(object).length, kind);
    // forge leaves zero words where the immutables go, so the masked hash is the hash of the artifact itself
    assert.equal(t.maskedKeccak, keccak256Hex(hexToBytes(object)), kind);
    const sorted = (lists) => lists.map((l) => [...l].sort((a, b) => a - b).join()).sort();
    assert.deepEqual(sorted(t.immutables.map((i) => i.offsets)), sorted(Object.values(refs).map((l) => l.map((r) => r.start))), kind);

    // One code, two judges. A different value per immutable, so an offset list under the wrong name is noticed.
    const code = hexToBytes(object);
    const words = Object.fromEntries(t.immutables.map(({ name, type }, i) => [name, encode([{ type }], [type === 'address' ? '0x' + (0x21 + i).toString(16).repeat(20) : type === 'bytes32' ? '0x' + (0x21 + i).toString(16).repeat(32) : BigInt(i + 1)])]));
    for (const { name, offsets } of t.immutables) for (const o of offsets) code.set(words[name], o);
    const hex = bytesToHex(code);
    assert.equal(attestCode(artifact, hex, t.contract).ok, true, kind);
    assert.deepEqual(attestImmutables(artifact, hex, Object.fromEntries(Object.entries(words).map(([n, w]) => [n, bytesToHex(w)]))), { ok: true }, kind);
    assert.equal(verifyExtensionCode(kind, hex).ok, true, kind);
    code[0] ^= 1;
    assert.deepEqual([attestCode(artifact, bytesToHex(code), t.contract).ok, verifyExtensionCode(kind, bytesToHex(code)).ok], [false, false], kind);
  }
});

test('the generator refuses unknown arguments and leaves the file alone', () => {
  const before = readFileSync(FILE, 'utf8');
  for (const args of [['--bogus'], ['--chek'], ['--check', '--write'], ['--write', '--write'], ['--help', '--write'], ['']]) {
    const r = gen(...args);
    assert.equal(r.status, 2, JSON.stringify(args));
    assert.match(r.stderr, /^usage: /);
  }
  assert.equal(readFileSync(FILE, 'utf8'), before);
});

test('--help prints the usage and the audit note, and a symlinked path runs too', () => {
  const r = gen('--help');
  assert.equal(r.status, 0);
  assert.match(r.stdout, /^usage: [\s\S]*In no audit wave: needs an owner decision before real use\.\n$/);
  const dir = mkdtempSync(join(tmpdir(), 'gen-extensions-code-'));
  try {
    const link = join(dir, 'gen.mjs');
    symlinkSync(GEN, link);
    assert.equal(spawnSync(process.execPath, [link, '--chek'], { encoding: 'utf8' }).status, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a missing build is an error that names the build command, never an empty table', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gen-extensions-code-'));
  try {
    assert.throws(() => buildTemplates(dir), /cannot read the local build of HuntPool.*FOUNDRY_PROFILE=extensions forge build/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a build whose sources are not the ones in the checkout is refused', needsBuild, () => {
  const dir = mkdtempSync(join(tmpdir(), 'gen-extensions-code-'));
  try {
    symlinkSync(join(ROOT, 'out-extensions'), join(dir, 'out-extensions'));
    assert.throws(() => buildTemplates(dir), /^Error: HuntPool: a source file of this artifact is not in this checkout\. Rebuild: /);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('an artifact whose immutables cannot be named, or with another registry binding, is refused', needsBuild, () => {
  const good = loadExtensionArtifact('HuntCommitEscrow');
  const kind = KINDS['hunt-escrow'];
  const ids = Object.keys(good.deployedBytecode.immutableReferences);
  const edited = (edit) => {
    const a = structuredClone(good);
    edit(a.deployedBytecode.immutableReferences, a);
    return a;
  };
  for (const edit of [(r) => delete r[ids[0]], (r) => (r[ids[0]][0].start += 1), (r) => r[ids[0]].push({ ...r[ids[1]][0] }), (r, a) => (a.abi = a.abi.filter((f) => f.name !== 'OWNER'))]) {
    assert.throws(() => templateOf(edited(edit), kind));
  }
  assert.throws(() => templateOf(good, { ...kind, bound: false }), /expected no registry reference/);
  assert.throws(() => templateOf(loadExtensionArtifact('PopperTrustGate'), { ...KINDS['trust-gate'], bound: true }), /expected one registry reference/);
  // Renumbered ids in another order give the same template: the names follow the getters, not the order.
  const refs = good.deployedBytecode.immutableReferences;
  const renumbered = edited((r) => ids.forEach((id, i) => { delete r[id]; r[String(9 - i)] = refs[id]; }));
  assert.deepEqual(templateOf(renumbered, kind), templateOf(good, kind));
});
