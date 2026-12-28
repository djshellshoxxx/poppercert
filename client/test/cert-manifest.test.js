// cert-manifest.test.js - build, id, parse and verify of certificate manifests, hostile input included. Licence: MIT.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as certificate from '../js/certificate.js';
import { readFileSync } from 'node:fs';
import { bigintToBytes, bytesToHex, utf8ToBytes } from '../js/bytes.js';
import { keccak256Hex } from '../js/keccak.js';
import { ENTRY_CODE, MANIFEST_FORMAT, MAX_ENTRIES, ManifestError, buildManifest, manifestId, parseManifest, verifyManifest } from '../js/cert-manifest.js';
import { REGISTRY, VAULT, VERIFIER, makeBond, makeChain } from './helpers/fake-chain.js';

const { buildCertificate, canonicalJson, certificateId, certificateSlots } = certificate;

const bonds = { 1: makeBond(), 2: makeBond({ claimParams: '0x' + '33'.repeat(70) }), 10: makeBond() };
function certs(number = 100n, { registry = REGISTRY, chainId = 31337n, ids = [1n, 2n, 10n] } = {}) {
  const chain = makeChain({ bonds, number, bondCount: 10n });
  const list = ids.map((id) => {
    const keys = certificateSlots(id, (bonds[id].claimParams.length - 2) / 2).map((s) => bytesToHex(bigintToBytes(s, 32)));
    return buildCertificate({
      chainId, registry, bondId: id, block: chain.block, registryProof: chain.getProof(REGISTRY, keys),
      verifier: VERIFIER, verifierProof: chain.getProof(VERIFIER), vault: VAULT, vaultProof: chain.getProof(VAULT),
    });
  });
  return { list, hash: chain.block.hash };
}
const a = certs(100n);
const b = certs(101n, { ids: [2n] });
const ALL = [...a.list, ...b.list];
const manifest = buildManifest(ALL);
const hashes = new Map([[100n, a.hash], [101n, b.hash]]);
const trusted = { trustedManifestId: manifestId(manifest), expectedRegistry: REGISTRY, expectedChainId: 31337n, trustedBlockHashes: hashes };
const clone = (x) => structuredClone(x);

test('the certificate exports this module relies on still exist', () => {
  for (const name of ['verifyCertificate', 'canonicalJson', 'certificateId', 'buildCertificate']) assert.equal(typeof certificate[name], 'function', name);
  assert.equal(typeof certificate.CLAIM_STATEMENT, 'string');
  assert.equal(certificate.STATUS.PROVEN, 'PROVEN');
});

test('build: sorted by bond id as a number then block, ids from certificate.js, no paths, order of input does not matter', () => {
  assert.equal(manifest.format, MANIFEST_FORMAT);
  assert.deepEqual(manifest.entries.map((e) => `${e.bondId}@${e.blockNumber}`), ['1@100', '2@100', '2@101', '10@100']);
  assert.equal(manifest.entries[0].certificateId, certificateId(a.list[0]));
  assert.deepEqual(Object.keys(manifest.entries[0]).sort(), ['blockHash', 'blockNumber', 'bondId', 'certificateId']);
  assert.equal(manifestId(buildManifest([...ALL].reverse())), manifestId(manifest));
  assert.equal(manifestId(manifest), keccak256Hex(utf8ToBytes(canonicalJson(manifest))));
  assert.equal(manifestId(parseManifest(canonicalJson(manifest))), manifestId(manifest));
  assert.equal(manifestId(parseManifest(JSON.stringify(JSON.parse(canonicalJson(manifest)), null, 1) + '\n')), manifestId(manifest));
});

test('build refuses nothing, duplicates, mixed registries or chains, invalid certificates and too many', () => {
  const code = (c, re) => assert.throws(() => buildManifest(c), (e) => e instanceof ManifestError && re.test(e.code));
  code([], /INPUT/);
  code(null, /INPUT/);
  code([a.list[0], a.list[0]], /DUPLICATE/);
  code([a.list[0], certs(100n, { chainId: 1n, ids: [2n] }).list[0]], /MIXED/);
  const other = clone(a.list[1]);
  other.registry = VAULT;
  code([a.list[0], other], /CERTIFICATE/); // the proofs are for REGISTRY
  // a valid certificate of another registry on the same chain id
  const elsewhere = JSON.parse(readFileSync(new URL('./fixtures/certificate-anvil.json', import.meta.url), 'utf8')).certificate;
  assert.equal(elsewhere.chainId, a.list[0].chainId);
  code([a.list[0], elsewhere], /MIXED/);
  code([{ ...a.list[0], extra: 'x' }], /CERTIFICATE/);
  code(Array.from({ length: MAX_ENTRIES + 1 }, () => a.list[0]), /SIZE/);
});

test('parse refuses duplicate keys, extra fields, bad order, wrong types, huge text and non JSON', () => {
  const text = canonicalJson(manifest);
  const bad = [
    text.replace('"chainId":"31337"', '"chainId":"1","chainId":"31337"'),
    canonicalJson({ ...manifest, note: 'x' }),
    canonicalJson({ ...manifest, entries: [...manifest.entries].reverse() }),
    canonicalJson({ ...manifest, entries: [manifest.entries[0], manifest.entries[0]] }),
    canonicalJson({ ...manifest, entries: [] }),
    canonicalJson({ ...manifest, format: 'popper-certificate-manifest/v2' }),
    canonicalJson({ ...manifest, entries: [{ ...manifest.entries[0], file: 'a.json' }] }),
    canonicalJson({ ...manifest, registry: '0x' + 'A1'.repeat(20) }),
    text.replace('"31337"', '31337'),
    '{',
    'x'.repeat(3 * 1024 * 1024),
  ];
  for (const t of bad) assert.throws(() => parseManifest(t), ManifestError, t.slice(0, 60));
  assert.throws(() => manifestId({ ...manifest, chainId: '0' }), ManifestError);
  assert.throws(() => parseManifest(' '.repeat(3 * 1024 * 1024) + text), (e) => e.code === 'SIZE');
  for (const bondId of ['0', '01', '-1', '1.0', (1n << 256n).toString()]) {
    assert.throws(() => manifestId({ ...manifest, entries: [{ ...manifest.entries[0], bondId }] }), ManifestError, bondId);
  }
  const many = (n) => ({ ...manifest, entries: Array.from({ length: n }, (_, i) => ({ ...manifest.entries[0], bondId: String(i + 1), certificateId: '0x' + (i + 1).toString(16).padStart(64, '0') })) });
  assert.match(manifestId(parseManifest(canonicalJson(many(MAX_ENTRIES)))), /^0x/);
  assert.throws(() => parseManifest(canonicalJson(many(MAX_ENTRIES + 1))), (e) => e.code === 'SCHEMA');
});

test('verify: AUTHENTIC and ok only with the reader own id, registry, chain and block hashes', () => {
  const v = verifyManifest(manifest, [...ALL].reverse(), trusted);
  assert.equal(v.status, 'AUTHENTIC');
  assert.equal(v.ok, true, JSON.stringify(v.failures));
  assert.deepEqual(v.entries.map((e) => e.code), ['OK', 'OK', 'OK', 'OK']);
  assert.match(v.note, /never that a claim is true/);

  const none = verifyManifest(manifest, ALL, { ...trusted, trustedManifestId: undefined });
  assert.deepEqual([none.status, none.ok, none.failures], ['UNTRUSTED', false, ['NO_MANIFEST_ID']]);
  const wrong = verifyManifest(manifest, ALL, { ...trusted, trustedManifestId: '0x' + '00'.repeat(32) });
  assert.deepEqual([wrong.status, wrong.ok], ['MISMATCH', false]);
  const noRegistry = verifyManifest(manifest, ALL, { ...trusted, expectedRegistry: undefined });
  assert.deepEqual([noRegistry.ok, noRegistry.entries[0].code], [false, 'NOT_PROVEN']);
  assert.ok(verifyManifest(manifest, ALL, { ...trusted, expectedRegistry: VAULT }).failures.includes('REGISTRY'));
  assert.ok(verifyManifest(manifest, ALL, { ...trusted, expectedChainId: 1n }).failures.includes('CHAIN'));
});

test('verify: a missing hash or a wrong one is NOT_PROVEN, never ok', () => {
  for (const trustedBlockHashes of [undefined, new Map([[100n, a.hash]]), new Map([[100n, a.hash], [101n, a.hash]])]) {
    const v = verifyManifest(manifest, ALL, { ...trusted, trustedBlockHashes });
    assert.equal(v.ok, false);
    assert.ok(v.failures.includes('NOT_PROVEN'));
  }
});

test('verify: missing, extra and swapped files have separate codes', () => {
  const missing = verifyManifest(manifest, a.list, trusted);
  assert.deepEqual([missing.ok, missing.failures, missing.status], [false, ['MISSING_FILE'], 'AUTHENTIC']);

  const more = certs(102n, { ids: [1n] }).list[0];
  const extra = verifyManifest(manifest, [...ALL, more], trusted);
  assert.deepEqual([extra.ok, extra.failures, extra.extra.length, extra.extra[0].file], [false, ['EXTRA_FILE'], 1, ALL.length]);
  const twice = verifyManifest(manifest, [...ALL, ALL[0]], trusted);
  assert.deepEqual(twice.failures, ['EXTRA_FILE']);

  const edited = clone(a.list[0]);
  delete edited.vaultProof; // still a valid certificate, but not the listed one
  const swapped = verifyManifest(manifest, [edited, ...ALL.slice(1)], trusted);
  assert.deepEqual([swapped.ok, swapped.failures, swapped.entries[0].code], [false, ['SWAPPED_FILE'], 'SWAPPED_FILE']);
});

test('verify: a manifest that describes a file wrongly, or garbage files, never pass', () => {
  const lying = clone(manifest);
  lying.entries[0].blockHash = '0x' + '12'.repeat(32);
  const v = verifyManifest(lying, ALL, { ...trusted, trustedManifestId: manifestId(lying) });
  assert.deepEqual([v.ok, v.entries[0].code], [false, 'ENTRY_MISMATCH']);
  const junk = verifyManifest(manifest, [null, 5, { bondId: 1 }, ...ALL], trusted);
  assert.equal(junk.ok, false);
  assert.equal(junk.extra.length, 3);
  const invalid = verifyManifest({ format: 'x' }, ALL, trusted);
  assert.deepEqual([invalid.status, invalid.ok], ['INVALID', false]);
});

test('verify: bad or misspelt options throw instead of weakening the check', () => {
  for (const o of [{ trustedManifestID: 'x' }, { trustedManifestId: '0x12' }, { expectedChainId: 31337 }, { expectedRegistry: 'x' }, { trustedBlockHashes: {} }, { trustedBlockHashes: new Map([['100', a.hash]]) }]) {
    assert.throws(() => verifyManifest(manifest, ALL, { ...trusted, ...o }), ManifestError);
  }
});

test('verify: a file that could not be parsed (null) has its own code and the others are still checked', () => {
  const [c1, c2] = a.list;
  assert.equal(ENTRY_CODE.UNPARSABLE_FILE, 'UNPARSABLE_FILE');
  const manifest = buildManifest([c1, c2]);
  const options = { trustedManifestId: manifestId(manifest), expectedRegistry: REGISTRY, trustedBlockHashes: hashes };
  const v = verifyManifest(manifest, [null, c2], options);
  assert.equal(v.ok, false);
  assert.deepEqual(v.extra, [{ file: 0, certificateId: null, code: 'UNPARSABLE_FILE' }]);
  assert.deepEqual(v.entries.map((e) => e.code), ['MISSING_FILE', 'OK']);
  assert.deepEqual([...v.failures].sort(), ['MISSING_FILE', 'UNPARSABLE_FILE']);
  // every listed file there, plus one unreadable one: still not ok
  const all = verifyManifest(manifest, [c1, c2, null], options);
  assert.deepEqual([all.ok, all.failures], [false, ['UNPARSABLE_FILE']]);
});

test('one certificate id under two entries is refused, whichever entry comes first', () => {
  const [one, two] = buildManifest(a.list.slice(0, 2)).entries;
  // a certificate id covers its bond and block, so only one of the two entries could be true
  for (const entries of [[one, { ...two, certificateId: one.certificateId }], [{ ...one, certificateId: two.certificateId }, two]]) {
    const m = { ...manifest, entries };
    for (const f of [() => parseManifest(canonicalJson(m)), () => manifestId(m)]) {
      assert.throws(f, (e) => e instanceof ManifestError && e.code === 'SCHEMA' && /more than once/.test(e.message));
    }
    const v = verifyManifest(m, a.list, trusted);
    assert.deepEqual([v.status, v.ok, v.failures], ['INVALID', false, ['SCHEMA']]);
  }
});
