// block-anchor.test.js - older block hashes derived from one trusted hash: parent chains, the EIP-2935 history contract, anchor
// files, and the hostile versions of each. Chains and tries come from helpers/fake-chain.js.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeChain, makeBond, REGISTRY, Trie } from './helpers/fake-chain.js';
import { bytesToHex, hexToBytes, bigintToBytes } from '../js/bytes.js';
import { keccak256, keccak256Hex } from '../js/keccak.js';
import { encodeRlp, uintToRlpBytes } from '../js/rlp.js';
import { EMPTY_CODE_HASH, EMPTY_TRIE_ROOT } from '../js/mpt.js';
import * as certificate from '../js/certificate.js';
import {
  ANCHOR_FORMAT, AnchorError, HISTORY_CONTRACT, HISTORY_SPEC_CODE_HASH, HISTORY_WINDOW, MAX_ANCHOR_CHARS, MAX_ANCHOR_HEADERS, MAX_ANCHOR_HEADER_BYTES,
  anchorSource, buildAnchor, deriveByHistoryContract, deriveByParentChain, historySlot, parseAnchor, verifyAnchor,
} from '../js/block-anchor.js';

const { canonicalJson, encodeHeader } = certificate;
const quantity = (n) => '0x' + n.toString(16);
const rlpOf = (block) => bytesToHex(encodeHeader(block));
const hashOf = (rlp) => keccak256Hex(hexToBytes(rlp));

/** `count` linked headers on top of `base` (a makeChain block), newest first. `edit(block, i)` may spoil the i-th block above it. */
function linked(base, count, edit = (b) => b) {
  const out = [rlpOf(base)];
  for (let i = 1; i <= count; i++) {
    const number = quantity(BigInt(base.number) + BigInt(i));
    out.unshift(rlpOf(edit({ ...base, number, parentHash: hashOf(out[0]) }, i)));
  }
  return out;
}
const base = makeChain().block; // block 100
const headers = linked(base, 5); // 105 .. 100
const top = hashOf(headers[0]);
const derive = (list, trustedBlockHash = list.length ? hashOf(list[0]) : top) => deriveByParentChain({ trustedBlockHash, headers: list });
const refused = (r, code) => {
  assert.equal(r.ok, false);
  assert.equal(r.code, code, r.message);
  assert.deepEqual(Object.keys(r).sort(), ['code', 'message', 'ok'], 'a refusal carries no hash');
};

test('the certificate module still exports what this module needs', () => {
  for (const name of ['decodeHeader', 'encodeHeader', 'canonicalJson', 'CertificateError', 'verifyCertificate']) {
    assert.equal(typeof certificate[name], 'function', `certificate.js no longer exports ${name}`);
  }
  assert.throws(() => certificate.decodeHeader(Uint8Array.of(0xc0)), certificate.CertificateError);
});

test('parent chain: the oldest header is derived, for every known header shape', () => {
  assert.deepEqual(derive(headers), { ok: true, kind: 'PARENT_CHAIN', blockHash: base.hash, blockNumber: 100n, depth: 5, from: { number: 105n, hash: top } });
  assert.equal(derive(headers, '0x' + top.slice(2).toUpperCase()).blockHash, base.hash);
  assert.deepEqual(derive([headers[0]]), { ok: true, kind: 'PARENT_CHAIN', blockHash: top, blockNumber: 105n, depth: 0, from: { number: 105n, hash: top } });
  for (const forkFields of [0, 1, 2, 5, 6]) {
    const b = makeChain({ forkFields }).block;
    assert.equal(derive(linked(b, 3)).blockHash, b.hash, `${forkFields} fork fields`);
  }
  const genesis = makeChain({ number: 0n }).block;
  assert.equal(derive(linked(genesis, 1)).blockNumber, 0n);
});

test('parent chain: a derived hash verifies a certificate made at the older block, any other hash does not', () => {
  const chain = makeChain({ bonds: { 1: makeBond() } });
  const bond = chain.bonds[1];
  const slots = certificate.certificateSlots(1n, 32).map((s) => bytesToHex(bigintToBytes(s, 32)));
  const cert = certificate.buildCertificate({
    chainId: 1n, registry: REGISTRY, bondId: 1n, block: chain.block, registryProof: chain.getProof(REGISTRY, slots),
    verifier: bond.verifier, verifierProof: chain.getProof(bond.verifier), vault: bond.vault, vaultProof: null,
  });
  const list = linked(chain.block, 4);
  const good = derive(list);
  const verify = (trustedBlockHash) => certificate.verifyCertificate(cert, { trustedBlockHash, expectedRegistry: REGISTRY, expectedChainId: 1n }).status;
  assert.equal(verify(good.blockHash), certificate.STATUS.PROVEN);
  assert.equal(verify(good.from.hash), certificate.STATUS.INVALID);
  assert.equal(verify(derive(list.slice(0, -1)).blockHash), certificate.STATUS.INVALID);
});

test('parent chain: wrong trusted hash, gaps, reordering, duplicates and foreign headers are refused', () => {
  refused(derive(headers, base.hash), 'HASH');
  refused(derive(headers, '0x' + '00'.repeat(32)), 'HASH');
  refused(derive(headers.slice(1), top), 'HASH');
  refused(derive(headers.filter((_, i) => i !== 2)), 'LINK'); // gap
  refused(derive([headers[0], headers[2], headers[1], ...headers.slice(3)]), 'LINK'); // reordered
  refused(derive([...headers].reverse()), 'LINK');
  refused(derive([headers[0], headers[0], ...headers.slice(1)]), 'LINK'); // duplicate
  refused(derive([...headers, headers.at(-1)]), 'LINK');
  const foreign = linked(makeChain({ timestamp: 2_001n }).block, 5);
  refused(derive([...headers.slice(0, 3), ...foreign.slice(3)]), 'LINK');
  refused(derive(linked(base, 3, (b, i) => (i === 2 ? { ...b, parentHash: '0x' + '01'.repeat(32) } : b))), 'LINK'); // wrong parent
  // one flipped bit in any header, the last one included
  for (const i of headers.keys()) {
    const bad = [...headers];
    bad[i] = bad[i].slice(0, -1) + (bad[i].endsWith('0') ? '1' : '0');
    refused(derive(bad, top), i === 0 ? 'HASH' : 'LINK');
  }
});

test('parent chain: numbers must go down by exactly one even when the hashes link', () => {
  for (const number of ['0x64', '0x65', '0x67', '0x0', '0xffffffffffffffff']) {
    refused(derive(linked(base, 2, (b, i) => (i === 2 ? { ...b, number } : b))), 'NUMBER');
  }
});

test('parent chain: size caps and malformed input', () => {
  refused(derive([]), 'EMPTY');
  refused(derive(Array(MAX_ANCHOR_HEADERS + 1).fill(headers[0])), 'TOO_LONG');
  refused(derive(Array(600).fill('0x' + '00'.repeat(MAX_ANCHOR_HEADER_BYTES)), top), 'TOO_LONG'); // few headers, too much text
  refused(derive(['0x' + '00'.repeat(MAX_ANCHOR_HEADER_BYTES + 1)], top), 'RLP');
  for (const junk of ['', '0x0', '0xzz', headers[0].slice(2), null, 7, {}, [headers[0]]]) refused(derive([junk], top), 'RLP');
  // data that hashes to the trusted hash but is not a header: empty, a list of nothing, trailing bytes, 22 fields
  for (const raw of ['0x', '0xc0', '0x80', headers[0] + '00', bytesToHex(encodeRlp(Array(22).fill(new Uint8Array(32))))]) refused(derive([raw]), 'RLP');
  for (const trustedBlockHash of [undefined, null, '', '0x12', top.slice(2), top + '00', 5n]) refused(deriveByParentChain({ trustedBlockHash, headers }), 'INPUT');
  for (const list of [undefined, null, headers[0], { length: 1, 0: headers[0] }]) refused(deriveByParentChain({ trustedBlockHash: top, headers: list }), 'INPUT');
  refused(deriveByParentChain(), 'INPUT');
});

test('parent chain: a full-length list is accepted', () => {
  const list = linked(base, MAX_ANCHOR_HEADERS - 1);
  assert.deepEqual([derive(list).blockHash, derive(list).depth], [base.hash, 8191]);
});

/* ------------------------------------------------------------------ history contract */

const word = (v) => bigintToBytes(v, 32);
const TARGET_HASH = '0x' + '9a'.repeat(32);

/** Header and proofs of a block whose state has a history contract with `slots` ([slot, value] pairs). */
function historyCase({ number = 20_000n, target = 19_000n, slots, code = HISTORY_SPEC_CODE_HASH, present = true, proveSlot } = {}) {
  const filler = Array.from({ length: 50 }, (_, i) => [BigInt(i), BigInt(i) + 1n]);
  const stored = new Map([...filler, ...(slots ?? [[target % 8191n, BigInt(TARGET_HASH)]])]);
  const storage = new Trie([...stored].filter(([, v]) => v !== 0n).map(([k, v]) => [keccak256(word(k)), encodeRlp(uintToRlpBytes(v))]));
  const account = (root, codeHash) => encodeRlp([uintToRlpBytes(1n), uintToRlpBytes(0n), hexToBytes(root), hexToBytes(codeHash)]);
  const others = Array.from({ length: 20 }, (_, i) => [keccak256(bigintToBytes(BigInt(i + 1), 20)), account(EMPTY_TRIE_ROOT, EMPTY_CODE_HASH)]);
  const key = keccak256(hexToBytes(HISTORY_CONTRACT));
  const state = new Trie([...others, ...(present ? [[key, account(storage.root, code)]] : [])]);
  const headerRlp = rlpOf({ ...base, number: quantity(number), stateRoot: state.root });
  return {
    trustedBlockHash: hashOf(headerRlp), headerRlp, targetBlockNumber: target, expectedHistoryCodeHash: HISTORY_SPEC_CODE_HASH,
    accountProof: state.prove(key).map(bytesToHex), storageProof: storage.prove(keccak256(word(proveSlot ?? target % 8191n))).map(bytesToHex),
  };
}

test('history contract: constants are those of EIP-2935', () => {
  assert.equal(HISTORY_CONTRACT, '0x0000F90827F1C53a10cb7A02335B175320002935'.toLowerCase());
  assert.equal(HISTORY_WINDOW, 8191n);
  // runtime part of the deployment transaction's input
  const runtime = '0x3373fffffffffffffffffffffffffffffffffffffffe14604657602036036042575f35600143038111604257611fff81430311604257611fff9006545f5260205ff35b5f5ffd5b5f35611fff60014303065500';
  assert.equal(HISTORY_SPEC_CODE_HASH, keccak256Hex(hexToBytes(runtime)));
  // the EIP's own examples: genesis goes to slot 0, block 31 to slot 31
  assert.deepEqual([0n, 31n, 8190n, 8191n, 8192n].map(historySlot), [0n, 31n, 8190n, 0n, 1n]);
});

test('history contract: a stored hash is derived, at both ends of the window', () => {
  const c = historyCase();
  assert.deepEqual(deriveByHistoryContract(c), {
    ok: true, kind: 'HISTORY_CONTRACT', blockHash: TARGET_HASH, blockNumber: 19_000n, depth: 1000, from: { number: 20_000n, hash: c.trustedBlockHash },
  });
  for (const target of [19_999n, 20_000n - 8191n]) assert.equal(deriveByHistoryContract(historyCase({ target })).blockHash, TARGET_HASH);
  const short = '0x' + '00'.repeat(2) + '9a'.repeat(30); // a hash with leading zeros keeps its 32 bytes
  assert.equal(deriveByHistoryContract(historyCase({ slots: [[19_000n % 8191n, BigInt(short)]] })).blockHash, short);
});

test('history contract: targets outside the ring are refused although their slot holds a hash', () => {
  for (const target of [20_000n, 20_001n, 20_000n - 8192n, 0n]) refused(deriveByHistoryContract(historyCase({ target })), 'WINDOW');
});

test('history contract: other code, no code, no account, an empty slot', () => {
  refused(deriveByHistoryContract(historyCase({ code: keccak256Hex(Uint8Array.of(1)) })), 'CODE');
  refused(deriveByHistoryContract(historyCase({ code: EMPTY_CODE_HASH })), 'CODE');
  refused(deriveByHistoryContract(historyCase({ present: false })), 'ACCOUNT');
  refused(deriveByHistoryContract(historyCase({ slots: [] })), 'NOT_STORED');
  // the expected code hash has no default, not even the one of the EIP
  for (const expectedHistoryCodeHash of [undefined, null, '', '0x']) refused(deriveByHistoryContract({ ...historyCase(), expectedHistoryCodeHash }), 'INPUT');
});

test('history contract: proofs for another slot, another state or with edited nodes are refused', () => {
  const c = historyCase();
  refused(deriveByHistoryContract(historyCase({ proveSlot: 7n })), 'PROOF');
  refused(deriveByHistoryContract({ ...c, targetBlockNumber: 19_001n }), 'PROOF');
  refused(deriveByHistoryContract({ ...c, storageProof: historyCase({ slots: [[19_000n % 8191n, 5n]] }).storageProof }), 'PROOF');
  refused(deriveByHistoryContract({ ...c, accountProof: historyCase({ slots: [] }).accountProof }), 'PROOF');
  for (const name of ['accountProof', 'storageProof']) {
    refused(deriveByHistoryContract({ ...c, [name]: [] }), 'PROOF');
    refused(deriveByHistoryContract({ ...c, [name]: c[name].slice(0, -1) }), 'PROOF');
    refused(deriveByHistoryContract({ ...c, [name]: [...c[name], c[name][0]] }), 'PROOF');
    for (const bad of [undefined, 'x', [null], ['0x0'], ['0x' + '00'.repeat(1025)], Array(66).fill('0x')]) refused(deriveByHistoryContract({ ...c, [name]: bad }), 'INPUT');
  }
  refused(deriveByHistoryContract({ ...c, trustedBlockHash: top }), 'HASH');
  refused(deriveByHistoryContract({ ...c, headerRlp: '0xc0', trustedBlockHash: hashOf('0xc0') }), 'RLP');
  for (const targetBlockNumber of [undefined, 19_000, '19000', -1n]) refused(deriveByHistoryContract({ ...c, targetBlockNumber }), 'INPUT');
  refused(deriveByHistoryContract(), 'INPUT');
});

/* ------------------------------------------------------------------ anchor files */

const anchor = buildAnchor({ chainId: 8453n, headers });
const text = canonicalJson(anchor);

test('anchor file: build, parse, verify, and the source note for a report', () => {
  assert.equal(anchor.format, ANCHOR_FORMAT);
  assert.deepEqual([anchor.from, anchor.to], [{ hash: top, number: '105' }, { hash: base.hash, number: '100' }]);
  for (const t of [text, text + '\n', JSON.stringify(anchor, null, 2)]) {
    const r = verifyAnchor(parseAnchor(t), { trustedBlockHash: top });
    assert.deepEqual([r.ok, r.blockHash, r.blockNumber, r.declaredChainId], [true, base.hash, 100n, 8453n]);
    assert.deepEqual(JSON.parse(JSON.stringify(anchorSource(r))), { kind: 'PARENT_CHAIN', fromNumber: '105', fromHash: top, depth: 5 });
  }
  assert.throws(() => anchorSource(verifyAnchor(anchor, { trustedBlockHash: base.hash })), AnchorError);
});

test('anchor file: the hashes it declares are never trusted', () => {
  refused(verifyAnchor(anchor), 'INPUT'); // no trusted hash given: from.hash is no substitute
  refused(verifyAnchor(anchor, { trustedBlockHash: '0x' + '11'.repeat(32) }), 'HASH');
  const with_ = (over) => verifyAnchor({ ...anchor, ...over }, { trustedBlockHash: top });
  refused(with_({ to: { ...anchor.to, hash: '0x' + '22'.repeat(32) } }), 'MISMATCH');
  refused(with_({ to: { ...anchor.to, number: '99' } }), 'MISMATCH');
  refused(with_({ from: { ...anchor.from, number: '106' } }), 'MISMATCH');
  refused(with_({ from: { ...anchor.from, hash: base.hash } }), 'MISMATCH');
  refused(with_({ headers: headers.slice(0, -1) }), 'MISMATCH');
  refused(with_({ headers: 'x' }), 'INPUT');
});

test('anchor file: strict schema and strict JSON', () => {
  const bad = [
    null, [], 'x', {}, { ...anchor, extra: '1' }, { ...anchor, format: 'popper-block-anchor/v2' }, { ...anchor, chainId: '01' }, { ...anchor, chainId: '18446744073709551616' },
    { ...anchor, from: { ...anchor.from, x: '1' } }, { ...anchor, from: null }, { ...anchor, to: { hash: base.hash } }, { ...anchor, to: { ...anchor.to, number: '0x64' } },
    { ...anchor, to: { ...anchor.to, hash: base.hash.toUpperCase().replace('0X', '0x') } },
    { ...anchor, chainId: '0' }, { ...anchor, headers: [headers[0].toUpperCase().replace('0X', '0x'), ...headers.slice(1)] }, // buildAnchor never writes either
  ];
  for (const a of bad) refused(verifyAnchor(a, { trustedBlockHash: top }), 'FORMAT');
  const rejects = (t, code) => assert.throws(() => parseAnchor(t), (e) => e instanceof AnchorError && e.code === code && !e.message.includes('SENTINEL'));
  rejects('SENTINEL', 'FORMAT');
  rejects(text.replace('"chainId"', '"chainId":"1","chainId"'), 'FORMAT'); // duplicate key
  rejects(text.replace('"8453"', '8453'), 'FORMAT'); // number
  rejects(text.replace('8453', '\\u0038453'), 'FORMAT'); // escape
  rejects(JSON.stringify({ to: anchor.to, ...anchor }), 'FORMAT'); // unsorted
  rejects('['.repeat(100_000) + ']'.repeat(100_000), 'FORMAT');
  rejects(' '.repeat(MAX_ANCHOR_CHARS + 1), 'TOO_LONG');
  rejects(undefined, 'INPUT');
});

test('anchor file: only headers that link up are ever built into one', () => {
  const code = (c) => (e) => e instanceof AnchorError && e.code === c;
  assert.throws(() => buildAnchor({ chainId: 1n, headers: [headers[0], headers[2]] }), code('LINK'));
  assert.throws(() => buildAnchor({ chainId: 1n, headers: [] }), code('EMPTY'));
  for (const chainId of [0n, -1n, 1, 1n << 64n]) assert.throws(() => buildAnchor({ chainId, headers }), code('INPUT'));
});
