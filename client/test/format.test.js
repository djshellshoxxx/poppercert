// format.test.js - exact decimal formatting and hostile-input handling.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  formatUnits, formatAmount, formatRatio, compactUnits, formatCapitalDays, formatPercent, formatDays, formatDuration,
  formatTimestamp, sanitizeText, sanitizeLine, safeSymbol, shortHex, parseBondId, validDecimals, rawUnits, MAX_DECIMALS,
} from '../js/format.js';
import { amountText, rawAmountText, capitalDaysText, redactRpcUrl, rpcHostLabel } from '../js/display.js';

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

test('formatAmount: only an allow-listed symbol is shown; raw fallback when decimals missing', () => {
  assert.equal(formatAmount(2_500_000n, 6, 'USDC'), '2.5 USDC');
  assert.equal(formatAmount(2_500_000n, 6, null), '2.5');
  assert.match(formatAmount(2_500_000n, null, 'X'), /^2500000 raw units \(decimals unavailable\) of X$/);
  assert.match(formatAmount(1n, 200, 'X'), /raw units/);
  // a hostile symbol is dropped entirely (the caller shows the asset address instead), never "cleaned up" into a lookalike
  assert.equal(formatAmount(1_000_000n, 6, 'A\u202eB\nC'), '1');
  assert.equal(formatAmount(1_000_000n, 6, 'US\u3164DC'), '1');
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

test('sanitizeText: invisible and confusable characters are neutralised (finding 2)', () => {
  const R = '\ufffd';
  // Hangul fillers, halfwidth filler, Braille blank, CGJ, variation selectors, Mongolian FVS, Khmer inherent vowels
  for (const ch of ['\u3164', '\u115f', '\u1160', '\uffa0', '\u2800', '\u034f', '\ufe00', '\ufe0f', '\u180b', '\u180c', '\u180d', '\u17b4', '\u17b5']) {
    assert.equal(sanitizeText('a' + ch + 'b'), 'a' + R + 'b', 'U+' + ch.codePointAt(0).toString(16));
  }
  // tag characters and supplementary variation selectors (astral)
  assert.equal(sanitizeText('a\u{e0041}\u{e007f}b\u{e0100}c'), 'a' + R + R + 'b' + R + 'c');
  // exotic spaces: NBSP, en/em space, ideographic space, narrow NBSP, Ogham space; a plain space stays
  for (const ch of ['\u00a0', '\u2002', '\u2003', '\u3000', '\u202f', '\u1680', '\u2028', '\u2029']) assert.equal(sanitizeText('a' + ch + 'b'), 'a' + R + 'b', 'U+' + ch.codePointAt(0).toString(16));
  assert.equal(sanitizeText('a b'), 'a b');
  // combining marks (zalgo)
  assert.equal(sanitizeText('e\u0301\u0302\u0303'), 'e' + R + R + R);
  // length is counted in CODE POINTS: an emoji is one unit and a surrogate pair is never split
  assert.equal(sanitizeText('\u{1F600}'.repeat(5), 3), '\u{1F600}\u{1F600}\u{1F600}\u2026');
  const cut = sanitizeText('a\u{1F600}b', 2);
  assert.equal(cut, 'a\u{1F600}\u2026');
  assert.ok(!/[\ud800-\udbff](?![\udc00-\udfff])/.test(cut));
  // lone surrogates (invalid UTF-16) are replaced, not passed through
  assert.equal(sanitizeText('a\ud800b'), 'a' + R + 'b');
  // ascii mode: look-alike letters become visible escapes and still count against the cap
  assert.equal(sanitizeText('USD\u0421', 32, { ascii: true }), 'USD\\u{421}');
  assert.equal(sanitizeText('\u0421'.repeat(10), 20, { ascii: true }).endsWith('\u2026'), true);
  assert.ok(sanitizeText('\u0421'.repeat(10), 20, { ascii: true }).length <= 21);
  assert.equal(sanitizeLine('x\r\nError: forged\u202e\tok'), 'x Error: forged' + R + ' ok');
});

test('safeSymbol: allow-list /^[A-Za-z0-9._-]{1,12}$/ on the NFKC form (finding 2 repro strings)', () => {
  assert.equal(safeSymbol('USDC'), 'USDC');
  assert.equal(safeSymbol('mUSD'), 'mUSD');
  assert.equal(safeSymbol('stETH-2.0_x'), 'stETH-2.0_x');
  assert.equal(safeSymbol('\uff35\uff33\uff24\uff23'), 'USDC', 'fullwidth letters normalise to plain ASCII, and the ASCII form is what is shown');
  assert.equal(safeSymbol('US\u3164DC'), null, 'Hangul filler');
  assert.equal(safeSymbol('USD\u0421'), null, 'Cyrillic capital Es looks like Latin C');
  assert.equal(safeSymbol('\u0423SDC'), null, 'Cyrillic U');
  assert.equal(safeSymbol('U\u0336S\u0337D\u0338C\u0334\u0301\u0302\u0303'), null, 'zalgo / combining marks');
  assert.equal(safeSymbol('US DC'), null, 'space');
  assert.equal(safeSymbol('USDC\n'), null, 'newline');
  assert.equal(safeSymbol('US\u200bDC'), null, 'zero width space');
  assert.equal(safeSymbol('A\u202eB'), null, 'bidi override');
  assert.equal(safeSymbol('<img src=x>'), null);
  assert.equal(safeSymbol('ABCDEFGHIJKLM'), null, '13 characters');
  assert.equal(safeSymbol('ABCDEFGHIJKL'), 'ABCDEFGHIJKL', '12 characters');
  assert.equal(safeSymbol(''), null);
  assert.equal(safeSymbol('x'.repeat(100000)), null, 'huge input is rejected before normalising');
  assert.equal(safeSymbol(undefined), null);
  assert.equal(safeSymbol(5), null);
});

test('R7: capitalDaysText prints the short asset address for every unvetted vault, even with an allow-listed symbol', () => {
  const asset = '0x' + '12'.repeat(20);
  const tok = { asset, decimals: 6, symbol: 'USDC' };
  const scs = 3n * 86400n * 10n ** 6n; // 3 USDC-days
  assert.equal(capitalDaysText(tok, scs, true), '3 USDC-days', 'a vetted vault: the symbol label alone');
  assert.equal(capitalDaysText(tok, scs, false), '3 USDC-days [asset 0x1212...1212]', 'R7: an unvetted vault must not show "3 USDC-days" without the asset');
  assert.equal(capitalDaysText({ asset, decimals: 6, symbol: null }, scs, false), '3 capital-days [asset 0x1212...1212]');
  assert.equal(capitalDaysText({ asset, decimals: 6, symbol: null }, scs, true), '3 capital-days');
  assert.equal(capitalDaysText({ asset: null, decimals: 6, symbol: 'USDC' }, scs, false), '3 USDC-days [asset unknown asset]');
  assert.equal(capitalDaysText({ asset, decimals: null, symbol: 'USDC' }, scs, false), '? USDC-days [asset 0x1212...1212]', 'decimals unavailable');
  assert.equal(capitalDaysText(undefined, scs, false), '? capital-days [asset unknown asset]');
  assert.equal(capitalDaysText(tok, null, false), '?');
  assert.ok(!capitalDaysText({ asset, decimals: 6, symbol: 'USDC' }, 5n, false).includes('\u202e'));
});

test('amountText: asset address next to every amount unless the vault is listed; raw units when decimals missing', () => {
  const asset = '0x' + '12'.repeat(20);
  const tok = { asset, decimals: 6, symbol: 'USDC' };
  assert.equal(amountText(tok, 2_500_000n, true), '2.5 USDC');
  assert.equal(amountText(tok, 2_500_000n, false), '2.5 USDC [asset 0x1212...1212]');
  assert.equal(amountText({ asset, decimals: 6, symbol: null }, 2_500_000n, true), '2.5 0x1212...1212');
  assert.equal(amountText({ asset, decimals: null, symbol: 'USDC' }, 5n, false), '5 raw units of 0x1212...1212 (decimals unavailable)');
  assert.equal(amountText(undefined, 5n, false), '5 raw units of unknown asset (decimals unavailable)');
  assert.equal(rawAmountText(tok, 2_500_000n), '2500000 raw units of 0x1212...1212');
  assert.ok(!amountText(tok, 1n, false).includes('\u202e'));
});

test('redactRpcUrl hides path, query and fragment (API keys live there)', () => {
  assert.equal(redactRpcUrl('https://mainnet.example/v3/SECRETKEY'), 'https://mainnet.example/...');
  assert.equal(redactRpcUrl('https://rpc.example/?apikey=SECRET'), 'https://rpc.example/...');
  assert.equal(redactRpcUrl('https://rpc.example:8443'), 'https://rpc.example:8443');
  assert.equal(redactRpcUrl('http://127.0.0.1:8545/'), 'http://127.0.0.1:8545');
  assert.equal(redactRpcUrl('not a url'), '(invalid RPC URL)');
  // some providers put the key into the host name
  assert.equal(redactRpcUrl('https://a1b2c3d4e5f6a7b8c9d0.rpc.example/'), 'https://[hidden].rpc.example');
  assert.equal(redactRpcUrl('https://A1B2C3D4E5F6A7B8C9D0.eu.rpc.example:8443/v2/SECRETKEY'), 'https://[hidden].eu.rpc.example:8443/...');
  assert.equal(rpcHostLabel('https://base-sepolia-a1b2c3d4e5f6a7b8.rpc.example/'), '[hidden].rpc.example');
  // the registered domain says who the provider is, whatever it looks like
  for (const plain of ['https://blockchain1.com', 'https://drpc1234567.org', 'https://xn--80ak6aa92e.com', 'https://base-sepolia.g.provider.example', 'http://127.0.0.1:8545', 'http://localhost:8545', 'http://[::1]:8545']) {
    assert.equal(redactRpcUrl(plain), plain);
    assert.equal(rpcHostLabel(plain), plain.slice(plain.indexOf('//') + 2));
  }
  for (const u of ['https://mainnet.example/v3/SECRETKEY', 'https://rpc.example/?apikey=SECRET#SECRET']) {
    assert.ok(!/SECRET/.test(redactRpcUrl(u)) && !/SECRET/.test(rpcHostLabel(u)));
  }
  assert.equal(rpcHostLabel('https://rpc.example:8443/x'), 'rpc.example:8443');
});

test('misc helpers', () => {
  assert.equal(shortHex('0x' + 'ab'.repeat(32)), '0xabab...abab');
  assert.equal(parseBondId('12'), 12n);
  for (const bad of ['0', '-1', '01', '1e3', '', ' 1', '1 ', '9'.repeat(78), '0x10', 'abc', null]) assert.equal(parseBondId(bad), null, String(bad));
  assert.equal(rawUnits(10n ** 60n).includes('digits'), true);
});
