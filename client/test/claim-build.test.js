// claim-build.test.js - claimParams and proof builders: exact encodings, bounds, digests, signature rules, and that every rejected
// input names its field. Signatures and digests were made with `cast wallet sign [--no-hash]` / `cast keccak` (anvil account 1).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildCanaryBackup, buildClaimParams, buildProof, ClaimBuildError, parseCanaryBackup, parseClaimParams, recoverSigner, signingRequest,
} from '../js/claim-build.js';
import { decode } from '../js/abi.js';
import { bytesToHex, hexToBytes, utf8ToBytes } from '../js/bytes.js';
import { decodeClaim } from '../js/claims.js';
import { keccak256Hex } from '../js/keccak.js';
import { inclusionPath, manifestRoot, MANIFEST_SCHEMA } from '../js/release-manifest.js';
import { CLAIM_KINDS } from '../js/tiers.js';

const KEY = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
const OTHER = '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC';
const ZERO = '0x' + '00'.repeat(20);
const h = (b) => '0x' + b.repeat(32);
const TAG = h('7a');
const KC_DIGEST = '0x37aae0cdd08b5571cffbeb863a9bc2b5029b1418077994a9ae99c84d27378f3f';
const KC_SIG = '0x07dfaefc0cc03112328a911e31eb3dec3a065f962b681d006b794c4136f9819546e84d90491cf10cd3094a7c5195fffb36dda4df983782648fddde971fa304231c';
const KC_SIG_EIP191 = '0x41b73d6ec70c05688eb65d143af333943346ff32ab9ae4ca58cb94a651c3476c73a7e1cb9b34d9193527a46cda3800868316e46d10d26a7d0d7db324ac5be41d1b';
const SR_DIGEST = '0xfbbe6941c77ce15bb36f20eaabada800cd8577cbed26a4a4e23dd9bd2b2f8184';
const SR_SIG = '0xe7c6a55845c349217857182b1987021ed642a839fd33eb49d912729381ca904a1e641c056d2d6b80a40633d27f640a0c3a916b49234b031d3599d381179fb5f11b';
const RELEASE = { name: 'popper-cli-linux-x64', version: '1.0.1', signedHash: h('ee') };
const MANIFEST = { schema: MANIFEST_SCHEMA, hashAlgorithm: 'sha256', entries: [
  { name: 'popper-cli-darwin-arm64', version: '1.0.0', hash: h('a1') },
  { name: 'popper-cli-linux-x64', version: '1.0.0', hash: h('b2') },
  { name: 'popper-cli-linux-x64', version: '1.0.1', hash: h('c3') },
] };
const INVARIANT = { target: KEY, targetCodehash: h('cd'), callData: '0x01e1d114', op: '>=', bound: '1000' };
const INPUTS = {
  canary: { canaryHash: h('ab') },
  keyCompromise: { key: KEY, tag: TAG },
  signedRelease: { releaseKey: KEY, manifestRoot: manifestRoot(MANIFEST) },
  onChainInvariant: INVARIANT,
  registrySolvency: { registry: KEY, vault: OTHER },
};

/** Asserts a ClaimBuildError on `field`, and that the message holds none of `hidden`. */
const rejects = (fn, field, re = /./, { code = 'INPUT', hidden = [] } = {}) => assert.throws(fn, (e) => {
  assert.ok(e instanceof ClaimBuildError, String(e));
  assert.equal(e.field, field, e.message);
  assert.equal(e.code, code, e.message);
  assert.match(e.message, re);
  for (const s of hidden) assert.ok(!e.message.toLowerCase().includes(s.toLowerCase()), 'secret material in an error message');
  return true;
});

test('every kind builds claimParams that decodeClaim shows back', () => {
  for (const kind of CLAIM_KINDS) {
    const r = buildClaimParams(kind, INPUTS[kind]);
    const shown = decodeClaim(kind, r.claimParams);
    assert.equal(shown.ok, true, kind);
    assert.deepEqual(r.rows, shown.rows);
    assert.ok(r.caveat.length > 20);
    assert.equal(r.signing !== null, kind === 'keyCompromise');
  }
  assert.deepEqual(parseClaimParams('onChainInvariant', buildClaimParams('onChainInvariant', INVARIANT).claimParams),
    { target: KEY.toLowerCase(), targetCodehash: h('cd'), callData: '0x01e1d114', op: 3, bound: 1000n });
  rejects(() => buildClaimParams('nope', {}), 'kind');
  rejects(() => buildClaimParams('constructor', {}), 'kind');
  rejects(() => parseClaimParams('__proto__', '0x'), 'kind');
});

test('canary claimParams: from a hash or from a secret; the verifier\'s impossible hashes and guessable secrets are refused', () => {
  const secret = utf8ToBytes('correct horse battery staple');
  assert.equal(buildClaimParams('canary', { secret }).claimParams, keccak256Hex(secret));
  assert.equal(buildClaimParams('canary', { secret: new Uint8Array(1024) }).claimParams.length, 66);
  for (const canaryHash of [h('00'), keccak256Hex(new Uint8Array(0)), h('ab').slice(0, -2), 'secret', undefined, 5]) rejects(() => buildClaimParams('canary', { canaryHash }), 'canaryHash');
  rejects(() => buildClaimParams('canary', { secret: new Uint8Array(1025) }), 'secret', /1\.\.1024 bytes, got 1025/);
  rejects(() => buildClaimParams('canary', { secret: new Uint8Array(15) }), 'secret', /brute-forced/);
  rejects(() => buildClaimParams('canary', { secret: 'hunter2hunter2hunter2' }), 'secret', /must be bytes/, { hidden: ['hunter2'] });
  rejects(() => buildClaimParams('canary', { secret, canaryHash: h('ab') }), 'canaryHash', /not both/);
});

test('address claims: zero and bad-checksum addresses are refused, one-case addresses warn, a zero vault must be explicit', () => {
  rejects(() => buildClaimParams('keyCompromise', { key: ZERO, tag: TAG }), 'key', /zero address/);
  rejects(() => buildClaimParams('keyCompromise', { key: KEY.replace('C5', 'c5'), tag: TAG }), 'key', /checksum/);
  rejects(() => buildClaimParams('keyCompromise', { key: KEY, tag: '0x7a' }), 'tag');
  assert.equal(buildClaimParams('keyCompromise', { key: KEY, tag: h('00') }).claimParams.slice(-64), '00'.repeat(32), 'the verifier accepts any tag');
  assert.ok(buildClaimParams('keyCompromise', { key: KEY.toLowerCase(), tag: TAG }).warnings.some((w) => /no EIP-55 checksum/.test(w)));
  rejects(() => buildClaimParams('signedRelease', { releaseKey: ZERO, manifestRoot: TAG }), 'releaseKey');
  rejects(() => buildClaimParams('signedRelease', { releaseKey: KEY, manifestRoot: h('00') }), 'manifestRoot', /not be zero/);
  rejects(() => buildClaimParams('registrySolvency', { registry: ZERO, vault: OTHER }), 'registry');
  rejects(() => buildClaimParams('registrySolvency', { registry: KEY, vault: '' }), 'vault', /zero address for an ETH-only/);
  assert.match(buildClaimParams('registrySolvency', { registry: KEY, vault: ZERO }).rows[2][1], /^ETH-only/);
});

test('onChainInvariant: call data 4..512 bytes, op 0..5 as a number or symbol, unsigned 256-bit bound, non-zero codehash pin', () => {
  const build = (o) => buildClaimParams('onChainInvariant', { ...INVARIANT, ...o });
  for (const n of [4, 5, 31, 32, 33, 511, 512]) assert.equal((build({ callData: '0x' + 'ff'.repeat(n) }).claimParams.length - 2) / 2, 192 + Math.ceil(n / 32) * 32);
  for (const callData of ['0x', '0x010203', '0x' + 'ff'.repeat(513), 'totalAssets()', undefined]) rejects(() => build({ callData }), 'callData');
  ['<', '<=', '>', '>=', '==', '!='].forEach((s, i) => {
    for (const op of [s, i, String(i), BigInt(i)]) assert.equal(parseClaimParams('onChainInvariant', build({ op }).claimParams).op, i);
  });
  for (const op of [6, -1, '', '=', '=>', 1.5, null, undefined, '03']) rejects(() => build({ op }), 'op');
  const max = (1n << 256n) - 1n;
  for (const bound of [0n, max, max.toString(), '0x' + 'f'.repeat(64)]) assert.equal(parseClaimParams('onChainInvariant', build({ bound }).claimParams).bound, BigInt(bound));
  for (const bound of ['', '-1', '1e18', '1.0', '01', (max + 1n).toString(), '0x1' + '0'.repeat(64), 5]) rejects(() => build({ bound }), 'bound');
  rejects(() => build({ target: ZERO }), 'target');
  rejects(() => build({ targetCodehash: h('00') }), 'targetCodehash');
  rejects(() => build({ targetCodehash: keccak256Hex(new Uint8Array(0)) }), 'targetCodehash', /without code/);
  const warns = (o, re) => build(o).warnings.some((w) => re.test(w));
  assert.ok(warns({ op: '>=', bound: '0' }, /never be falsified and proves nothing/) && warns({ op: '<=', bound: max }, /proves nothing/));
  assert.ok(warns({ op: '<', bound: '0' }, /right away/) && warns({ op: '>', bound: max }, /right away/));
  assert.ok(!warns({ op: '>', bound: '0' }, /proves nothing|right away/));
});

test('signing digests equal cast; the printed command signs the raw digest', () => {
  const k = signingRequest('keyCompromise', { key: KEY, tag: TAG });
  assert.equal(k.digest, KC_DIGEST);
  assert.equal(k.signCommand, `cast wallet sign --no-hash ${KC_DIGEST} --account <keystore>`);
  assert.match(k.note, /claimant must never sign/);
  assert.equal(signingRequest('signedRelease', RELEASE).digest, SR_DIGEST);
  rejects(() => signingRequest('signedRelease', { ...RELEASE, name: 'caf\u00e9' }), 'name');
  rejects(() => signingRequest('signedRelease', { ...RELEASE, version: undefined }), 'version');
  rejects(() => signingRequest('canary', {}), 'kind');
});

test('recoverSigner mirrors StrictSig: v 27/28, low s, non-zero r and s, exactly 65 bytes', () => {
  assert.equal(recoverSigner(KC_DIGEST, KC_SIG), KEY.toLowerCase());
  assert.equal(recoverSigner(SR_DIGEST, SR_SIG), KEY.toLowerCase());
  const [r, s] = [KC_SIG.slice(2, 66), KC_SIG.slice(66, 130)];
  const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
  const twin = (N - BigInt('0x' + s)).toString(16).padStart(64, '0');
  for (const bad of ['0x' + r + s, '0x' + r + s + '01', '0x' + r + s + '1d', '0x' + r + twin + '1b', '0x' + '00'.repeat(32) + s + '1c', '0x' + r + '00'.repeat(32) + '1c', '0x' + N.toString(16) + s + '1c', KC_SIG + '00', 'x']) {
    assert.equal(recoverSigner(KC_DIGEST, bad), null, bad.slice(0, 20));
  }
  assert.notEqual(recoverSigner(KC_DIGEST, '0x' + r + s + '1b'), KEY.toLowerCase(), 'the other parity is another key');
});

test('keyCompromise proof: the 65 signature bytes; anything the verifier would not accept is refused with its reason', () => {
  const { claimParams } = buildClaimParams('keyCompromise', INPUTS.keyCompromise);
  const build = (signature, cp = claimParams) => buildProof('keyCompromise', { claimParams: cp, signature });
  assert.equal(build(KC_SIG + '\n').proofHex, KC_SIG);
  const opts = { hidden: [KC_SIG.slice(2, 40)] };
  rejects(() => build(KC_SIG_EIP191), 'signature', /EIP-191.*--no-hash/, { code: 'EVIDENCE' });
  rejects(() => build(SR_SIG), 'signature', /was not made by 0x70997970C51812dc3A010C7d01b50e0d17dc79C8/, { code: 'EVIDENCE' });
  rejects(() => build(KC_SIG, buildClaimParams('keyCompromise', { key: OTHER, tag: TAG }).claimParams), 'signature', /was not made by/, { ...opts, code: 'EVIDENCE' });
  rejects(() => build(KC_SIG.slice(0, -2)), 'signature', /exactly 65 bytes/, opts);
  rejects(() => build(KC_SIG.slice(0, -2) + '00'), 'signature', /v = 27/, opts);
  rejects(() => build('0x' + 'ff'.repeat(64) + '1b'), 'signature', /high s/);
  rejects(() => build(undefined), 'signature');
  rejects(() => build(KC_SIG, claimParams + '00'), 'claimParams');
});

test('canary proof: the raw secret bytes; a trailing line break is named, never silently removed', () => {
  const secret = utf8ToBytes('a passphrase of enough length');
  const { claimParams } = buildClaimParams('canary', { secret });
  assert.deepEqual(buildProof('canary', { claimParams, secret }).proof, secret);
  rejects(() => buildProof('canary', { claimParams, secret: utf8ToBytes('a passphrase of enough length\r\n') }), 'secret', /line break at the end/, { code: 'EVIDENCE', hidden: ['passphrase'] });
  rejects(() => buildProof('canary', { claimParams, secret: utf8ToBytes('something else') }), 'secret', /do not hash/, { code: 'EVIDENCE', hidden: ['something else', 'line break'] });
  rejects(() => buildProof('canary', { claimParams, secret: new Uint8Array(0) }), 'secret');
  // a hunter may well find a short secret: only the claimant is held to the entropy floor
  assert.equal(buildProof('canary', { claimParams: keccak256Hex(utf8ToBytes('x')), secret: utf8ToBytes('x') }).proofHex, '0x78');
});

test('signedRelease proof: signed hash + expected hash + signature + path to the bonded root, canonically encoded', () => {
  const { claimParams } = buildClaimParams('signedRelease', INPUTS.signedRelease);
  const input = { claimParams, manifest: MANIFEST, ...RELEASE, signature: SR_SIG };
  const { proof } = buildProof('signedRelease', input);
  const e = inclusionPath(MANIFEST, RELEASE.name, RELEASE.version);
  assert.deepEqual(decode(['bytes32', 'bytes32', 'bytes32', 'bytes32', 'bytes', 'bytes32[]'].map((type) => ({ type })), proof),
    [e.nameHash, e.versionHash, RELEASE.signedHash, h('c3'), SR_SIG, e.path]);
  const bad = (o, field, re, code = 'EVIDENCE') => rejects(() => buildProof('signedRelease', { ...input, ...o }), field, re, { code });
  bad({ signedHash: h('c3') }, 'signedHash', /does not falsify/);
  bad({ signedHash: h('ed') }, 'signature', /was not made by/);
  bad({ version: '1.0.0' }, 'signature', /was not made by/);
  bad({ version: '1.0.2' }, 'manifest', /no entry/);
  bad({ manifest: { ...MANIFEST, entries: MANIFEST.entries.slice(1) } }, 'manifest', /not the bonded manifest/);
  bad({ manifest: { ...MANIFEST, entries: [] } }, 'manifest', /non-empty/, 'INPUT');
  bad({ manifest: undefined }, 'manifest', /JSON object/, 'INPUT');
});

test('state-only and unsupported proofs: an invariant proof is empty and says so; registrySolvency is refused', () => {
  const p = buildProof('onChainInvariant', { claimParams: buildClaimParams('onChainInvariant', INVARIANT).claimParams });
  assert.equal(p.proofHex, '0x');
  assert.match(p.note, /only if the target returns a violating value/);
  rejects(() => buildProof('registrySolvency', {}), 'kind');
});

test('canary backup round-trips and a damaged one is refused', () => {
  const secret = hexToBytes(h('5e'));
  const b = buildCanaryBackup(secret);
  assert.deepEqual([b.schema, b.canaryHash, b.secretHex], ['popper-canary-secret/v1', keccak256Hex(secret), h('5e')]);
  assert.deepEqual(parseCanaryBackup(JSON.stringify(b)), secret);
  // a note of the owner does not lock the secret away, and does not reach the result
  assert.deepEqual(parseCanaryBackup(JSON.stringify({ ...b, note: 'second copy in the safe', canaryhash: h('00') })), secret);
  for (const bad of ['', 'null', '[]', '{}', JSON.stringify({ ...b, schema: 'x' }), JSON.stringify({ ...b, secretHex: '0x5' }), JSON.stringify({ ...b, secretHex: bytesToHex(new Uint8Array(1025)) }), JSON.stringify({ ...b, secretHex: h('5f') })]) {
    rejects(() => parseCanaryBackup(bad), 'secret', /./, { hidden: [h('5e')] });
  }
});
