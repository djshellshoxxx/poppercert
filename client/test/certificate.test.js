// certificate.test.js - popper-certificate/v1: a certificate captured from a real node, states and header shapes built with the
// reference trie of helpers/fake-chain.js, tampering with every part of the file, and what each verdict may say.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  STATUS, CLAIM_STATEMENT, MAX_CLAIM_PARAMS, MAX_CERTIFICATE_CHARS, CertificateError,
  buildCertificate, canonicalJson, certificateId, certificateSlots, parseCertificate, verifyCertificate, decodeHeader, encodeHeader,
} from '../js/certificate.js';
import { decodeOutputs } from '../js/abi.js';
import { REGISTRY_ABI } from '../js/registry-abi.js';
import { keccak256Hex } from '../js/keccak.js';
import { bigintToBytes, bytesToHex, hexToBytes, utf8ToBytes } from '../js/bytes.js';
import { REGISTRY, VAULT, VERIFIER, codeOf, makeBond, makeChain } from './helpers/fake-chain.js';

const key = (s) => bytesToHex(bigintToBytes(s, 32));
const clone = (c) => JSON.parse(JSON.stringify(c));

function certify(chain, { bondId = 1n, chainId = 31337n, vault = true, edit = (x) => x } = {}) {
  const bond = chain.bonds[bondId];
  return buildCertificate(edit({
    chainId, registry: REGISTRY, bondId, block: chain.block,
    registryProof: chain.getProof(REGISTRY, certificateSlots(bondId, (bond.claimParams.length - 2) / 2).map(key)),
    verifier: bond.verifier, verifierProof: chain.getProof(bond.verifier),
    ...(vault ? { vault: bond.vault, vaultProof: chain.getProof(bond.vault) } : {}),
  }));
}
const trust = (chain, extra = {}) => ({ trustedBlockHash: chain.block.hash, expectedRegistry: REGISTRY, ...extra });
const assertInvalid = (cert, opts, code, label = code) => {
  const v = verifyCertificate(cert, opts);
  assert.equal(v.status, STATUS.INVALID, label);
  assert.equal(v.verified, false);
  assert.equal(v.proven, null);
  assert.equal(v.claimed, null);
  assert.equal(v.protocolState, null);
  if (code) assert.match(v.failure.code, code instanceof RegExp ? code : new RegExp('^' + code + '$'), `${label}: ${v.failure.message}`);
};

/* ------------------------------------------------------------------ a real node's certificate */

const fixture = JSON.parse(readFileSync(new URL('./fixtures/certificate-anvil.json', import.meta.url), 'utf8'));

test('fixture from a live anvil: proven Bond equals the ABI-decoded getBond, survival equals survivalCapitalSeconds', () => {
  const fn = (name) => REGISTRY_ABI.find((i) => i.name === name);
  const v = verifyCertificate(fixture.certificate, { trustedBlockHash: fixture.blockHash, expectedRegistry: fixture.registry, expectedRegistryCodehash: fixture.registryCodehash, expectedChainId: 31337n });
  assert.equal(v.failure, null);
  assert.equal(v.status, STATUS.PROVEN);
  assert.deepEqual(v.proven.bond, decodeOutputs(fn('getBond'), fixture.getBond)[0]);
  assert.equal(v.proven.survivalCapitalSeconds, decodeOutputs(fn('survivalCapitalSeconds'), fixture.survivalCapitalSeconds)[0]);
  assert.ok(v.proven.bond.claimParams.length > 66, 'claimParams spans several slots');
  assert.equal(v.certificateId, fixture.certificateId);
});

test('the statement never calls a surviving bond unchallenged: a commit can be pending, or have failed', () => {
  assert.doesNotMatch(CLAIM_STATEMENT, /unchallenged/i);
  assert.match(CLAIM_STATEMENT, /not falsified so far/);
  assert.match(CLAIM_STATEMENT, /not proven true/);
});

/* ------------------------------------------------------------------ states */

test('every protocol state decodes, with survival and hold computed as in the contract', () => {
  const cases = [
    [{}, { state: 'ACTIVE', challengePending: false, settlementHeld: false, settleable: false }, 77n + 10n ** 12n * 500n],
    [{ challengeDeadline: 2_000n }, { state: 'ACTIVE', challengePending: true, settlementHeld: false }, 77n + 10n ** 12n * 500n], // inclusive
    [{ challengeDeadline: 1_999n }, { state: 'ACTIVE', challengePending: false }, 77n + 10n ** 12n * 500n],
    [{ state: 2n, unbondReadyAt: 2_000n }, { state: 'UNBONDING', settleable: false, settlementHeld: false }, 77n], // strict, like settle()
    [{ state: 2n, unbondReadyAt: 1_999n }, { state: 'UNBONDING', settleable: true }, 77n],
    [{ state: 2n, unbondReadyAt: 1_800n, holdUntil: 2_000n, challengeDeadline: 2_000n }, { state: 'UNBONDING', settleable: false, settlementHeld: true, challengePending: true }, 77n],
    [{ state: 3n, closedAt: 1_900n, shares: 0n, challengeDeadline: 9_999n }, { state: 'FALSIFIED', challengePending: false, settleable: false }, 77n],
    [{ state: 4n, closedAt: 1_900n, unbondReadyAt: 1_800n, shares: 0n }, { state: 'WITHDRAWN', settleable: false }, 77n],
  ];
  for (const [over, want, scs] of cases) {
    const bond = makeBond(over);
    const chain = makeChain({ bonds: { 1: bond } });
    const v = verifyCertificate(certify(chain), trust(chain));
    assert.equal(v.status, STATUS.PROVEN, v.failure?.message);
    assert.deepEqual(v.proven.bond, bond);
    assert.equal(v.proven.survivalCapitalSeconds, scs);
    for (const [k, x] of Object.entries(want)) assert.equal(v.protocolState[k], x, `${want.state} ${k}`);
    assert.equal(v.protocolState.basis, 'proven');
    assert.equal(v.protocolState.verifierCodeUnchanged, true);
    assert.equal(v.statement, CLAIM_STATEMENT);
  }
});

test('claimParams of every storage shape: empty, in the struct word, on and around word boundaries, maximum', () => {
  for (const n of [0, 1, 31, 32, 33, 64, 2047, MAX_CLAIM_PARAMS]) {
    const claimParams = bytesToHex(Uint8Array.from({ length: n }, (_, i) => 1 + (i % 255)));
    const chain = makeChain({ bonds: { 1: makeBond({ claimParams }) } });
    const v = verifyCertificate(certify(chain), trust(chain));
    assert.equal(v.status, STATUS.PROVEN, `${n}: ${v.failure?.message}`);
    assert.equal(v.proven.bond.claimParams, claimParams);
  }
});

test('verifier and vault code: changed, destroyed, left out', () => {
  const changed = makeChain({ codes: { [VERIFIER]: '0x' + 'ee'.repeat(32) } });
  let v = verifyCertificate(certify(changed), trust(changed));
  assert.equal(v.status, STATUS.PROVEN); // the chain state is proven; what it says is that the verifier is broken
  assert.equal(v.protocolState.verifierCodeUnchanged, false);
  assert.equal(v.proven.verifier.unchanged, false);
  const gone = makeChain({ absent: [VERIFIER] });
  v = verifyCertificate(certify(gone), trust(gone));
  assert.equal(v.protocolState.verifierCodeUnchanged, false);
  assert.equal(v.proven.verifier.codeHash, '0x' + '0'.repeat(64));
  const plain = makeChain();
  const noVault = certify(plain, { vault: false });
  assert.ok(!('vaultProof' in noVault));
  assert.equal(verifyCertificate(noVault, trust(plain)).proven.vault, null);
  assert.deepEqual(verifyCertificate(certify(plain), trust(plain)).proven.vault, { address: VAULT, codeHash: codeOf(VAULT) });
});

test('impossible or foreign storage is refused', () => {
  const base = certificateSlots(1n, 0)[1];
  const reject = (opts, code, bondId = 1n) => assert.throws(() => certify(makeChain(opts), { bondId }), (e) => e instanceof CertificateError && e.code === code, code);
  reject({ bondCount: 0n }, 'BOND'); // bond #1 beyond bondCount
  for (const state of [0n, 5n, 255n]) reject({ bonds: { 1: makeBond({ state }) } }, 'BOND');
  reject({ bonds: { 1: makeBond({ scdCheckpoint: 2_001n }) } }, 'BOND'); // checkpoint after the block
  reject({ bonds: { 1: makeBond({ principalAssets: (1n << 256n) - 1n }) } }, 'BOND'); // survival overflows
  reject({ storage: [[base + 2n, BigInt(VAULT) | (1n << 200n)]] }, 'BOND'); // dirty unused bits
  reject({ storage: [[base + 11n, 5n]] }, 'BOND'); // long form for 2 bytes
  reject({ storage: [[base + 11n, 64n]] }, 'BOND'); // short form for 32 bytes
  reject({ storage: [[base + 11n, 2n * 2049n + 1n]] }, 'BOND'); // over MAX_CLAIM_PARAMS
  reject({ bonds: { 1: makeBond({ claimParams: '0x01' }) }, storage: [[base + 11n, (0x0102n << 240n) | 2n]] }, 'BOND'); // dirty padding
  reject({ storage: [[base + 11n, 2n * 64n + 1n]] }, 'SLOT'); // two data words needed, one given
});

/* ------------------------------------------------------------------ headers */

test('header shapes: every fork by presence, anything else refused', () => {
  for (const forkFields of [0, 1, 2, 5, 6]) {
    const chain = makeChain({ forkFields });
    assert.equal(verifyCertificate(certify(chain), trust(chain)).status, STATUS.PROVEN, `${forkFields} optional fields`);
    const h = decodeHeader(encodeHeader(chain.block));
    assert.equal(h.requestsHash, chain.block.requestsHash);
    assert.equal(h.baseFeePerGas, forkFields > 0 ? 7n : undefined);
  }
  const isHeaderError = (e) => e instanceof CertificateError && e.code === 'HEADER';
  for (const forkFields of [3, 4]) assert.throws(() => encodeHeader(makeChain({ forkFields }).block), isHeaderError);
  const { block } = makeChain();
  assert.throws(() => encodeHeader({ ...block, withdrawalsRoot: null }), isHeaderError); // a hole before a later field
  assert.throws(() => encodeHeader({ ...block, stateRoot: undefined }), isHeaderError);
  assert.throws(() => encodeHeader({ ...block, gasUsed: 21000 }), isHeaderError);
  assert.throws(() => certify(makeChain(), { edit: (x) => ({ ...x, block: { ...block, gasUsed: '0x5209' } }) }), isHeaderError);
  const rlp = encodeHeader(block);
  assert.throws(() => decodeHeader(Uint8Array.of(...rlp, 0)), { code: 'TRAILING' });
  const longer = makeChain();
  longer.block.extraData = '0x' + '00'.repeat(33);
  assert.equal(decodeHeader(encodeHeader(longer.block)).extraData, longer.block.extraData);
});

/* ------------------------------------------------------------------ trust */

test('never reads as verified without a trusted block hash and the expected registry address', () => {
  const chain = makeChain();
  const cert = certify(chain);
  const check = (opts, status) => {
    const v = verifyCertificate(cert, opts);
    assert.equal(v.status, status);
    assert.equal(v.verified, status === STATUS.PROVEN);
    assert.equal(v.proven === null, status !== STATUS.PROVEN);
    assert.equal(v.protocolState.basis, status === STATUS.PROVEN ? 'proven' : 'claimed');
    return v;
  };
  const trustedBlockHash = chain.block.hash;
  let v = check({}, STATUS.UNANCHORED);
  assert.equal(v.trust.blockHash, 'not-supplied');
  assert.ok(v.unproven.some((u) => u.what === 'block hash'));
  check({ expectedRegistry: REGISTRY, expectedRegistryCodehash: codeOf(REGISTRY) }, STATUS.UNANCHORED);
  v = check({ trustedBlockHash }, STATUS.UNKNOWN_REGISTRY);
  assert.ok(v.unproven.some((u) => u.what === 'registry identity'));
  v = check({ trustedBlockHash, expectedRegistryCodehash: codeOf(REGISTRY), expectedChainId: 31337n }, STATUS.UNKNOWN_REGISTRY); // the hash is right and still not enough
  assert.match(v.unproven.find((u) => u.what === 'registry identity').why, /same code can be deployed .* forged storage/);
  assert.deepEqual([v.trust.registryAddress, v.trust.registryCodehash], ['not-supplied', 'supplied']);
  v = check({ trustedBlockHash, expectedRegistry: REGISTRY }, STATUS.PROVEN);
  assert.ok(!v.unproven.some((u) => u.what === 'registry identity' || u.what === 'block hash'));
  v = check({ trustedBlockHash: trustedBlockHash.toUpperCase().replace('0X', '0x'), expectedRegistry: REGISTRY, expectedRegistryCodehash: codeOf(REGISTRY), expectedChainId: 31337n }, STATUS.PROVEN);
  const unproven = new Map(v.unproven.map((u) => [u.what, u]));
  assert.equal(unproven.get('chainId').value, 31337n);
  assert.match(unproven.get('chainId').why, /declared/);
  assert.equal(unproven.get('slashableAssets').value, null);
  assert.ok(!('chainId' in v.proven));

  const other = '0x' + 'ab'.repeat(32);
  assertInvalid(cert, trust(chain, { trustedBlockHash: other }), 'BLOCK_HASH');
  assertInvalid(cert, trust(chain, { expectedRegistryCodehash: other }), 'REGISTRY');
  assertInvalid(cert, trust(chain, { expectedRegistry: VAULT }), 'REGISTRY');
  assertInvalid(cert, trust(chain, { expectedChainId: 1n }), 'CHAIN');
});

test('genuine registry code at another address with forged storage never verifies', () => {
  // Custom init code can write any storage and then return the genuine runtime code, so code hash and proofs all hold.
  const genuine = '0x' + '1'.padStart(40, '0');
  const code = codeOf(genuine);
  const forged = makeChain({ bonds: { 1: makeBond({ createdAt: 1n, scdCheckpoint: 1n, principalAssets: 10n ** 30n }) }, codes: { [REGISTRY]: code } });
  const cert = certify(forged);
  assert.equal(cert.registryProof.codeHash, code);
  const v = verifyCertificate(cert, { trustedBlockHash: forged.block.hash, expectedRegistryCodehash: code, expectedChainId: 31337n });
  assert.deepEqual([v.status, v.verified, v.proven, v.protocolState.basis], [STATUS.UNKNOWN_REGISTRY, false, null, 'claimed']);
  const strict = { trustedBlockHash: forged.block.hash, expectedRegistry: genuine, expectedRegistryCodehash: code };
  assertInvalid(cert, strict, 'REGISTRY');
  // relabelling the file with the genuine address does not help: the account proof is for the look-alike
  assertInvalid({ ...cert, registry: genuine }, strict, /MPT|ACCOUNT/);
});

test('a malformed or misspelt option throws instead of weakening the check', () => {
  const cert = certify(makeChain());
  for (const o of [{ trustedBlockHash: '' }, { trustedBlockHash: '0x12' }, { trustedHash: '0x' + '00'.repeat(32) }, { expectedRegistry: '0x' }, { expectedRegistryCodehash: 5 }, { expectedChainId: 1 }, { expectedChainId: 0n }]) {
    assert.throws(() => verifyCertificate(cert, o), (e) => e instanceof CertificateError && e.code === 'OPTIONS', JSON.stringify(Object.keys(o)));
  }
});

/* ------------------------------------------------------------------ tampering */

test('changing any single leaf value of the file makes it invalid', () => {
  const chain = makeChain({ bonds: { 1: makeBond({ claimParams: '0x' + '22'.repeat(40) }) } });
  const cert = certify(chain);
  let edits = 0;
  const walk = (node, path) => {
    if (typeof node === 'string') {
      const variants = [];
      if (node.startsWith('0x')) {
        for (const at of new Set([2, 2 + ((node.length - 2) >> 1), node.length - 1])) variants.push(node.slice(0, at) + (node[at] === '7' ? '8' : '7') + node.slice(at + 1));
        variants.push(node + '00', node.slice(0, -2));
      } else variants.push(/^\d+$/.test(node) ? String(BigInt(node) + 1n) : node + '2');
      for (const x of variants) {
        const bad = clone(cert);
        path.slice(0, -1).reduce((o, k) => o[k], bad)[path.at(-1)] = x;
        if (path[0] === 'chainId') assert.equal(verifyCertificate(bad, trust(chain, { expectedChainId: 31337n })).failure.code, 'CHAIN'); // the only declared value
        // a reader who expects the edited address must be stopped by the account proof, not by the address comparison
        else {
          const expects = path[0] === 'registry' && /^0x[0-9a-f]{40}$/.test(x) ? { expectedRegistry: x } : {};
          assertInvalid(bad, trust(chain, expects), null, path.join('.'));
        }
        edits++;
      }
    } else for (const k of Object.keys(node)) walk(node[k], [...path, k]);
  };
  walk(cert, []);
  assert.ok(edits > 300, String(edits));
});

test('header and storage proof bytes are covered by a hash (sampled here; mpt.test.js flips every byte of a proof)', () => {
  const chain = makeChain();
  const cert = certify(chain);
  const flip = (hex, i) => hex.slice(0, 2 + 2 * i) + (parseInt(hex.slice(2 + 2 * i, 4 + 2 * i), 16) ^ 1).toString(16).padStart(2, '0') + hex.slice(4 + 2 * i);
  const { headerRlp } = cert.block;
  for (let i = 0; i < (headerRlp.length - 2) / 2; i += 5) {
    const bad = clone(cert);
    bad.block.headerRlp = flip(headerRlp, i);
    assertInvalid(bad, trust(chain), 'BLOCK_HASH');
    bad.block.hash = keccak256Hex(hexToBytes(bad.block.headerRlp)); // a forger would fix the declared hash too
    assertInvalid(bad, trust(chain), 'BLOCK_HASH');
  }
  cert.registryProof.storageProof[1].proof.forEach((node, n) => {
    for (let i = 0; i < (node.length - 2) / 2; i += 7) {
      const bad = clone(cert);
      bad.registryProof.storageProof[1].proof[n] = flip(node, i);
      assertInvalid(bad, trust(chain), 'MPT_HASH');
    }
  });
});

test('slots: missing, extra, reordered or belonging to another bond', () => {
  const chain = makeChain({ bonds: { 1: makeBond(), 2: makeBond({ principalAssets: 5n }) } });
  const cert = certify(chain);
  const two = certify(chain, { bondId: 2n });
  const edit = (f) => {
    const c = clone(cert);
    f(c, c.registryProof.storageProof);
    return c;
  };
  assertInvalid(edit((_, s) => s.pop()), trust(chain), 'SLOT');
  assertInvalid(edit((_, s) => s.splice(5)), trust(chain), 'SLOT');
  assertInvalid(edit((c) => (c.registryProof.storageProof = [])), trust(chain), 'SLOT');
  assertInvalid(edit((_, s) => s.push(s[0])), trust(chain), 'SLOT');
  assertInvalid(edit((_, s) => s.reverse()), trust(chain), 'SLOT');
  assertInvalid(edit((_, s) => (s[9] = two.registryProof.storageProof[9])), trust(chain), 'SLOT'); // principalAssets of bond 2
  assertInvalid(edit((c) => (c.bondId = '2')), trust(chain), 'SLOT');
  assertInvalid(edit((c) => (c.verifierProof = c.vaultProof)), trust(chain), 'ACCOUNT');
  assertInvalid(edit((c) => (c.vaultProof = c.verifierProof)), trust(chain), 'ACCOUNT');
  assertInvalid(edit((c) => c.verifierProof.accountProof.push(c.verifierProof.accountProof[0])), trust(chain), 'MPT_EXTRA');
  assertInvalid(edit((c) => (c.registry = VAULT)), trust(chain, { expectedRegistry: VAULT }), /MPT|ACCOUNT/);
});

test('a different block of the same chain does not verify under the trusted hash', () => {
  const now = makeChain({ bonds: { 1: makeBond({ state: 3n, shares: 0n, closedAt: 1_990n }) } });
  const before = makeChain({ number: 99n, timestamp: 1_900n });
  const stale = certify(before);
  assertInvalid(stale, trust(now), 'BLOCK_HASH');
  stale.block.hash = now.block.hash;
  assertInvalid(stale, trust(now), 'BLOCK_HASH');
  stale.block.headerRlp = bytesToHex(encodeHeader(now.block));
  stale.block.number = '100';
  stale.block.timestamp = '2000';
  assertInvalid(stale, trust(now), 'MPT_HASH');
});

/* ------------------------------------------------------------------ schema, canonical form, id */

test('strict schema: unknown or missing fields, wrong types, oversized lists', () => {
  const chain = makeChain();
  const cert = certify(chain);
  const bad = [
    (c) => (c.note = 'x'), (c) => (c.block.exporter = 'me'), (c) => (c.registryProof.storageProof[0].comment = 'x'), (c) => delete c.verifierProof, (c) => delete c.block.headerRlp,
    (c) => (c.format = 'popper-certificate/v2'), (c) => (c.bondId = '01'), (c) => (c.bondId = '-1'), (c) => (c.bondId = '0x1'), (c) => (c.bondId = (1n << 256n).toString()), (c) => (c.chainId = (1n << 64n).toString()),
    (c) => (c.registry = c.registry.toUpperCase().replace('0X', '0x')), (c) => (c.registry = '0x12'), (c) => (c.block.headerRlp = '0x' + '00'.repeat(16_385)), (c) => (c.block = []), (c) => (c.registryProof.accountProof = 'x'),
    (c) => (c.registryProof.accountProof = Array(66).fill('0x80')), (c) => (c.registryProof.accountProof[0] = '0x' + '00'.repeat(1025)), (c) => (c.registryProof.storageProof = Array(78).fill(c.registryProof.storageProof[0])),
  ];
  bad.forEach((f, i) => {
    const c = clone(cert);
    f(c);
    assertInvalid(c, trust(chain), 'SCHEMA', `edit ${i}`);
  });
  for (const c of [null, undefined, 5, true, { ...cert, bondId: 1 }, { ...cert, bondId: null }]) assertInvalid(c, trust(chain), 'CANONICAL', String(c));
  for (const c of [[], {}, 'x']) assertInvalid(c, trust(chain), 'SCHEMA', JSON.stringify(c));
});

test('canonical JSON and id: one text per certificate, independent of key order and layout', () => {
  const chain = makeChain();
  const cert = certify(chain);
  const text = canonicalJson(cert);
  assert.equal(text, canonicalJson(Object.fromEntries(Object.entries(cert).reverse())));
  assert.equal(certificateId(cert), keccak256Hex(utf8ToBytes(text)));
  assert.equal(verifyCertificate(cert, trust(chain)).certificateId, certificateId(cert));
  assert.deepEqual(parseCertificate(text), cert);
  assert.deepEqual(parseCertificate(JSON.stringify(JSON.parse(text), null, 2) + '\n'), cert); // whitespace only
  assert.equal(canonicalJson({ b: ['1', {}], a: '' }), '{"a":"","b":["1",{}]}');
  const refused = (t, code) => assert.throws(() => parseCertificate(t), (e) => e instanceof CertificateError && e.code === code, t.slice(0, 40));
  refused(text.replace('{', '{"bondId":"9",'), 'CANONICAL'); // duplicate key
  refused(JSON.stringify(Object.fromEntries(Object.entries(JSON.parse(text)).reverse())), 'CANONICAL'); // unsorted
  refused('{"a":"\\u0041"}', 'CANONICAL');
  refused('{"a":1}', 'CANONICAL');
  refused('{"a":1.5}', 'CANONICAL');
  refused('{"a":"b c"}', 'CANONICAL');
  refused('{"a":"\u00e9"}', 'CANONICAL');
  refused('['.repeat(5_000) + ']'.repeat(5_000), 'CANONICAL');
  refused('{"a":null}', 'CANONICAL');
  refused('{', 'INPUT');
  refused('"' + 'a'.repeat(MAX_CERTIFICATE_CHARS) + '"', 'SIZE');
  assert.throws(() => parseCertificate(Buffer.from(text)), { code: 'INPUT' });
  assertInvalid(parseCertificate('{"__proto__":{"format":"x"}}'), {}, 'SCHEMA');
});

test('the builder takes nothing but proofs from the RPC and refuses answers that do not prove themselves', () => {
  const chain = makeChain();
  const honest = certify(chain);
  const lied = certify(chain, { edit: (x) => {
    x.registryProof.storageProof.forEach((s) => (s.value = '0x1'));
    return { ...x, registryProof: { ...x.registryProof, codeHash: '0x1', storageHash: '0x2' } };
  } });
  assert.equal(certificateId(lied), certificateId(honest));
  // clients that list nodes already embedded in their parent, upper-case hex and quantity-style keys: same file
  const noisy = certify(chain, { edit: (x) => {
    x.registryProof.storageProof.forEach((s) => {
      s.proof = [...s.proof.map((n) => '0x' + n.slice(2).toUpperCase()), '0xc22001'];
      s.key = '0x' + BigInt(s.key).toString(16);
    });
    return x;
  } });
  assert.equal(certificateId(noisy), certificateId(honest));
  const broken = [
    (x) => x.registryProof.storageProof.pop(), (x) => (x.registryProof.accountProof = []), (x) => (x.registryProof.accountProof = null), (x) => (x.registryProof.storageProof[3].proof[0] = 'zz'),
    (x) => (x.registryProof.storageProof[3].key = 3), (x) => (x.registryProof.storageProof = null), (x) => (x.verifierProof = {}), (x) => (x.verifierProof = x.vaultProof), (x) => (x.block = { ...x.block, hash: '0x' + '00'.repeat(32) }),
  ];
  broken.forEach((f, i) => assert.throws(() => certify(chain, { edit: (x) => (f(x), x) }), /./, `broken ${i}`));
});
