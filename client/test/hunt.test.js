// hunt.test.js - the hunt panel's input parser (finding 9): the hunter address is checksum-checked and echoed before
// any cast command is printed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseHuntInput } from '../js/commit.js';

const SALT = '0x' + '11'.repeat(32);
const HUNTER = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8'; // anvil account 1
const base = (o = {}) => ({ bond: '3', hunter: HUNTER, salt: SALT, fmt: 'text', proof: 'seed-local canary secret', ...o });

test('a checksummed hunter is accepted and echoed in checksum form', () => {
  const r = parseHuntInput(base());
  assert.equal(r.ok, true);
  assert.equal(r.value.hunter, HUNTER.toLowerCase());
  assert.equal(r.value.hunterChecksum, HUNTER);
  assert.equal(r.value.unchecksummed, false);
  assert.equal(r.value.bondId, 3n);
});

test('a lowercase hunter is accepted but flagged unchecksummed, and the checksummed form is still returned', () => {
  const r = parseHuntInput(base({ hunter: HUNTER.toLowerCase() }));
  assert.equal(r.ok, true);
  assert.equal(r.value.unchecksummed, true);
  assert.equal(r.value.hunterChecksum, HUNTER);
});

test('a mixed-case hunter with a bad checksum is rejected, and the error does NOT print a corrected address (R4)', () => {
  const r = parseHuntInput(base({ hunter: HUNTER.replace('C51812dc', 'c51812dc') }));
  assert.equal(r.ok, false);
  assert.match(r.error, /^Hunter address: bad EIP-55 checksum/);
  assert.ok(!r.error.includes(HUNTER));
  assert.ok(!/0x[0-9a-fA-F]{8,}/.test(r.error), r.error);
});

test('other fields are validated', () => {
  assert.match(parseHuntInput(base({ bond: '0' })).error, /Bond id/);
  assert.match(parseHuntInput(base({ bond: 'x' })).error, /Bond id/);
  assert.match(parseHuntInput(base({ hunter: '0x1234' })).error, /Hunter address/);
  assert.match(parseHuntInput(base({ salt: '0x12' })).error, /Salt/);
  assert.match(parseHuntInput(base({ fmt: 'hex', proof: '0xabc' })).error, /Proof hex/);
  const hex = parseHuntInput(base({ fmt: 'hex', proof: '0xdeadbeef' }));
  assert.equal(hex.ok, true);
  assert.deepEqual([...hex.value.proof], [0xde, 0xad, 0xbe, 0xef]);
  const text = parseHuntInput(base({ proof: 'abc' }));
  assert.deepEqual([...text.value.proof], [97, 98, 99]);
});
