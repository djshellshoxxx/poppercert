// claim-doc.test.js - the popper-claim-doc/v1 format: specHash rule, strict parser, comparison with a bond.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  buildClaimDoc, CLAIM_DOC_SCHEMA, ClaimDocError, compareWithBond, countJsonKeys, MAX_CLAIM_DOC_BYTES, parseClaimDoc,
  serializeClaimDoc, SPEC_HASH_RULE, specHashOfBytes,
} from '../js/claim-doc.js';
import * as claimBuild from '../js/claim-build.js';
import { keccak256Hex } from '../js/keccak.js';
import { utf8ToBytes } from '../js/bytes.js';

const TEXT = utf8ToBytes('The contract never loses funds.\n');
const sha = (b) => '0x' + createHash('sha256').update(b).digest('hex');
const CANARY = '0x' + '11'.repeat(32);
const ADDR = '0x' + 'dd'.repeat(20);
const base = () => ({ textBytes: TEXT, textSha256: sha(TEXT), kind: 'canary', claimParams: CANARY });
const good = () => buildClaimDoc(base());

test('the claim-build exports this module and the tools rely on exist', () => {
  for (const n of ['parseClaimParams', 'parseCanaryBackup', 'buildCanaryBackup', 'ClaimBuildError', 'CANARY_BACKUP_SCHEMA']) {
    assert.ok(claimBuild[n], `claim-build.js no longer exports ${n}`);
  }
});

test('specHash is keccak256 of the exact bytes (the SeedLocal rule); one byte changes it', () => {
  assert.equal(specHashOfBytes(utf8ToBytes('spec canary')), keccak256Hex(utf8ToBytes('spec canary')));
  assert.notEqual(specHashOfBytes(utf8ToBytes('a\n')), specHashOfBytes(utf8ToBytes('a')));
  assert.notEqual(specHashOfBytes(utf8ToBytes('a\r\n')), specHashOfBytes(utf8ToBytes('a\n')));
  assert.throws(() => specHashOfBytes(new Uint8Array(0)), ClaimDocError);
  assert.throws(() => specHashOfBytes('text'), ClaimDocError);
  assert.throws(() => specHashOfBytes(Uint8Array.of(0xff, 0xfe)), /UTF-8/);
});

test('build and parse round trip, canonical key order, optional fields', () => {
  const doc = buildClaimDoc({ ...base(), verifier: ADDR, chainId: 31337n, registry: '0x' + 'AA'.repeat(20), metadataRef: 'ipfs://x' });
  assert.equal(doc.schema, CLAIM_DOC_SCHEMA);
  assert.equal(doc.specHashRule, SPEC_HASH_RULE);
  assert.equal(SPEC_HASH_RULE, 'keccak256-utf8-bytes');
  assert.equal(doc.chainId, '31337');
  assert.deepEqual(Object.keys(doc), ['schema', 'specHashRule', 'specHash', 'textSha256', 'kind', 'claimParams', 'verifier', 'chainId', 'registry', 'metadataRef']);
  assert.deepEqual(parseClaimDoc(serializeClaimDoc(doc)), doc);
  assert.deepEqual(Object.keys(good()), ['schema', 'specHashRule', 'specHash', 'textSha256', 'kind', 'claimParams']);
});

test('parser refuses unknown keys, duplicate keys, secret-like fields, bad values and oversize input', () => {
  const text = serializeClaimDoc(good());
  const mutate = (f) => { const o = JSON.parse(text); f(o); return JSON.stringify(o); };
  assert.throws(() => parseClaimDoc(mutate((o) => { o.extra = 'x'; })), /unknown field/);
  for (const name of ['secret', 'secretHex', 'proof', 'proofDigest', 'salt', 'privateKey']) {
    assert.throws(() => parseClaimDoc(mutate((o) => { o[name] = '0xdeadbeef'; })), (e) => e.code === 'SECRET' && !e.message.includes('deadbeef'));
  }
  assert.throws(() => parseClaimDoc(text.replace('{', '{"kind": "canary",')), (e) => e.code === 'DUPLICATE');
  assert.throws(() => parseClaimDoc(text.replace('{', '{"\\u006bind": "canary",')), (e) => e.code === 'DUPLICATE');
  assert.throws(() => parseClaimDoc(' '.repeat(MAX_CLAIM_DOC_BYTES) + text), (e) => e.code === 'SIZE');
  assert.throws(() => parseClaimDoc('not json'), (e) => e.code === 'JSON');
  assert.throws(() => parseClaimDoc('[]'), ClaimDocError);
  assert.throws(() => parseClaimDoc(null), ClaimDocError);
  for (const f of [
    (o) => delete o.specHash, (o) => { o.schema = 'popper-claim-doc/v2'; }, (o) => { o.specHashRule = 'keccak256-normalised'; },
    (o) => { o.specHash = '0x12'; }, (o) => { o.textSha256 = 5; }, (o) => { o.kind = 'nope'; }, (o) => { o.claimParams = '0x' + '00'.repeat(32); },
    (o) => { o.verifier = '0x' + '00'.repeat(20); }, (o) => { o.registry = 'abc'; }, (o) => { o.chainId = '0x7a69'; }, (o) => { o.chainId = 31337; },
    (o) => { o.metadataRef = 'a\nb'; }, (o) => { o.metadataRef = 'a,b'; }, (o) => { o.metadataRef = 'x'.repeat(257); }, (o) => { o.metadataRef = { a: 1 }; },
  ]) assert.throws(() => parseClaimDoc(mutate(f)), ClaimDocError, f.toString());
});

test('errors never echo a rejected value', () => {
  const marker = 'MARKER9f3a';
  for (const bad of [{ claimParams: marker }, { kind: marker }, { verifier: marker }, { metadataRef: marker + ',' }, { chainId: marker }]) {
    assert.throws(() => buildClaimDoc({ ...base(), ...bad }), (e) => e instanceof ClaimDocError && !e.message.includes(marker));
  }
});

test('countJsonKeys counts every key, not string values', () => {
  assert.equal(countJsonKeys('{"a":"b:c","d":"e\\":f"}'), 2);
  assert.equal(countJsonKeys('{"a":1,"a":2}'), 2);
});

test('compareWithBond lists exactly the mismatching fields and fails closed on a partial bond', () => {
  const doc = buildClaimDoc({ ...base(), verifier: ADDR });
  const bond = { specHash: doc.specHash, claimParams: CANARY, verifier: ADDR };
  assert.deepEqual(compareWithBond(doc, bond), []);
  assert.deepEqual(compareWithBond(doc, { ...bond, specHash: '0x' + '22'.repeat(32) }), ['specHash']);
  assert.deepEqual(compareWithBond(doc, { specHash: '0x' + '22'.repeat(32), claimParams: '0x', verifier: '0x' + 'ee'.repeat(20) }),
    ['specHash', 'claimParams', 'verifier']);
  assert.deepEqual(compareWithBond(good(), { ...bond, verifier: '0x' + 'ee'.repeat(20) }), [], 'no verifier in the document: not compared');
  assert.throws(() => compareWithBond(doc, {}), ClaimDocError);
  assert.throws(() => compareWithBond(doc, null), ClaimDocError);
});
