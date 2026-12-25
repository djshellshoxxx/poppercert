// code-check.test.js - verifyRegistryCode: the frozen registry build matches, everything else is a mismatch with a stable reason.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { CODE_CHECK_NOTE, verifyRegistryCode } from '../js/code-check.js';
import { IMMUTABLES, RUNTIME_LENGTH, TEMPLATE_MASKED_KECCAK } from '../js/registry-code.js';
import { bigintToBytes, bytesToHex, hexToBytes } from '../js/bytes.js';
import { keccak256Hex } from '../js/keccak.js';

const ARTIFACT = fileURLToPath(new URL('../../out/PopperRegistry.sol/PopperRegistry.json', import.meta.url));
const needsBuild = { skip: !existsSync(ARTIFACT) && !process.env.CI_REQUIRE_BUILD && 'run forge build first' };

const FEE_SINK = '0x5aaeb6053f3e94c9b9a09f33669435e7ef1beaed';
const VALUES = { FEE_SINK: BigInt(FEE_SINK), MIN_COMMIT_DEPOSIT: 10n ** 15n, MAX_COMMIT_DEPOSIT: 10n ** 18n };

/** The artifact's runtime code with sample immutables, as bytes. */
function sample(values = VALUES) {
  const code = hexToBytes(JSON.parse(readFileSync(ARTIFACT, 'utf8')).deployedBytecode.object);
  for (const { name, offsets, length } of IMMUTABLES) for (const o of offsets) code.set(bigintToBytes(values[name], length), o);
  return code;
}

function mismatch(r, code) {
  assert.deepEqual([r.ok, r.status, r.code, r.immutables, r.note], [false, 'MISMATCH', code, null, CODE_CHECK_NOTE]);
}

test('the untouched build with sample immutables matches and returns them', needsBuild, () => {
  const code = sample();
  const hash = keccak256Hex(code);
  const want = {
    ok: true, status: 'MATCH', code: null, templateKeccak: TEMPLATE_MASKED_KECCAK, codeHashChecked: true, note: CODE_CHECK_NOTE,
    immutables: { feeSink: FEE_SINK, minCommitDeposit: 10n ** 15n, maxCommitDeposit: 10n ** 18n },
  };
  assert.deepEqual(verifyRegistryCode(bytesToHex(code), hash), want);
  // Hex case carries no meaning.
  assert.deepEqual(verifyRegistryCode('0x' + bytesToHex(code).slice(2).toUpperCase(), '0x' + hash.slice(2).toUpperCase()), want);
});

test('without a proven hash the result says that no hash was checked', needsBuild, () => {
  const hex = bytesToHex(sample());
  for (const r of [verifyRegistryCode(hex), verifyRegistryCode(hex, null)]) assert.deepEqual([r.status, r.codeHashChecked], ['MATCH', false]);
});

test('one flipped byte outside the immutables is a TEMPLATE mismatch, right next to an immutable too', needsBuild, () => {
  const { offsets, length } = IMMUTABLES[0];
  for (const at of [0, offsets[0] - 1, offsets[0] + length, RUNTIME_LENGTH - 1]) {
    const code = sample();
    code[at] ^= 1;
    const r = verifyRegistryCode(bytesToHex(code), keccak256Hex(code));
    mismatch(r, 'TEMPLATE');
    assert.notEqual(r.templateKeccak, TEMPLATE_MASKED_KECCAK);
  }
});

test('every single copy of every immutable is compared', needsBuild, () => {
  for (const { offsets, length } of IMMUTABLES) {
    for (const o of offsets) {
      const code = sample();
      code[o + length - 1] ^= 1;
      mismatch(verifyRegistryCode(bytesToHex(code), keccak256Hex(code)), 'IMMUTABLE_COPIES');
    }
  }
});

test('a fee sink word with dirty high bytes is refused', needsBuild, () => {
  for (const bit of [160n, 255n]) {
    const code = sample({ ...VALUES, FEE_SINK: VALUES.FEE_SINK | (1n << bit) });
    mismatch(verifyRegistryCode(bytesToHex(code), keccak256Hex(code)), 'FEE_SINK_FORMAT');
  }
});

test('a wrong or malformed proven hash is a CODE_HASH mismatch, never skipped', needsBuild, () => {
  const code = sample();
  const hash = keccak256Hex(code);
  for (const bad of ['0x' + '11'.repeat(32), TEMPLATE_MASKED_KECCAK, hash.slice(2), hash + '00', hash + '\n', '', '0x', 0, false, NaN, {}, [hash]]) {
    mismatch(verifyRegistryCode(bytesToHex(code), bad), 'CODE_HASH');
  }
});

test('wrong length: empty, truncated, extended and very large code', () => {
  for (const n of [0, 1, RUNTIME_LENGTH - 1, RUNTIME_LENGTH + 1, 65536, 5_000_000]) mismatch(verifyRegistryCode('0x' + '00'.repeat(n)), 'LENGTH');
});

test('right length but unrelated bytes', () => {
  mismatch(verifyRegistryCode('0x' + '00'.repeat(RUNTIME_LENGTH)), 'TEMPLATE');
});

test('input that is not strict hex', () => {
  const body = '00'.repeat(RUNTIME_LENGTH);
  for (const bad of [undefined, null, 0, 1n, {}, [], new Uint8Array(RUNTIME_LENGTH), '', body, '0X' + body, '0x' + body.slice(1), '0x' + body + '\n', ' 0x' + body, '0x' + 'zz' + body.slice(2)]) {
    mismatch(verifyRegistryCode(bad), 'HEX');
  }
});

test('the note says what matching code leaves open', () => {
  assert.match(CODE_CHECK_NOTE, /does not prove genuine storage/);
  assert.match(CODE_CHECK_NOTE, /not make an address the canonical deployment/);
});
