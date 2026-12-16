// keccak.test.js - Keccak-256 known-answer tests. Vectors verified against `cast keccak` (Foundry).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { keccak256, keccak256Hex } from '../js/keccak.js';
import { utf8ToBytes, hexToBytes } from '../js/bytes.js';

const k = (s) => keccak256Hex(utf8ToBytes(s));

test('empty input (Keccak, not NIST SHA3)', () => {
  assert.equal(k(''), '0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470');
  // NIST SHA3-256("") is a7ffc6f8...; make sure we are not producing it.
  assert.notEqual(k(''), '0xa7ffc6f8bf1ed76651c14756a061d662f580ff4de43b49fa82d80a4b80f8434a');
});

test('abc and the quick brown fox', () => {
  assert.equal(k('abc'), '0x4e03657aea45a94fc7d47ba826c8d667c0d1e6e33a64a036ec44f58fa12d6c45');
  assert.equal(
    k('The quick brown fox jumps over the lazy dog'),
    '0x4d741b6f1eb29cb2a9b9911c82f56fa8d73b04959d3d9d222895df6c0b28aa15',
  );
});

test('rate-boundary lengths of "a" (135, 136, 137) and 200 bytes', () => {
  assert.equal(k('a'.repeat(135)), '0x34367dc248bbd832f4e3e69dfaac2f92638bd0bbd18f2912ba4ef454919cf446');
  assert.equal(k('a'.repeat(136)), '0xa6c4d403279fe3e0af03729caada8374b5ca54d8065329a3ebcaeb4b60aa386e');
  assert.equal(k('a'.repeat(137)), '0xd869f639c7046b4929fc92a4d988a8b22c55fbadb802c0c66ebcd484f1915f39');
});

test('200-byte input', () => {
  assert.equal(k('a'.repeat(200)), '0x96ea54061def936c4be90b518992fdc6f12f535068a256229aca54267b4d084d');
});

test('protocol domain string', () => {
  assert.equal(k('POPPER/Commit/v1'), '0xb09446441f778c04911c0e58b764cb03a1249a8e6a91b48f5073696039a0a550');
});

test('all 256 byte values, and that block repeated 5 times', () => {
  const all = new Uint8Array(256).map((_, i) => i);
  assert.equal(keccak256Hex(all), '0xdc924469b334aed2a19fac7252e9961aea41f8d91996366029dbe0884229bf36');
  const five = new Uint8Array(1280).map((_, i) => i % 256);
  assert.equal(keccak256Hex(five), '0x9d1ff092a1e205a727a9d8ff51db9d07399185e733560cf9107ae14b77d3a080');
});

test('cast-generated vectors across padding boundaries', () => {
  const fx = JSON.parse(readFileSync(new URL('./fixtures/keccak-vectors.json', import.meta.url), 'utf8'));
  for (const v of fx.vectors) {
    const data = new Uint8Array(v.len).map((_, i) => (i * 7 + 3) % 251);
    assert.equal(keccak256Hex(data), v.hash, 'length ' + v.len);
  }
});

test('input is not mutated; output is 32 bytes; rejects non-bytes', () => {
  const d = hexToBytes('0x010203');
  const copy = d.slice();
  const out = keccak256(d);
  assert.equal(out.length, 32);
  assert.deepEqual(d, copy);
  assert.throws(() => keccak256('abc'), TypeError);
});
