// address.test.js - EIP-55 is enforced (finding 9): a mixed-case address must equal its checksum or be rejected.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseAddress, toChecksumAddress, isAddress } from '../js/address.js';

const GOOD = '0x5FbDB2315678afecb367f032d93F642f64180aa3'; // anvil deploy address, canonical checksum
const EIP_VECTORS = [
  '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed',
  '0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359',
  '0xdbF03B407c01E7cD3CBea99509d93f8DDDC8C6FB',
  '0xD1220A0cf47c7B9Be7A2E6BA89F429762e7b9aDb',
];

test('toChecksumAddress reproduces the EIP-55 test vectors', () => {
  for (const v of EIP_VECTORS) assert.equal(toChecksumAddress(v.toLowerCase()), v);
  assert.equal(toChecksumAddress(GOOD.toLowerCase()), GOOD);
});

test('a correctly checksummed mixed-case address is accepted and not flagged', () => {
  for (const v of [GOOD, ...EIP_VECTORS]) {
    const r = parseAddress(v);
    assert.equal(r.ok, true, v);
    assert.equal(r.address, v.toLowerCase());
    assert.equal(r.checksum, v);
    assert.equal(r.unchecksummed, false);
  }
});

test('mixed-case with a bad checksum is REJECTED (one flipped letter case)', () => {
  const bad = GOOD.replace('F', 'f'); // flips the case of one letter
  assert.notEqual(bad, GOOD);
  const r = parseAddress(bad);
  assert.equal(r.ok, false);
  assert.match(r.error, /bad EIP-55 checksum/);
  assert.match(r.error, /not accepted/);
  assert.ok(!r.error.includes(GOOD), 'R4: the error must not hand out a corrected address');
  for (const v of EIP_VECTORS) {
    // flip the case of the first letter in the body
    const i = [...v.slice(2)].findIndex((c) => /[a-fA-F]/.test(c)) + 2;
    const flipped = v.slice(0, i) + (v[i] === v[i].toUpperCase() ? v[i].toLowerCase() : v[i].toUpperCase()) + v.slice(i + 1);
    assert.equal(parseAddress(flipped).ok, false, flipped);
  }
});

test('all-lowercase and all-uppercase hex are accepted but marked unchecksummed (no integrity check)', () => {
  const lower = parseAddress(GOOD.toLowerCase());
  assert.deepEqual([lower.ok, lower.unchecksummed, lower.checksum, lower.address], [true, true, GOOD, GOOD.toLowerCase()]);
  const upper = parseAddress('0x' + GOOD.slice(2).toUpperCase());
  assert.equal(upper.ok, true);
  assert.equal(upper.unchecksummed, true);
  // an all-digit address has no letters: nothing to checksum, not flagged as mixed
  const digits = parseAddress('0x' + '1'.repeat(40));
  assert.equal(digits.ok, true);
  assert.equal(digits.unchecksummed, false);
});

test('malformed input is rejected without throwing', () => {
  for (const v of ['', ' ', 'foo', '0x', '0x1234', GOOD + '00', '0xZZbDB2315678afecb367f032d93F642f64180aa3', null, undefined, 42, {}, GOOD.slice(2)]) {
    const r = parseAddress(v);
    assert.equal(r.ok, false, String(v));
    assert.match(r.error, /0x address/);
  }
  assert.equal(parseAddress('  ' + GOOD + ' \n').ok, true, 'surrounding whitespace is trimmed');
  assert.equal(isAddress(GOOD), true);
});

test('R4: a bad-checksum rejection never contains a copyable (corrected) address', () => {
  // The attack repro: a typo in the DIGITS of a mixed-case address. The checksum of the typed digits is a perfectly valid
  // checksum for the WRONG address, so a hint "expected 0x<that>" would turn a typo into an accepted wrong address.
  const typo = GOOD.slice(0, 5) + (GOOD[5] === '1' ? '2' : '1') + GOOD.slice(6); // one hex digit changed, letter cases kept
  assert.notEqual(typo, GOOD);
  const r = parseAddress(typo);
  assert.equal(r.ok, false);
  const hint = toChecksumAddress(typo.toLowerCase());
  assert.equal(parseAddress(hint).ok, true, 'the old hint WOULD have been accepted (that is the hole): checksum-valid but not the intended address');
  assert.notEqual(hint.toLowerCase(), GOOD.toLowerCase());
  assert.ok(!r.error.includes(hint), r.error);
  assert.ok(!r.error.toLowerCase().includes(hint.toLowerCase()), r.error);
  assert.ok(!/0x[0-9a-fA-F]{8,}/.test(r.error), 'no hex string of any real length in the message: ' + r.error);
  assert.ok(!/expected/i.test(r.error), r.error);
  assert.match(r.error, /^bad EIP-55 checksum/);
  for (const v of EIP_VECTORS) {
    const i = [...v.slice(2)].findIndex((c) => /[a-fA-F]/.test(c)) + 2;
    const flipped = v.slice(0, i) + (v[i] === v[i].toUpperCase() ? v[i].toLowerCase() : v[i].toUpperCase()) + v.slice(i + 1);
    const e = parseAddress(flipped).error;
    assert.ok(!e.includes(v) && !/0x[0-9a-fA-F]{8,}/.test(e), e);
  }
});
