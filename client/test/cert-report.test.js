// cert-report.test.js - failure taxonomy (checked against the sources that raise the codes), the report sections, the strict
// optional inputs, and a loud failure if a borrowed export disappears.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as certificate from '../js/certificate.js';
import * as tiersModule from '../js/tiers.js';
import * as claims from '../js/claims.js';
import { CURRENT_NOTES, CURRENT_STALE_SECONDS, EVIDENCE_INPUTS, FAILURE_CLASS, REPORT_FORMAT, ReportError, buildReport, classifyFailure, errorVerdict, verifyForReport } from '../js/cert-report.js';
import { bigintToBytes, bytesToHex } from '../js/bytes.js';
import { BOND_LAYOUT } from '../js/storage-layout.js';
import { BOND_RULES, COMPARE_STATUS, compareProven } from '../js/cert-compare.js';
import { REGISTRY, VAULT, VERIFIER, makeBond, makeChain } from './helpers/fake-chain.js';

const { STATUS, CLAIM_STATEMENT, buildCertificate, certificateSlots, parseCertificate } = certificate;
const key = (s) => bytesToHex(bigintToBytes(s, 32));
const clone = (c) => JSON.parse(JSON.stringify(c));

function make({ bond = makeBond(), vault = true, ...chainOpts } = {}) {
  const chain = makeChain({ bonds: { 1: bond }, ...chainOpts });
  const cert = buildCertificate({
    chainId: 31337n, registry: REGISTRY, bondId: 1n, block: chain.block,
    registryProof: chain.getProof(REGISTRY, certificateSlots(1n, (bond.claimParams.length - 2) / 2).map(key)),
    verifier: bond.verifier, verifierProof: chain.getProof(bond.verifier),
    ...(vault ? { vault: bond.vault, vaultProof: chain.getProof(bond.vault) } : {}),
  });
  return { cert, trust: { trustedBlockHash: chain.block.hash, expectedRegistry: REGISTRY } };
}
const reportOf = ({ cert, trust }, opts, extra = {}) => buildReport(verifyForReport(cert, { ...trust, ...extra }), opts);
const HASH = '0x' + 'ab'.repeat(32);
const tiersWith = (verifiers) => tiersModule.parseTiers({ version: 1, registries: [], verifiers, vaults: [] });

test('the borrowed exports still exist', () => {
  for (const name of ['CERTIFICATE_FORMAT', 'VERDICT_FORMAT', 'STATUS', 'CLAIM_STATEMENT', 'CertificateError', 'verifyCertificate', 'parseCertificate', 'canonicalJson', 'certificateId', 'certificateSlots', 'buildCertificate', 'decodeHeader', 'MAX_CERTIFICATE_CHARS']) {
    assert.notEqual(certificate[name], undefined, `certificate.js no longer exports ${name}`);
  }
  for (const name of ['phase1Verifier', 'classifyVerifier', 'claimKindForCodehash', 'EMPTY_TIERS', 'parseTiers']) assert.notEqual(tiersModule[name], undefined, `tiers.js no longer exports ${name}`);
  assert.equal(typeof claims.decodeClaim, 'function');
});

test('every failure code that certificate.js, rlp.js and mpt.js can raise has a class', () => {
  const src = (f) => readFileSync(new URL(`../js/${f}`, import.meta.url), 'utf8');
  const codes = (text, re) => [...new Set([...text.matchAll(re)].map((m) => m[1]))];
  const own = codes(src('certificate.js'), /(?:\bfail|new CertificateError)\(\s*['"]([A-Z0-9_]+)['"]/g);
  const rlp = codes(src('rlp.js'), /new RlpError\(\s*['"]([A-Z0-9_]+)['"]/g);
  const mpt = codes(src('mpt.js'), /new MptError\(\s*['"]([A-Z0-9_]+)['"]/g);
  assert.ok(own.length >= 12 && rlp.length >= 6 && mpt.length >= 6, 'the scan found the codes');
  // a code passed as a variable would escape the scan: the only one allowed re-raises a code that is already covered
  const dynamic = [...src('certificate.js').matchAll(/\bfail\(\s*([^'"\s)][^,)]*)/g)].map((m) => m[1]);
  assert.deepEqual(dynamic.filter((d) => d !== 'code'), ['check.failure.code']);
  for (const f of ['rlp.js', 'mpt.js']) assert.ok(!/new (?:Rlp|Mpt)Error\(\s*[^'"\s]/.test(src(f)), f);
  for (const code of [...own, ...rlp.map((c) => 'RLP_' + c), ...mpt.map((c) => 'MPT_' + c), 'BYTES']) {
    if (code === 'OPTIONS') assert.equal(classifyFailure(code), FAILURE_CLASS.TOOL_ERROR);
    else assert.notEqual(classifyFailure(code), FAILURE_CLASS.TOOL_ERROR, `${code} is unmapped`);
  }
  for (const code of ['NOPE', '', undefined, '__proto__', 'constructor', 'INTERNALboom']) assert.equal(classifyFailure(code), FAILURE_CLASS.TOOL_ERROR);
  assert.equal(classifyFailure('BLOCK_HASH'), 'ANCHOR_MISMATCH');
  assert.equal(classifyFailure('HEADER_HASH'), 'PROOF_INVALID');
  assert.equal(classifyFailure('CHAIN'), 'IDENTITY_MISMATCH');
  assert.equal(classifyFailure('BOND'), 'STATE_IMPOSSIBLE');
  assert.equal(classifyFailure('UNSUPPORTED_VERSION'), 'UNSUPPORTED_VERSION');
  assert.equal(classifyFailure('SCHEMA'), 'MALFORMED');
});

test('BLOCK_HASH is split: a wrong trusted hash is ANCHOR_MISMATCH, a file that does not hash is PROOF_INVALID', () => {
  const a = make();
  let r = reportOf(a, {}, { trustedBlockHash: HASH });
  assert.deepEqual([r.ok, r.status, r.failure.class, r.failure.code], [false, 'INVALID', 'ANCHOR_MISMATCH', 'BLOCK_HASH']);
  const other = clone(a.cert);
  other.block.hash = HASH;
  r = reportOf({ cert: other, trust: a.trust }); // declared hash is not the header's, and not the trusted one
  assert.deepEqual([r.failure.class, r.failure.code], ['PROOF_INVALID', 'HEADER_HASH']);
  r = reportOf({ cert: other, trust: { ...a.trust, trustedBlockHash: HASH } }); // the forged hash even matches the trusted one
  assert.equal(r.failure.class, 'PROOF_INVALID');
  const tampered = clone(a.cert);
  tampered.registryProof.storageProof[3].value = key(12345n);
  r = reportOf({ cert: tampered, trust: { ...a.trust, trustedBlockHash: HASH } });
  assert.equal(r.failure.class, 'PROOF_INVALID', 'a broken file is broken whatever hash was given');
  assert.equal(r.authenticity.provenAgainstTrustedHash, false);
  r = reportOf({ cert: tampered, trust: a.trust });
  assert.equal(r.failure.class, 'PROOF_INVALID');
  assert.equal(r.historicalState.status, 'NOT_AVAILABLE');
  assert.equal(r.verifierIdentity.status, 'NOT_CHECKED');
  assert.equal(r.chainBinding.status, 'NOT_CHECKED');
});

test('a proven report keeps the questions apart and never claims anything about the claim', () => {
  const r = reportOf(make());
  assert.equal(r.format, REPORT_FORMAT);
  assert.deepEqual([r.ok, r.status, r.failure], [true, STATUS.PROVEN, null]);
  assert.deepEqual([r.authenticity.trustedBlockHash, r.authenticity.provenAgainstTrustedHash], ['supplied', true]);
  assert.equal(r.authenticity.block.number, '100');
  assert.equal(r.historicalState.basis, 'proven');
  assert.equal(r.historicalState.bondState, 'ACTIVE');
  assert.equal(r.historicalState.vault.address, VAULT);
  assert.deepEqual([r.historicalState.valueAtStake.status, r.historicalState.valueAtStake.assets], ['AT_STAKE', '1000000000000']);
  assert.deepEqual(r.currentState, { status: 'NOT_CHECKED' });
  assert.deepEqual(r.claim, { status: 'NOT_PROVEN', statement: CLAIM_STATEMENT });
  assert.deepEqual(r.registryCode, { status: 'NOT_CHECKED' });
  assert.deepEqual(r.anchor, { kind: 'READER_SUPPLIED' });
  assert.deepEqual([r.chainBinding.status, r.chainBinding.chainId], ['DECLARED', '31337']);
  assert.equal(r.verifierIdentity.status, 'UNKNOWN');
  assert.ok(r.warnings.some((w) => /may never return true/.test(w)));
  assert.equal(reportOf(make(), {}, { expectedChainId: 31337n }).chainBinding.status, 'MATCHED');
  assert.equal(reportOf(make(), {}, { expectedChainId: 1n }).failure.class, 'IDENTITY_MISMATCH');
  assert.equal(reportOf({ cert: make().cert, trust: { ...make().trust, expectedRegistry: VERIFIER } }).failure.class, 'IDENTITY_MISMATCH');
  JSON.stringify(r); // no bigint left
});

test('closed bonds: the vault is shown and nothing is at stake', () => {
  for (const state of [3n, 4n]) {
    const r = reportOf(make({ bond: makeBond({ state, closedAt: 1_900n, shares: 0n }) }));
    assert.equal(r.historicalState.vault.address, VAULT);
    assert.equal(r.historicalState.valueAtStake.status, 'NOTHING_AT_STAKE');
    assert.equal(r.historicalState.valueAtStake.assets, '0');
    assert.equal(r.historicalState.valueAtStake.principalAtClose, '1000000000000');
    assert.match(r.historicalState.valueAtStake.note, /nothing is at stake now/);
    assert.match(r.historicalState.valueAtStake.note, /not locked value/);
  }
  const noVault = reportOf(make({ vault: false }));
  assert.deepEqual(noVault.historicalState.vault, { address: VAULT, codeHash: null });
});

test('not anchored or no registry: never ok, and the facts are labelled claimed', () => {
  const a = make();
  let r = buildReport(verifyForReport(a.cert));
  assert.deepEqual([r.ok, r.status, r.historicalState.basis, r.anchor.kind], [false, STATUS.UNANCHORED, 'claimed', 'NONE']);
  r = buildReport(verifyForReport(a.cert, { trustedBlockHash: a.trust.trustedBlockHash }));
  assert.deepEqual([r.ok, r.status], [false, STATUS.UNKNOWN_REGISTRY]);
});

test('verifier identity: pinned by creation hash, listed by a tiers file, or unknown', () => {
  const pinnedHash = '0xe0c145df87d2d98ed57c57a0129acca7aae460a3efe306546d9c0434b55310c6';
  const claimParams = '0x' + '22'.repeat(32);
  let r = reportOf(make({ bond: makeBond({ verifierCodehash: pinnedHash, claimParams }), codes: { [VERIFIER]: pinnedHash } }));
  assert.deepEqual([r.verifierIdentity.status, r.verifierIdentity.name, r.verifierIdentity.liveCodeUnchanged], ['PINNED', 'CanaryPreimageFalsifier', true]);
  assert.equal(r.historicalState.decodedClaim.ok, true);
  assert.ok(!r.warnings.some((w) => /may never return true/.test(w)));
  // the live code changed after creation: the kind still comes from the creation hash, the live hash is reported separately
  r = reportOf(make({ bond: makeBond({ verifierCodehash: pinnedHash, claimParams }) }));
  assert.equal(r.verifierIdentity.status, 'PINNED');
  assert.equal(r.verifierIdentity.liveCodeUnchanged, false);
  assert.notEqual(r.verifierIdentity.liveCodeHash, r.verifierIdentity.creationCodeHash);
  assert.ok(r.warnings.some((w) => /code changed/.test(w)));
  const bond = makeBond();
  const tiers = tiersWith([{ name: 'Mine\nPINNED', codehash: bond.verifierCodehash, source: 'x', audited: false }]);
  r = reportOf(make(), { tiers });
  assert.equal(r.verifierIdentity.status, 'LISTED_BY_HOST');
  assert.ok(!r.verifierIdentity.name.includes('\n'));
  assert.ok(r.warnings.some((w) => /tiers file/.test(w)));
});

test('registry code, current state and anchor inputs are accepted in their exact shapes', () => {
  const immutables = { feeSink: '0x' + 'AA'.repeat(20), minCommitDeposit: 5n, maxCommitDeposit: '10' };
  let r = reportOf(make(), { registryCodeCheck: { status: 'MATCH', code: null, immutables } });
  assert.equal(r.ok, true);
  assert.deepEqual(r.registryCode.immutables, { feeSink: '0x' + 'aa'.repeat(20), minCommitDeposit: '5', maxCommitDeposit: '10' });
  r = reportOf(make(), { registryCodeCheck: { status: 'MISMATCH', code: 'LENGTH', immutables: null } });
  assert.deepEqual([r.ok, r.status, r.failure.class, r.failure.code], [false, 'INVALID', 'IDENTITY_MISMATCH', 'REGISTRY_CODE']);
  // the storage proof is another question and its answer does not change
  assert.deepEqual([r.historicalState.basis, r.authenticity.status, r.authenticity.provenAgainstTrustedHash], ['proven', 'PROVEN', true]);
  assert.match(r.failure.message, /not the frozen PopperRegistry build/);
  assert.ok(r.warnings.some((w) => /registry code check failed/.test(w)));
  r = reportOf(make(), { registryCodeCheck: { status: 'MISMATCH', code: 'CODE_HASH', immutables: null } });
  assert.match(r.failure.message, /does not have the code hash/);
  const closed = { status: 'CLOSED', changed: ['state', 'closedAt'], blockNumber: 200n, blockHash: HASH };
  r = reportOf(make(), { current: closed });
  assert.deepEqual(r.currentState, { ...closed, blockNumber: '200', ageSeconds: null, endpoints: null, notes: [] });
  r = reportOf(make(), { current: { ...closed, ageSeconds: 7, endpoints: 2, notes: ['SETTLEABLE', 'FUTURE_TIMESTAMP'] } });
  assert.deepEqual(r.currentState, { ...closed, blockNumber: '200', ageSeconds: '7', endpoints: '2', notes: ['FUTURE_TIMESTAMP', 'SETTLEABLE'] });
  r = reportOf(make(), { current: { status: 'UNKNOWN', changed: [], blockNumber: null, blockHash: null } });
  assert.equal(r.currentState.status, 'UNKNOWN');
  assert.ok(r.warnings.some((w) => /could not be checked/.test(w)));
  r = reportOf(make(), { anchor: { kind: 'PARENT_CHAIN', fromNumber: 130, fromHash: HASH, depth: 30 } });
  assert.deepEqual(r.anchor, { kind: 'PARENT_CHAIN', fromNumber: '130', fromHash: HASH, depth: '30' });
  r = reportOf(make(), { anchor: { kind: 'RPC' } });
  assert.ok(r.warnings.some((w) => /RPC node/.test(w)));
});

test('hostile optional inputs are refused, never ignored', () => {
  const ok = { status: 'MATCH', code: null, immutables: null };
  const cur = { status: 'SAME_STATE', changed: [], blockNumber: 1, blockHash: HASH };
  const bads = [
    { extra: 1 },
    { registryCodeCheck: null },
    { registryCodeCheck: { status: 'MATCH' } },
    { registryCodeCheck: { ...ok, more: 1 } },
    { registryCodeCheck: { ...ok, status: 'OK' } },
    { registryCodeCheck: { ...ok, code: 'a\nb' } },
    { registryCodeCheck: { ...ok, immutables: { feeSink: '0x00', minCommitDeposit: 1, maxCommitDeposit: 2 } } },
    { registryCodeCheck: { ...ok, immutables: { feeSink: REGISTRY, minCommitDeposit: -1, maxCommitDeposit: 2 } } },
    { current: { ...cur, status: 'FINE' } },
    { current: { ...cur, changed: ['a\n'] } },
    { current: { ...cur, changed: 'state' } },
    { current: { ...cur, blockNumber: null } },
    { current: { ...cur, blockHash: '0x1' } },
    { current: { status: 'SAME_STATE' } },
    ...[-1, 1.5, 'x', '01', {}].map((ageSeconds) => ({ current: { ...cur, blockNumber: 200, ageSeconds } })),
    ...[0, 3, '1', '2', true].map((endpoints) => ({ current: { ...cur, blockNumber: 200, endpoints } })),
    ...['OTHER', ['FINE'], ['OTHER', 'OTHER'], new Array(1), [null]].map((notes) => ({ current: { ...cur, blockNumber: 200, notes } })),
    { current: { status: 'UNKNOWN', changed: [], blockNumber: null, blockHash: null, ageSeconds: 5 } }, // the age of no block
    { anchor: { kind: 'MAGIC' } },
    { anchor: { kind: 'PARENT_CHAIN' } },
    { anchor: { kind: 'RPC', url: 'x' } },
    { anchor: { kind: 'RPC', depth: 1.5 } },
  ];
  for (const opts of bads) assert.throws(() => reportOf(make(), opts), ReportError, JSON.stringify(opts));
  const wide = (v) => ({ registryCodeCheck: { ...ok, immutables: { feeSink: REGISTRY, minCommitDeposit: 1n, maxCommitDeposit: v } } });
  assert.equal(reportOf(make(), wide(String((1n << 256n) - 1n))).ok, true);
  for (const v of [String(1n << 256n), '9'.repeat(78), 1n << 256n]) assert.throws(() => reportOf(make(), wide(v)), ReportError, 'above uint256');
  assert.throws(() => buildReport(verifyForReport(make().cert), { anchor: { kind: 'RPC' } }), ReportError, 'anchor without a trusted hash');
});

test('optional inputs that contradict themselves or the certified block (100) are refused', () => {
  const certified = make().trust.trustedBlockHash;
  const cur = (over) => ({ current: { status: 'SAME_STATE', changed: [], blockNumber: 200, blockHash: HASH, ...over } });
  const anchor = (kind, fromNumber, depth) => ({ anchor: { kind, fromNumber, fromHash: HASH, depth } });
  const bads = [
    cur({ changed: ['state'] }), // same, and yet something changed
    cur({ status: 'CHANGED' }), // changed, and yet nothing did
    cur({ status: 'CHANGED', changed: new Array(2) }),
    cur({ blockNumber: 99 }), // "current" from before the certified block
    cur({ status: 'CLOSED', changed: ['state', 'closedAt'], blockNumber: 99 }),
    cur({ blockNumber: 100 }), // another block at the same height is a fork, not the same state
    cur({ status: 'CHANGED', changed: ['shares'], blockNumber: 100, blockHash: certified }), // one block holds one state
    cur({ status: 'CLOSED', changed: ['state', 'closedAt'], blockNumber: 100, blockHash: certified }),
    { registryCodeCheck: { status: 'MATCH', code: 'TEMPLATE', immutables: null } },
    anchor('PARENT_CHAIN', 50, 30), // an older block cannot lead to the certified one
    anchor('PARENT_CHAIN', 130, 29),
    anchor('HISTORY_CONTRACT', 130, 31),
  ];
  for (const opts of bads) assert.throws(() => reportOf(make(), opts), ReportError, JSON.stringify(opts));
  const goods = [
    cur({ blockNumber: 100, blockHash: certified }),
    anchor('PARENT_CHAIN', 100, 0),
    anchor('HISTORY_CONTRACT', 130, 30),
  ];
  for (const opts of goods) assert.equal(reportOf(make(), opts).ok, true, JSON.stringify(opts));
  // reporting exactly such a contradiction is what IMPOSSIBLE is for: accepted as input, and the report is not ok
  for (const blockNumber of [99, 100, 200]) {
    const r = reportOf(make(), cur({ status: 'IMPOSSIBLE', blockNumber }));
    assert.deepEqual([r.ok, r.status, r.failure.class, r.failure.code], [false, 'INVALID', 'EVIDENCE_CONTRADICTS', 'CURRENT_IMPOSSIBLE']);
    assert.deepEqual([r.authenticity.status, r.authenticity.provenAgainstTrustedHash], ['PROVEN', true]);
  }
});

test('a verdict made from an error reports its class and nothing else', () => {
  const r = buildReport(errorVerdict('CANONICAL', 'not canonical\nJSON'));
  assert.deepEqual([r.ok, r.status, r.failure.class, r.certificateId], [false, 'INVALID', 'MALFORMED', null]);
  assert.ok(!r.failure.message.includes('\n'));
  assert.equal(r.claim.status, 'NOT_PROVEN');
  assert.equal(buildReport(errorVerdict('FILE', 'x')).failure.class, 'TOOL_ERROR');
  assert.throws(() => parseCertificate('{"a":1,"a":2}'), { code: 'CANONICAL' });
});

test('manifest section: listed keeps the report ok, anything else fails it with its own code', () => {
  assert.deepEqual(reportOf(make()).manifest, { status: 'NOT_CHECKED' });
  const listed = { status: 'LISTED', manifestId: HASH, code: null };
  let r = reportOf(make(), { manifest: listed });
  assert.deepEqual([r.ok, r.manifest], [true, listed]);
  assert.equal(r.claim.status, 'NOT_PROVEN');
  for (const [status, code, want] of [['NOT_LISTED', 'EXTRA_FILE', 'MANIFEST_NOT_LISTED'], ['NOT_AUTHENTIC', 'MANIFEST_ID', 'MANIFEST_NOT_AUTHENTIC']]) {
    r = reportOf(make(), { manifest: { status, manifestId: HASH, code } });
    assert.deepEqual([r.ok, r.status, r.failure.class, r.failure.code, r.authenticity.status], [false, 'INVALID', 'EVIDENCE_CONTRADICTS', want, 'PROVEN']);
  }
  const bads = [null, {}, { ...listed, more: 1 }, { ...listed, status: 'OK' }, { ...listed, manifestId: '0x1' }, { ...listed, code: 'EXTRA_FILE' }, { ...listed, status: 'NOT_LISTED' }, { ...listed, status: 'NOT_LISTED', code: 'a b' }];
  for (const manifest of bads) assert.throws(() => reportOf(make(), { manifest }), ReportError, JSON.stringify(manifest));
});

test('evidence that could not be used fails the report without touching the certificate, and is never dropped silently', () => {
  assert.deepEqual(reportOf(make()).evidenceProblems, []);
  const p = (over) => ({ input: 'current', status: 'UNUSABLE', code: 'EVIDENCE_FORMAT', message: 'not\nvalid', ...over });
  let r = reportOf(make(), { evidenceProblems: [p()] });
  assert.deepEqual([r.ok, r.status, r.failure.class, r.authenticity.status, r.historicalState.basis], [false, 'INVALID', 'EVIDENCE_INVALID', 'PROVEN', 'proven']);
  assert.match(r.failure.message, /^--current: not valid$/);
  assert.deepEqual(r.currentState, { status: 'NOT_CHECKED' });
  // the certificate's own failure comes first, a contradiction comes before an unusable file
  const notLooked = p({ status: 'NOT_EVALUATED', code: null });
  assert.equal(reportOf(make(), { evidenceProblems: [notLooked] }, { trustedBlockHash: HASH }).failure.class, 'ANCHOR_MISMATCH');
  r = reportOf(make(), { evidenceProblems: [p()], registryCodeCheck: { status: 'MISMATCH', code: 'TEMPLATE', immutables: null } });
  assert.equal(r.failure.code, 'REGISTRY_CODE');
  const current = { status: 'SAME_STATE', changed: [], blockNumber: 200, blockHash: HASH };
  const bads = [
    [{}], 'x', [notLooked], [p(), p()], [p({ input: 'other' })], [p({ status: 'FINE' })], [p({ code: 'BOND' })], [p({ code: null })],
    [p({ message: 1 })], [p({ more: 1 })], new Array(1), new Array(9).fill(p()),
  ];
  for (const evidenceProblems of bads) assert.throws(() => reportOf(make(), { evidenceProblems }), ReportError, JSON.stringify(evidenceProblems));
  assert.throws(() => reportOf(make(), { current, evidenceProblems: [p()] }), ReportError, 'used and a problem at once');
  assert.deepEqual([...EVIDENCE_INPUTS], ['registry-code', 'anchor', 'current', 'manifest']);
});

test('matching registry code never stands in for the registry address, and v1 members keep their names and order', () => {
  const a = make();
  const registryCodeCheck = { status: 'MATCH', code: null, immutables: null };
  let r = buildReport(verifyForReport(a.cert, { trustedBlockHash: a.trust.trustedBlockHash }), { registryCodeCheck });
  assert.deepEqual([r.ok, r.status], [false, STATUS.UNKNOWN_REGISTRY]);
  r = reportOf(a, { registryCodeCheck });
  assert.deepEqual(Object.keys(r), [
    'format', 'ok', 'status', 'certificateId', 'authenticity', 'historicalState', 'currentState', 'claim', 'verifierIdentity', 'chainBinding',
    'registryCode', 'anchor', 'manifest', 'evidenceProblems', 'warnings', 'failure',
  ]);
  assert.equal(JSON.stringify(r), JSON.stringify(reportOf(make(), { registryCodeCheck })));
});

const OPEN = makeBond();
const UNBONDING = makeBond({ state: 2n, unbondReadyAt: 5_000n });
const FALSIFIED = makeBond({ state: 3n, closedAt: 1_900n, shares: 0n });
const WITHDRAWN = makeBond({ state: 4n, unbondReadyAt: 1_800n, closedAt: 1_900n, shares: 0n });

test('a current state that cannot follow from the proven bond is refused', () => {
  const certified = make().trust.trustedBlockHash;
  const cases = [
    ['closed, yet the same open state', FALSIFIED, 'SAME_STATE', []],
    ['closed, yet the same open state', WITHDRAWN, 'SAME_STATE', []],
    ['closed, yet open and changed', WITHDRAWN, 'CHANGED', ['shares']],
    ['closed, yet only the code changed under an open bond', FALSIFIED, 'CHANGED', ['verifierCodeHash']],
    ...['shares', 'state', 'closedAt', 'claimant'].map((k) => ['closed bonds have no writes left', WITHDRAWN, 'CLOSED', [k]]),
    ...BOND_RULES.fixed.flatMap((k) => [['fixed at creation', OPEN, 'CHANGED', [k]], ['fixed at creation', OPEN, 'CLOSED', ['state', 'closedAt', k]]]),
    ['not a Bond member', OPEN, 'CHANGED', ['foo']],
    ['not a Bond member', OPEN, 'IMPOSSIBLE', ['foo']],
    ['named twice', OPEN, 'CHANGED', ['shares', 'shares']],
    ['open before, closed now, and the state did not change', OPEN, 'CLOSED', []],
    ['open before, closed now, and the state did not change', OPEN, 'CLOSED', ['shares', 'closedAt']],
    ['closed now without a closing time', OPEN, 'CLOSED', ['state']],
    ['closed now without a closing time', UNBONDING, 'CLOSED', ['state', 'shares']],
    ['a new state without the time unbonding ends', OPEN, 'CHANGED', ['state']],
    ['a new state without the time unbonding ends', OPEN, 'CHANGED', ['state', 'shares']],
    ['still open, yet closed at some time', OPEN, 'CHANGED', ['closedAt']],
    ['unbonding started without a new state', OPEN, 'CHANGED', ['unbondReadyAt']],
    ['unbonding cannot be undone', UNBONDING, 'CHANGED', ['state']],
    ...['principalAssets', 'scdAccum', 'scdCheckpoint', 'unbondReadyAt'].flatMap((k) => [['set once unbonding started', UNBONDING, 'CHANGED', [k]], ['set once unbonding started', UNBONDING, 'CLOSED', ['state', 'closedAt', k]]]),
  ];
  for (const [why, bond, status, changed] of cases) {
    const current = { status, changed, blockNumber: 105, blockHash: HASH };
    assert.throws(() => reportOf(make({ bond }), { current }), ReportError, `${why}: ${status} ${changed}`);
  }
  // one block hash with two block numbers
  for (const [status, changed] of [['SAME_STATE', []], ['CHANGED', ['shares']], ['CLOSED', ['state', 'closedAt']]]) {
    assert.throws(() => reportOf(make(), { current: { status, changed, blockNumber: 105, blockHash: certified } }), /another height/, status);
  }
  // a file without the vault cannot tell that the vault changed
  const vaultCode = { status: 'CHANGED', changed: ['vaultCodeHash'], blockNumber: 105, blockHash: HASH };
  assert.equal(reportOf(make(), { current: vaultCode }).ok, true);
  assert.throws(() => reportOf(make({ vault: false }), { current: vaultCode }), ReportError);
});

test('every result compareProven really gives for a pair of bonds is accepted', () => {
  const provenOf = (bond, at = {}) => {
    const m = make({ bond, ...at });
    return { m, proven: verifyForReport(m.cert, m.trust).proven };
  };
  const later = { number: 200n, timestamp: 9_000n };
  const NEW_CODE = { codes: { [VERIFIER]: '0x' + '77'.repeat(32), [VAULT]: '0x' + '78'.repeat(32) } };
  const grown = { ...OPEN, shares: OPEN.shares * 2n, principalAssets: OPEN.principalAssets * 2n, scdAccum: OPEN.scdAccum + 10n ** 18n, scdCheckpoint: OPEN.scdCheckpoint + 1n };
  const pairs = [
    ['SAME_STATE', OPEN, OPEN], ['SAME_STATE', UNBONDING, UNBONDING], ['CHANGED', OPEN, grown], ['CHANGED', OPEN, OPEN, NEW_CODE], ['CHANGED', UNBONDING, { ...UNBONDING, shares: 1n }],
    ['CHANGED', OPEN, { ...grown, state: 2n, unbondReadyAt: 9_500n }],
    ['CLOSED', OPEN, { ...grown, state: 3n, closedAt: 8_000n, shares: 0n }], ['CLOSED', OPEN, { ...grown, state: 4n, unbondReadyAt: 7_000n, closedAt: 8_000n, shares: 0n }],
    ['CLOSED', UNBONDING, { ...UNBONDING, state: 4n, closedAt: 8_000n, shares: 0n }],
    ['CLOSED', FALSIFIED, FALSIFIED], ['CLOSED', WITHDRAWN, WITHDRAWN], ['CLOSED', WITHDRAWN, WITHDRAWN, NEW_CODE],
    ['IMPOSSIBLE', OPEN, { ...OPEN, specHash: HASH, claimant: VAULT }], ['IMPOSSIBLE', WITHDRAWN, OPEN], ['IMPOSSIBLE', UNBONDING, OPEN],
  ];
  const seen = new Set();
  for (const [i, [status, before, after, codes = {}]] of pairs.entries()) {
    const old = provenOf(before);
    const { proven } = provenOf(after, { ...later, ...codes });
    const result = compareProven(old.proven, proven);
    assert.equal(result.status, status, `pair ${i}: ${result.reason}`);
    seen.add(status);
    const r = reportOf(old.m, { current: { status, changed: result.changed, blockNumber: proven.block.number, blockHash: proven.block.hash, ageSeconds: 5, endpoints: 2 } });
    assert.deepEqual([r.currentState.status, r.currentState.changed, r.ok], [status, result.changed, status !== 'IMPOSSIBLE'], `pair ${i}`);
  }
  assert.deepEqual([...seen].sort(), Object.values(COMPARE_STATUS).sort());
  assert.ok(BOND_LAYOUT.members.length > 20 && BOND_RULES.fixed.length > 5, 'the lists this check borrows are still there');
});

test('the caveats of a current state come out as fixed warnings; they never change the verdict', () => {
  const warned = (over, re) => {
    const r = reportOf(make(), { current: { status: 'SAME_STATE', changed: [], blockNumber: 200, blockHash: HASH, ageSeconds: 5, endpoints: 2, ...over } });
    assert.deepEqual([r.ok, r.failure], [true, null]);
    return r.warnings.some((w) => re.test(w));
  };
  const stale = /was \d+ seconds old when it was checked/;
  assert.equal(CURRENT_STALE_SECONDS, 3600);
  assert.deepEqual([warned({ ageSeconds: 3600 }, stale), warned({ ageSeconds: 3601 }, stale)], [false, true]);
  assert.deepEqual([warned({ endpoints: 2 }, /one endpoint only/), warned({ endpoints: 1 }, /one endpoint only/)], [false, true]);
  assert.ok(warned({ ageSeconds: null }, /age .*not known/) && warned({ endpoints: undefined }, /how many endpoints/));
  assert.ok(!warned({}, /not known|endpoint|age /));
  const quiet = reportOf(make(), { current: { status: 'SAME_STATE', changed: [], blockNumber: 200, blockHash: HASH, ageSeconds: 5, endpoints: 2 } }).warnings;
  for (const note of CURRENT_NOTES) {
    const r = reportOf(make(), { current: { status: 'SAME_STATE', changed: [], blockNumber: 200, blockHash: HASH, ageSeconds: 5, endpoints: 2, notes: [note] } });
    assert.equal(r.warnings.length, quiet.length + 1, note);
  }
});
