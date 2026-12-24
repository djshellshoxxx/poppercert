// release-manifest.test.js - popper-release-manifest/v1: canonical bytes and root, strict parsing, inclusion paths. The expected leaves
// and root were computed with `cast keccak` / `cast abi-encode` from the documented formulas, not with this repository's JS.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  inclusionPath, manifestRoot, ManifestError, MANIFEST_SCHEMA, MAX_MANIFEST_BYTES, MAX_MANIFEST_ENTRIES, merkleNode, normalizeManifest,
  parseManifest, serializeManifest, verifyInclusion,
} from '../js/release-manifest.js';

const h = (b) => '0x' + b.repeat(32);
const ENTRIES = [
  { name: 'popper-cli-darwin-arm64', version: '1.0.0', hash: h('a1') },
  { name: 'popper-cli-linux-x64', version: '1.0.0', hash: h('b2') },
  { name: 'popper-cli-linux-x64', version: '1.0.1', hash: h('c3') },
];
const LEAVES = [
  '0x999f59914c1f16011e816fdeb39dad11e96af2de60df8cb2cd806eec75deab94',
  '0x2615f225f117d819c27a68a827d357542a8c0026a89929fbaf5a2bfc832cf259',
  '0xa905aa9291999f2cf099c4979f2b7736d5eb5e06264c4677616249d7dc8e0764',
];
const N01 = '0xbbf87f4ca693a04914093e3e11c84555c76672596cbe4af4bec94bf4b9e7815c';
const ROOT = '0x1d314c9eb764c9acbeb5d173bc6ac326c06e97382536d1d76a9bc1e027c77841';
const manifest = (entries = ENTRIES, extra = {}) => ({ schema: MANIFEST_SCHEMA, hashAlgorithm: 'sha256', entries, ...extra });
const rejects = (fn, code, re = /./) => assert.throws(fn, (e) => e instanceof ManifestError && e.code === code && re.test(e.message));

test('root and paths equal the values computed independently with cast; an odd leaf moves up unpaired', () => {
  assert.equal(manifestRoot(manifest()), ROOT);
  const p = ENTRIES.map((e) => inclusionPath(manifest(), e.name, e.version));
  assert.deepEqual(p.map((x) => x.leaf), LEAVES);
  assert.deepEqual(p.map((x) => x.path), [[LEAVES[1], LEAVES[2]], [LEAVES[0], LEAVES[2]], [N01]]);
  assert.deepEqual(p.map((x) => x.expectedHash), ENTRIES.map((e) => e.hash));
  // one entry: the root is the leaf and the path is empty
  const one = inclusionPath(manifest(ENTRIES.slice(0, 1)), ENTRIES[0].name, '1.0.0');
  assert.deepEqual([one.root, one.path], [LEAVES[0], []]);
});

test('equal content gives equal bytes and an equal root, whatever the key order, entry order, hex case or spacing of the file', () => {
  const canonical = serializeManifest(manifest());
  const messy = JSON.stringify({ entries: [ENTRIES[2], ENTRIES[0], ENTRIES[1]].map((e) => ({ hash: '0x' + e.hash.slice(2).toUpperCase(), version: e.version, name: e.name })), hashAlgorithm: 'sha256', schema: MANIFEST_SCHEMA });
  assert.equal(serializeManifest(parseManifest(messy)), canonical);
  assert.equal(manifestRoot(parseManifest(messy)), ROOT);
  assert.equal(serializeManifest(parseManifest(canonical)), canonical);
  assert.ok(canonical.startsWith('{\n  "schema": "popper-release-manifest/v1",\n  "hashAlgorithm": "sha256",\n  "entries": [\n    {\n      "name": "popper-cli-darwin-arm64",\n'));
  assert.ok(canonical.endsWith('}\n'));
});

test('one entry per (name, version): a duplicate pair is refused, also with another hash; the same name with another version is fine', () => {
  rejects(() => normalizeManifest(manifest([...ENTRIES, { ...ENTRIES[0], hash: h('dd') }])), 'DUPLICATE', /entry 4: "popper-cli-darwin-arm64" "1\.0\.0" is listed twice/);
  rejects(() => manifestRoot(manifest([ENTRIES[0], { ...ENTRIES[0] }])), 'DUPLICATE');
});

test('strict parser: shape, labels, hashes and sizes', () => {
  const e = ENTRIES[0];
  const text = (o) => JSON.stringify(o);
  rejects(() => parseManifest('{'), 'JSON');
  rejects(() => parseManifest(undefined), 'JSON');
  for (const o of [null, [], 'x', {}, manifest(ENTRIES, { extra: 1 }), manifest([]), manifest({}), manifest([null]), manifest([[]]),
    { ...manifest(), schema: 'popper-release-manifest/v2' }, { ...manifest(), hashAlgorithm: 'md5' },
    manifest([{ ...e, url: 'x' }]), manifest([{ name: e.name, version: e.version }]), manifest([{ ...e, hash: h('a1').slice(0, -2) }]),
    manifest([{ ...e, hash: h('a1').slice(2) }]), manifest([{ ...e, hash: 7 }]), manifest([{ ...e, version: 1 }])]) rejects(() => parseManifest(text(o)), 'SHAPE');
  for (const name of ['', ' a', 'a ', 'a\n', 'caf\u00e9', 'a\u200bb', '\u0430', 'x'.repeat(201)]) rejects(() => parseManifest(text(manifest([{ ...e, name }]))), 'SHAPE', /entry 1: name/);
  rejects(() => parseManifest(text(manifest([{ ...e, version: 'x'.repeat(101) }]))), 'SHAPE', /version/);
  rejects(() => parseManifest(text(manifest([{ ...e, hash: h('00') }]))), 'SHAPE', /placeholder/);
  assert.equal(parseManifest(text(manifest([{ ...e, name: '@scope/pkg "x" \\ {}: ,', version: 'v' }]))).entries[0].name, '@scope/pkg "x" \\ {}: ,');
  rejects(() => parseManifest(' '.repeat(MAX_MANIFEST_BYTES + 1)), 'SIZE');
  const many = Array.from({ length: MAX_MANIFEST_ENTRIES + 1 }, (_, i) => ({ ...e, name: 'n' + i }));
  rejects(() => normalizeManifest(manifest(many)), 'SIZE');
  assert.equal(normalizeManifest(manifest(many.slice(1))).entries.length, MAX_MANIFEST_ENTRIES);
});

test('a duplicate JSON key (JSON.parse keeps the last one silently) is refused at both levels', () => {
  const canonical = serializeManifest(manifest());
  rejects(() => parseManifest(canonical.replace('"schema"', '"hashAlgorithm": "keccak256", "schema"')), 'DUPLICATE', /duplicate JSON key/);
  rejects(() => parseManifest(canonical.replace('"version": "1.0.1"', '"version": "9.9.9", "ver\\u0073ion" : "1.0.1"')), 'DUPLICATE');
  // text that merely looks like a key inside a string is not one
  assert.equal(parseManifest(JSON.stringify(manifest([{ ...ENTRIES[0], name: '"name": "x"' }]))).entries.length, 1);
});

test('inclusion lookups and verifyInclusion fail closed (unknown release, wrong sibling, 33 nodes, malformed hex)', () => {
  rejects(() => inclusionPath(manifest(), 'popper-cli-linux-x64', '2.0.0'), 'NOT_FOUND');
  rejects(() => inclusionPath(manifest(), 'POPPER-CLI-linux-x64', '1.0.0'), 'NOT_FOUND');
  assert.equal(verifyInclusion([LEAVES[1], LEAVES[2]], ROOT, LEAVES[0]), true);
  assert.equal(verifyInclusion([LEAVES[2], LEAVES[1]], ROOT, LEAVES[0]), false);
  assert.equal(verifyInclusion([], ROOT, LEAVES[0]), false);
  assert.equal(verifyInclusion(['0x12'], ROOT, LEAVES[0]), false);
  assert.equal(verifyInclusion(null, ROOT, LEAVES[0]), false);
  let root = LEAVES[0];
  const path = [];
  for (let i = 0; i < 32; i++) {
    path.push(LEAVES[1]);
    root = merkleNode(root, LEAVES[1]);
  }
  assert.equal(verifyInclusion(path, root, LEAVES[0]), true, '32 nodes is MerkleLib.MAX_DEPTH');
  assert.equal(verifyInclusion([...path, LEAVES[1]], merkleNode(root, LEAVES[1]), LEAVES[0]), false, '33 nodes is over it');
});
