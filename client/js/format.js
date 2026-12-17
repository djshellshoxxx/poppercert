// format.js - exact, BigInt-only number and text formatting for on-chain values. Never uses Number for token
// amounts. All inputs may be hostile (absurd decimals, 2^256-1 amounts, control characters in token symbols).
// Licence: MIT.

/** Largest decimals value accepted; 10**77 < 2**256 < 10**78, so anything above is nonsense for a uint256 token. */
export const MAX_DECIMALS = 77;
/** Integer parts longer than this are shown in exponent form instead of as a wall of digits. */
export const MAX_INT_DIGITS = 24;

/** True if `d` is an integer in [0, MAX_DECIMALS]. */
export function validDecimals(d) {
  return typeof d === 'number' && Number.isInteger(d) && d >= 0 && d <= MAX_DECIMALS;
}

function group3(intStr) {
  let out = '';
  for (let i = 0; i < intStr.length; i++) {
    if (i > 0 && (intStr.length - i) % 3 === 0) out += ',';
    out += intStr[i];
  }
  return out;
}

/** Render an integer string, switching to d.dddde+N past MAX_INT_DIGITS. */
function renderInt(intStr) {
  if (intStr.length <= MAX_INT_DIGITS) return group3(intStr);
  return intStr[0] + '.' + intStr.slice(1, 5) + 'e+' + (intStr.length - 1);
}

/**
 * Exact decimal rendering of num/den (den > 0) with at most `maxFrac` fractional digits.
 * `mode` is 'round' (half up) or 'floor'. Trailing zeros are stripped. A positive value that would display as
 * zero is rendered "<0.00..1" so a non-zero amount never looks like zero.
 */
export function formatRatio(num, den, maxFrac = 6, mode = 'round') {
  if (typeof num !== 'bigint' || typeof den !== 'bigint' || num < 0n || den <= 0n) return '?';
  if (!Number.isInteger(maxFrac) || maxFrac < 0 || maxFrac > 18) throw new RangeError('maxFrac out of range');
  const scale = 10n ** BigInt(maxFrac);
  const q = mode === 'floor' ? (num * scale) / den : (num * scale * 2n + den) / (2n * den);
  if (q === 0n && num > 0n) return '<' + (maxFrac === 0 ? '1' : '0.' + '0'.repeat(maxFrac - 1) + '1');
  const intPart = (q / scale).toString();
  let frac = maxFrac === 0 ? '' : (q % scale).toString().padStart(maxFrac, '0').replace(/0+$/, '');
  const body = renderInt(intPart);
  if (body.includes('e+')) frac = ''; // exponent form already carries 5 significant digits
  return frac ? body + '.' + frac : body;
}

/** Format a raw token amount given its decimals. Returns '?' when inputs are invalid. */
export function formatUnits(value, decimals, maxFrac = 6, mode = 'round') {
  if (typeof value !== 'bigint' || value < 0n || !validDecimals(decimals)) return '?';
  return formatRatio(value, 10n ** BigInt(decimals), Math.min(maxFrac, 18), mode);
}

/**
 * Amount with symbol, e.g. "1,234.5 mUSD"; falls back to raw units when decimals are unusable. The symbol is shown
 * only if it passes {@link safeSymbol}; the caller adds the asset address (see display.js).
 */
export function formatAmount(value, decimals, symbol, maxFrac = 6) {
  if (typeof value !== 'bigint') return '?';
  const ss = safeSymbol(symbol);
  const sym = ss ? ' ' + ss : '';
  if (!validDecimals(decimals)) return rawUnits(value) + ' raw units (decimals unavailable)' + (sym ? ' of' + sym : '');
  return formatUnits(value, decimals, maxFrac) + sym;
}

/** Raw integer with digit cap. */
export function rawUnits(value) {
  if (typeof value !== 'bigint') return '?';
  const s = value.toString();
  return s.length > 40 ? s.slice(0, 40) + '... (' + s.length + ' digits)' : s;
}

/** Compact, truncating (never overstates) form for badges: 950, 12.5K, 1.2M, 3.4B, 5.6T. */
export function compactUnits(value, decimals) {
  if (typeof value !== 'bigint' || value < 0n || !validDecimals(decimals)) return '?';
  const unit = 10n ** BigInt(decimals);
  const tiers = [
    [10n ** 12n, 'T'],
    [10n ** 9n, 'B'],
    [10n ** 6n, 'M'],
    [10n ** 3n, 'K'],
  ];
  for (const [mult, suffix] of tiers) {
    if (value >= unit * mult) {
      const s = formatRatio(value, unit * mult, 1, 'floor');
      return s.startsWith('<') ? '?' : s + suffix;
    }
  }
  return formatRatio(value, unit, 1, 'floor');
}

/** Capital-days = survivalCapitalSeconds / 86400 / 10**decimals (D17), in whole asset units. */
export function formatCapitalDays(scs, decimals) {
  if (typeof scs !== 'bigint' || !validDecimals(decimals)) return '?';
  return formatRatio(scs, 86400n * 10n ** BigInt(decimals), 2);
}

/** Percentage of `part` relative to `whole` (whole > 0), e.g. "12.5%". */
export function formatPercent(part, whole, maxFrac = 2) {
  if (typeof part !== 'bigint' || typeof whole !== 'bigint' || whole <= 0n || part < 0n) return '?';
  return formatRatio(part * 100n, whole, maxFrac) + '%';
}

/** Whole days with one truncated decimal, e.g. 342.3. */
export function formatDays(seconds) {
  if (typeof seconds !== 'bigint' || seconds < 0n) return '?';
  return formatRatio(seconds, 86400n, 1, 'floor');
}

/** "3d 04h 12m" style duration (seconds as BigInt). Negative becomes "0s". */
export function formatDuration(seconds) {
  if (typeof seconds !== 'bigint') return '?';
  if (seconds <= 0n) return '0s';
  const d = seconds / 86400n;
  if (d > 1_000_000n) return '>1,000,000d';
  const h = (seconds % 86400n) / 3600n;
  const m = (seconds % 3600n) / 60n;
  const s = seconds % 60n;
  if (d > 0n) return d + 'd ' + String(h).padStart(2, '0') + 'h ' + String(m).padStart(2, '0') + 'm';
  if (h > 0n) return h + 'h ' + String(m).padStart(2, '0') + 'm';
  if (m > 0n) return m + 'm ' + String(s).padStart(2, '0') + 's';
  return s + 's';
}

/** UTC timestamp "YYYY-MM-DD HH:MM:SS UTC"; raw seconds if out of Date range; "-" for 0. */
export function formatTimestamp(seconds) {
  if (typeof seconds !== 'bigint') return '?';
  if (seconds === 0n) return '-';
  if (seconds < 0n || seconds > 8_000_000_000_000n) return 'timestamp ' + rawUnits(seconds);
  return new Date(Number(seconds) * 1000).toISOString().replace('T', ' ').replace(/\.\d+Z$/, ' UTC');
}

/** Format wei as native-token units (18 decimals) with a neutral label. */
export function formatNative(wei) {
  return formatUnits(wei, 18, 6) + ' (native token)';
}

// Characters that are never legitimate in text taken from the chain or an RPC. Everything here is rendered as U+FFFD:
//   \p{Cc} controls (incl. newlines, tabs, C1)        \p{Cf} format characters (zero-width, bidi marks and overrides,
//   \p{Cs} lone surrogates, \p{Co} private use,        invisible operators, BOM, soft hyphen, tag characters)
//   \p{Cn} unassigned, \p{Zl}/\p{Zp} line/paragraph separators, every space except U+0020 (\p{Zs}),
//   \p{Mn}/\p{Me} combining marks (zalgo, variation selectors U+FE00-FE0F / U+E0100-E01EF, U+034F, U+180B-180D, U+17B4/5),
// plus the "blank" letters that render as nothing: Hangul fillers U+115F, U+1160, U+3164, U+FFA0 and Braille blank
// U+2800. Property escapes follow the engine's Unicode version; the explicit list pins the ones that matter most.
const UNSAFE_CHAR =
  /^(?:[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\p{Zl}\p{Zp}\p{Mn}\p{Me}ᅟᅠㅤﾠ⠀͏឴឵᠋-᠏]|(?! )\p{Zs})$/u;

/**
 * Neutralise attacker-controlled text for display. Invisible, control, bidi, combining and exotic-space characters
 * become U+FFFD. The length cap counts CODE POINTS (never splits a surrogate pair); an ellipsis marks truncation.
 * With `{ ascii: true }` every remaining non-ASCII character is shown as a visible \u{hex} escape (counted at its escaped
 * length, so the output stays within `maxLen`), which also defeats look-alike letters (use it for revert reasons and RPC
 * error text, which have no business being non-ASCII).
 * textContent already prevents markup injection; this prevents visual spoofing.
 */
export function sanitizeText(s, maxLen = 32, opts = {}) {
  const str = typeof s === 'string' ? s : '';
  const ascii = !!(opts && opts.ascii);
  let out = '';
  let n = 0; // OUTPUT code points so far (an escape such as \u{421} counts as its own length)
  for (const ch of str) {
    let piece = ch;
    let width = 1;
    if (UNSAFE_CHAR.test(ch)) piece = '�';
    else if (ascii && ch.codePointAt(0) > 0x7e) {
      piece = '\\u{' + ch.codePointAt(0).toString(16) + '}';
      width = piece.length;
    }
    if (n + width > maxLen) return out + '…';
    out += piece;
    n += width;
  }
  return out;
}

/**
 * One-line variant for revert reasons and RPC messages: every run of line breaks / tabs / vertical whitespace becomes a
 * single space BEFORE sanitising, so attacker text can never start a new line (no forged "Error:" prefixes), and the
 * result is ASCII-only unless `opts.ascii === false`.
 */
export function sanitizeLine(s, maxLen = 120, opts = { ascii: true }) {
  let str = typeof s === 'string' ? s : '';
  if (str.length > maxLen * 8) str = str.slice(0, maxLen * 8);
  return sanitizeText(str.replace(/[\r\n\t\v\f\u0085\u2028\u2029]+/g, ' '), maxLen, opts);
}

/** Longest token symbol accepted for display. */
export const MAX_SYMBOL = 12;
const SYMBOL_RE = /^[A-Za-z0-9._-]{1,12}$/;

/**
 * Token symbol allow-list. The NFKC form of the symbol must match /^[A-Za-z0-9._-]{1,12}$/; the NFKC (plain ASCII)
 * form is returned. Anything else (Hangul filler, zalgo, Cyrillic or other look-alike letters, markup, whitespace,
 * over-long text) returns null and the caller shows the asset address instead. A symbol is never trusted for
 * identity, only used as a label next to the asset address.
 */
export function safeSymbol(raw) {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 64) return null;
  const n = raw.normalize('NFKC');
  return SYMBOL_RE.test(n) ? n : null;
}

/** Shorten a hex string to 0xabcd...1234. */
export function shortHex(h, head = 6, tail = 4) {
  if (typeof h !== 'string' || h.length <= head + tail + 3) return String(h);
  return h.slice(0, head) + '...' + h.slice(-tail);
}

/** Parse a bond id from untrusted text: positive decimal, at most 77 digits. Returns BigInt or null. */
export function parseBondId(s) {
  return typeof s === 'string' && /^[1-9][0-9]{0,76}$/.test(s) ? BigInt(s) : null;
}
