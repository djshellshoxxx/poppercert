// schema-py-verifier.test.js - docs/schemas/certificate-check-py.schema.json against what tools/py/popper_cert_verify.py
// --json really prints, for every status and for the error line. Skips without python3 (3.8 or newer) on PATH, unless
// CI_REQUIRE_PYTHON=1, like tools/popper-verify-py.test.mjs. Needs no build output. Licence: MIT.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { validate } from '../js/json-schema.js';
import { canonicalJson } from '../js/certificate.js';
import { BOND_LAYOUT } from '../js/storage-layout.js';

const schema = JSON.parse(readFileSync(new URL('../../docs/schemas/certificate-check-py.schema.json', import.meta.url), 'utf8'));
const fixture = JSON.parse(readFileSync(new URL('./fixtures/certificate-anvil.json', import.meta.url), 'utf8'));
const SCRIPT = fileURLToPath(new URL('../../tools/py/popper_cert_verify.py', import.meta.url));
const errors = (doc) => validate(schema, doc).errors;
const fits = (doc) => validate(schema, doc).ok;

const probe = spawnSync('python3', ['-I', '-c', 'import sys; sys.exit(0 if sys.version_info >= (3, 8) else 3)'], { timeout: 20_000 });
const ready = !probe.error && probe.status === 0;
const opts = { skip: !ready && process.env.CI_REQUIRE_PYTHON !== '1' && 'python3 (3.8 or newer) is not on PATH' };

/** The certificate goes in on standard input, so nothing is written. */
function check(args, certificate = fixture.certificate) {
  const r = spawnSync('python3', ['-I', '-B', SCRIPT, ...args], { input: canonicalJson(certificate), encoding: 'utf8', timeout: 120_000 });
  assert.equal(r.error, undefined);
  return { status: r.status, doc: JSON.parse(r.stdout) };
}
const HASH = ['--block-hash', fixture.blockHash];
const REGISTRY = ['--registry', fixture.registry];
const PROVEN = ['verify', '-', ...HASH, ...REGISTRY, '--json'];

test('the bond members of the schema are the ones of the storage layout', () => {
  const members = BOND_LAYOUT.members.map((m) => m.name);
  assert.deepEqual(schema.$defs.facts.properties.bond.required.toSorted(), members.toSorted());
});

test('every status fits', opts, () => {
  const { vaultProof: _vault, ...noVault } = fixture.certificate;
  for (const [args, status, exit, certificate] of [
    [PROVEN, 'PROVEN', 0],
    [PROVEN, 'PROVEN', 0, noVault],
    [[...PROVEN, '--chain', fixture.certificate.chainId, '--registry-codehash', fixture.certificate.registryProof.codeHash], 'PROVEN', 0],
    [['verify', '-', ...HASH, '--json'], 'UNKNOWN_REGISTRY', 1],
    [['verify', '-', ...REGISTRY, '--json'], 'UNANCHORED', 1],
    [['verify', '-', '--block-hash', '0x' + '00'.repeat(32), ...REGISTRY, '--json'], 'INVALID', 1],
    [[...PROVEN, '--chain', '1'], 'INVALID', 1],
    [PROVEN, 'INVALID', 1, { ...fixture.certificate, format: 'popper-certificate/v2' }],
  ]) {
    const r = check(args, certificate);
    assert.deepEqual([r.doc.status, r.status, errors(r.doc)], [status, exit, []], args.join(' '));
  }
});

test('the error line fits', opts, () => {
  for (const [args, exit] of [
    [['verify', '/nonexistent/certificate', '--json'], 1],
    [['verify', '-', '--private-key', '0x1', '--json'], 2],
    [['verify', '-', '--block-hash', '0x12', '--json'], 2],
  ]) {
    const r = check(args);
    assert.deepEqual([r.status, r.doc.ok, errors(r.doc)], [exit, false, []], args.join(' '));
  }
});

test('damaged answers are refused', opts, () => {
  const { doc } = check(PROVEN);
  const invalid = check(['verify', '-', '--block-hash', '0x' + '00'.repeat(32), '--json']).doc;
  const open = check(['verify', '-', '--json']).doc;
  const unknown = check(['verify', '-', ...HASH, '--json']).doc;
  const given = (d, over) => ({ ...d, inputs: { ...d.inputs, ...over } });
  for (const bad of [
    { ...doc, format: 'popper-certificate-verdict/v1' }, { ...doc, verified: false }, { ...doc, status: 'UNANCHORED' }, { ...doc, extra: 1 },
    { ...doc, proven: null }, { ...doc, claimed: doc.proven }, { ...doc, inputs: { ...doc.inputs, chainId: 'supplied' } },
    { ...doc, proven: { ...doc.proven, bondId: 10 } }, { ...doc, protocolState: { ...doc.protocolState, basis: 'proven' } },
    { ...open, verified: true }, { ...open, proven: open.claimed }, { ...invalid, claimed: doc.proven }, { ...invalid, failure: null },
    { ...invalid, certificateId: doc.certificateId }, { ok: false }, { ok: true, error: 'x' },
    // the status follows from which of the two inputs were given
    given(doc, { blockHash: 'not given' }), given(doc, { registryAddress: 'not given' }), given(open, { blockHash: 'matched' }),
    given(unknown, { blockHash: 'not given' }), given(unknown, { registryAddress: 'matched' }),
  ]) assert.equal(fits(bad), false, JSON.stringify(bad).slice(0, 100));
});
