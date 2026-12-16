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

/** Shorten for display: 0x1234...abcd. */
export function shortAddress(addr) {
  return isAddress(addr) ? addr.slice(0, 6) + '...' + addr.slice(-4) : String(addr);
}
