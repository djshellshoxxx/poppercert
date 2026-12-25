// build-manifest.test.mjs - drift check of deploy/build-manifest.json against out/, and hostile manifests and artifacts.
// Needs `forge build` first; skips without it unless CI_REQUIRE_BUILD is set. POPPER_CLEAN_COPY=1 adds the clean-copy build.
// Licence: MIT.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  FROZEN_REGISTRY_RUNTIME_SHA256, MANIFEST_PATH, PINNED_CONTRACTS, artifactFingerprint, assertFrozen, comparePins, computeManifest,
  diffManifests, gitTreeHash, loadManifest, main, parseFoundryToml, parseManifest, serializeManifest,
} from './build-manifest.mjs';
import { artifactPath } from '../client/tools/phase1.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const built = PINNED_CONTRACTS.every((n) => existsSync(artifactPath(n, ROOT)));
const needsBuild = { skip: !built && !process.env.CI_REQUIRE_BUILD && 'needs `forge build` output (out/)' };

async function run(argv, io = {}) {
  const out = [];
  const err = [];
  const code = await main(argv, { writeOut: (l) => out.push(l), writeErr: (l) => err.push(l), ...io });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

function withTemp(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'popper-manifest-test-'));
  const done = () => rmSync(dir, { recursive: true, force: true });
  return Promise.resolve().then(() => fn(dir)).finally(done);
}

function copyArtifacts(dir) {
  for (const n of PINNED_CONTRACTS) {
    mkdirSync(dirname(artifactPath(n, dir)), { recursive: true });
    cpSync(artifactPath(n, ROOT), artifactPath(n, dir));
  }
}
function editArtifact(dir, name, edit) {
  const path = artifactPath(name, dir);
  const art = JSON.parse(readFileSync(path, 'utf8'));
  edit(art);
  writeFileSync(path, JSON.stringify(art));
}
const flipAt = (hex, i) => hex.slice(0, i) + (hex[i] === '0' ? '1' : '0') + hex.slice(i + 1);

test('the committed manifest is what out/, foundry.toml and src/ give now', needsBuild, async () => {
  assert.deepEqual(diffManifests(loadManifest().manifest, computeManifest()), []);
  for (const argv of [[], ['--check'], ['--check', '--json']]) {
    const r = await run(argv);
    assert.equal(r.code, 0, r.err);
  }
  assert.equal(JSON.parse((await run(['--json'])).out).ok, true);
});

test('the pins agree with the other places that record them', () => {
  const { manifest } = loadManifest();
  assert.equal(manifest.contracts[0].runtimeSha256, FROZEN_REGISTRY_RUNTIME_SHA256);
  assert.ok(readFileSync(join(ROOT, 'docs', 'base-sepolia-runbook.md'), 'utf8').includes(FROZEN_REGISTRY_RUNTIME_SHA256));
  const tiers = JSON.parse(readFileSync(join(ROOT, 'client', 'tiers.json'), 'utf8'));
  const codehashes = new Set(tiers.verifiers.map((v) => v.codehash));
  for (const c of manifest.contracts.slice(1)) assert.ok(codehashes.has(c.runtimeKeccak256), `${c.name} is not in client/tiers.json`);
});

test('gitTreeHash equals git for the committed src/ and sees a stray file', async () => {
  const fromGit = execFileSync('git', ['rev-parse', 'HEAD:src'], { cwd: ROOT, encoding: 'utf8' }).trim();
  assert.equal(gitTreeHash(join(ROOT, 'src')), fromGit);
  assert.equal(loadManifest().manifest.srcTree, fromGit);
  await withTemp((dir) => {
    cpSync(join(ROOT, 'src'), join(dir, 'src'), { recursive: true });
    assert.equal(gitTreeHash(join(dir, 'src')), fromGit);
    writeFileSync(join(dir, 'src', 'Extra.sol'), '');
    assert.notEqual(gitTreeHash(join(dir, 'src')), fromGit);
  });
});

test('a tampered artifact copy fails --check and names the contract and field', needsBuild, async () => {
  const cases = [
    ['PopperRegistry', (a) => { a.deployedBytecode.object = flipAt(a.deployedBytecode.object, 200); }, /PopperRegistry\.runtimeSha256/],
    ['KeyCompromiseFalsifier', (a) => { a.bytecode.object = flipAt(a.bytecode.object, 40); }, /KeyCompromiseFalsifier\.creationKeccak256/],
    // an extra masked range would let a byte range of the deployed code go uncompared
    ['PopperRegistry', (a) => { Object.values(a.deployedBytecode.immutableReferences)[0].push({ start: 300, length: 32 }); }, /PopperRegistry\.immutableOffsets/],
    ['SignedReleaseFalsifier', (a) => { a.metadata.settings.optimizer.runs = 200; }, /SignedReleaseFalsifier.*optimizer_runs/],
    ['SignedReleaseFalsifier', (a) => { a.metadata.settings.viaIR = true; }, /via_ir/],
    ['PopperRegistry', (a) => { a.metadata.compiler.version = '0.8.29+commit.0'; }, /solc_version/],
    ['PopperRegistry', (a) => { a.metadata.sources['src/PopperRegistry.sol'].keccak256 = '0x' + '00'.repeat(32); }, /not the one the artifact was built from/],
    ['PopperRegistry', (a) => { a.metadata.sources['../../etc/passwd'] = { keccak256: '0x00' }; }, /outside the project/],
    ['PopperRegistry', (a) => { a.bytecode.object = '0x60__$0123456789012345678901234567890123$__'; }, /no usable bytecode/],
    ['CanaryPreimageFalsifier', (a) => { a.metadata.settings.compilationTarget = { 'src/x.sol': 'Other' }; }, /another contract/],
    ['CanaryPreimageFalsifier', (a) => { delete a.metadata; }, /no compiler metadata/],
  ];
  for (const [name, edit, re] of cases) {
    await withTemp(async (dir) => {
      copyArtifacts(dir);
      assert.equal((await run([], { artifactRoot: dir })).code, 0, 'an untouched copy passes');
      editArtifact(dir, name, edit);
      const r = await run(['--json'], { artifactRoot: dir });
      assert.equal(r.code, 1);
      assert.match(JSON.parse(r.out).error, re);
    });
  }
  await withTemp(async (dir) => {
    const r = await run([], { artifactRoot: dir });
    assert.equal(r.code, 1);
    assert.match(r.err, /cannot read the Foundry artifact out\/PopperRegistry/);
    assert.ok(!r.err.includes(dir), 'no local path in the error');
    copyArtifacts(dir);
    writeFileSync(artifactPath('PopperRegistry', dir), '{"secret-file-content');
    assert.doesNotMatch((await run([], { artifactRoot: dir })).err, /secret-file-content/);
  });
});

test('comparePins names every artifact that is missing or different', needsBuild, () => {
  const { manifest } = loadManifest();
  const artifacts = Object.fromEntries(PINNED_CONTRACTS.map((n) => [n, JSON.parse(readFileSync(artifactPath(n, ROOT), 'utf8'))]));
  assert.deepEqual(comparePins(manifest, artifacts), []);
  const f = artifactFingerprint(artifacts.PopperRegistry, 'PopperRegistry');
  assert.equal(f.runtimeSize, 21_361);
  const { CanaryPreimageFalsifier, ...rest } = artifacts;
  assert.match(comparePins(manifest, rest).join(), /^CanaryPreimageFalsifier: no readable artifact$/);
  const swapped = { ...artifacts, KeyCompromiseFalsifier: CanaryPreimageFalsifier, SignedReleaseFalsifier: { deployedBytecode: null } };
  assert.equal(comparePins(manifest, swapped).length, 2);
});

test('--write refuses a registry that is not the frozen one and leaves the file alone', needsBuild, async () => {
  await withTemp(async (dir) => {
    const manifestPath = join(dir, 'm.json');
    copyArtifacts(dir);
    const good = await run(['--write'], { artifactRoot: dir, manifestPath });
    assert.equal(good.code, 0, good.err);
    assert.equal(readFileSync(manifestPath, 'utf8'), readFileSync(MANIFEST_PATH, 'utf8'));
    editArtifact(dir, 'PopperRegistry', (a) => { a.deployedBytecode.object = flipAt(a.deployedBytecode.object, 200); });
    const bad = await run(['--write'], { artifactRoot: dir, manifestPath });
    assert.equal(bad.code, 1);
    assert.match(bad.err, /not the frozen runtime/);
    assert.equal(readFileSync(manifestPath, 'utf8'), readFileSync(MANIFEST_PATH, 'utf8'));
    assert.deepEqual(readdirSync(dir).sort(), ['m.json', 'out'], 'no temp file left');
  });
  const m = loadManifest().manifest;
  assert.throws(() => assertFrozen({ ...m, contracts: [{ ...m.contracts[0], runtimeSha256: '0'.repeat(64) }] }), /not the frozen/);
});

test('the manifest parser is strict', async () => {
  const text = readFileSync(MANIFEST_PATH, 'utf8');
  assert.equal(serializeManifest(parseManifest(text)), text);
  const edit = (fn) => { const m = JSON.parse(text); fn(m); return serializeManifest(m); };
  const bad = {
    'not JSON': '{',
    null: 'null',
    'too large': text + ' '.repeat(70_000),
    'duplicate key': text.replace('"srcTree"', '"srcTree": "x",\n  "srcTree"'),
    'trailing space': text + ' ',
    'extra key': edit((m) => { m.extra = 1; }),
    'other format': edit((m) => { m.format = 'popper-build-manifest/v2'; }),
    'missing contract': edit((m) => { m.contracts.pop(); }),
    'reordered contracts': edit((m) => { m.contracts.reverse(); }),
    'other registry': edit((m) => { m.contracts[0].runtimeSha256 = '0'.repeat(64); }),
    'bad offsets': edit((m) => { m.contracts[0].immutableOffsets = [['1']]; }),
    'bad size': edit((m) => { m.contracts[1].creationSize = -1; }),
    'bad compiler': edit((m) => { m.compiler.optimizer = 'true'; }),
  };
  for (const [name, t] of Object.entries(bad)) assert.throws(() => parseManifest(t), /not a valid popper-build-manifest\/v1/, name);
  assert.throws(() => loadManifest('/nonexistent/x.json'), (e) => /cannot read deploy\/build-manifest\.json/.test(e.message) && !e.message.includes('nonexistent'));
});

test('foundry.toml settings must all be written out in [profile.default]', () => {
  const text = readFileSync(join(ROOT, 'foundry.toml'), 'utf8');
  assert.deepEqual(parseFoundryToml(text), {
    solc_version: '0.8.28', evm_version: 'shanghai', optimizer: true, optimizer_runs: 20000, bytecode_hash: 'none', cbor_metadata: false, via_ir: false,
  });
  assert.throws(() => parseFoundryToml(text.replace('via_ir = false', '')), /must set via_ir/);
  assert.throws(() => parseFoundryToml(text.replace('via_ir = false', 'via_ir = false\nvia_ir = true')), /cannot read via_ir/);
  assert.throws(() => parseFoundryToml(text.replace('optimizer = true', 'optimizer = "yes"')), /must set optimizer/);
  assert.throws(() => parseFoundryToml(text.replace('[profile.default]', '[profile.other]')), /must set/);
  // settings this check does not read can change the bytes, so it refuses them instead of calling the settings a match
  const inDefault = (line) => text.replace('via_ir = false', `via_ir = false\n${line}`);
  const unread = {
    'sub-table': `${text}\n[profile.default.optimizer_details]\nyul = false\n`,
    'quoted sub-table header': `${text}\n[profile."default".optimizer_details]\nyul = false\n`,
    'spaced sub-table header': `${text}\n[ profile . 'default' . optimizer_details ]\nyul = false\n`,
    'array of tables': `${text}\n[[profile.default.compilation_restrictions]]\npaths = "src/**"\n`,
    'escaped header': `${text}\n[profile."d\\u0065fault".optimizer_details]\nyul = false\n`,
    'inline table': inDefault('optimizer_details = { yul = false }'),
    'dotted key': inDefault('optimizer_details.yul = false'),
    'quoted key': inDefault('"optimizer_details" = { yul = false }'),
    'unknown key': inDefault('revert_strings = "strip"'),
    'viaIR alias': inDefault('via-ir = true'),
    'bare profile table': `${text}\n[profile]\ndefault.optimizer_details = { yul = false }\n`,
    'legacy default table': `${text}\n[default]\nrevert_strings = "strip"\n`,
    // forge matches profile names without case and lets [global] win over every profile
    'default in another case': `${text}\n[profile.Default]\nevm_version = "cancun"\n`,
    'sub-table in another case': `${text}\n[profile.DEFAULT.optimizer_details]\nyul = false\n`,
    'profile in another case': `${text}\n[Profile.default]\nevm_version = "cancun"\n`,
    'global table': `${text}\n[global]\nevm_version = "cancun"\n`,
    'global table in another case': `${text}\n[Global.optimizer_details]\nyul = false\n`,
    'root dotted key': `profile.default.revert_strings = "strip"\n${text}`,
    'multi-line string': inDefault('script = """\n[fmt]\n"""\nrevert_strings = "strip"'),
    'multi-line array': inDefault('libs = [\n["x"]\n]'),
  };
  for (const [name, t] of Object.entries(unread)) assert.throws(() => parseFoundryToml(t), /foundry\.toml:/, name);
  // other profiles and tool sections are not the build that ships
  const other = `${text}\n[profile.ci.optimizer_details]\nyul = false\n[profile.x]\nrevert_strings = "strip"\n[lint]\non_build = false\n`;
  assert.equal(parseFoundryToml(other).via_ir, false);
  assert.throws(() => parseFoundryToml(inDefault('hunter2_setting = "secretvalue"')), (e) => !e.message.includes('secretvalue'));
});

test('usage errors exit 2, never echo the argument, and --help carries the audit note', async () => {
  for (const argv of [['--rebuild'], ['--private-key', 'hunter2secret'], ['hunter2secret'], ['--check', '--write'], ['--json', '--json'], ['--check=hunter2secret']]) {
    const r = await run(argv);
    assert.equal(r.code, 2, argv.join(' '));
    assert.ok(!(r.err + r.out).includes('hunter2secret'));
  }
  assert.equal(JSON.parse((await run(['--json', '--nope'])).out).ok, false);
  const help = await run(['--help']);
  assert.equal(help.code, 0);
  assert.match(help.out, /In no audit wave: needs an owner decision before real use\.$/);
});

test('a build from a clean copy of the sources gives the same manifest', { skip: !process.env.POPPER_CLEAN_COPY && 'set POPPER_CLEAN_COPY=1 (runs a full forge build)' }, async () => {
  const r = await run(['--clean-copy', '--json']);
  assert.equal(r.code, 0, r.err);
  assert.equal(JSON.parse(r.out).source, 'clean copy');
});
