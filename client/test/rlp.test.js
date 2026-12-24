// rlp.test.js - strict RLP: the usual Ethereum RLP vectors (valid and invalid), limits, integers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decodeRlp, encodeRlp, uintToRlpBytes, rlpBytesToUint, RlpError } from '../js/rlp.js';
import { hexToBytes, bytesToHex, utf8ToBytes } from '../js/bytes.js';

const h = (s) => hexToBytes('0x' + s);
const enc = (x) => bytesToHex(encodeRlp(x)).slice(2);
const code = (c) => (e) => e instanceof RlpError && e.code === c;
const item = (x) => (Array.isArray(x) ? x.map(item) : typeof x === 'string' ? utf8ToBytes(x) : typeof x === 'number' ? uintToRlpBytes(BigInt(x)) : x);
const LOREM = 'Lorem ipsum dolor sit amet, consectetur adipisicing elit';

test('valid vectors encode and decode both ways', () => {
  const vectors = [
    ['', '80'], [h('00'), '00'], [h('01'), '01'], [h('7f'), '7f'], [h('80'), '8180'], ['dog', '83646f67'],
    ['Lorem ipsum dolor sit amet, consectetur adipisicing eli', 'b7' + bytesToHex(utf8ToBytes(LOREM.slice(0, 55))).slice(2)],
    [LOREM, 'b838' + bytesToHex(utf8ToBytes(LOREM)).slice(2)],
    [0, '80'], [1, '01'], [16, '10'], [79, '4f'], [127, '7f'], [128, '8180'], [1000, '8203e8'], [100000, '830186a0'],
    [uintToRlpBytes((1n << 256n) - 1n), 'a0' + 'ff'.repeat(32)],
    [[], 'c0'], [['dog', 'god', 'cat'], 'cc83646f6783676f6483636174'], [['zw', [4], 1], 'c6827a77c10401'],
    [['asdf', 'qwer', 'zxcv', 'asdf', 'qwer', 'zxcv', 'asdf', 'qwer', 'zxcv', 'asdf', 'qwer'], 'f784617364668471776572847a78637684617364668471776572847a78637684617364668471776572847a78637684617364668471776572'],
    [[[[], []], []], 'c4c2c0c0c0'], [[[], [[]], [[], [[]]]], 'c7c0c1c0c3c0c1c0'],
    [[['key1', 'val1'], ['key2', 'val2'], ['key3', 'val3'], ['key4', 'val4']], 'ecca846b6579318476616c31ca846b6579328476616c32ca846b6579338476616c33ca846b6579348476616c34'],
  ];
  for (const [value, hex] of vectors) {
    assert.equal(enc(item(value)), hex);
    assert.deepEqual(decodeRlp(h(hex)), item(value));
  }
  const big = new Uint8Array(1024).fill(0x61);
  assert.equal(enc(big).slice(0, 6), 'b90400');
  assert.deepEqual(decodeRlp(encodeRlp([big, big])), [big, big]);
});

test('invalid vectors are rejected with the right reason', () => {
  const bad = {
    SIZE: ['bf0f000000000000021111', 'ff0f000000000000021111'], // lengths beyond 32 bits
    TRUNCATED: ['', '81', 'a0000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e', 'b838', 'c1', 'c5010101', 'b90400', 'b9', 'f840', 'c28300'],
    NONCANONICAL: [
      '8100', '8101', '817f', // a byte below 0x80 with a prefix
      'b800', 'b801ff', 'b81000112233445566778899aabbccddeeff', 'f80180', 'f80100', 'b837' + '61'.repeat(55), 'f837' + '80'.repeat(55), // long form, short payload
      'b90040' + '61'.repeat(64), 'f90040' + '80'.repeat(64), 'ba000100' + '61'.repeat(256), // leading zero in the length
      'c28101', // nested
    ],
    TRAILING: ['0000', '8080', 'c0c0', '83646f6700', 'c28080c0'],
  };
  for (const [c, list] of Object.entries(bad)) for (const hex of list) assert.throws(() => decodeRlp(h(hex)), code(c), `${c}: ${hex.slice(0, 24)}`);
});

test('every accepted input re-encodes to itself (one encoding per value), exhaustively for 1 and 2 bytes', () => {
  let ok = 0;
  const check = (b) => {
    let v;
    try {
      v = decodeRlp(b);
    } catch (e) {
      assert.ok(e instanceof RlpError);
      return;
    }
    ok++;
    assert.deepEqual(encodeRlp(v), b);
  };
  for (let a = 0; a < 256; a++) {
    check(Uint8Array.of(a));
    for (let b = 0; b < 256; b++) check(Uint8Array.of(a, b));
  }
  // 1 byte: 0x00-0x7f, 0x80, 0xc0. 2 bytes: 0x81 + (0x80-0xff), 0xc1 + (0x00-0x80 or 0xc0).
  assert.equal(ok, 130 + 128 + 130);
});

test('size, depth and item caps', () => {
  assert.throws(() => decodeRlp(new Uint8Array(70_000)), code('SIZE'));
  assert.throws(() => decodeRlp(h('83646f67'), { maxBytes: 3 }), code('SIZE'));
  const nest = (n) => Uint8Array.from({ length: n }, (_, i) => 0xc0 + n - 1 - i);
  assert.ok(decodeRlp(nest(16)));
  assert.throws(() => decodeRlp(nest(18)), code('DEPTH'));
  assert.throws(() => decodeRlp(h('c3010203'), { maxItems: 3 }), code('ITEMS'));
  assert.ok(decodeRlp(h('c3010203'), { maxItems: 4 }));
  let deep = [];
  for (let i = 0; i < 20; i++) deep = [deep];
  assert.throws(() => encodeRlp(deep), code('DEPTH'));
  for (const x of ['0x80', null, 1, [1]]) assert.throws(() => encodeRlp(x), code('INPUT'));
  for (const x of ['0x80', null, [1]]) assert.throws(() => decodeRlp(x), code('INPUT'));
});

test('integers: no leading zeros, bounded width, lists refused', () => {
  assert.equal(rlpBytesToUint(new Uint8Array(0)), 0n);
  assert.equal(rlpBytesToUint(h('0100')), 256n);
  for (const x of [h('00'), h('0001'), h('ff'.repeat(33)), [h('01')]]) assert.throws(() => rlpBytesToUint(x), code('INTEGER'));
  assert.throws(() => rlpBytesToUint(h('ff'.repeat(9)), 8), code('INTEGER'));
  for (const x of [-1n, 5, null]) assert.throws(() => uintToRlpBytes(x), code('INTEGER'));
});
