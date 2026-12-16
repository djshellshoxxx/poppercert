// keccak.js - pure-JS Keccak-256 (the original Keccak submission with 0x01 padding, as used by the EVM;
// NOT NIST SHA3-256, which pads with 0x06). 64-bit lanes are held as pairs of 32-bit words.
// Constants (round constants, rotation offsets) are derived from the FIPS 202 definitions at load time
// instead of being typed in, which removes a class of transcription errors. Licence: MIT.

import { bytesToHex } from './bytes.js';

const RATE = 136; // bytes: 1088-bit rate for a 256-bit output
const ROUNDS = 24;

// Rotation offsets for lane index x + 5y, from the (x,y) -> (y, 2x+3y) walk.
const ROT = new Uint8Array(25);
{
  let x = 1;
  let y = 0;
  for (let t = 0; t < 24; t++) {
    ROT[x + 5 * y] = (((t + 1) * (t + 2)) / 2) % 64;
    [x, y] = [y, (2 * x + 3 * y) % 5];
  }
}

// Round constants via the degree-8 LFSR from FIPS 202 section 3.2.5.
const RC_LO = new Uint32Array(ROUNDS);
const RC_HI = new Uint32Array(ROUNDS);
{
  let r = 1;
  const lfsr = () => {
    const bit = r & 1;
    r <<= 1;
    if (r & 0x100) r ^= 0x171;
    return bit;
  };
  for (let round = 0; round < ROUNDS; round++) {
    let lo = 0;
    let hi = 0;
    for (let j = 0; j < 7; j++) {
      if (lfsr()) {
        const pos = (1 << j) - 1; // bit position inside the 64-bit constant
        if (pos < 32) lo |= 1 << pos;
        else hi |= 1 << (pos - 32);
      }
    }
    RC_LO[round] = lo >>> 0;
    RC_HI[round] = hi >>> 0;
  }
}

// pi step: lane i moves to PI[i].
const PI = new Uint8Array(25);
for (let x = 0; x < 5; x++) {
  for (let y = 0; y < 5; y++) PI[x + 5 * y] = y + 5 * ((2 * x + 3 * y) % 5);
}

/** Keccak-f[1600] permutation over `s` (Uint32Array(50): lane i = s[2i] low, s[2i+1] high). */
function keccakF(s) {
  const bc = new Uint32Array(10);
  const b = new Uint32Array(50);
  for (let round = 0; round < ROUNDS; round++) {
    // theta
    for (let x = 0; x < 5; x++) {
      bc[2 * x] = s[2 * x] ^ s[2 * (x + 5)] ^ s[2 * (x + 10)] ^ s[2 * (x + 15)] ^ s[2 * (x + 20)];
      bc[2 * x + 1] =
        s[2 * x + 1] ^ s[2 * (x + 5) + 1] ^ s[2 * (x + 10) + 1] ^ s[2 * (x + 15) + 1] ^ s[2 * (x + 20) + 1];
    }
    for (let x = 0; x < 5; x++) {
      const nx = (x + 1) % 5;
      const px = (x + 4) % 5;
      const l1 = bc[2 * nx];
      const h1 = bc[2 * nx + 1];
      const dl = bc[2 * px] ^ ((l1 << 1) | (h1 >>> 31));
      const dh = bc[2 * px + 1] ^ ((h1 << 1) | (l1 >>> 31));
      for (let y = 0; y < 25; y += 5) {
        s[2 * (x + y)] ^= dl;
        s[2 * (x + y) + 1] ^= dh;
      }
    }
    // rho + pi
    for (let i = 0; i < 25; i++) {
      let lo = s[2 * i];
      let hi = s[2 * i + 1];
      let n = ROT[i];
      if (n >= 32) {
        const t = lo;
        lo = hi;
        hi = t;
        n -= 32;
      }
      const j = PI[i];
      if (n === 0) {
        b[2 * j] = lo;
        b[2 * j + 1] = hi;
      } else {
        b[2 * j] = (lo << n) | (hi >>> (32 - n));
        b[2 * j + 1] = (hi << n) | (lo >>> (32 - n));
      }
    }
    // chi
    for (let y = 0; y < 25; y += 5) {
      for (let x = 0; x < 5; x++) {
        const i1 = 2 * (y + ((x + 1) % 5));
        const i2 = 2 * (y + ((x + 2) % 5));
        s[2 * (y + x)] = b[2 * (y + x)] ^ (~b[i1] & b[i2]);
        s[2 * (y + x) + 1] = b[2 * (y + x) + 1] ^ (~b[i1 + 1] & b[i2 + 1]);
      }
    }
    // iota
    s[0] ^= RC_LO[round];
    s[1] ^= RC_HI[round];
  }
}

/** XOR a full RATE-byte block into the state (little-endian lanes). */
function absorbBlock(s, block, off) {
  for (let i = 0; i < RATE / 4; i++) {
    const o = off + 4 * i;
    s[i] ^= block[o] | (block[o + 1] << 8) | (block[o + 2] << 16) | (block[o + 3] << 24);
  }
}

/**
 * Keccak-256 of a byte array.
 * @param {Uint8Array} data
 * @returns {Uint8Array} 32-byte digest
 */
export function keccak256(data) {
  if (!(data instanceof Uint8Array)) throw new TypeError('keccak256 expects a Uint8Array');
  const s = new Uint32Array(50);
  let off = 0;
  while (data.length - off >= RATE) {
    absorbBlock(s, data, off);
    keccakF(s);
    off += RATE;
  }
  // final block with Keccak (0x01) multi-rate padding
  const last = new Uint8Array(RATE);
  last.set(data.subarray(off));
  last[data.length - off] ^= 0x01;
  last[RATE - 1] ^= 0x80;
  absorbBlock(s, last, 0);
  keccakF(s);
  const out = new Uint8Array(32);
  for (let i = 0; i < 8; i++) {
    out[4 * i] = s[i] & 0xff;
    out[4 * i + 1] = (s[i] >>> 8) & 0xff;
    out[4 * i + 2] = (s[i] >>> 16) & 0xff;
    out[4 * i + 3] = (s[i] >>> 24) & 0xff;
  }
  return out;
}

/** Keccak-256 as 0x-prefixed lower-case hex. */
export function keccak256Hex(data) {
  return bytesToHex(keccak256(data));
}
