// cert-manifest.js - "popper-certificate-manifest/v1": which certificates were listed together. Pure, no I/O.
//
// {format, chainId, registry, entries: [{bondId, blockNumber, blockHash, certificateId}]}, all values strings, entries sorted by
// (bondId, blockNumber) and unique. A certificateId occurs once too: it covers the bond id and the block, so the same id under
// two entries is always false. No file names or paths: a certificate is found by its id. The manifest id is keccak256 of the
// canonical JSON (certificate.js), which is the exported file byte for byte.
//
// A manifest is only as good as the place the reader got its id from: AUTHENTIC means the file matches an id the reader
// supplied, and nothing else. It says which certificates were listed together, never that a claim is true. There are no
// signatures here: whether a manifest should carry an outside signature is an open question for the owner.
// Licence: MIT.

import { utf8ToBytes, isHexN } from './bytes.js';
import { keccak256Hex } from './keccak.js';
import { sanitizeLine } from './format.js';
import { CLAIM_STATEMENT, STATUS, canonicalJson, certificateId, verifyCertificate } from './certificate.js';

export const MANIFEST_FORMAT = 'popper-certificate-manifest/v1';
export const MANIFEST_VERDICT_FORMAT = 'popper-certificate-manifest-verdict/v1';
export const MAX_ENTRIES = 4096;
/** Room for MAX_ENTRIES entries (under 300 bytes each) plus pretty printing. */
export const MAX_MANIFEST_CHARS = 2 * 1024 * 1024;
export const MANIFEST_STATEMENT = 'An authentic manifest says which certificates were listed together, never that a claim is true.';

export const MANIFEST_STATUS = Object.freeze({
  AUTHENTIC: 'AUTHENTIC', // the manifest id equals the one the reader supplied
  UNTRUSTED: 'UNTRUSTED', // no id was supplied to compare with
  MISMATCH: 'MISMATCH', // a different manifest than the one the reader expects
  INVALID: 'INVALID', // not a manifest at all
});

/** Per-entry and per-file machine codes. */
export const ENTRY_CODE = Object.freeze({
  OK: 'OK',
  MISSING_FILE: 'MISSING_FILE', // listed, not supplied
  SWAPPED_FILE: 'SWAPPED_FILE', // another certificate for the same bond and block in its place
  EXTRA_FILE: 'EXTRA_FILE', // supplied, not listed
  NOT_PROVEN: 'NOT_PROVEN', // the listed file is here but does not verify as PROVEN
  ENTRY_MISMATCH: 'ENTRY_MISMATCH', // the file has the listed id, but the entry describes it wrongly
  UNPARSABLE_FILE: 'UNPARSABLE_FILE', // supplied, but it does not parse as a certificate, so it matches no entry
});

export class ManifestError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ManifestError';
    this.code = code;
  }
}
const fail = (code, message) => {
  throw new ManifestError(code, message);
};

const DEC = /^(?:0|[1-9][0-9]{0,77})$/;
const isDec = (v, bits) => typeof v === 'string' && DEC.test(v) && BigInt(v) >> BigInt(bits) === 0n;
const isLowerHex = (v, bytes) => typeof v === 'string' && v === v.toLowerCase() && isHexN(v, bytes);

function exactShape(o, where, keys) {
  if (o === null || typeof o !== 'object' || Array.isArray(o)) fail('SCHEMA', `${where} must be an object`);
  if (keys.some((k) => !Object.hasOwn(o, k)) || Object.keys(o).length !== keys.length) fail('SCHEMA', `${where} must have exactly the fields ${keys.join(', ')}`);
}

const slotOf = (bondId, blockNumber) => `${bondId}:${blockNumber}`;
const order = (a, b) => {
  const x = BigInt(a.bondId) - BigInt(b.bondId) || BigInt(a.blockNumber) - BigInt(b.blockNumber);
  return x < 0n ? -1 : x > 0n ? 1 : 0;
};

/** Strict schema check: exact fields, sorted unique entries, unique certificate ids, size caps. Throws ManifestError, returns the manifest. */
export function readManifest(m) {
  exactShape(m, 'manifest', ['chainId', 'entries', 'format', 'registry']);
  if (m.format !== MANIFEST_FORMAT) fail('SCHEMA', `format must be ${MANIFEST_FORMAT}`);
  if (!isDec(m.chainId, 64) || m.chainId === '0') fail('SCHEMA', 'chainId must be a positive decimal string');
  if (!isLowerHex(m.registry, 20)) fail('SCHEMA', 'registry must be a lower-case 0x address');
  if (!Array.isArray(m.entries) || m.entries.length === 0 || m.entries.length > MAX_ENTRIES) fail('SCHEMA', `entries must be a list of 1 to ${MAX_ENTRIES}`);
  const ids = new Set();
  m.entries.forEach((e, i) => {
    const where = `entries[${i}]`;
    exactShape(e, where, ['bondId', 'blockHash', 'blockNumber', 'certificateId']);
    if (!isDec(e.bondId, 256) || e.bondId === '0') fail('SCHEMA', `${where}.bondId must be a positive decimal string`);
    if (!isDec(e.blockNumber, 64)) fail('SCHEMA', `${where}.blockNumber must be a decimal string`);
    if (!isLowerHex(e.blockHash, 32) || !isLowerHex(e.certificateId, 32)) fail('SCHEMA', `${where} hashes must be 32 bytes of lower-case 0x hex`);
    if (i > 0 && order(m.entries[i - 1], e) >= 0) fail('SCHEMA', 'entries must be sorted by bondId then blockNumber, one per bond and block');
    if (ids.has(e.certificateId)) fail('SCHEMA', `${where} lists a certificate id more than once: one certificate is about one bond at one block`);
    ids.add(e.certificateId);
  });
  return m;
}

/** Parse manifest text. Like parseCertificate: whitespace may differ, anything JSON.parse would paper over is refused. */
export function parseManifest(text) {
  if (typeof text !== 'string') fail('INPUT', 'manifest text expected');
  if (text.length > MAX_MANIFEST_CHARS) fail('SIZE', 'manifest is too large');
  let value;
  try {
    value = JSON.parse(text);
  } catch (_) {
    fail('INPUT', 'not valid JSON');
  }
  let canonical;
  try {
    canonical = canonicalJson(value);
  } catch (_) {
    fail('CANONICAL', 'only objects, arrays and plain strings are allowed');
  }
  if (text.replace(/[ \t\r\n]+/g, '') !== canonical) fail('CANONICAL', 'not canonical JSON: keys must be sorted and unique, strings unescaped');
  return readManifest(value);
}

export function manifestId(manifest) {
  return keccak256Hex(utf8ToBytes(canonicalJson(readManifest(manifest))));
}

/**
 * Build a manifest from parsed certificates. Each must be self-consistent (no trusted hash is needed to list it), and all must
 * name the same chain id and registry. Listing a certificate vouches for nothing.
 */
export function buildManifest(certs) {
  if (!Array.isArray(certs) || certs.length === 0) fail('INPUT', 'at least one certificate is needed');
  if (certs.length > MAX_ENTRIES) fail('SIZE', `at most ${MAX_ENTRIES} certificates`);
  const entries = certs.map((cert, i) => {
    const v = verifyCertificate(cert);
    if (v.status === STATUS.INVALID) fail('CERTIFICATE', `certificate #${i + 1} is not valid: ${v.failure.message} [${v.failure.code}]`);
    return {
      chainId: cert.chainId,
      registry: cert.registry,
      entry: { bondId: cert.bondId, blockNumber: cert.block.number, blockHash: cert.block.hash, certificateId: v.certificateId },
    };
  });
  const { chainId, registry } = entries[0];
  if (entries.some((e) => e.chainId !== chainId)) fail('MIXED', 'the certificates declare different chain ids');
  if (entries.some((e) => e.registry !== registry)) fail('MIXED', 'the certificates are for different registries');
  const list = entries.map((e) => e.entry).sort(order);
  if (list.some((e, i) => i > 0 && order(list[i - 1], e) === 0)) fail('DUPLICATE', 'two certificates for the same bond and block');
  return readManifest({ format: MANIFEST_FORMAT, chainId, registry, entries: list });
}

/* ------------------------------------------------------------------ verification */

function readOptions(options) {
  const out = { trustedManifestId: null, expectedRegistry: null, expectedChainId: null, trustedBlockHashes: new Map() };
  for (const [k, v] of Object.entries(options)) {
    if (!Object.hasOwn(out, k)) fail('OPTIONS', 'unknown option: ' + sanitizeLine(k, 40));
    if (v === undefined || v === null) continue;
    if (k === 'expectedChainId') {
      if (typeof v !== 'bigint' || v <= 0n) fail('OPTIONS', 'expectedChainId must be a positive bigint');
    } else if (k === 'trustedBlockHashes') {
      if (!(v instanceof Map) || [...v].some(([n, h]) => typeof n !== 'bigint' || !isHexN(h, 32))) fail('OPTIONS', 'trustedBlockHashes must be a Map of bigint block number to 32-byte hash');
    } else if (!isHexN(v, k === 'expectedRegistry' ? 20 : 32)) {
      fail('OPTIONS', `${k} is not 0x hex of the right size`);
    }
    out[k] = typeof v === 'string' ? v.toLowerCase() : v;
  }
  return out;
}

/** What a supplied file says about itself, only as far as needed to match it to an entry. */
function describeFile(cert, index) {
  let id = null;
  try {
    id = certificateId(cert);
  } catch (_) {
    // not canonical material: it matches nothing
  }
  const bondId = typeof cert?.bondId === 'string' && DEC.test(cert.bondId) ? cert.bondId : null;
  const blockNumber = typeof cert?.block?.number === 'string' && DEC.test(cert.block.number) ? cert.block.number : null;
  return { index, cert, id, bondId, blockNumber, used: false };
}

/**
 * Check a manifest and the certificates supplied with it. Never throws for a bad manifest or certificate; throws only for bad
 * options. `ok` is true only when the manifest is AUTHENTIC, its chain and registry are the expected ones, every listed file is
 * there and PROVEN, and nothing else was supplied.
 * @param {object} manifest parsed manifest (parseManifest)
 * @param {(object|null)[]} certs parsed certificates, in any order; null stands for a supplied file that did not parse
 * @param {{trustedManifestId?: string, expectedRegistry?: string, expectedChainId?: bigint, trustedBlockHashes?: Map<bigint, string>}} [options]
 *   all of them must come from somewhere other than the manifest and the files
 */
export function verifyManifest(manifest, certs, options = {}) {
  const o = readOptions(options);
  const verdict = {
    format: MANIFEST_VERDICT_FORMAT,
    status: MANIFEST_STATUS.INVALID,
    ok: false,
    manifestId: null,
    failures: [], // machine codes that make ok false, each once
    entries: [],
    extra: [],
    note: MANIFEST_STATEMENT,
    statement: CLAIM_STATEMENT,
  };
  const problems = new Set();
  try {
    verdict.manifestId = manifestId(manifest);
  } catch (e) {
    verdict.failures = [e instanceof ManifestError ? e.code : 'SCHEMA'];
    return verdict;
  }
  if (!Array.isArray(certs) || certs.length > MAX_ENTRIES * 2) fail('OPTIONS', 'certificates must be a list of a bounded size');

  if (o.trustedManifestId === null) verdict.status = MANIFEST_STATUS.UNTRUSTED;
  else verdict.status = verdict.manifestId === o.trustedManifestId ? MANIFEST_STATUS.AUTHENTIC : MANIFEST_STATUS.MISMATCH;
  if (verdict.status !== MANIFEST_STATUS.AUTHENTIC) problems.add(verdict.status === MANIFEST_STATUS.MISMATCH ? 'MANIFEST_ID' : 'NO_MANIFEST_ID');
  if (o.expectedRegistry !== null && manifest.registry !== o.expectedRegistry) problems.add('REGISTRY');
  if (o.expectedChainId !== null && BigInt(manifest.chainId) !== o.expectedChainId) problems.add('CHAIN');

  const files = certs.map(describeFile);
  const take = (pred) => {
    const f = files.find((x) => !x.used && pred(x));
    if (f) f.used = true;
    return f;
  };
  // Exact ids first, so that a substitute never claims the slot of a file that is present.
  const exact = manifest.entries.map((e) => take((f) => f.id === e.certificateId));
  manifest.entries.forEach((e, i) => {
    const out = { bondId: e.bondId, blockNumber: e.blockNumber, certificateId: e.certificateId, code: ENTRY_CODE.OK, file: null, verdict: null };
    let file = exact[i];
    if (!file) {
      file = take((f) => f.bondId !== null && f.blockNumber !== null && slotOf(f.bondId, f.blockNumber) === slotOf(e.bondId, e.blockNumber));
      out.code = file ? ENTRY_CODE.SWAPPED_FILE : ENTRY_CODE.MISSING_FILE;
    }
    if (file) out.file = file.index;
    if (file && out.code === ENTRY_CODE.OK) {
      const v = verifyCertificate(file.cert, {
        trustedBlockHash: o.trustedBlockHashes.get(BigInt(e.blockNumber)),
        expectedRegistry: o.expectedRegistry,
        expectedChainId: o.expectedChainId ?? BigInt(manifest.chainId),
      });
      out.verdict = { status: v.status, failure: v.failure };
      const c = file.cert;
      const described = c?.bondId === e.bondId && c?.block?.number === e.blockNumber && c?.block?.hash === e.blockHash && c?.registry === manifest.registry && c?.chainId === manifest.chainId;
      if (!described) out.code = ENTRY_CODE.ENTRY_MISMATCH;
      else if (v.status !== STATUS.PROVEN) out.code = ENTRY_CODE.NOT_PROVEN;
    }
    if (out.code !== ENTRY_CODE.OK) problems.add(out.code);
    verdict.entries.push(out);
  });
  for (const f of files.filter((x) => !x.used)) {
    const code = f.cert === null ? ENTRY_CODE.UNPARSABLE_FILE : ENTRY_CODE.EXTRA_FILE;
    verdict.extra.push({ file: f.index, certificateId: f.id, code });
    problems.add(code);
  }
  verdict.failures = [...problems];
  verdict.ok = problems.size === 0;
  return verdict;
}
