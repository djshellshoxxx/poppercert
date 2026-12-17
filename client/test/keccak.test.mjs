import test from 'node:test';
import assert from 'node:assert/strict';
import { keccak256, utf8, toHex, selector, fromHex } from '../js/keccak.js';

test('keccak256 known vectors', () => {
  assert.equal(toHex(keccak256(new Uint8Array())), '0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470');
  assert.equal(toHex(keccak256(utf8('abc'))), '0x4e03657aea45a94fc7d47ba826c8d667c0d1e6e33a64a036ec44f58fa12d6c45');
  assert.equal(toHex(keccak256(utf8('The quick brown fox jumps over the lazy dog'))), '0x4d741b6f1eb29cb2a9b9911c82f56fa8d73b04959d3d9d222895df6c0b28aa15');
});

test('keccak256 crosses the 136-byte rate boundary', () => {
  // n bytes of 0x61; expected values produced by `cast keccak`.
  const vec = {
    135: '0x34367dc248bbd832f4e3e69dfaac2f92638bd0bbd18f2912ba4ef454919cf446',
    136: '0xa6c4d403279fe3e0af03729caada8374b5ca54d8065329a3ebcaeb4b60aa386e',
    137: '0xd869f639c7046b4929fc92a4d988a8b22c55fbadb802c0c66ebcd484f1915f39',
  };
  for (const [n, want] of Object.entries(vec)) {
    assert.equal(toHex(keccak256(new Uint8Array(Number(n)).fill(0x61))), want, `len ${n}`);
  }
});

test('selectors match the Solidity ABI', () => {
  assert.equal(selector('transfer(address,uint256)'), '0xa9059cbb');
  assert.equal(selector('balanceOf(address)'), '0x70a08231');
});

test('hex round trip and validation', () => {
  assert.equal(toHex(fromHex('0x00ff10')), '0x00ff10');
  assert.throws(() => fromHex('0xabc'));
  assert.throws(() => fromHex('0xzz'));
});
