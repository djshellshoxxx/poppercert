// release-manifest.js - the portable release manifest behind a SignedReleaseFalsifier bond ("popper-release-manifest/v1"): strict
// parser, canonical serialization, Merkle root and inclusion path, all exactly as src/libraries/MerkleLib.sol verifies them.
//   leaf = keccak256(0x00 ++ abi.encode(nameHash, versionHash, expectedHash)),  node = keccak256(0x01 ++ min(a,b) ++ max(a,b))
//   nameHash = keccak256(utf8(name)),  versionHash = keccak256(utf8(version)),  expectedHash = the entry's `hash`
// Equal content gives equal bytes and an equal root: entries are always ordered by (name, version), whatever order the file has.
// One entry per (name, version): the signed digest does not bind the leaf, so with two entries for one pair the key's own
// legitimate signature over the first falsifies the claim through the second (design section 9). Give every artifact and platform
// its own name. The root binds names, versions and hashes only; `hashAlgorithm` tells a person how to recompute them and is NOT
// bound. Pure and local, no I/O. The input is untrusted: size-capped, exact keys only, duplicate JSON keys rejected.
// Licence: MIT.

import { encode } from './abi.js';
import { bytesToHex, concatBytes, hexToBytes, isHexN, utf8ToBytes } from './bytes.js';
import { keccak256Hex } from './keccak.js';

export const MANIFEST_SCHEMA = 'popper-release-manifest/v1';
export const HASH_ALGORITHMS = Object.freeze(['sha256', 'keccak256']);
export const MAX_MANIFEST_BYTES = 2 * 1024 * 1024;
export const MAX_MANIFEST_ENTRIES = 4096;
export const MAX_NAME_CHARS = 200;
export const MAX_VERSION_CHARS = 100;
/** MerkleLib.MAX_DEPTH: the verifier rejects a longer path. */
export const MAX_MERKLE_DEPTH = 32;

const ZERO32 = '0x' + '00'.repeat(32);
const BYTES32_X3 = [{ type: 'bytes32' }, { type: 'bytes32' }, { type: 'bytes32' }];
// Printable ASCII, no space at either end: two names that look alike but hash differently (homoglyphs, NFC / NFD) cannot occur.
const LABEL_RE = /^[\x21-\x7e](?:[\x20-\x7e]*[\x21-\x7e])?$/;

/** Bad manifest or lookup. `code`: SIZE | JSON | SHAPE | DUPLICATE | NOT_FOUND. */
export class ManifestError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ManifestError';
    this.code = code;
  }
}

const bad = (message, code = 'SHAPE') => new ManifestError(code, message);

/* ------------------------------------------------------------------ hashing (MerkleLib) */

function label(value, what, max) {
  if (typeof value !== 'string' || value.length === 0 || value.length > max || !LABEL_RE.test(value)) {
    throw bad(`${what} must be 1..${max} printable ASCII characters with no space at either end`);
  }
  return value;
}

/** keccak256(utf8(name)) for a valid release name. */
export const nameHashOf = (name) => keccak256Hex(utf8ToBytes(label(name, 'name', MAX_NAME_CHARS)));
/** keccak256(utf8(version)) for a valid release version. */
export const versionHashOf = (version) => keccak256Hex(utf8ToBytes(label(version, 'version', MAX_VERSION_CHARS)));

/** MerkleLib.leafHash(abi.encode(nameHash, versionHash, expectedHash)). */
export function releaseLeaf(nameHash, versionHash, expectedHash) {
  return keccak256Hex(concatBytes(Uint8Array.of(0), encode(BYTES32_X3, [nameHash, versionHash, expectedHash])));
}

/** MerkleLib.nodeHash(a, b): sorted pair, no direction bit. Both must be lower-case 32-byte hex (string order is numeric order). */
export function merkleNode(a, b) {
  const [lo, hi] = a < b ? [a, b] : [b, a];
  return keccak256Hex(concatBytes(Uint8Array.of(1), hexToBytes(lo), hexToBytes(hi)));
}

/** MerkleLib.verify(path, root, leaf). An empty path means root == leaf. */
export function verifyInclusion(path, root, leaf) {
  if (!Array.isArray(path) || path.length > MAX_MERKLE_DEPTH) return false;
  if (![root, leaf, ...path].every((h) => isHexN(h, 32))) return false;
  return path.reduce((h, sibling) => merkleNode(h, sibling.toLowerCase()), leaf.toLowerCase()) === root.toLowerCase();
}

/* ------------------------------------------------------------------ parsing and canonical form */

function exactKeys(o, keys, what) {
  if (o === null || typeof o !== 'object' || Array.isArray(o)) throw bad(`${what} must be a JSON object`);
  const have = Object.keys(o);
  if (have.length !== keys.length || !keys.every((k) => Object.prototype.hasOwnProperty.call(o, k))) {
    throw bad(`${what} must have exactly the keys ${keys.join(', ')}`);
  }
}

const byText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Validate a manifest object and return its canonical form (new object: fixed key order, entries ordered by name then version,
 * lower-case hashes). Every other function here goes through it, so an unchecked manifest never reaches the hashing.
 * @returns {{schema: string, hashAlgorithm: string, entries: Array<{name: string, version: string, hash: string}>}}
 */
export function normalizeManifest(o) {
  exactKeys(o, ['schema', 'hashAlgorithm', 'entries'], 'manifest');
  if (o.schema !== MANIFEST_SCHEMA) throw bad(`manifest schema must be "${MANIFEST_SCHEMA}"`);
  if (!HASH_ALGORITHMS.includes(o.hashAlgorithm)) throw bad(`hashAlgorithm must be one of ${HASH_ALGORITHMS.join(', ')}`);
  if (!Array.isArray(o.entries) || o.entries.length === 0) throw bad('entries must be a non-empty array');
  if (o.entries.length > MAX_MANIFEST_ENTRIES) throw bad(`more than ${MAX_MANIFEST_ENTRIES} entries`, 'SIZE');
  const seen = new Set();
  const entries = o.entries.map((e, i) => {
    const at = `entry ${i + 1}`;
    exactKeys(e, ['name', 'version', 'hash'], at);
    label(e.name, `${at}: name`, MAX_NAME_CHARS);
    label(e.version, `${at}: version`, MAX_VERSION_CHARS);
    if (!isHexN(e.hash, 32)) throw bad(`${at}: hash must be 0x followed by 64 hex characters`);
    const hash = e.hash.toLowerCase();
    if (hash === ZERO32) throw bad(`${at}: hash is all zero (a placeholder: any real release signed under this entry would falsify the claim)`);
    const pair = nameHashOf(e.name) + versionHashOf(e.version);
    if (seen.has(pair)) {
      throw bad(`${at}: "${e.name}" "${e.version}" is listed twice; the key's own signature over one entry would falsify the other. `
        + 'Use a distinct name per artifact and platform', 'DUPLICATE');
    }
    seen.add(pair);
    return { name: e.name, version: e.version, hash };
  });
  entries.sort((a, b) => byText(a.name, b.name) || byText(a.version, b.version));
  return { schema: MANIFEST_SCHEMA, hashAlgorithm: o.hashAlgorithm, entries };
}

/** Parse manifest text (untrusted) into its canonical form. Throws ManifestError. */
export function parseManifest(text) {
  if (typeof text !== 'string') throw bad('manifest must be text', 'JSON');
  if (text.length > MAX_MANIFEST_BYTES || utf8ToBytes(text).length > MAX_MANIFEST_BYTES) throw bad(`manifest is larger than ${MAX_MANIFEST_BYTES} bytes`, 'SIZE');
  let o;
  try {
    o = JSON.parse(text);
  } catch (_) {
    throw bad('manifest is not valid JSON', 'JSON');
  }
  const m = normalizeManifest(o);
  // JSON.parse silently keeps the last of two equal keys, so one file could show a person other content than it hashes to. The text is
  // valid JSON here, so scanning string by string is exact: a string followed by ":" is a key, and the shape fixes how many there are.
  let keys = 0;
  for (const s of text.matchAll(/"[^"\\]*(?:\\.[^"\\]*)*"(\s*:)?/g)) if (s[1] !== undefined) keys++;
  if (keys !== 3 + 3 * m.entries.length) throw bad('manifest has a duplicate JSON key', 'DUPLICATE');
  return m;
}

/** Canonical text of a manifest: pure ASCII, two-space JSON, trailing newline. Publish exactly these bytes. */
export function serializeManifest(manifest) {
  return JSON.stringify(normalizeManifest(manifest), null, 2) + '\n';
}

/* ------------------------------------------------------------------ root and inclusion path */

/** All tree levels, leaves first, for a canonical manifest. An odd last node moves up unchanged (it is never paired with itself). */
function treeLevels(m) {
  const levels = [m.entries.map((e) => releaseLeaf(nameHashOf(e.name), versionHashOf(e.version), e.hash))];
  while (levels.at(-1).length > 1) {
    const below = levels.at(-1);
    const up = [];
    for (let i = 0; i < below.length; i += 2) up.push(i + 1 < below.length ? merkleNode(below[i], below[i + 1]) : below[i]);
    levels.push(up);
  }
  return levels;
}

/** Merkle root of a manifest: the `manifestRoot` of a SignedReleaseFalsifier claim. */
export function manifestRoot(manifest) {
  return treeLevels(normalizeManifest(manifest)).at(-1)[0];
}

/**
 * The inclusion proof that the manifest expects `hash` for (name, version).
 * @returns {{nameHash: string, versionHash: string, expectedHash: string, leaf: string, path: string[], root: string}}
 */
export function inclusionPath(manifest, name, version) {
  const m = normalizeManifest(manifest);
  const nameHash = nameHashOf(name);
  const versionHash = versionHashOf(version);
  let i = m.entries.findIndex((e) => e.name === name && e.version === version);
  if (i === -1) throw bad('the manifest has no entry for that name and version, so nothing can be proven about it', 'NOT_FOUND');
  const expectedHash = m.entries[i].hash;
  const levels = treeLevels(m);
  const leaf = levels[0][i];
  const path = [];
  for (const level of levels.slice(0, -1)) {
    const sibling = level[i ^ 1];
    if (sibling !== undefined) path.push(sibling);
    i >>= 1;
  }
  const root = levels.at(-1)[0];
  if (!verifyInclusion(path, root, leaf)) throw bad('internal error: the computed path does not reach the root');
  return { nameHash, versionHash, expectedHash, leaf, path, root };
}
