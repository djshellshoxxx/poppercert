// claim-doc.js - the "popper-claim-doc/v1" file that says which claim text a bond's specHash stands for. Pure and local: no I/O,
// no key, no RPC. The only specHash rule is "keccak256-utf8-bytes": keccak256 of the exact bytes of the claim text file, the rule
// script/SeedLocal.s.sol uses. No normalisation, so a changed line ending or trailing newline is a different text. Whether text
// should be normalised first is still an open owner question.
// The document is public. It holds no secret and no proof, and a field that looks like one is refused. A matching hash shows which
// text was bonded, not that the text is true. Licence: MIT.

import { parseAddress, ZERO_ADDRESS } from './address.js';
import { isHexN, utf8ToBytes } from './bytes.js';
import { parseClaimParams } from './claim-build.js';
import { parseChainId } from './config.js';
import { keccak256Hex } from './keccak.js';
import { CLAIM_KINDS } from './tiers.js';

export const CLAIM_DOC_SCHEMA = 'popper-claim-doc/v1';
export const SPEC_HASH_RULE = 'keccak256-utf8-bytes';
export const MAX_CLAIM_DOC_BYTES = 16 * 1024;
export const MAX_CLAIM_TEXT_BYTES = 1024 * 1024;
/** Same cap and character rules as the createBond validator in claimant.js. */
export const MAX_METADATA_CHARS = 256;

const REQUIRED = Object.freeze(['schema', 'specHashRule', 'specHash', 'textSha256', 'kind', 'claimParams']);
const OPTIONAL = Object.freeze(['verifier', 'chainId', 'registry', 'metadataRef']);
const SECRET_LIKE = /secret|proof|salt|private|seed|mnemonic|preimage|signature/i;

/** Bad claim document or text. `code`: SIZE | JSON | SHAPE | DUPLICATE | SECRET. Messages never contain a value from the input. */
export class ClaimDocError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ClaimDocError';
    this.code = code;
  }
}

const bad = (message, code = 'SHAPE') => new ClaimDocError(code, message);

/** specHash of a claim text: keccak256 of its exact bytes. The bytes must be non-empty UTF-8. */
export function specHashOfBytes(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length === 0) throw bad('the claim text must be non-empty bytes');
  if (bytes.length > MAX_CLAIM_TEXT_BYTES) throw bad(`the claim text is larger than ${MAX_CLAIM_TEXT_BYTES} bytes`, 'SIZE');
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch (_) {
    throw bad('the claim text is not valid UTF-8');
  }
  return keccak256Hex(bytes);
}

/** Number of object keys written in a piece of VALID JSON. JSON.parse keeps the last of two equal keys, so callers compare counts. */
export function countJsonKeys(text) {
  let keys = 0;
  for (const s of text.matchAll(/"[^"\\]*(?:\\.[^"\\]*)*"(\s*:)?/g)) if (s[1] !== undefined) keys++;
  return keys;
}

function hex32(v, what) {
  if (typeof v !== 'string' || !isHexN(v, 32)) throw bad(`${what} must be 0x followed by 64 hex characters`);
  return v.toLowerCase();
}

function addressField(v, what) {
  const p = parseAddress(v);
  if (!p.ok || p.address === ZERO_ADDRESS) throw bad(`${what} must be a non-zero address with a valid checksum if it is mixed case`);
  return p.checksum;
}

/** Validate a claim document object and return it with fixed key order and lower-case hashes. */
export function normalizeClaimDoc(o) {
  if (o === null || typeof o !== 'object' || Array.isArray(o)) throw bad('a claim document must be a JSON object');
  const unknown = Object.keys(o).filter((k) => !REQUIRED.includes(k) && !OPTIONAL.includes(k));
  if (unknown.some((k) => SECRET_LIKE.test(k))) {
    throw bad('the document has a field that looks like a secret or a proof; a claim document is public and never holds one', 'SECRET');
  }
  if (unknown.length) throw bad('the document has an unknown field; allowed: ' + [...REQUIRED, ...OPTIONAL].join(', '));
  const has = (k) => Object.prototype.hasOwnProperty.call(o, k);
  const missing = REQUIRED.filter((k) => !has(k));
  if (missing.length) throw bad('the document is missing ' + missing.join(', '));
  if (o.schema !== CLAIM_DOC_SCHEMA) throw bad(`schema must be "${CLAIM_DOC_SCHEMA}"`);
  if (o.specHashRule !== SPEC_HASH_RULE) throw bad(`specHashRule must be "${SPEC_HASH_RULE}" (the only supported rule)`);
  if (!CLAIM_KINDS.includes(o.kind)) throw bad('kind must be one of ' + CLAIM_KINDS.join(', '));
  if (typeof o.claimParams !== 'string') throw bad('claimParams must be a hex string');
  try {
    parseClaimParams(o.kind, o.claimParams);
  } catch (_) {
    throw bad(`claimParams is not a valid ${o.kind} claim`);
  }
  const doc = {
    schema: CLAIM_DOC_SCHEMA,
    specHashRule: SPEC_HASH_RULE,
    specHash: hex32(o.specHash, 'specHash'),
    textSha256: hex32(o.textSha256, 'textSha256'),
    kind: o.kind,
    claimParams: o.claimParams.trim().toLowerCase(),
  };
  if (has('verifier')) doc.verifier = addressField(o.verifier, 'verifier');
  if (has('chainId')) {
    if (typeof o.chainId !== 'string' || !/^[1-9]/.test(o.chainId) || parseChainId(o.chainId) === null) {
      throw bad('chainId must be a positive chain id written as a decimal string');
    }
    doc.chainId = o.chainId.trim();
  }
  if (has('registry')) doc.registry = addressField(o.registry, 'registry');
  if (has('metadataRef')) {
    const m = o.metadataRef;
    // printable, and nothing that would change meaning inside the tuple that `cast` parses (see claimant.js)
    if (typeof m !== 'string' || m.length === 0 || m.length > MAX_METADATA_CHARS || /[\u0000-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069,()"\\]/.test(m)
      || m !== m.trim() || m.startsWith("'") || m.endsWith("'")) {
      throw bad(`metadataRef must be 1..${MAX_METADATA_CHARS} printable characters without , ( ) " \\ or surrounding spaces or quotes`);
    }
    doc.metadataRef = m;
  }
  return doc;
}

/**
 * Build a document from the claim text and the claim. `textSha256` is computed by the caller (there is no synchronous SHA-256 in a
 * browser without a dependency). Empty optional values are left out.
 */
export function buildClaimDoc({ textBytes, textSha256, kind, claimParams, verifier, chainId, registry, metadataRef } = {}) {
  const o = { schema: CLAIM_DOC_SCHEMA, specHashRule: SPEC_HASH_RULE, specHash: specHashOfBytes(textBytes), textSha256, kind, claimParams };
  const optional = { verifier, chainId: typeof chainId === 'bigint' || typeof chainId === 'number' ? String(chainId) : chainId, registry, metadataRef };
  for (const [k, v] of Object.entries(optional)) if (v !== undefined && v !== null && v !== '') o[k] = v;
  return normalizeClaimDoc(o);
}

/** Parse claim document text (untrusted). Throws ClaimDocError. */
export function parseClaimDoc(text) {
  if (typeof text !== 'string') throw bad('a claim document must be text', 'JSON');
  if (text.length > MAX_CLAIM_DOC_BYTES || utf8ToBytes(text).length > MAX_CLAIM_DOC_BYTES) {
    throw bad(`the claim document is larger than ${MAX_CLAIM_DOC_BYTES} bytes`, 'SIZE');
  }
  let o;
  try {
    o = JSON.parse(text);
  } catch (_) {
    throw bad('the claim document is not valid JSON', 'JSON');
  }
  const doc = normalizeClaimDoc(o);
  // every value is a string by now, so there is exactly one written key per field
  if (countJsonKeys(text) !== Object.keys(doc).length) throw bad('the claim document has a duplicate JSON key', 'DUPLICATE');
  return doc;
}

/** Canonical text: two-space JSON with a trailing newline. */
export function serializeClaimDoc(doc) {
  return JSON.stringify(normalizeClaimDoc(doc), null, 2) + '\n';
}

/**
 * Which fields of a document differ from a bond as getBond returns it. The bond has no kind, chain or registry in it, so those are
 * the caller's job. An incomplete bond object is an error, never a match.
 * @returns {Array<'specHash'|'claimParams'|'verifier'>}
 */
export function compareWithBond(doc, bond) {
  const d = normalizeClaimDoc(doc);
  if (!bond || typeof bond.specHash !== 'string' || typeof bond.claimParams !== 'string' || typeof bond.verifier !== 'string') {
    throw bad('the bond is incomplete, so nothing was compared');
  }
  const fields = d.verifier === undefined ? ['specHash', 'claimParams'] : ['specHash', 'claimParams', 'verifier'];
  return fields.filter((k) => bond[k].toLowerCase() !== d[k].toLowerCase());
}
