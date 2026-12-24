// mpt.test.js - Merkle-Patricia proofs. The reference trie builder (helpers/fake-chain.js) is first checked against known roots
// of the Ethereum trie tests; proofs made from it are then verified, for present and absent keys, and tampered with.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { verifyMptProof, verifyAccountProof, verifyStorageProof, MptError, EMPTY_TRIE_ROOT, EMPTY_CODE_HASH } from '../js/mpt.js';
import { encodeRlp, decodeRlp, uintToRlpBytes, RlpError } from '../js/rlp.js';
import { keccak256, keccak256Hex } from '../js/keccak.js';
import { hexToBytes, bytesToHex, bigintToBytes, utf8ToBytes } from '../js/bytes.js';
import { Trie, hexPrefix } from './helpers/fake-chain.js';

const b = (s) => (s.startsWith('0x') ? hexToBytes(s) : utf8ToBytes(s));
const trie = (o) => new Trie(Object.entries(o).map(([k, v]) => [b(k), b(v)]));
const code = (...c) => (e) => e instanceof MptError && c.includes(e.code);

const TRIES = {
  dogs: [{ do: 'verb', dog: 'puppy', doge: 'coin', horse: 'stallion' }, '0x5991bb8c6514148a29db676a14ac506cd2cd5775ace63c30a4fe457715e9ac84'],
  singleItem: [{ A: 'a'.repeat(50) }, '0xd23786fb4a010da3ce639d66d5e904a11dbc02746d1ce25029e53290cabf28ab'],
  foo: [{ foo: 'bar', food: 'bass' }, '0x17beaa1648bafa633cda809c90c04af50fc8aed3cb40d16efbddee6fdf63c4c3'],
  smallValues: [{ be: 'e', dog: 'puppy', bed: 'd' }, '0x3f67c7a47520f79faa29255d2d3c084a7a6df0453116ed7232ff10277a8be68b'],
  testy: [{ test: 'test', te: 'testy' }, '0x8452568af70d8d140f58d941338542f645fcca50094b20f3c3d8c3df49337928'],
  hex: [{ '0x0045': '0x0123456789', '0x4500': '0x9876543210' }, '0x285505fcabe84badc8aa310e2aae17eddc7d120aabec8a476902c8184b3a3503'],
};

test('known roots: the reference builder agrees with the Ethereum trie tests', () => {
  for (const [name, [entries, root]] of Object.entries(TRIES)) assert.equal(trie(entries).root, root, name);
  assert.equal(new Trie([]).root, EMPTY_TRIE_ROOT);
  assert.equal(EMPTY_TRIE_ROOT, '0x56e81f171bcc55a6ff8345e692c0f86e5b48e01b996cadc001622fb5e363b421');
  assert.equal(EMPTY_CODE_HASH, '0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470');
});

test('inclusion of every key and exclusion of near misses (branch, extension, leaf, embedded nodes)', () => {
  let embedded = false;
  for (const [name, [entries]] of Object.entries(TRIES)) {
    const t = trie(entries);
    for (const [k, v] of Object.entries(entries)) {
      const proof = t.prove(b(k));
      assert.deepEqual(verifyMptProof(t.root, b(k), proof), b(v), `${name}: ${k}`);
      embedded ||= proof.some((n) => decodeRlp(n).some(Array.isArray));
    }
    const absent = ['d', 'dof', 'dogf', 'doges', 'horsf', 'cat', 'B', 'fo', 'foods', 'b', 'bee', 'tes', 'tesu', '0x0046', '0x45', '0x4501'].filter((k) => !(k in entries));
    for (const k of absent) assert.equal(verifyMptProof(t.root, b(k), t.prove(b(k))), null, `${name}: ${k} is absent`);
  }
  assert.ok(embedded, 'the vectors include nodes embedded in their parent');
  assert.equal(verifyMptProof(EMPTY_TRIE_ROOT, b('x'), []), null);
  assert.equal(verifyMptProof(EMPTY_TRIE_ROOT, b('x'), [Uint8Array.of(0x80)]), null);
  assert.throws(() => verifyMptProof(EMPTY_TRIE_ROOT, b('x'), [Uint8Array.of(0x80), Uint8Array.of(0x80)]), code('EXTRA'));
});

const slotTrie = (n) => new Trie(Array.from({ length: n }, (_, i) => [keccak256(bigintToBytes(BigInt(i), 32)), encodeRlp(uintToRlpBytes(BigInt(i) * 1_000_003n + 1n))]));

test('storage and account proofs: values, absent slots, absent accounts', () => {
  const t = slotTrie(300);
  for (const i of [0n, 1n, 17n, 299n]) assert.equal(verifyStorageProof(t.root, i, t.prove(keccak256(bigintToBytes(i, 32)))), i * 1_000_003n + 1n);
  for (const i of [300n, (1n << 256n) - 1n]) assert.equal(verifyStorageProof(t.root, i, t.prove(keccak256(bigintToBytes(i, 32)))), 0n);
  const address = '0x' + '7e'.repeat(20);
  const account = (fields) => new Trie([[keccak256(hexToBytes(address)), encodeRlp(fields)], [keccak256(b('other')), b('x')]]);
  const good = [uintToRlpBytes(3n), uintToRlpBytes(9n), hexToBytes(t.root), hexToBytes(EMPTY_CODE_HASH)];
  const read = (fields, a = address) => {
    const s = account(fields);
    return verifyAccountProof(s.root, a, s.prove(keccak256(hexToBytes(a))));
  };
  assert.deepEqual(read(good), { nonce: 3n, balance: 9n, storageHash: t.root, codeHash: EMPTY_CODE_HASH });
  assert.equal(read(good, '0x' + '7f'.repeat(20)), null);
  assert.throws(() => read(good.slice(0, 3)), code('VALUE'));
  assert.throws(() => read([...good, good[0]]), code('VALUE'));
  assert.throws(() => read([good[0], good[1], good[2].slice(1), good[3]]), code('VALUE'));
  assert.throws(() => read([hexToBytes('0x0003'), good[1], good[2], good[3]]), RlpError);
  // anvil keeps a slot that was set to zero as a leaf holding RLP 0x80; it still means zero
  const z = new Trie([[keccak256(bigintToBytes(1n, 32)), Uint8Array.of(0x80)]]);
  assert.equal(verifyStorageProof(z.root, 1n, z.prove(keccak256(bigintToBytes(1n, 32)))), 0n);
});

test('tampering: any flipped byte, missing, extra, repeated or reordered node is an error, for present and absent keys', () => {
  const t = slotTrie(300);
  for (const slot of [17n, 1_000n]) {
    const key = keccak256(bigintToBytes(slot, 32));
    const proof = t.prove(key);
    assert.ok(proof.length >= 2);
    for (let n = 0; n < proof.length; n++) {
      for (let i = 0; i < proof[n].length; i++) {
        const bad = proof.map((x) => x.slice());
        bad[n][i] ^= 1 << (i % 8);
        assert.throws(() => verifyMptProof(t.root, key, bad), code('HASH'), `node ${n} byte ${i}`);
      }
      assert.throws(() => verifyMptProof(t.root, key, proof.filter((_, i) => i !== n)), code('HASH', 'MISSING'));
    }
    const other = t.prove(keccak256(bigintToBytes(5n, 32))).at(-1);
    assert.throws(() => verifyMptProof(t.root, key, [...proof, other]), code('EXTRA'));
    assert.throws(() => verifyMptProof(t.root, key, [...proof, proof[0]]), code('EXTRA'));
    assert.throws(() => verifyMptProof(t.root, key, [proof[0], ...proof]), code('HASH'));
    assert.throws(() => verifyMptProof(t.root, key, [...proof].reverse()), code('HASH'));
    assert.throws(() => verifyMptProof(t.root, key, []), code('MISSING'));
    // a valid proof answers for its own key only
    assert.throws(() => verifyMptProof(t.root, keccak256(bigintToBytes(5n, 32)), proof), MptError);
  }
});

test('malformed nodes are refused even when their hash matches', () => {
  const key = Uint8Array.of(0x12, 0x34);
  const run = (node) => {
    const raw = node instanceof Uint8Array ? node : encodeRlp(node);
    return () => verifyMptProof(keccak256Hex(raw), key, [raw]);
  };
  const e = new Uint8Array(0);
  const v = b('value');
  const branch = (child, value = e) => [e, child, ...Array(14).fill(e), value];
  assert.deepEqual(run([hexPrefix([1, 2, 3, 4], true), v])(), v);
  assert.throws(run([hexPrefix([1, 2, 3, 4], true), e]), code('NODE')); // leaf without a value
  assert.throws(run([Uint8Array.of(0x40, 0x12, 0x34), v]), code('NODE')); // unknown flag
  assert.throws(run([Uint8Array.of(0x21, 0x12, 0x34), v]), code('NODE')); // dirty padding nibble
  assert.throws(run([e, v]), code('NODE'));
  assert.throws(run([[v], v]), code('NODE'));
  assert.throws(run([hexPrefix([], false), new Uint8Array(32)]), code('NODE')); // empty extension
  assert.throws(run([hexPrefix([1], false), e]), code('NODE'));
  assert.throws(run([v, v, v]), code('NODE'));
  assert.throws(run(encodeRlp(v)), code('NODE')); // a string, not a list
  assert.throws(run(branch(new Uint8Array(31).fill(1))), code('NODE')); // neither empty nor a hash
  assert.throws(run(branch([hexPrefix([2, 3, 4], true), new Uint8Array(32).fill(1)])), code('NODE')); // embedded although >= 32 bytes
  assert.throws(run(branch(e, [v])), code('NODE'));
  assert.throws(run(Uint8Array.of(0xc2, 0x81, 0x01)), RlpError); // non-canonical RLP
  assert.throws(run(new Uint8Array(1025)), code('NODE'));
  for (const [root, k, p] of [['0x12', key, []], [EMPTY_TRIE_ROOT, e, []], [EMPTY_TRIE_ROOT, new Uint8Array(33), []], [EMPTY_TRIE_ROOT, key, ['0x80']], [EMPTY_TRIE_ROOT, key, null], [EMPTY_TRIE_ROOT, key, Array(66).fill(v)]]) {
    assert.throws(() => verifyMptProof(root, k, p), code('INPUT'));
  }
  assert.equal(bytesToHex(hexPrefix([1, 2, 3], false)), '0x1123');
});
