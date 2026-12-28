// schema-verification-report.test.js - docs/schemas/verification-report.schema.json against reports that popper-verify really
// prints: every status, every failure class, with and without each optional evidence input. Offline: fake chain, fake files. The
// one case that needs the frozen registry bytecode skips without a forge build. Licence: MIT.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';

import { validate } from '../js/json-schema.js';
import { FAILURE_CLASS, REPORT_FORMAT, EVIDENCE_INPUTS, buildReport, errorVerdict, verifyForReport } from '../js/cert-report.js';
import { STATUS, buildCertificate, canonicalJson, certificateId, certificateSlots, decodeHeader, encodeHeader, parseCertificate } from '../js/certificate.js';
import { COMPARE_STATUS } from '../js/cert-compare.js';
import { buildAnchor } from '../js/block-anchor.js';
import { buildManifest, manifestId } from '../js/cert-manifest.js';
import { IMMUTABLES } from '../js/registry-code.js';
import { keccak256Hex } from '../js/keccak.js';
import { verifyAccountProof } from '../js/mpt.js';
import { bigintToBytes, bytesToHex, hexToBytes } from '../js/bytes.js';
import { main } from '../../tools/popper-verify.mjs';
import { CLAIM_KINDS, EMPTY_TIERS } from '../js/tiers.js';
import { encode } from '../js/abi.js';
import { REGISTRY, codeOf, VERIFIER, makeBond, makeChain } from './helpers/fake-chain.js';

const SCHEMA = JSON.parse(readFileSync(new URL('../../docs/schemas/verification-report.schema.json', import.meta.url), 'utf8'));
const errorsOf = (r) => validate(SCHEMA, r).errors;
const valid = (r, label) => assert.deepEqual(errorsOf(r), [], label);
const invalid = (r, label) => assert.equal(validate(SCHEMA, r).ok, false, label);

const HASH = '0x' + 'ab'.repeat(32);
const word = (v) => bytesToHex(bigintToBytes(v, 32));

/** A certificate at block 100 with five newer blocks on top, and one file for every optional evidence input. */
function scene({ bond = makeBond(), code = '0x6001' } = {}) {
  const chain = makeChain({ bonds: { 1: bond }, codes: { [REGISTRY]: keccak256Hex(hexToBytes(code)) } });
  const cert = buildCertificate({
    chainId: 31337n, registry: REGISTRY, bondId: 1n, block: chain.block,
    registryProof: chain.getProof(REGISTRY, certificateSlots(1n, (bond.claimParams.length - 2) / 2).map(word)),
    verifier: bond.verifier, verifierProof: chain.getProof(bond.verifier),
    vault: bond.vault, vaultProof: chain.getProof(bond.vault),
  });
  const headers = [bytesToHex(encodeHeader(chain.block))];
  for (let i = 1; i <= 5; i++) {
    const parentHash = keccak256Hex(hexToBytes(headers[0]));
    headers.unshift(bytesToHex(encodeHeader({ ...chain.block, parentHash, number: '0x' + (100 + i).toString(16) })));
  }
  const anchor = buildAnchor({ chainId: 31337n, headers });
  const manifest = buildManifest([cert]);
  const nowFile = (status, changed = []) => {
    const unknown = status === 'UNKNOWN';
    const current = { status, changed, blockNumber: unknown ? null : '105', blockHash: unknown ? null : anchor.from.hash };
    return JSON.stringify({
      ok: status === 'SAME_STATE', currentState: { status, blockNumber: current.blockNumber, blockHash: current.blockHash, ageSeconds: null, changed },
      current, reason: 'x', certificate: { bondId: '1', blockNumber: '100', blockHash: chain.block.hash, certificateId: certificateId(cert) },
      endpoints: 1, warnings: [], trust: 'x', statement: 'x',
    });
  };
  return {
    cert, hash: chain.block.hash, trusted: anchor.from.hash, id: manifestId(manifest), nowFile,
    files: { c: canonicalJson(cert), code: code + '\n', a: canonicalJson(anchor), now: nowFile('SAME_STATE'), m: canonicalJson(manifest) },
  };
}

const SCENE = scene();
const byHash = (s = SCENE) => ['--registry', REGISTRY, '--block-hash', s.hash];

/** The report popper-verify prints for these arguments; it must be valid against the schema. */
async function report(args, files = SCENE.files, label = args.join(' ')) {
  let out = '';
  await main(['report', 'c', ...args, '--json'], {
    writeOut: (l) => (out += l),
    writeErr: () => {},
    readInput: async (path) => {
      if (!Object.hasOwn(files, path)) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      return files[path];
    },
  });
  const r = JSON.parse(out);
  valid(r, label);
  return r;
}

const edit = (fn) => {
  const cert = structuredClone(SCENE.cert);
  fn(cert);
  return { ...SCENE.files, c: canonicalJson(cert) };
};

test('the schema is in the supported subset, names this format and says passing is not verification', () => {
  validate(SCHEMA, {}); // throws on anything unsupported, anywhere in the document
  assert.equal(SCHEMA.$id, 'urn:popper:schema:verification-report');
  assert.equal(SCHEMA.title, REPORT_FORMAT);
  assert.equal(SCHEMA.properties.format.const, REPORT_FORMAT);
  assert.match(SCHEMA.description, /Passing this schema means the file is well formed, it is NOT verification/);
  assert.ok(!JSON.stringify(SCHEMA).includes('\u2014'));
});

test('the enumerations are the ones in the code', () => {
  const sorted = (l) => [...l].sort();
  const d = SCHEMA.$defs;
  assert.deepEqual(sorted(d.failure.properties.class.enum), sorted(Object.values(FAILURE_CLASS)));
  assert.deepEqual(sorted(SCHEMA.properties.status.enum), sorted(Object.values(STATUS)));
  assert.deepEqual(sorted(SCHEMA.properties.authenticity.properties.status.enum), sorted(Object.values(STATUS)));
  assert.deepEqual(sorted(d.currentState.oneOf[1].properties.status.enum), sorted([...Object.values(COMPARE_STATUS), 'UNKNOWN']));
  assert.deepEqual(d.evidenceInput.enum, [...EVIDENCE_INPUTS]);
  assert.equal(SCHEMA.properties.evidenceProblems.maxItems, EVIDENCE_INPUTS.length);
});

test('proven, with and without each optional evidence input', async () => {
  const plain = await report(byHash());
  assert.deepEqual([plain.status, plain.anchor.kind, plain.registryCode.status, plain.currentState.status, plain.manifest.status], ['PROVEN', 'READER_SUPPLIED', 'NOT_CHECKED', 'NOT_CHECKED', 'NOT_CHECKED']);
  assert.equal((await report([...byHash(), '--chain', '31337'])).chainBinding.status, 'MATCHED');
  const anchored = await report(['--registry', REGISTRY, '--anchor', 'a', '--trusted-hash', SCENE.trusted]);
  assert.equal(anchored.anchor.kind, 'PARENT_CHAIN');
  for (const status of [...Object.values(COMPARE_STATUS), 'UNKNOWN']) {
    const changed = { CHANGED: ['shares'], CLOSED: ['state', 'closedAt'] }[status] ?? [];
    const r = await report([...byHash(), '--current', 'now'], { ...SCENE.files, now: SCENE.nowFile(status, changed) }, status);
    assert.equal(r.currentState.status, status);
  }
  assert.equal((await report([...byHash(), '--manifest', 'm', '--manifest-id', SCENE.id])).manifest.status, 'LISTED');
  assert.equal((await report([...byHash(), '--manifest', 'm', '--manifest-id', HASH])).manifest.status, 'NOT_AUTHENTIC');
  const other = scene({ bond: makeBond({ principalAssets: 7n }) });
  const notListed = await report([...byHash(), '--manifest', 'm', '--manifest-id', other.id], { ...SCENE.files, m: other.files.m });
  assert.equal(notListed.manifest.status, 'NOT_LISTED');
  // a registry code that is not the frozen build (needs no artifact)
  assert.equal((await report([...byHash(), '--registry-code', 'code'])).registryCode.status, 'MISMATCH');
  // closed bond: the other shape of valueAtStake
  const closed = scene({ bond: makeBond({ state: 3n, closedAt: 900n, shares: 0n }) });
  assert.equal((await report(byHash(closed), closed.files)).historicalState.valueAtStake.status, 'NOTHING_AT_STAKE');
});

/** Report of a proven bond whose verifier a tiers entry gives this claim kind. */
function claimReport(claimKind, claimParams) {
  const s = scene({ bond: makeBond({ claimParams }) });
  const tiers = { ...EMPTY_TIERS, verifiers: [{ codehash: codeOf(VERIFIER), claimKind, name: 'x' }] };
  const r = buildReport(verifyForReport(s.cert, { trustedBlockHash: s.hash, expectedRegistry: REGISTRY }), { tiers });
  return JSON.parse(JSON.stringify(r));
}

test('the decoded claim of every claim kind, readable or not', () => {
  const types = (...l) => l.map((type) => ({ type }));
  const address = '0x' + 'e5'.repeat(20);
  const samples = {
    canary: [[types('bytes32'), [HASH]]],
    keyCompromise: [[types('address', 'bytes32'), [address, HASH]]],
    signedRelease: [[types('address', 'bytes32'), [address, HASH]]],
    onChainInvariant: [[types('address', 'bytes32', 'bytes', 'uint8', 'uint256'), [address, HASH, '0x01e1d114', 3n, 5n]]],
    registrySolvency: [[types('address', 'address'), [address, address]], [types('address', 'address'), [address, '0x' + '00'.repeat(20)]]],
  };
  assert.deepEqual(Object.keys(samples).sort(), [...CLAIM_KINDS].sort());
  for (const [kind, list] of Object.entries(samples)) {
    for (const [t, values] of list) {
      const r = claimReport(kind, bytesToHex(encode(t, values)));
      assert.equal(r.historicalState.decodedClaim.ok, true, kind);
      valid(r, kind);
      r.historicalState.decodedClaim.surprise = '1';
      invalid(r, `${kind} with an unknown member`);
    }
    const broken = claimReport(kind, '0x11');
    assert.equal(broken.historicalState.decodedClaim.ok, false, kind);
    valid(broken, `${kind}, not decodable`);
  }
});

test('the report on the committed real certificate', async () => {
  const f = JSON.parse(readFileSync(new URL('./fixtures/certificate-anvil.json', import.meta.url), 'utf8'));
  const r = await report(['--registry', f.registry, '--block-hash', f.blockHash], { c: canonicalJson(f.certificate) });
  assert.deepEqual([r.status, r.historicalState.decodedClaim.kind], ['PROVEN', 'onChainInvariant']);
});

const ARTIFACT = new URL('../../out/PopperRegistry.sol/PopperRegistry.json', import.meta.url);
const needsBuild = { skip: !existsSync(ARTIFACT) && !process.env.CI_REQUIRE_BUILD && 'run forge build first' };

test('the frozen registry build: a MATCH with immutables, and all evidence at once', needsBuild, async () => {
  const bytes = hexToBytes(JSON.parse(readFileSync(ARTIFACT, 'utf8')).deployedBytecode.object);
  for (const { offsets, length } of IMMUTABLES) for (const o of offsets) bytes.set(bigintToBytes(5n, length), o);
  const s = scene({ code: bytesToHex(bytes) });
  const r = await report(['--registry', REGISTRY, '--anchor', 'a', '--trusted-hash', s.trusted, '--registry-code', 'code', '--current', 'now', '--manifest', 'm', '--manifest-id', s.id], s.files);
  assert.deepEqual([r.status, r.registryCode.status, r.currentState.status, r.manifest.status], ['PROVEN', 'MATCH', 'SAME_STATE', 'LISTED']);
  assert.notEqual(r.registryCode.immutables, null);
});

test('every status that is not PROVEN', async () => {
  const cert = parseCertificate(SCENE.files.c);
  for (const [options, status] of [[{}, 'UNANCHORED'], [{ trustedBlockHash: SCENE.hash }, 'UNKNOWN_REGISTRY']]) {
    const r = buildReport(verifyForReport(cert, options));
    assert.equal(r.status, status);
    valid(JSON.parse(JSON.stringify(r)), status);
  }
  let out = '';
  await main(['inspect', 'c'], { writeOut: (l) => (out += l), writeErr: () => {}, readInput: async () => SCENE.files.c });
  assert.match(out, /^SELF-CONSISTENT/); // inspect has no JSON form
});

/** Proofs of a bond whose stored state no registry can hold. buildCertificate refuses to write it, so it is put together here. */
function impossibleCertificate() {
  const bond = makeBond({ state: 9n });
  const chain = makeChain({ bonds: { 1: bond } });
  const cert = structuredClone(SCENE.cert);
  const header = encodeHeader(chain.block);
  const keys = certificateSlots(1n, (bond.claimParams.length - 2) / 2).map(word);
  const registry = chain.getProof(REGISTRY, keys);
  const { stateRoot } = decodeHeader(header);
  const account = (address) => {
    const { accountProof } = chain.getProof(address);
    const proven = verifyAccountProof(stateRoot, address, accountProof.map((n) => hexToBytes(n)));
    return { accountProof, address: address.toLowerCase(), proven };
  };
  const entry = ({ accountProof, address, proven }) => ({ accountProof, address, codeHash: proven.codeHash });
  cert.block.hash = keccak256Hex(header);
  cert.block.headerRlp = bytesToHex(header);
  const own = account(REGISTRY);
  cert.registryProof = {
    accountProof: own.accountProof, codeHash: own.proven.codeHash, storageHash: own.proven.storageHash,
    storageProof: registry.storageProof.map((s) => ({ key: word(BigInt(s.key)), value: word(BigInt(s.value)), proof: s.proof })),
  };
  cert.verifierProof = entry(account(bond.verifier));
  cert.vaultProof = entry(account(bond.vault));
  return { text: canonicalJson(cert), hash: cert.block.hash };
}

test('every failure class, and evidence problems of both kinds', async () => {
  const seen = new Set();
  const failing = async (args, files, cls) => {
    const r = await report(args, files, cls);
    assert.deepEqual([r.ok, r.status, r.failure?.class], [false, 'INVALID', cls], cls);
    seen.add(cls);
    return r;
  };
  await failing(byHash(), { ...SCENE.files, c: 'not json' }, 'MALFORMED');
  await failing(byHash(), edit((c) => (c.format = 'popper-certificate/v2')), 'UNSUPPORTED_VERSION');
  await failing(byHash(), edit((c) => (c.registryProof.storageProof[2].value = '0x' + '01'.repeat(32))), 'PROOF_INVALID');
  await failing(['--registry', REGISTRY, '--block-hash', HASH], SCENE.files, 'ANCHOR_MISMATCH');
  await failing([...byHash(), '--chain', '1'], SCENE.files, 'IDENTITY_MISMATCH');
  const impossible = impossibleCertificate();
  await failing(['--registry', REGISTRY, '--block-hash', impossible.hash], { c: impossible.text }, 'STATE_IMPOSSIBLE');
  const unusable = await failing([...byHash(), '--current', 'now'], { ...SCENE.files, now: '{}' }, 'EVIDENCE_INVALID');
  assert.equal(unusable.evidenceProblems[0].status, 'UNUSABLE');
  await failing([...byHash(), '--current', 'now'], { ...SCENE.files, now: SCENE.nowFile('IMPOSSIBLE') }, 'EVIDENCE_CONTRADICTS');
  await failing(byHash(), {}, 'TOOL_ERROR');
  assert.deepEqual([...seen].sort(), Object.values(FAILURE_CLASS).sort());

  const skipped = await failing(['--registry', REGISTRY, '--block-hash', HASH, '--registry-code', 'code', '--current', 'now', '--manifest', 'm', '--manifest-id', HASH], SCENE.files, 'ANCHOR_MISMATCH');
  assert.deepEqual(skipped.evidenceProblems.map((p) => p.status), ['NOT_EVALUATED', 'NOT_EVALUATED', 'NOT_EVALUATED']);
  // a verdict that never reached the verifier
  valid(JSON.parse(JSON.stringify(buildReport(errorVerdict('FILE', 'x')))), 'errorVerdict');
});

test('negatives: what the schema refuses', async () => {
  const good = await report(byHash());
  const broken = (label, fn) => {
    const r = structuredClone(good);
    fn(r);
    invalid(r, label);
  };
  broken('missing member', (r) => delete r.claim);
  broken('extra member', (r) => (r.surprise = '1'));
  broken('extra nested member', (r) => (r.historicalState.vault.surprise = '1'));
  broken('claim proven', (r) => (r.claim.status = 'PROVEN'));
  broken('ok without PROVEN', (r) => (r.status = 'UNANCHORED'));
  broken('ok with a failure', (r) => (r.failure = { class: 'MALFORMED', code: 'INPUT', message: 'x' }));
  broken('INVALID without a failure', (r) => Object.assign(r, { ok: false, status: 'INVALID' }));
  broken('unknown failure class', (r) => Object.assign(r, { ok: false, status: 'INVALID', failure: { class: 'FINE', code: 'x', message: 'x' } }));
  broken('a number where a decimal string belongs', (r) => (r.historicalState.blockNumber = 100));
  broken('checksummed address', (r) => (r.historicalState.claimant = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8'));
  broken('unknown current status', (r) => (r.currentState = { status: 'FRESH', changed: [], blockNumber: null, blockHash: null }));
  broken('NOT_CHECKED with data', (r) => (r.currentState = { status: 'NOT_CHECKED', changed: [] }));
  broken('closed bond with value', (r) => (r.historicalState.valueAtStake = { status: 'NOTHING_AT_STAKE', assets: '5', asset: r.historicalState.claimant, principalAtClose: '5', note: 'x' }));
  broken('derived anchor without its details', (r) => (r.anchor = { kind: 'PARENT_CHAIN' }));
  broken('LISTED with a code', (r) => (r.manifest = { status: 'LISTED', manifestId: HASH, code: 'MISSING_FILE' }));
  invalid({ ok: false, error: 'usage' }, 'the usage error object is not a report');
});
