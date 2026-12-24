// mpt.js - Merkle-Patricia trie proof verification (EIP-1186 eth_getProof, account and storage tries). Pure, no I/O.
//
// A proof is the list of RLP trie nodes from the root to the key. Nothing in it is trusted:
//   * the first node must hash to the root, every later one to the 32-byte reference held by its parent;
//   * a node whose encoding is shorter than 32 bytes is embedded in its parent and is read from there (never listed again);
//   * node shapes are strict: 17-item branch, 2-item extension or leaf with a canonical hex-prefix path;
//   * a walk that ends early is an EXCLUSION proof (the key is absent) only when the last node really diverges from the key;
//   * a missing node, and any node left over after the walk, is an error.
// Both answers are therefore statements about the root: "the value is X" or "there is no value". Licence: MIT.

import { hexToBytes, bytesToHex, isHexN, bigintToBytes } from './bytes.js';
import { keccak256, keccak256Hex } from './keccak.js';
import { decodeRlp, encodeRlp, rlpBytesToUint } from './rlp.js';

/** Typed proof error. `code` is one of INPUT, HASH, MISSING, EXTRA, NODE, VALUE. */
export class MptError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'MptError';
    this.code = code;
  }
}

/** keccak256(rlp('')): root of an empty trie. */
export const EMPTY_TRIE_ROOT = keccak256Hex(Uint8Array.of(0x80));
/** keccak256(''): code hash of an account without code. */
export const EMPTY_CODE_HASH = keccak256Hex(new Uint8Array(0));
/** 64 nibbles of a hashed key plus the root: no path through a secure trie is longer. */
export const MAX_PROOF_NODES = 65;
/** A full branch of 16 hash references is 532 bytes; account and storage leaves are far smaller. */
export const MAX_NODE_BYTES = 1024;

function toNibbles(bytes) {
  const out = new Uint8Array(bytes.length * 2);
  for (let i = 0; i < bytes.length; i++) {
    out[2 * i] = bytes[i] >> 4;
    out[2 * i + 1] = bytes[i] & 15;
  }
  return out;
}

/** Hex-prefix (compact) path of a 2-item node: {leaf, path}. Rejects unknown flags and dirty padding. */
function decodePath(enc) {
  if (!(enc instanceof Uint8Array) || enc.length === 0) throw new MptError('NODE', 'node path is not a byte string');
  const n = toNibbles(enc);
  const flag = n[0];
  if (flag > 3) throw new MptError('NODE', 'unknown hex-prefix flag');
  const odd = (flag & 1) === 1;
  if (!odd && n[1] !== 0) throw new MptError('NODE', 'hex-prefix padding is not zero');
  return { leaf: flag >= 2, path: n.subarray(odd ? 1 : 2) };
}

/** A child reference: null (no child), {hash} or {node} (embedded, encoding shorter than 32 bytes). */
function childRef(item) {
  if (item instanceof Uint8Array) {
    if (item.length === 0) return null;
    if (item.length === 32) return { hash: bytesToHex(item) };
    throw new MptError('NODE', 'child reference is neither empty nor 32 bytes');
  }
  if (encodeRlp(item).length >= 32) throw new MptError('NODE', 'embedded node is not shorter than 32 bytes');
  return { node: item };
}

const isPrefixAt = (key, at, path) => path.length <= key.length - at && path.every((x, i) => key[at + i] === x);

/**
 * Verify a Merkle-Patricia proof for `key` under `root`.
 * @param {string} root 0x 32-byte trie root
 * @param {Uint8Array} key trie key as stored (secure tries: the keccak of the address or slot, see the wrappers below)
 * @param {Uint8Array[]} proof RLP nodes, root first
 * @returns {Uint8Array | null} the proven value, or null when the proof shows the key is absent. Throws MptError / RlpError.
 */
export function verifyMptProof(root, key, proof) {
  if (!isHexN(root, 32) || !(key instanceof Uint8Array) || key.length === 0 || key.length > 32) throw new MptError('INPUT', 'bad root or key');
  if (!Array.isArray(proof) || proof.some((n) => !(n instanceof Uint8Array))) throw new MptError('INPUT', 'proof must be a list of byte strings');
  if (proof.length > MAX_PROOF_NODES) throw new MptError('INPUT', 'proof has too many nodes');
  const want = root.toLowerCase();
  let used = 0;
  const load = (hash) => {
    if (used >= proof.length) throw new MptError('MISSING', 'proof ends before the key is resolved');
    const raw = proof[used++];
    if (raw.length > MAX_NODE_BYTES) throw new MptError('NODE', 'trie node too large');
    if (keccak256Hex(raw) !== hash) throw new MptError('HASH', `proof node ${used - 1} does not match the hash that refers to it`);
    return decodeRlp(raw, { maxBytes: MAX_NODE_BYTES });
  };
  const done = (value) => {
    if (used !== proof.length) throw new MptError('EXTRA', 'proof contains nodes that are not on the path');
    return value;
  };

  // An empty trie has nothing to show: clients send no node at all, or the one-byte empty node.
  if (want === EMPTY_TRIE_ROOT) {
    if (proof.length > 0) load(want);
    return done(null);
  }

  const nibbles = toNibbles(key);
  let at = 0;
  let node = load(want);
  for (;;) {
    if (!Array.isArray(node)) throw new MptError('NODE', 'trie node is not a list');
    let next;
    if (node.length === 17) {
      const refs = node.slice(0, 16).map(childRef);
      if (!(node[16] instanceof Uint8Array)) throw new MptError('NODE', 'branch value is not a byte string');
      if (at === nibbles.length) return done(node[16].length > 0 ? node[16] : null);
      next = refs[nibbles[at++]];
      if (next === null) return done(null);
    } else if (node.length === 2) {
      const { leaf, path } = decodePath(node[0]);
      const hit = isPrefixAt(nibbles, at, path);
      if (leaf) {
        if (!(node[1] instanceof Uint8Array) || node[1].length === 0) throw new MptError('NODE', 'leaf has no value');
        return done(hit && at + path.length === nibbles.length ? node[1] : null);
      }
      if (path.length === 0) throw new MptError('NODE', 'extension with an empty path');
      next = childRef(node[1]);
      if (next === null) throw new MptError('NODE', 'extension without a child');
      if (!hit) return done(null);
      at += path.length;
    } else {
      throw new MptError('NODE', 'trie node must have 2 or 17 items');
    }
    node = next.node ?? load(next.hash);
  }
}

/** Fixed 32-byte string from a decoded RLP item, as lower-case hex. */
function hash32(item, what) {
  if (!(item instanceof Uint8Array) || item.length !== 32) throw new MptError('VALUE', what + ' is not 32 bytes');
  return bytesToHex(item);
}

/**
 * Account proof against a state root (secure trie: key = keccak(address)).
 * @returns {{nonce: bigint, balance: bigint, storageHash: string, codeHash: string} | null} null when the account does not exist
 */
export function verifyAccountProof(stateRoot, address, proof) {
  if (!isHexN(address, 20)) throw new MptError('INPUT', 'bad address');
  const value = verifyMptProof(stateRoot, keccak256(hexToBytes(address)), proof);
  if (value === null) return null;
  const a = decodeRlp(value);
  if (!Array.isArray(a) || a.length !== 4) throw new MptError('VALUE', 'account must have 4 fields');
  return {
    nonce: rlpBytesToUint(a[0], 8),
    balance: rlpBytesToUint(a[1], 32),
    storageHash: hash32(a[2], 'storage root'),
    codeHash: hash32(a[3], 'code hash'),
  };
}

/**
 * Storage proof against an account's storage root (key = keccak(32-byte slot)). Returns the word; an absent slot is 0.
 * Consensus clients delete a slot that is set to zero, but anvil keeps it as a leaf holding RLP 0x80. The root commits to that
 * leaf as well and zero is its only reading, so it is accepted.
 */
export function verifyStorageProof(storageHash, slot, proof) {
  if (typeof slot !== 'bigint' || slot < 0n || slot >> 256n !== 0n) throw new MptError('INPUT', 'bad storage slot');
  const value = verifyMptProof(storageHash, keccak256(bigintToBytes(slot, 32)), proof);
  return value === null ? 0n : rlpBytesToUint(decodeRlp(value), 32);
}
