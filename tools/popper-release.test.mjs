// popper-release.test.mjs - release manifest creation and artifact checking. Licence: MIT.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AUDIT_NOTE } from './popper-claim-doc.mjs';
import { main, MAX_ARTIFACT_BYTES, USAGE } from './popper-release.mjs';
import { main as popperClaim } from './popper-claim.mjs';
import * as releaseManifest from '../client/js/release-manifest.js';
import { keccak256Hex } from '../client/js/keccak.js';

const tmp = (t) => {
  const d = mkdtempSync(join(tmpdir(), 'popper-release-'));
  t.after(() => rmSync(d, { recursive: true, force: true }));
  return d;
};
const file = (d, name, data) => {
  const p = join(d, name);
  writeFileSync(p, data);
  return p;
};
async function run(argv, fn = main) {
  const out = [];
  const err = [];
  const code = await fn(argv, { writeOut: (l) => out.push(l), writeErr: (l) => err.push(l) });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

test('the release-manifest exports this tool relies on exist', () => {
  for (const n of ['parseManifest', 'serializeManifest', 'manifestRoot', 'ManifestError', 'HASH_ALGORITHMS', 'MANIFEST_SCHEMA',
    'MAX_MANIFEST_BYTES', 'MAX_MANIFEST_ENTRIES', 'MAX_NAME_CHARS', 'MAX_VERSION_CHARS']) {
    assert.ok(releaseManifest[n], `release-manifest.js no longer exports ${n}`);
  }
});

for (const algorithm of ['sha256', 'keccak256']) {
  test(`create (${algorithm}) passes popper-claim manifest verify, and check spots a changed artifact`, async (t) => {
    const d = tmp(t);
    const a = file(d, 'a.bin', 'artifact a');
    const b = file(d, 'b.bin', 'artifact b');
    const out = join(d, 'manifest.json');
    const r = await run(['create', '--algorithm', algorithm, '--entry', `@scope/app@1.0.0=${a}`, '--entry', `tool-linux@1.0.0=${b}`, '--out', out, '--json']);
    assert.equal(r.code, 0, r.err);
    const { root } = JSON.parse(r.out);
    const m = JSON.parse(readFileSync(out, 'utf8'));
    assert.equal(m.entries[0].name, '@scope/app');
    const bytes = readFileSync(a);
    assert.equal(m.entries[0].hash, algorithm === 'sha256' ? '0x' + createHash('sha256').update(bytes).digest('hex') : keccak256Hex(bytes));
    const v = await run(['manifest', 'verify', '--manifest', out, '--root', root], popperClaim);
    assert.equal(v.code, 0, v.err);

    const ok = await run(['check', '--manifest', out, '--entry', `@scope/app@1.0.0=${a}`]);
    assert.equal(ok.code, 0, ok.err);
    assert.match(ok.out, /1 manifest entries were not checked/);
    writeFileSync(a, 'artifact A');
    const bad = await run(['check', '--manifest', out, '--entry', `@scope/app@1.0.0=${a}`, '--entry', `tool-linux@1.0.0=${b}`, '--json']);
    assert.equal(bad.code, 1);
    assert.deepEqual(JSON.parse(bad.out).results.map((x) => x.status), ['changed', 'match']);
    const unknown = await run(['check', '--manifest', out, '--entry', `tool-linux@2.0.0=${b}`]);
    assert.equal(unknown.code, 1);
    assert.match(unknown.out, /NOT LISTED/);
  });
}

test('create refuses symlinks, directories, oversize and missing files, and writes nothing', async (t) => {
  const d = tmp(t);
  const real = file(d, 'real', 'x');
  const link = join(d, 'link');
  symlinkSync(real, link);
  mkdirSync(join(d, 'dir'));
  const big = file(d, 'big', '');
  truncateSync(big, MAX_ARTIFACT_BYTES + 1);
  const out = join(d, 'm.json');
  for (const p of [link, join(d, 'dir'), big, join(d, 'gone')]) {
    const r = await run(['create', '--algorithm', 'sha256', '--entry', `n@1=${p}`, '--out', out]);
    assert.equal(r.code, 1, r.err);
    assert.doesNotMatch(r.err, new RegExp(d));
    assert.equal(existsSync(out), false);
  }
});

test('create never overwrites', async (t) => {
  const d = tmp(t);
  const a = file(d, 'a', 'x');
  const out = file(d, 'm.json', 'keep me');
  const r = await run(['create', '--algorithm', 'sha256', '--entry', `n@1=${a}`, '--out', out]);
  assert.equal(r.code, 1);
  assert.equal(readFileSync(out, 'utf8'), 'keep me');
});

test('bad command lines exit 2 without echoing values; bad manifests exit 1', async (t) => {
  const d = tmp(t);
  const a = file(d, 'a', 'x');
  const out = join(d, 'm.json');
  const base = ['create', '--algorithm', 'sha256', '--out', out];
  for (const argv of [
    [], ['create'], base, [...base, '--entry', 'MARKER'], [...base, '--entry', `MARKER=${a}`], [...base, '--entry', `MARKER@=${a}`],
    [...base, '--entry', `@MARKER=${a}`], [...base, '--entry', `MARKER@1=`], [...base, '--entry', `MARKER@1=${a}`, '--entry', `MARKER@1=${a}`],
    ['create', '--algorithm', 'MARKER', '--entry', `n@1=${a}`, '--out', out], [...base, '--entry', `n@1=${a}`, '--private-key', 'MARKER'],
    [...base, '--entry', `n@1=${a}`, '--out', out], ['check', '--entry', `n@1=${a}`], ['check', '--manifest', a, '--out', out],
  ]) {
    const r = await run(argv);
    assert.equal(r.code, 2, argv.join(' ') + ' -> ' + r.err);
    assert.doesNotMatch(r.out + r.err, /MARKER/);
  }
  const dup = JSON.stringify({
    schema: 'popper-release-manifest/v1', hashAlgorithm: 'sha256',
    entries: [{ name: 'MARKER', version: '1', hash: '0x' + '11'.repeat(32) }, { name: 'MARKER', version: '1', hash: '0x' + '22'.repeat(32) }],
  });
  for (const body of ['nope', dup, '{"schema":"x"}']) {
    const r = await run(['check', '--manifest', file(d, 'bad.json', body), '--entry', `n@1=${a}`]);
    assert.equal(r.code, 1);
    assert.doesNotMatch(r.err, /MARKER/);
  }
});

test('--help ends with the audit note', async () => {
  const r = await run(['--help']);
  assert.equal(r.code, 0);
  assert.equal(r.out, USAGE);
  assert.equal(r.out.split('\n').at(-1), AUDIT_NOTE);
});
