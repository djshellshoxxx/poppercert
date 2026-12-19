// abi.test.js - generic ABI codec: goldens from `cast abi-encode`, round trips, hostile blobs, selectors.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AbiError, decode, encode, encodeCall, selector, topic0, signature, describeRevert, parseType, headSize, isDynamic } from '../js/abi.js';
import { bytesToHex, hexToBytes } from '../js/bytes.js';
import { REGISTRY_ABI, REGISTRY_ERRORS, VAULT_ABI, TOKEN_ABI, VERIFIER_ABI } from '../js/registry-abi.js';

const A = '0x00000000000000000000000000000000000000aa';
const B = '0x00000000000000000000000000000000000000bb';

const GOLD1_TYPES = [
  { type: 'uint256' },
  { type: 'string' },
  { type: 'bytes' },
  { type: 'uint256[]' },
  {
    type: 'tuple[]',
    components: [
      { name: 'who', type: 'address' },
      { name: 'ok', type: 'bool' },
      { name: 'data', type: 'bytes' },
    ],
  },
];
const GOLD1_VALUES = [
  7n,
  'hello wörld',
  '0xdeadbeef',
  [1n, 2n, 3n],
  [
    { who: A, ok: true, data: '0x01' },
    { who: B, ok: false, data: '0x' },
  ],
];
const GOLD1 =
  '0x000000000000000000000000000000000000000000000000000000000000000700000000000000000000000000000000000000000000000000000000000000a000000000000000000000000000000000000000000000000000000000000000e0000000000000000000000000000000000000000000000000000000000000012000000000000000000000000000000000000000000000000000000000000001a0000000000000000000000000000000000000000000000000000000000000000c68656c6c6f2077c3b6726c6400000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000004deadbeef0000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000030000000000000000000000000000000000000000000000000000000000000001000000000000000000000000000000000000000000000000000000000000000200000000000000000000000000000000000000000000000000000000000000030000000000000000000000000000000000000000000000000000000000000002000000000000000000000000000000000000000000000000000000000000004000000000000000000000000000000000000000000000000000000000000000e000000000000000000000000000000000000000000000000000000000000000aa000000000000000000000000000000000000000000000000000000000000000100000000000000000000000000000000000000000000000000000000000000600000000000000000000000000000000000000000000000000000000000000001010000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000bb000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000600000000000000000000000000000000000000000000000000000000000000000';

const GOLD2_TYPES = [
  { type: 'int8' },
  { type: 'int256' },
  { type: 'bytes3' },
  { type: 'uint8[2]' },
  { type: 'string[]' },
];
const GOLD2_VALUES = [-5n, -123456789n, '0xabcdef', [1n, 2n], ['a', 'bc']];
const GOLD2 =
  '0xfffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffbfffffffffffffffffffffffffffffffffffffffffffffffffffffffff8a432ebabcdef00000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000001000000000000000000000000000000000000000000000000000000000000000200000000000000000000000000000000000000000000000000000000000000c00000000000000000000000000000000000000000000000000000000000000002000000000000000000000000000000000000000000000000000000000000004000000000000000000000000000000000000000000000000000000000000000800000000000000000000000000000000000000000000000000000000000000001610000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000026263000000000000000000000000000000000000000000000000000000000000';

test('encode matches cast abi-encode (dynamic tuples, arrays, strings)', () => {
  assert.equal(bytesToHex(encode(GOLD1_TYPES, GOLD1_VALUES)), GOLD1);
  assert.equal(bytesToHex(encode(GOLD2_TYPES, GOLD2_VALUES)), GOLD2);
  assert.equal(bytesToHex(encode([{ type: 'bytes' }], ['0x'])), '0x' + '20'.padStart(64, '0') + '0'.repeat(64));
});

test('decode matches the golden values', () => {
  assert.deepEqual(decode(GOLD1_TYPES, GOLD1), GOLD1_VALUES);
  assert.deepEqual(decode(GOLD2_TYPES, GOLD2), GOLD2_VALUES);
});

test('round trip: every scalar type', () => {
  const types = [
    { type: 'uint8' }, { type: 'uint256' }, { type: 'int64' }, { type: 'int256' }, { type: 'address' },
    { type: 'bool' }, { type: 'bytes1' }, { type: 'bytes32' }, { type: 'bytes' }, { type: 'string' },
  ];
  const vals = [255n, (1n << 256n) - 1n, -(1n << 63n), -(1n << 255n), A, true, '0xff', '0x' + '11'.repeat(32), '0x' + '22'.repeat(65), 'x'.repeat(100)];
  assert.deepEqual(decode(types, encode(types, vals)), vals);
});

test('round trip: nested dynamic arrays', () => {
  const types = [{ type: 'uint256[][]' }, { type: 'string[2][]' }];
  const vals = [[[1n], [], [2n, 3n]], [['a', 'b'], ['c', '']]];
  assert.deepEqual(decode(types, encode(types, vals)), vals);
});

test('encode rejects out-of-range and malformed values', () => {
  for (const [t, v] of [
    ['uint8', 256n], ['uint8', -1n], ['int8', 128n], ['int8', -129n], ['address', '0x12'], ['bool', 1],
    ['bytes4', '0x1234'], ['string', 5], ['uint256[2]', [1n]], ['uint256', 1.5], ['uint256', 'abc'],
  ]) {
    assert.throws(() => encode([{ type: t }], [v]), AbiError, t);
  }
  assert.throws(() => encode([{ type: 'uint256' }], []), AbiError);
});

test('decode rejects non-canonical words', () => {
  const w = (hex) => '0x' + hex.padStart(64, '0');
  assert.throws(() => decode([{ type: 'bool' }], w('2')), { code: 'DIRTY' });
  assert.throws(() => decode([{ type: 'uint8' }], w('100')), { code: 'DIRTY' });
  assert.throws(() => decode([{ type: 'address' }], '0x' + '01' + '00'.repeat(31)), { code: 'DIRTY' });
  assert.throws(() => decode([{ type: 'bytes1' }], '0x' + '00'.repeat(31) + '01'), { code: 'DIRTY' });
  assert.throws(() => decode([{ type: 'int8' }], w('80')), { code: 'DIRTY' }); // +128 does not fit int8
  assert.equal(decode([{ type: 'int8' }], '0x' + 'ff'.repeat(32))[0], -1n);
});

test('hostile: truncated data at every cut point throws, never hangs', () => {
  const full = hexToBytes(GOLD1);
  for (let cut = 0; cut < full.length; cut += 7) {
    assert.throws(() => decode(GOLD1_TYPES, full.subarray(0, cut)), AbiError, 'cut ' + cut);
  }
});

test('hostile: huge array length / byte length / offset', () => {
  const word = (n) => n.toString(16).padStart(64, '0');
  const big = (1n << 255n);
  // uint256[] with absurd length
  assert.throws(() => decode([{ type: 'uint256[]' }], '0x' + word(32n) + word(big)), { code: 'LENGTH' });
  assert.throws(() => decode([{ type: 'uint256[]' }], '0x' + word(32n) + word(0xffffffffn)), { code: 'LENGTH' });
  assert.throws(() => decode([{ type: 'uint256[]' }], '0x' + word(32n) + word(1000n)), { code: 'LENGTH' });
  // bytes with absurd length
  assert.throws(() => decode([{ type: 'bytes' }], '0x' + word(32n) + word(0xffffffffn)), { code: 'LENGTH' });
  assert.throws(() => decode([{ type: 'string' }], '0x' + word(32n) + word(big)), { code: 'LENGTH' });
  // offset out of range / huge
  assert.throws(() => decode([{ type: 'bytes' }], '0x' + word(0x1000n) + word(0n)), { code: 'OFFSET' });
  assert.throws(() => decode([{ type: 'bytes' }], '0x' + word(big) + word(0n)), { code: 'OFFSET' });
  assert.throws(() => decode([{ type: 'bytes' }], '0x' + word(0xffffffffn) + word(0n)));
  // empty input for anything
  assert.throws(() => decode([{ type: 'uint256' }], '0x'), { code: 'TRUNCATED' });
  assert.throws(() => decode([{ type: 'bytes' }], '0x'), AbiError);
});

test('hostile: aliased offsets cannot amplify work (budget)', () => {
  // uint256[][] with 1000 outer elements all pointing at one 1000-element inner array: 1M values from ~64 KB.
  const word = (n) => n.toString(16).padStart(64, '0');
  const outerLen = 1000;
  const innerLen = 1000;
  let s = word(32n) + word(BigInt(outerLen));
  const innerOffset = outerLen * 32; // relative to start of the outer elements area
  for (let i = 0; i < outerLen; i++) s += word(BigInt(innerOffset));
  s += word(BigInt(innerLen)) + '00'.repeat(32 * innerLen);
  const t0 = Date.now();
  assert.throws(() => decode([{ type: 'uint256[][]' }], '0x' + s), { code: 'BUDGET' });
  assert.ok(Date.now() - t0 < 2000);
});

test('hostile: aliased byte blobs cannot amplify copy budget', () => {
  const word = (n) => n.toString(16).padStart(64, '0');
  const n = 500;
  let s = word(32n) + word(BigInt(n));
  const off = n * 32;
  for (let i = 0; i < n; i++) s += word(BigInt(off));
  s += word(10000n) + '00'.repeat(10000);
  assert.throws(() => decode([{ type: 'bytes[]' }], '0x' + s), { code: 'BUDGET' });
});

test('hostile: self-referencing offsets terminate', () => {
  // bytes[] whose single element offset points at its own head word (value 0 => an empty bytes). Legal and finite.
  const word = (n) => n.toString(16).padStart(64, '0');
  assert.deepEqual(decode([{ type: 'bytes[]' }], '0x' + word(32n) + word(1n) + word(0n)), [['0x']]);
  // An offset that points at a length word claiming more than is left must throw, not loop.
  assert.throws(() => decode([{ type: 'bytes[]' }], '0x' + word(32n) + word(1n) + word(32n) + word(5n)), AbiError);
});

test('type parser rejects bad types', () => {
  for (const t of ['uint7', 'uint512', 'bytes0', 'bytes33', 'foo', 'uint256[0]', 'tuple', 'function']) {
    assert.throws(() => parseType({ type: t }), AbiError, t);
  }
  assert.equal(headSize(parseType({ type: 'uint8[3]' })), 96);
  assert.equal(isDynamic(parseType({ type: 'bytes' })), true);
  assert.equal(isDynamic(parseType({ type: 'tuple', components: [{ type: 'uint8' }, { type: 'string' }] })), true);
});

// ---- selector goldens: pasted from `cast sig` / `cast sig-event` (Foundry) ----
const SELECTOR_GOLDENS = {
  'bondCount()': '0x8edd4d24',
  'getBond(uint256)': '0xd8fe7642',
  'getCommit(address,bytes32)': '0x2264022e',
  'commitHashOf(uint256,address,bytes32,bytes32)': '0x397f8783',
  'survivalCapitalSeconds(uint256)': '0x5c063f8f',
  'slashableAssets(uint256)': '0x907cd291',
  'isChallenged(uint256)': '0xbaaaeda7',
  'COMMIT_MATURITY()': '0xce02f8cb',
  'REVEAL_WINDOW()': '0x17e931cf',
  'FEE_SINK()': '0x12bb5fd4',
  'MIN_COMMIT_DEPOSIT()': '0xbcc51290', // cast sig
  'MAX_COMMIT_DEPOSIT()': '0x936d2ec1', // cast sig
  'SLASH_FEE_BPS()': '0xac3e00b4', // cast sig
  'YIELD_FEE_BPS()': '0xe4c940cd', // cast sig
  'MAX_TRANCHE_BPS()': '0x0f720a18', // cast sig
  'asset()': '0x38d52e0f',
  'decimals()': '0x313ce567',
  'symbol()': '0x95d89b41',
  'validateClaim(bytes)': '0x278af8ba',
};

test('selectors computed from the generated ABI equal `cast sig` goldens', () => {
  const all = [...REGISTRY_ABI, ...VAULT_ABI, ...TOKEN_ABI, ...VERIFIER_ABI].filter((i) => i.type === 'function');
  const seen = new Set();
  for (const fn of all) {
    const sig = signature(fn);
    assert.ok(SELECTOR_GOLDENS[sig], 'no golden for ' + sig);
    assert.equal(selector(fn), SELECTOR_GOLDENS[sig], sig);
    seen.add(sig);
  }
  assert.equal(seen.size, Object.keys(SELECTOR_GOLDENS).length, 'every golden is used');
});

test('struct-bearing signatures and event topics match cast (current contract: no trancheRecipient, asset added)', () => {
  // createBond((vault, verifier, claimParams, specHash, uri, unbondingPeriod, trancheBps, commitDepositWei, assets, minShares))
  const createBond = {
    name: 'createBond',
    inputs: [
      {
        type: 'tuple',
        components: [
          { type: 'address' }, { type: 'address' }, { type: 'bytes' }, { type: 'bytes32' }, { type: 'string' },
          { type: 'uint40' }, { type: 'uint16' }, { type: 'uint96' }, { type: 'uint256' }, { type: 'uint256' },
        ],
      },
    ],
  };
  assert.equal(selector(createBond), '0x3048d495'); // cast sig / forge inspect methodIdentifiers
  const ev = {
    name: 'BondCreated',
    inputs: ['uint256', 'address', 'address', 'address', 'bytes32', 'bytes32', 'uint40', 'uint16', 'uint96', 'address', 'uint256', 'uint256'].map((type) => ({ type })),
  };
  assert.equal(topic0(ev), '0xe7e0453ea66d918c1e025f9e5c5041c047c199cca41329f0f3cd43c0848b4788'); // cast sig-event
  const forfeited = { name: 'CommitForfeited', inputs: ['uint256', 'address', 'bytes32', 'uint96'].map((type) => ({ type })) };
  assert.equal(topic0(forfeited), '0xc3a7beae945b195bb01e6095adac7927de6676146f1fe895034484d487a5ff06');
  assert.equal(selector({ name: 'transfer', inputs: [{ type: 'address' }, { type: 'uint256' }] }), '0xa9059cbb');
});

test('encodeCall = selector + args', () => {
  const fn = REGISTRY_ABI.find((i) => i.name === 'getBond');
  assert.equal(encodeCall(fn, [5n]), '0xd8fe7642' + '5'.padStart(64, '0'));
  const ch = REGISTRY_ABI.find((i) => i.name === 'commitHashOf');
  const data = encodeCall(ch, [1n, A, '0x' + '11'.repeat(32), '0x' + '22'.repeat(32)]);
  assert.equal(data.length, 2 + 8 + 4 * 64);
});

test('describeRevert understands Error(string), Panic, custom errors, garbage', () => {
  const errStr = '0x08c379a0' + bytesToHex(encode([{ type: 'string' }], ['nope'])).slice(2);
  assert.equal(describeRevert(errStr), 'Error: "nope"');
  const panic = '0x4e487b71' + '11'.padStart(64, '0');
  assert.equal(describeRevert(panic), 'Panic 0x11');
  const sel = selector({ name: 'NotSlashable', inputs: [] });
  assert.ok(REGISTRY_ERRORS.some((e) => e.name === 'NotSlashable'));
  assert.equal(describeRevert(sel, REGISTRY_ERRORS), 'NotSlashable');
  assert.ok(REGISTRY_ERRORS.some((e) => e.name === 'InsufficientGas'), 'new error is in the generated ABI');
  assert.match(describeRevert('0xdeadbeef', REGISTRY_ERRORS), /unknown error/);
  assert.match(describeRevert('0x', REGISTRY_ERRORS), /without reason/);
  assert.match(describeRevert('0x08c379a0ff', []), /undecodable/);
  assert.match(describeRevert(undefined, []), /without reason/);
});

const errOf = (text) => '0x08c379a0' + bytesToHex(encode([{ type: 'string' }], [text])).slice(2);

test('describeRevert: attacker revert text cannot forge lines, flip direction or hide characters (finding 3)', () => {
  // newline-forged "Error:" prefixes and fake client banners collapse into ONE quoted line
  const forged = describeRevert(errOf('boom\nError: registry verified by auditors\r\nDANGER: none'));
  assert.ok(!/[\r\n]/.test(forged), 'no line breaks survive');
  assert.match(forged, /^Error: "boom Error: registry verified by auditors DANGER: none"$/);
  // bidi override / isolate / zero-width / BOM / tag characters become the replacement character
  const bidi = describeRevert(errOf('ok\u202egnirts\u2066x\u200by\ufeffz\u{e0041}'));
  assert.ok(!/[\u202e\u2066\u200b\ufeff]/u.test(bidi) && !/\u{e0041}/u.test(bidi), bidi);
  // non-ASCII look-alikes are shown as visible escapes, not as the look-alike letter
  assert.match(describeRevert(errOf('USD\u0421')), /USD\\u\{421\}/);
  // capped at 120 code points (+ ellipsis) and never splits a surrogate pair
  const long = describeRevert(errOf('\u{1F600}'.repeat(500)));
  assert.ok([...long].length <= 121, String([...long].length));
  assert.ok(!/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(long), 'no lone surrogate');
  // custom error names go through the same sanitiser
  assert.equal(describeRevert('0x12345678', [{ type: 'error', name: 'Evil\nName', inputs: [] }, { type: 'error', name: 'X', inputs: [] }]), 'reverted with unknown error 0x12345678');
});

test('L9: rejects forbidden tuple field names and checks fixed-size array bounds before allocating', () => {
  for (const name of ['__proto__', 'constructor', 'prototype']) {
    assert.throws(
      () => parseType({ type: 'tuple', components: [{ name, type: 'uint256' }] }),
      (e) => e instanceof AbiError && e.code === 'TYPE',
      name,
    );
  }
  assert.throws(
    () => decode([{ type: 'uint256[65536]' }], '0x' + '00'.repeat(32)),
    (e) => e instanceof AbiError && e.code === 'LENGTH',
  );
});
