// format.test.js - exact decimal formatting and hostile-input handling.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  formatUnits, formatAmount, formatRatio, compactUnits, formatCapitalDays, formatPercent, formatDays, formatDuration,
  formatTimestamp, sanitizeText, shortHex, parseBondId, validDecimals, rawUnits, MAX_DECIMALS,
} from '../js/format.js';

test('formatUnits basic, grouping, trailing zeros', () => {
  assert.equal(formatUnits(1_000_000n, 6), '1');
  assert.equal(formatUnits(1_500_000n, 6), '1.5');
  assert.equal(formatUnits(1_234_567_890_123n, 6), '1,234,567.890123');
  assert.equal(formatUnits(0n, 6), '0');
  assert.equal(formatUnits(999n, 0), '999');
  assert.equal(formatUnits(1234567n, 0), '1,234,567');
});

test('rounding is half-up at maxFrac; tiny non-zero never shows as 0', () => {
  assert.equal(formatUnits(1_000_005n, 6, 5), '1.00001'); // 1.000005 -> half up
  assert.equal(formatUnits(1_000_004n, 6, 5), '1');
  assert.equal(formatUnits(1_999_999n, 6, 2), '2');
  assert.equal(formatUnits(1n, 6), '0.000001');
  assert.equal(formatUnits(1n, 18), '<0.000001');
  assert.equal(formatUnits(1n, 18, 0), '<1');
  assert.equal(formatUnits(1_999_999n, 6, 2, 'floor'), '1.99');
});

test('77 decimals and the full uint256 range', () => {
  const max = (1n << 256n) - 1n;
  assert.equal(formatUnits(10n ** 77n, 77), '1');
  assert.equal(formatUnits(max, 77), '1.157921'); // 1.157920892373162e0
  const s = formatUnits(max, 0);
  assert.match(s, /^1\.1579e\+77$/);
  assert.equal(formatUnits(max, 18), '1.1579e+59');
  assert.equal(formatUnits(5n, 77), '<0.000001');
});

test('absurd decimals are rejected, not computed', () => {
  assert.equal(validDecimals(78), false);
  assert.equal(validDecimals(-1), false);
  assert.equal(validDecimals(1.5), false);
  assert.equal(validDecimals(MAX_DECIMALS), true);
  assert.equal(formatUnits(1n, 78), '?');
  assert.equal(formatUnits(1n, 255), '?');
  assert.equal(formatUnits(1n, -3), '?');
  assert.equal(formatUnits(1n, NaN), '?');
  assert.equal(formatUnits(1n, 6n), '?'); // BigInt decimals are not accepted
  assert.equal(formatUnits(-1n, 6), '?');
  assert.equal(formatUnits(5, 6), '?'); // Number amounts are refused
});

test('formatAmount: symbol sanitised, raw fallback when decimals missing', () => {
  assert.equal(formatAmount(2_500_000n, 6, 'USDC'), '2.5 USDC');
  assert.equal(formatAmount(2_500_000n, 6, null), '2.5');
  assert.match(formatAmount(2_500_000n, null, 'X'), /^2500000 raw units \(decimals unavailable\) of X$/);
  assert.match(formatAmount(1n, 200, 'X'), /raw units/);
  assert.equal(formatAmount(1_000_000n, 6, 'A‮B\nC'), '1 A�B�C');
});

test('formatRatio edge cases', () => {
  assert.equal(formatRatio(1n, 3n, 4), '0.3333');
  assert.equal(formatRatio(2n, 3n, 4), '0.6667');
  assert.equal(formatRatio(2n, 3n, 4, 'floor'), '0.6666');
  assert.equal(formatRatio(1n, 0n), '?');
  assert.equal(formatRatio(-1n, 1n), '?');
  assert.throws(() => formatRatio(1n, 1n, 40), RangeError);
});

test('compactUnits truncates and never overstates', () => {
  assert.equal(compactUnits(1_234_567n * 10n ** 6n, 6), '1.2M');
  assert.equal(compactUnits(999_999n * 10n ** 6n, 6), '999.9K');
  assert.equal(compactUnits(12_500_000n, 6), '12.5');
  assert.equal(compactUnits(0n, 6), '0');
  assert.equal(compactUnits(5n * 10n ** 9n * 10n ** 6n, 6), '5B');
  assert.equal(compactUnits(7n * 10n ** 12n * 10n ** 18n, 18), '7T');
  assert.equal(compactUnits(1n, 6), '<0.1');
  assert.equal(compactUnits(1n, 99), '?');
  assert.match(compactUnits((1n << 256n) - 1n, 0), /e\+/);
});

test('capital-days', () => {
  // 1,000,000 USD (6 dec) for 10 days = 10,000,000 capital-days
  const scs = 1_000_000n * 10n ** 6n * (10n * 86400n);
  assert.equal(formatCapitalDays(scs, 6), '10,000,000');
  assert.equal(formatCapitalDays(0n, 6), '0');
  assert.equal(formatCapitalDays(1n, 6), '<0.01');
  assert.equal(formatCapitalDays(1n, 99), '?');
});

test('percent, days, durations, timestamps', () => {
  assert.equal(formatPercent(25n, 100n), '25%');
  assert.equal(formatPercent(1n, 3n), '33.33%');
  assert.equal(formatPercent(1n, 0n), '?');
  assert.equal(formatDays(86400n * 342n + 3600n * 7n), '342.2');
  assert.equal(formatDays(0n), '0');
  assert.equal(formatDuration(0n), '0s');
  assert.equal(formatDuration(-5n), '0s');
  assert.equal(formatDuration(59n), '59s');
  assert.equal(formatDuration(3661n), '1h 01m');
  assert.equal(formatDuration(86400n * 3n + 4n * 3600n + 120n), '3d 04h 02m');
  assert.equal(formatDuration(2n ** 255n), '>1,000,000d');
  assert.equal(formatTimestamp(0n), '-');
  assert.equal(formatTimestamp(1_700_000_000n), '2023-11-14 22:13:20 UTC');
  assert.match(formatTimestamp(2n ** 200n), /^timestamp /);
});

test('sanitizeText strips controls, bidi, zero-width; caps length', () => {
  assert.equal(sanitizeText('ok'), 'ok');
  assert.equal(sanitizeText('a\u0000b​c‮d⁦e﻿'), 'a�b�c�d�e�');
  assert.equal(sanitizeText('x'.repeat(100), 10), 'x'.repeat(10) + '…');
  assert.equal(sanitizeText(undefined), '');
  assert.equal(sanitizeText('<img src=x onerror=alert(1)>'), '<img src=x onerror=alert(1)>'); // text, not markup
});

test('misc helpers', () => {
  assert.equal(shortHex('0x' + 'ab'.repeat(32)), '0xabab...abab');
  assert.equal(parseBondId('12'), 12n);
  for (const bad of ['0', '-1', '01', '1e3', '', ' 1', '1 ', '9'.repeat(78), '0x10', 'abc', null]) assert.equal(parseBondId(bad), null, String(bad));
  assert.equal(rawUnits(10n ** 60n).includes('digits'), true);
});
