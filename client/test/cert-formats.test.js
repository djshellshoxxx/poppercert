// cert-formats.test.js - version dispatch, and the frozen corpus of popper-certificate/v1 files.
//
// The corpus test reads ONLY the committed bytes of fixtures/certificates-v1.json, so a later change that breaks old files
// fails here. Do not regenerate it to make a red test green. A deliberate change of the file format needs a new format version
// and a new corpus beside this one. To regenerate on purpose (say, to add entries), then review the diff:
//   (cd client && WRITE_CERT_CORPUS=1 node --test test/cert-formats.test.js)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { CERTIFICATE_FORMAT, STATUS, decodeHeader, parseCertificate, verifyCertificate } from '../js/certificate.js';
import { decodeRlp } from '../js/rlp.js';
import { hexToBytes } from '../js/bytes.js';
import { SUPPORTED, verifyAnyVersion } from '../js/cert-formats.js';
import { buildCorpus, HEADER_FIELD_COUNTS, STATES, CLAIM_LENGTHS } from './helpers/cert-corpus.js';

const FIXTURE = new URL('./fixtures/certificates-v1.json', import.meta.url);
if (process.env.WRITE_CERT_CORPUS) {
  writeFileSync(FIXTURE, JSON.stringify({ _comment: 'Frozen popper-certificate/v1 corpus. See test/cert-formats.test.js before touching.', entries: buildCorpus() }, null, 1) + '\n');
}
const { entries } = JSON.parse(readFileSync(FIXTURE, 'utf8'));
const trust = (e) => ({ trustedBlockHash: e.blockHash, expectedRegistry: e.registry });

test('frozen corpus: every committed v1 file still parses, proves and keeps its id', () => {
  assert.equal(entries.length, HEADER_FIELD_COUNTS.length * STATES.length + 1);
  const seen = { header: new Set(), shape: new Set() };
  for (const e of entries) {
    const cert = parseCertificate(e.text);
    const v = verifyAnyVersion(cert, trust(e));
    assert.equal(v.status, STATUS.PROVEN, `${e.name}: ${v.failure?.message}`);
    assert.equal(v.certificateId, e.certificateId, e.name);
    if (e.name.startsWith('anvil')) continue;
    const [, count, state, length, vault] = /^header(\d+)-([A-Z]+)-claim(\d+)-(vault|novault)$/.exec(e.name);
    const header = hexToBytes(cert.block.headerRlp);
    assert.equal(decodeRlp(header).length, Number(count), e.name);
    assert.equal(decodeHeader(header).number, 100n);
    assert.equal(v.protocolState.state, state, e.name);
    assert.equal((v.proven.bond.claimParams.length - 2) / 2, Number(length), e.name);
    assert.equal(v.proven.vault !== null, vault === 'vault', e.name);
    seen.header.add(`${count}-${state}`);
    seen.shape.add(`${length}-${vault}`);
  }
  assert.equal(seen.header.size, 20);
  assert.equal(seen.shape.size, CLAIM_LENGTHS.length * 2);
  assert.ok(entries.some((e) => e.name === 'anvil-seed-bond-10'));
});

test('SUPPORTED is the v1 verifier and dispatch returns its verdict unchanged', () => {
  assert.deepEqual(Object.keys(SUPPORTED), [CERTIFICATE_FORMAT]);
  assert.equal(SUPPORTED[CERTIFICATE_FORMAT], verifyCertificate);
  const e = entries[0];
  const cert = parseCertificate(e.text);
  assert.deepEqual(verifyAnyVersion(cert, trust(e)), verifyCertificate(cert, trust(e)));
});

test('an unknown version is UNSUPPORTED_VERSION; a foreign or missing format is FORMAT; neither ever passes', () => {
  const e = entries[0];
  const cert = parseCertificate(e.text);
  const check = (input, code) => {
    const v = verifyAnyVersion(input, trust(e));
    assert.equal(v.status, STATUS.INVALID);
    assert.equal(v.verified, false);
    assert.equal(v.proven, null);
    assert.equal(v.claimed, null);
    assert.equal(v.failure.code, code, JSON.stringify(input)?.slice(0, 60));
  };
  for (const format of ['popper-certificate/v2', 'popper-certificate/v10']) {
    check({ ...cert, format }, 'UNSUPPORTED_VERSION');
    check({ format }, 'UNSUPPORTED_VERSION');
  }
  const foreign = ['popper-certificate/v0', 'popper-certificate/v01', 'popper-certificate/v1 ', 'popper-certificate/vx', 'popper-certificate', 'popper-certificate-manifest/v1', 'other/v1', '__proto__', 'constructor', '', 7, null, ['popper-certificate/v1']];
  for (const format of foreign) check({ ...cert, format }, 'FORMAT');
  const { format: _dropped, ...without } = cert;
  for (const input of [without, {}, null, [], 'popper-certificate/v1', 5]) check(input, 'FORMAT');
});

test('options are checked for every format', () => {
  for (const format of [CERTIFICATE_FORMAT, 'popper-certificate/v2', 'other']) {
    assert.throws(() => verifyAnyVersion({ format }, { trustedBlockhash: '0x' }), { code: 'OPTIONS' });
  }
});
