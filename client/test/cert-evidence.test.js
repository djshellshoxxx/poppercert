// cert-evidence.test.js - the shared way from file contents to a report: the same bytes as popper-verify for text and for
// bytes, what the person typed never comes from a file, and hostile input. Offline: fake chain. Licence: MIT.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as evidence from '../js/cert-evidence.js';
import { ReportError } from '../js/cert-report.js';
import { CLAIM_STATEMENT, buildCertificate, canonicalJson, certificateId, certificateSlots, encodeHeader } from '../js/certificate.js';
import { buildAnchor } from '../js/block-anchor.js';
import { buildManifest, manifestId } from '../js/cert-manifest.js';
import { bigintToBytes, bytesToHex, hexToBytes, utf8ToBytes } from '../js/bytes.js';
import { toChecksumAddress } from '../js/address.js';
import { keccak256Hex } from '../js/keccak.js';
import { main } from '../../tools/popper-verify.mjs';
import { REGISTRY, VAULT, makeBond, makeChain } from './helpers/fake-chain.js';

const { INPUT_LIMITS, reportFromFiles, unreadable } = evidence;
const HASH = '0x' + 'ab'.repeat(32);
const word = (v) => bytesToHex(bigintToBytes(v, 32));

const chain = makeChain({ bonds: { 1: makeBond(), 2: makeBond() }, codes: { [REGISTRY]: keccak256Hex(hexToBytes('0x6001')) } });
const certOf = (bondId) => buildCertificate({
  chainId: 31337n, registry: REGISTRY, bondId, block: chain.block, registryProof: chain.getProof(REGISTRY, certificateSlots(bondId, 32).map(word)),
  verifier: makeBond().verifier, verifierProof: chain.getProof(makeBond().verifier), vault: VAULT, vaultProof: chain.getProof(VAULT),
});
const cert = certOf(1n);
const headers = [bytesToHex(encodeHeader(chain.block))];
for (let i = 1; i <= 3; i++) {
  headers.unshift(bytesToHex(encodeHeader({ ...chain.block, parentHash: keccak256Hex(hexToBytes(headers[0])), number: '0x' + (100 + i).toString(16) })));
}
const anchor = buildAnchor({ chainId: 31337n, headers });
const manifest = buildManifest([cert]);
const current = { status: 'SAME_STATE', changed: [], blockNumber: '103', blockHash: anchor.from.hash };
const now = {
  ok: true, currentState: { ...current, ageSeconds: 3 }, current, reason: 'x',
  certificate: { bondId: '1', blockNumber: '100', blockHash: chain.block.hash, certificateId: certificateId(cert) },
  endpoints: 2, warnings: [], trust: 'x', statement: 'x',
};
const TEXT = {
  certificate: canonicalJson(cert), 'registry-code': '0x6001\n', anchor: canonicalJson(anchor), current: JSON.stringify(now), manifest: canonicalJson(manifest),
  tiers: JSON.stringify({ version: 1, registries: [], verifiers: [], vaults: [] }),
};
const BY_HASH = { expectedRegistry: REGISTRY, trustedBlockHash: chain.block.hash };
const BY_ANCHOR = { expectedRegistry: REGISTRY, anchorTrustedHash: anchor.from.hash };
const ID = { manifestId: manifestId(manifest) };
const take = (...names) => Object.fromEntries(['certificate', ...names].map((n) => [n, TEXT[n]]));

/** What popper-verify prints for the same contents and the same typed values. */
async function printed(files, typed) {
  const flags = { expectedRegistry: '--registry', trustedBlockHash: '--block-hash', anchorTrustedHash: '--trusted-hash', manifestId: '--manifest-id', expectedChainId: '--chain' };
  const argv = ['report', 'certificate', '--json', ...Object.entries(typed).flatMap(([k, v]) => [flags[k], String(v)])];
  for (const name of Object.keys(files)) if (name !== 'certificate') argv.push('--' + name, name);
  let out = '';
  await main(argv, {
    writeOut: (l) => (out += l), writeErr: () => {},
    readInput: async (name) => {
      if (files[name] === null) throw Object.assign(new Error('no'), { code: 'ENOENT' });
      return files[name];
    },
  });
  return out;
}

test('the same bytes as popper-verify, from text and from bytes, for good and for bad input', async () => {
  const cases = [
    [take(), BY_HASH, 'PROVEN'],
    [take(), { ...BY_HASH, expectedChainId: 1n }, 'INVALID'],
    [take('tiers', 'current', 'manifest'), { ...BY_HASH, ...ID, expectedChainId: 31337n }, 'PROVEN'],
    [take('anchor', 'current', 'manifest'), { ...BY_ANCHOR, ...ID }, 'PROVEN'],
    [take('registry-code'), BY_HASH, 'INVALID'],
    [take('manifest'), { ...BY_HASH, manifestId: HASH }, 'INVALID'],
    [take('current', 'manifest', 'registry-code'), { ...BY_HASH, trustedBlockHash: HASH, ...ID }, 'INVALID'],
    [{ ...take('current'), certificate: null, current: null }, BY_HASH, 'INVALID'],
  ];
  for (const name of ['certificate', 'tiers', 'registry-code', 'current', 'manifest']) {
    for (const bad of [null, '', '{', 'null', '\ufeff' + TEXT[name], '['.repeat(20_000)]) {
      cases.push([{ ...take(name), [name]: bad }, name === 'manifest' ? { ...BY_HASH, ...ID } : BY_HASH, 'INVALID']);
    }
  }
  cases.push([{ ...take('anchor'), anchor: '\ufeff' + TEXT.anchor }, BY_ANCHOR, 'INVALID'], [{ ...take('anchor'), anchor: null }, BY_ANCHOR, 'INVALID']);
  for (const [i, [files, typed, status]] of cases.entries()) {
    const want = await printed(files, typed);
    assert.equal(JSON.parse(want).status, status, `case ${i}: ${want}`);
    for (const convert of [(t) => t, utf8ToBytes]) {
      const given = Object.fromEntries(Object.entries(files).map(([k, t]) => [k, t === null ? unreadable('ENOENT') : convert(t)]));
      assert.equal(JSON.stringify(reportFromFiles(given, typed)), want, `case ${i}`);
    }
  }
});

test('nothing typed: the files alone never prove anything, whatever they say about themselves', () => {
  const r = reportFromFiles(take('current', 'registry-code'));
  assert.deepEqual([r.ok, r.status, r.historicalState.basis], [false, 'UNANCHORED', 'claimed']);
  assert.deepEqual(r.evidenceProblems.map((p) => p.status), ['NOT_EVALUATED', 'NOT_EVALUATED']);
  assert.equal(reportFromFiles(take(), { trustedBlockHash: chain.block.hash }).status, 'UNKNOWN_REGISTRY');
  // an anchor or a manifest carries a hash or an id of its own; it is not used in place of the typed one
  assert.throws(() => reportFromFiles(take('anchor'), { expectedRegistry: REGISTRY }), ReportError);
  assert.throws(() => reportFromFiles(take('manifest'), BY_HASH), ReportError);
  for (const ok of [reportFromFiles(take(), BY_HASH), reportFromFiles(take('anchor'), BY_ANCHOR)]) {
    assert.deepEqual([ok.ok, ok.claim], [true, { status: 'NOT_PROVEN', statement: CLAIM_STATEMENT }]);
  }
});

test('a wrong call throws instead of making a weaker report', () => {
  const bad = [
    [{}, BY_HASH], [{ ...take(), extra: 'x' }, BY_HASH], [{ ...take(), current: null }, BY_HASH], [{ certificate: cert }, BY_HASH], [{ ...take(), manifest: 5 }, { ...BY_HASH, ...ID }],
    [take(), { ...BY_HASH, registry: REGISTRY }], [take(), { ...BY_HASH, trustedBlockHash: '0x12' }], [take(), { ...BY_HASH, trustedBlockHash: null }],
    [take(), { ...BY_HASH, expectedRegistry: 'x' }], [take(), { ...BY_HASH, expectedChainId: 31337 }], [take(), { ...BY_HASH, expectedChainId: 0n }],
    [take(), { ...BY_HASH, ...ID }], [take(), BY_ANCHOR], [take('anchor'), { ...BY_HASH, ...BY_ANCHOR }],
  ];
  for (const [i, [files, typed]] of bad.entries()) assert.throws(() => reportFromFiles(files, typed), ReportError, `case ${i}`);
});

test('a mixed-case registry address with a wrong checksum is refused here too, as popper-verify refuses it', () => {
  const good = toChecksumAddress('0x5aaeb6053f3e94c9b9a09f33669435e7ef1beaed');
  const typo = good.replace('aA', 'AA');
  assert.notEqual(typo, good);
  const read = (expectedRegistry) => reportFromFiles(take(), { ...BY_HASH, expectedRegistry });
  assert.throws(() => read(typo), ReportError);
  for (const ok of [good, good.toLowerCase()]) assert.equal(read(ok).failure.code, 'REGISTRY'); // well formed, another registry
});

test('the age in a current-state file is a whole number or null, as popper-verify-current writes it, never a text', () => {
  const read = (ageSeconds) => reportFromFiles({ ...take(), current: JSON.stringify({ ...now, currentState: { ...now.currentState, ageSeconds } }) }, BY_HASH);
  assert.deepEqual([read(3).currentState.ageSeconds, read(null).currentState.ageSeconds], ['3', null]);
  for (const age of ['3', '0', true, [3], 1e300]) assert.equal(read(age).failure?.code, 'EVIDENCE_FORMAT', JSON.stringify(age));
});

test('every input has a size limit, also for contents that were read anyway; no contents are quoted', () => {
  assert.deepEqual(Object.keys(INPUT_LIMITS), ['certificate', 'tiers', 'registry-code', 'anchor', 'current', 'manifest']);
  for (const name of ['registry-code', 'current', 'manifest', 'certificate']) {
    const typed = name === 'manifest' ? { ...BY_HASH, ...ID } : BY_HASH;
    const read = (contents) => reportFromFiles({ ...take(name), [name]: contents }, typed);
    const big = read(new Uint8Array(INPUT_LIMITS[name] + 1));
    assert.match(big.failure.message, name === 'certificate' ? /^input is too large$/ : /the file is too large$/);
    assert.deepEqual(read(unreadable('SIZE')), big);
    assert.deepEqual(read('x'.repeat(INPUT_LIMITS[name] + 1)), big);
    assert.ok(!JSON.stringify(read('secretvalue')).includes('secretvalue'));
  }
  assert.ok(!reportFromFiles({ certificate: unreadable('E\n' + 'x'.repeat(99)) }).failure.message.includes('\n'));
});

test('it stays usable in a browser: relative imports only, no clock', () => {
  const src = readFileSync(new URL('../js/cert-evidence.js', import.meta.url), 'utf8');
  for (const [, from] of src.matchAll(/^import .* from '([^']+)'/gm)) assert.match(from, /^\.\/[a-z0-9-]+\.js$/);
  assert.ok(!/\bprocess\b|\bBuffer\.|Date\b|Math\.random/.test(src.replace(/^\s*\/\/.*$/gm, '')));
});
