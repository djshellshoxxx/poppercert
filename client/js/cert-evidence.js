// cert-evidence.js - from "the files were read" to a finished popper-verification-report/v1. It parses the certificate and the
// optional evidence (registry code, block anchor, current-state result, manifest, tiers), holds each piece against the proven
// certificate, puts down a piece that cannot be used as a problem of that piece, and hands everything to cert-report.js.
// tools/popper-verify.mjs and any page that shows a report both go through here, so the same input gives the same bytes.
//
// Trust rule: the block hash, the registry address, the chain id and the manifest id are `typed`, by the person who reads the
// report. Nothing in this module ever takes one of them from a file.
//
// Pure: no files, no network, no clock. File contents come in as bytes or text; bytes are better, because a browser that turns
// a file into text drops a byte order mark, which the strict parsers here refuse.
// In no audit wave: needs an owner decision before real use. Licence: MIT.

import { CertificateError, MAX_CERTIFICATE_CHARS, parseCertificate } from './certificate.js';
import { EVIDENCE_INPUTS, ReportError, buildReport, errorVerdict, verifyForReport } from './cert-report.js';
import { verifyRegistryCode } from './code-check.js';
import { AnchorError, MAX_ANCHOR_CHARS, anchorSource, parseAnchor, verifyAnchor } from './block-anchor.js';
import { MANIFEST_STATUS, MAX_MANIFEST_CHARS, ManifestError, parseManifest, verifyManifest } from './cert-manifest.js';
import { parseTiers } from './tiers.js';
import { parseAddress } from './address.js';
import { hexToBytes, isHex, isHexN } from './bytes.js';
import { keccak256Hex } from './keccak.js';
import { sanitizeLine } from './format.js';

/** Most bytes to read of each input. Whoever reads a file stops there and passes unreadable('SIZE') instead of the contents. */
export const INPUT_LIMITS = Object.freeze({
  certificate: MAX_CERTIFICATE_CHARS,
  tiers: 1_000_000,
  'registry-code': 2 + 2 * 65536 + 2, // 0x, 64 KiB of code, and the line ending cast prints
  anchor: MAX_ANCHOR_CHARS,
  current: 64 * 1024,
  manifest: MAX_MANIFEST_CHARS,
});

class Unreadable {
  constructor(code) {
    this.code = code;
  }
}
/** Stands in for the contents of a file that could not be read. `code` is SIZE (over the limit) or a short system code. */
export const unreadable = (code) => new Unreadable(sanitizeLine(String(code ?? 'error'), 20));

/** Text of one input; `onError(code)` gets SIZE or the system code of an unreadable one and has to throw. */
function textOf(input, max, onError) {
  if (input instanceof Unreadable) return onError(input.code);
  if (input.length > max) return onError('SIZE');
  // not fatal and with the mark kept, as Buffer.toString does: the parsers decide what to refuse
  return typeof input === 'string' ? input : new TextDecoder('utf-8', { ignoreBOM: true }).decode(input);
}

/** True if an object in this (already valid) JSON text names a key twice: JSON.parse would silently keep the last one. */
function hasDuplicateKeys(text) {
  const tokens = text.match(/"[^"\\]*(?:\\.[^"\\]*)*"|[{}[\]:,]/g) ?? [];
  const open = [];
  return tokens.some((t, i) => {
    if (t === '{') open.push(new Set());
    else if (t === '[') open.push(null);
    else if (t === '}' || t === ']') open.pop();
    else if (t.startsWith('"') && tokens[i + 1] === ':') {
      const key = JSON.parse(t);
      const seen = open[open.length - 1];
      if (seen.has(key)) return true;
      seen.add(key);
    }
    return false;
  });
}

function readTiers(input) {
  const text = textOf(input, INPUT_LIMITS.tiers, () => {
    throw new Error('unreadable');
  });
  const value = JSON.parse(text);
  if (hasDuplicateKeys(text)) throw new Error('duplicate keys');
  return parseTiers(value);
}

/** {cert} for something that can be read as a certificate, or {verdict} saying why not. */
function readCertificate(input) {
  let failed = null;
  const text = textOf(input, INPUT_LIMITS.certificate, (code) => {
    failed = code === 'SIZE' ? errorVerdict('SIZE', 'input is too large') : errorVerdict('FILE', `cannot read the certificate (${code})`);
  });
  if (failed !== null) return { verdict: failed };
  try {
    return { cert: parseCertificate(text) };
  } catch (e) {
    if (e instanceof CertificateError) return { verdict: errorVerdict(e.code, e.message) };
    return { verdict: errorVerdict('INTERNAL', 'the certificate could not be processed') };
  }
}

function verdictFor(cert, options) {
  try {
    return verifyForReport(cert, options);
  } catch (_) {
    return errorVerdict('INTERNAL', 'the certificate could not be processed');
  }
}

/* ------------------------------------------------------------------ one piece of evidence each */

/** An evidence file that cannot be used. `code` is one that cert-report.js puts in the class EVIDENCE_INVALID. */
class EvidenceError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}
const unusable = (code, message) => {
  throw new EvidenceError(code, message);
};
const evidenceText = (files, input) => textOf(files[input], INPUT_LIMITS[input], (code) =>
  unusable('EVIDENCE_FILE', code === 'SIZE' ? 'the file is too large' : `the file cannot be read (${code})`));

/** Step 1: the hash of the certificate's block, from the newer hash the reader trusts. */
function deriveBlockHash(files, typed, cert) {
  const text = evidenceText(files, 'anchor');
  let anchor;
  try {
    anchor = parseAnchor(text);
  } catch (e) {
    if (e instanceof AnchorError) unusable('EVIDENCE_FORMAT', `not a usable anchor: ${e.message}`);
    throw e;
  }
  const r = verifyAnchor(anchor, { trustedBlockHash: typed.anchorTrustedHash });
  if (!r.ok) unusable(r.code === 'FORMAT' ? 'EVIDENCE_FORMAT' : 'EVIDENCE_ANCHOR', `the anchor does not hold: ${r.message}`);
  if (typeof cert.chainId === 'string' && cert.chainId !== r.declaredChainId.toString()) {
    unusable('EVIDENCE_OTHER_CERTIFICATE', 'the anchor names another chain id than the certificate');
  }
  return { ...r, headers: anchor.headers }; // newest first, all of them proven
}

function checkRegistryCode(files, facts) {
  const text = evidenceText(files, 'registry-code').replace(/\r?\n$/, '');
  if (!isHex(text)) unusable('EVIDENCE_FORMAT', 'the registry code must be one line of 0x hex, as cast code prints it');
  const { status, code, immutables } = verifyRegistryCode(text, facts.registry.codeHash);
  return { status, code, immutables };
}

const isObject = (o) => o !== null && typeof o === 'object' && !Array.isArray(o);
const hasExactly = (o, keys) => isObject(o) && Object.keys(o).sort().join() === [...keys].sort().join();
const RESULT_FIELDS = ['status', 'changed', 'blockNumber', 'blockHash'];
const CURRENT_FIELDS = ['ok', 'currentState', 'current', 'reason', 'certificate', 'endpoints', 'warnings', 'trust', 'statement'];

/** The warnings of popper-verify-current that no other member of its result carries, word for word. */
const KNOWN_WARNINGS = new Map([
  ['the current block has a timestamp in the future: its age says nothing', 'FUTURE_TIMESTAMP'],
  ['the verifier code differs from the code pinned at creation: the registry rejects every challenge', 'VERIFIER_CODE_CHANGED'],
  ['a commit is posted and its reveal window is still open', 'COMMIT_PENDING'],
  ['the unbonding period has passed: the bond can be settled by anyone', 'SETTLEABLE'],
]);

/** Codes for the warnings of a result. The text itself is never passed on; one that is not known, or not true, becomes OTHER. */
function notesOf(warnings, ageSeconds, endpoints) {
  if (!Array.isArray(warnings) || warnings.length > 16 || !Array.from(warnings).every((w) => typeof w === 'string')) unusable('EVIDENCE_FORMAT', 'its warnings are not a short list of texts');
  const covered = [`the current block is ${ageSeconds} seconds old: the endpoint may be behind`]; // by the members themselves
  if (endpoints === 1) covered.push('one endpoint only, not cross-checked');
  return [...new Set(warnings.filter((w) => !covered.includes(w)).map((w) => KNOWN_WARNINGS.get(w) ?? 'OTHER'))];
}

/**
 * What a popper-verify-current --json result says, for opts.current of buildReport, once it is certain that the result is for
 * this certificate and, as far as the anchor reaches, for the chain of the block hash the reader trusts.
 */
function readCurrentResult(files, verdict, derived) {
  const text = evidenceText(files, 'current');
  let value;
  try {
    value = JSON.parse(text);
  } catch (_) {
    unusable('EVIDENCE_FORMAT', 'not valid JSON');
  }
  if (hasDuplicateKeys(text)) unusable('EVIDENCE_FORMAT', 'a JSON key is given twice');
  if (isObject(value) && Object.hasOwn(value, 'error')) unusable('EVIDENCE_FORMAT', 'it holds an error of popper-verify-current, not a comparison');
  if (!hasExactly(value, CURRENT_FIELDS) || !hasExactly(value.certificate, ['bondId', 'blockNumber', 'blockHash', 'certificateId']) || !hasExactly(value.current, RESULT_FIELDS)) {
    unusable('EVIDENCE_FORMAT', 'not the output of popper-verify-current --json');
  }
  const { currentState, certificate, endpoints } = value;
  const agrees = hasExactly(currentState, [...RESULT_FIELDS, 'ageSeconds']) && RESULT_FIELDS.every((k) => JSON.stringify(value.current[k]) === JSON.stringify(currentState[k]));
  if (!agrees || value.ok !== (currentState.status === 'SAME_STATE')) unusable('EVIDENCE_FORMAT', 'its members contradict each other');
  // The file does not name the registry. The certificate id does: it is the hash of the whole certificate, registry included.
  const { block, bondId } = verdict.proven;
  if (
    certificate.certificateId !== verdict.certificateId || certificate.bondId !== bondId.toString() ||
    certificate.blockNumber !== block.number.toString() || certificate.blockHash !== block.hash
  ) unusable('EVIDENCE_OTHER_CERTIFICATE', 'it is about another certificate');
  if (endpoints !== 1 && endpoints !== 2) unusable('EVIDENCE_FORMAT', 'it does not say whether one or two endpoints were asked');
  const { ageSeconds } = currentState; // a number in the file: buildReport would also take a decimal text
  if (ageSeconds !== null && !Number.isSafeInteger(ageSeconds)) unusable('EVIDENCE_FORMAT', 'the age of its block is not a whole number');
  const current = { ...currentState, endpoints, notes: notesOf(value.warnings, ageSeconds, endpoints) };
  try {
    buildReport(verdict, { current }); // its strict checks, run here so that a failure is put down to this file
  } catch (e) {
    if (e instanceof ReportError) unusable('EVIDENCE_FORMAT', e.message);
    throw e;
  }
  if (derived !== undefined && current.status !== 'IMPOSSIBLE' && current.blockNumber !== null) {
    const steps = derived.from.number - BigInt(current.blockNumber); // back from the trusted block; negative is above it
    const at = derived.headers.findIndex((h) => keccak256Hex(hexToBytes(h)) === current.blockHash.toLowerCase());
    // a block of that height has to be the one of the proven chain, and a block of that chain has to have its own height
    if ((steps >= 0n && steps <= BigInt(derived.depth) && at === -1) || (at !== -1 && BigInt(at) !== steps)) {
      unusable('EVIDENCE_FORMAT', 'it names a block that is not on the chain of the hash you trust: that is a fork');
    }
  }
  return current;
}

function checkManifest(files, typed, cert, verdict) {
  const text = evidenceText(files, 'manifest');
  let manifest;
  try {
    manifest = parseManifest(text);
  } catch (e) {
    if (e instanceof ManifestError) unusable('EVIDENCE_FORMAT', `not a usable manifest: ${e.message}`);
    throw e;
  }
  const { number, hash } = verdict.proven.block;
  const v = verifyManifest(manifest, [cert], {
    trustedManifestId: typed.manifestId, expectedRegistry: typed.expectedRegistry, expectedChainId: typed.expectedChainId,
    trustedBlockHashes: new Map([[number, hash]]),
  });
  const { manifestId } = v;
  if (v.status !== MANIFEST_STATUS.AUTHENTIC) return { status: 'NOT_AUTHENTIC', manifestId, code: 'MANIFEST_ID' };
  // v.ok also asks for every other listed file. Here only the entry of this one certificate counts.
  const code = v.entries.find((e) => e.file === 0)?.code ?? 'EXTRA_FILE';
  return code === 'OK' ? { status: 'LISTED', manifestId, code: null } : { status: 'NOT_LISTED', manifestId, code };
}

/* ------------------------------------------------------------------ the whole report */

/** What the person typed, checked. A caller that shows its own messages checks first; this is the net below it. */
function readTyped(typed, files) {
  const bad = (message) => {
    throw new ReportError(message);
  };
  const hex = { expectedRegistry: 20, trustedBlockHash: 32, anchorTrustedHash: 32, manifestId: 32 };
  const out = {};
  for (const [k, v] of Object.entries(typed)) {
    if (!Object.hasOwn(hex, k) && k !== 'expectedChainId') bad('unknown typed value');
    if (v === undefined) continue;
    if (k === 'expectedChainId' ? typeof v !== 'bigint' || v <= 0n : !isHexN(v, hex[k])) bad(`${k} is not of the right form`);
    if (k === 'expectedRegistry' && !parseAddress(v).ok) bad('expectedRegistry has a wrong checksum');
    out[k] = typeof v === 'string' ? v.toLowerCase() : v;
  }
  if ((files.anchor === undefined) !== (out.anchorTrustedHash === undefined)) bad('an anchor and the hash you trust for it go together');
  if (files.anchor !== undefined && out.trustedBlockHash !== undefined) bad('a trusted block hash and an anchor exclude each other');
  if ((files.manifest === undefined) !== (out.manifestId === undefined)) bad('a manifest and the manifest id you expect go together');
  return out;
}

/**
 * Check and lay out everything that was given.
 * @param {{certificate: any, tiers?: any, 'registry-code'?: any, anchor?: any, current?: any, manifest?: any}} files contents, each
 *   a string, a Uint8Array or unreadable(code); leave out what was not given
 * @param {{expectedRegistry?: string, trustedBlockHash?: string, anchorTrustedHash?: string, manifestId?: string, expectedChainId?: bigint}} [typed]
 *   from the person, never from a file. Without a registry and a hash nothing can be PROVEN
 * @returns {object} the report of buildReport. Bad contents never throw; a ReportError means the caller passed something wrong
 */
export function reportFromFiles(files, typed = {}) {
  for (const [k, v] of Object.entries(files)) {
    if (!Object.hasOwn(INPUT_LIMITS, k)) throw new ReportError('unknown input');
    if (v !== undefined && typeof v !== 'string' && !(v instanceof Uint8Array) && !(v instanceof Unreadable)) throw new ReportError('an input must be text, bytes or unreadable()');
  }
  if (files.certificate === undefined) throw new ReportError('a certificate is needed');
  const { anchorTrustedHash, manifestId, ...options } = readTyped(typed, files);

  let tiers;
  if (files.tiers !== undefined) {
    try {
      tiers = readTiers(files.tiers);
    } catch (_) {
      // the message of a parse error can quote the file, so none of it is passed on
      tiers = null;
    }
  }
  const evidence = {};
  const problems = [];
  const attempt = (input, body) => {
    try {
      return body();
    } catch (e) {
      // anything unforeseen (absurdly deep nesting, say) is still a problem of this file, never of the certificate
      const known = e instanceof EvidenceError;
      problems.push({ input, status: 'UNUSABLE', code: known ? e.code : 'EVIDENCE_FORMAT', message: known ? e.message : 'the file could not be processed' });
      return undefined;
    }
  };

  let { cert, verdict } = tiers === null
    ? { verdict: errorVerdict('FILE', 'cannot use the --tiers file (unreadable or not a valid tiers file)') }
    : readCertificate(files.certificate);
  let derived;
  if (verdict === undefined) {
    if (files.anchor !== undefined) derived = attempt('anchor', () => deriveBlockHash(files, { anchorTrustedHash }, cert));
    verdict = verdictFor(cert, derived === undefined ? options : { ...options, trustedBlockHash: derived.blockHash });
    if (derived !== undefined && verdict.trust.blockHash === 'supplied') evidence.anchor = anchorSource(derived);
    if (derived !== undefined && verdict.failure?.code === 'BLOCK_HASH') {
      verdict = { ...verdict, failure: { code: 'BLOCK_HASH', message: `the anchor ends at block ${derived.blockNumber}, which is not the block of this certificate` } };
    }
  }
  if (verdict.status === 'PROVEN') {
    if (files['registry-code'] !== undefined) evidence.registryCodeCheck = attempt('registry-code', () => checkRegistryCode(files, verdict.proven));
    if (files.current !== undefined) evidence.current = attempt('current', () => readCurrentResult(files, verdict, derived));
    if (files.manifest !== undefined) evidence.manifest = attempt('manifest', () => checkManifest(files, { ...options, manifestId }, cert, verdict));
  } else {
    const used = (input) => (input === 'anchor' && evidence.anchor !== undefined) || problems.some((p) => p.input === input);
    for (const input of EVIDENCE_INPUTS.filter((name) => files[name] !== undefined && !used(name))) {
      problems.push({ input, status: 'NOT_EVALUATED', code: null, message: 'the certificate is not proven, so there is nothing to hold it against' });
    }
  }
  return buildReport(verdict, { tiers: tiers ?? undefined, ...evidence, evidenceProblems: problems });
}
