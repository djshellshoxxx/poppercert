// address.js - EVM address helpers (validation, EIP-55 checksum, display shortening). Licence: MIT.

import { isHexN, utf8ToBytes, bytesToHex } from './bytes.js';
import { keccak256 } from './keccak.js';

export const ZERO_ADDRESS = '0x' + '0'.repeat(40);

/** True for any 0x + 40 hex address (case ignored; checksum NOT enforced). */
export function isAddress(s) {
  return isHexN(s, 20);
}

/** EIP-55 mixed-case checksum encoding. Throws on malformed input. */
export function toChecksumAddress(addr) {
  if (!isAddress(addr)) throw new TypeError('not an address');
  const lo = addr.slice(2).toLowerCase();
  const h = bytesToHex(keccak256(utf8ToBytes(lo))).slice(2);
  let out = '0x';
  for (let i = 0; i < 40; i++) out += parseInt(h[i], 16) >= 8 ? lo[i].toUpperCase() : lo[i];
  return out;
}

/**
 * Parse an address typed or pasted by a person, enforcing EIP-55.
 *  - mixed-case input MUST equal its checksum form, otherwise it is rejected (a typo or a tampered address);
 *  - all-lowercase / all-uppercase input is accepted but carries NO checksum protection: `unchecksummed` is true when it
 *    contains letters, so callers can warn and echo the checksummed form back.
 * @returns {{ok: true, address: string, checksum: string, unchecksummed: boolean} | {ok: false, error: string}}
 */
export function parseAddress(input) {
  const s = typeof input === 'string' ? input.trim() : '';
  if (!isAddress(s)) return { ok: false, error: 'must be a 0x address (40 hex characters)' };
  const body = s.slice(2);
  const hasLower = /[a-f]/.test(body);
  const hasUpper = /[A-F]/.test(body);
  const checksum = toChecksumAddress(s);
  if (hasLower && hasUpper && checksum !== s) {
    // Deliberately NO corrected address in this message: a "did you mean 0x..." hint is the checksum of the DIGITS that were
    // typed, so copying it yields a checksum-valid but still wrong address. Go back to the original source instead.
    return { ok: false, error: 'bad EIP-55 checksum: the mixed-case address does not match its checksum and was not accepted' };
  }
  return { ok: true, address: s.toLowerCase(), checksum, unchecksummed: !(hasLower && hasUpper) && (hasLower || hasUpper) };
}

/** Shorten for display: 0x1234...abcd. */
export function shortAddress(addr) {
  return isAddress(addr) ? addr.slice(0, 6) + '...' + addr.slice(-4) : String(addr);
}
