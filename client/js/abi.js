// Minimal ABI codec for the registry's view surface. Only what the client needs; no dependencies.
import { fromHex } from './keccak.js';

export const WORD = 32;

const strip = (hex) => (hex.startsWith('0x') ? hex.slice(2) : hex);

export function encodeUint(n) {
  const v = BigInt(n);
  if (v < 0n || v >= 1n << 256n) throw new Error('uint256 out of range');
  return v.toString(16).padStart(64, '0');
}

export function encodeAddress(a) {
  const h = strip(a).toLowerCase();
  if (!/^[0-9a-f]{40}$/.test(h)) throw new Error('bad address');
  return h.padStart(64, '0');
}

/** Encode calldata for static-argument functions: types are 'uint256' | 'address' | 'bytes32'. */
export function encodeCall(sel, types, values) {
  let out = strip(sel);
  types.forEach((t, i) => {
    if (t === 'uint256') out += encodeUint(values[i]);
    else if (t === 'address') out += encodeAddress(values[i]);
    else if (t === 'bytes32') {
      const h = strip(values[i]);
      if (!/^[0-9a-fA-F]{64}$/.test(h)) throw new Error('bad bytes32');
      out += h.toLowerCase();
    } else throw new Error('unsupported type ' + t);
  });
  return '0x' + out;
}

/** Word i of return data as a bigint. */
export function wordAt(data, i) {
  const h = strip(data);
  const start = i * 64;
  if (h.length < start + 64) throw new Error('return data too short');
  return BigInt('0x' + h.slice(start, start + 64));
}

export const decodeUint = (data, i = 0) => wordAt(data, i);
export const decodeBool = (data, i = 0) => {
  const w = wordAt(data, i);
  if (w > 1n) throw new Error('non-canonical bool');
  return w === 1n;
};
export const wordToAddress = (w) => '0x' + w.toString(16).padStart(40, '0');
export const wordToBytes32 = (w) => '0x' + w.toString(16).padStart(64, '0');

/** Decode a dynamic `bytes` whose offset (relative to `base` bytes) is stored in word `headWord`. */
export function decodeBytesAt(data, baseByte, headWord) {
  const h = strip(data);
  const rel = Number(wordAt(data, baseByte / WORD + headWord));
  const lenWord = (baseByte + rel) / WORD;
  const len = Number(wordAt(data, lenWord));
  const start = (baseByte + rel + WORD) * 2;
  if (h.length < start + len * 2) throw new Error('bytes out of bounds');
  return '0x' + h.slice(start, start + len * 2);
}

export const STATES = ['NONE', 'ACTIVE', 'UNBONDING', 'FALSIFIED', 'WITHDRAWN'];

/** Decode `getBond(uint256)` return data: (Bond memory) where Bond ends in a dynamic `bytes claimParams`. */
export function decodeBond(data) {
  const structOffset = Number(wordAt(data, 0)); // the struct itself is dynamic: 1 leading offset word
  if (structOffset !== WORD) throw new Error('unexpected struct offset');
  const w = (i) => wordAt(data, 1 + i);
  const state = Number(w(1));
  if (state >= STATES.length) throw new Error('unknown state');
  return {
    claimant: wordToAddress(w(0)),
    state,
    stateName: STATES[state],
    createdAt: Number(w(2)),
    unbondReadyAt: Number(w(3)),
    unbondingPeriod: Number(w(4)),
    holdUntil: Number(w(5)),
    challengeDeadline: Number(w(6)),
    scdCheckpoint: Number(w(7)),
    closedAt: Number(w(8)),
    trancheBps: Number(w(9)),
    vault: wordToAddress(w(10)),
    verifier: wordToAddress(w(11)),
    trancheRecipient: wordToAddress(w(12)),
    commitDepositWei: w(13),
    verifierCodehash: wordToBytes32(w(14)),
    specHash: wordToBytes32(w(15)),
    shares: w(16),
    principalAssets: w(17),
    baselineAssets: w(18),
    scdAccum: w(19),
    claimParams: decodeBytesAt(data, WORD, 20),
  };
}

/** Decode `slashableAssets(uint256)` -> (bool ok, uint256 assets). */
export function decodeSlashable(data) {
  return { ok: decodeBool(data, 0), assets: decodeUint(data, 1) };
}

export { fromHex };
