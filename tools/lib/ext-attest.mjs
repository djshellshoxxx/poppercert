// ext-attest.mjs - the local half of tools/verify-extension.mjs: which contract each --kind means, how its local build is loaded, and how
// runtime code read from a chain is compared with that build. No network here, no key, nothing is signed or sent.
//
// Nothing about CoUnderwritingPool or PopperTrustGate is written down in this file except the contract name: the immutables, their types and
// the registry / verifier / vault references all come from the artifact at run time, so the tool follows the next build.
//
// What a match means: the code equals the LOCAL BUILD of this repository, which is unaudited. Runtime code does not show which constructor
// ran or what storage was written before the code was installed; see LIMITS.
// In no audit wave: needs an owner decision before real use. Licence: MIT.

import { readFileSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';
import { artifactPath, REPO_ROOT } from '../../client/tools/phase1.mjs';
import { parseAddress, toChecksumAddress } from '../../client/js/address.js';
import { bytesToHex, isHexN } from '../../client/js/bytes.js';
import { encode } from '../../client/js/abi.js';
import { keccak256Hex } from '../../client/js/keccak.js';
import { checkDelegationBytecode, parseUint, scanForbiddenOpcodes, verifyRuntimeBytecode } from '../verify-deployment.mjs';

export { REPO_ROOT };
export const BUILD_COMMAND = 'FOUNDRY_PROFILE=extensions forge build';
export const EXTENSION_OUT = 'out-extensions';
const MAX_ARTIFACT_BYTES = 32 * 1024 * 1024;
const MAX_SOURCE_BYTES = 4 * 1024 * 1024;

/** A problem with the local build or with the input. The message is one line and safe to show. */
export class AttestError extends Error {
  constructor(message) {
    super(message);
    this.name = 'AttestError';
  }
}

/**
 * contract: artifact name. bound: whether an instance stores a registry reference (if so the artifact must have exactly one immutable of
 * type IPopperRegistry). allowedOpcodes: what scanForbiddenOpcodes may find. The list is what the scanner reports on the artifacts:
 *   - hunt-pool: one CREATE2. commitChallenge deploys one HuntCommitEscrow per (committer, nonce) so that every commit has its own hunter
 *     address and its own ETH credit in the registry.
 *   - every other kind: nothing. If a later build introduces one of these opcodes the check fails until somebody writes down why here.
 * DELEGATECALL, CALLCODE, CREATE and SELFDESTRUCT are allowed for no kind.
 */
export const KINDS = Object.freeze({
  'hunt-pool': Object.freeze({ contract: 'HuntPool', bound: true, allowedOpcodes: Object.freeze(['CREATE2']) }),
  'hunt-escrow': Object.freeze({ contract: 'HuntCommitEscrow', bound: true, allowedOpcodes: Object.freeze([]) }),
  'co-underwriting': Object.freeze({ contract: 'CoUnderwritingPool', bound: true, allowedOpcodes: Object.freeze([]) }),
  'trust-gate': Object.freeze({ contract: 'PopperTrustGate', bound: false, allowedOpcodes: Object.freeze([]) }),
  'solvency-falsifier': Object.freeze({ contract: 'RegistrySolvencyFalsifier', bound: false, allowedOpcodes: Object.freeze([]) }),
});

/** Always part of the report. */
export const LIMITS = Object.freeze([
  'A pass means: the code matches the local build of this repository, which is unaudited.',
  'Matching code says nothing about the tokens, the vault or the bond this instance points at, beyond the facts listed.',
  'The registry at --registry is itself not checked here, and every fact about a bond is that contract\'s own answer. Check it with tools/verify-deployment.mjs.',
  'Runtime code does not prove which constructor deployed it: a hostile deployer can install the same code with other immutables or with storage written in advance (for example a pledge nobody made). Only --deploy-tx rules that out, and only for an instance created directly by a transaction or through the standard CREATE2 factory.',
  'A bond that has not been falsified is never proof that its claim is true.',
]);

/* ------------------------------------------------------------------ the local build */

/** Read out-extensions/<name>.sol/<name>.json. A missing or malformed artifact throws and names the build command. */
export function loadExtensionArtifact(name, root = REPO_ROOT) {
  if (typeof name !== 'string' || !/^[A-Za-z0-9_]+$/.test(name)) throw new AttestError('invalid contract name');
  let art;
  try {
    const path = artifactPath(name, root, EXTENSION_OUT);
    if (statSync(path).size > MAX_ARTIFACT_BYTES) throw new Error('too large');
    art = JSON.parse(readFileSync(path, 'utf8'));
  } catch (_) {
    throw new AttestError(`cannot read the local build of ${name} (${EXTENSION_OUT}/${name}.sol/${name}.json). Build it first: ${BUILD_COMMAND}`);
  }
  const code = art?.deployedBytecode?.object;
  if (typeof code !== 'string' || !/^0x([0-9a-fA-F]{2})+$/.test(code) || !Array.isArray(art.abi)) {
    throw new AttestError(`the local build of ${name} has no usable runtime code or ABI. Rebuild it: ${BUILD_COMMAND}`);
  }
  return art;
}

/**
 * Is the artifact built from the sources that are in this checkout now? Foundry stores the keccak256 of every source file. An old
 * out-extensions/ would otherwise vouch for code that is no longer in the repository.
 * @returns {{ok: boolean, detail: string}}
 */
export function checkArtifactSources(artifact, name, root = REPO_ROOT) {
  const bad = (why) => ({ ok: false, detail: `${why}. Rebuild: ${BUILD_COMMAND}` });
  const sources = artifact?.metadata?.sources;
  const target = artifact?.metadata?.settings?.compilationTarget;
  if (!sources || typeof sources !== 'object' || !target || typeof target !== 'object') return bad('the artifact carries no source hashes');
  const targets = Object.entries(target);
  if (targets.length !== 1 || targets[0][1] !== name || !Object.prototype.hasOwnProperty.call(sources, targets[0][0])) {
    return bad(`the artifact was not compiled as ${name}`);
  }
  const files = Object.entries(sources);
  for (const [file, meta] of files) {
    const path = resolve(root, file);
    const rel = relative(root, path);
    if (rel.startsWith('..') || isAbsolute(rel)) return bad('the artifact names a source file outside this repository');
    let hash;
    try {
      if (statSync(path).size > MAX_SOURCE_BYTES) return bad('a source file of this artifact is too large');
      hash = keccak256Hex(readFileSync(path));
    } catch (_) {
      return bad('a source file of this artifact is not in this checkout');
    }
    if (hash !== meta?.keccak256) return bad('the local build is stale: a source file changed after it was compiled');
  }
  return { ok: true, detail: `${name} was built from the ${files.length} source files in this checkout (compiler ${String(artifact.metadata.compiler?.version || 'unknown')})` };
}

/* ------------------------------------------------------------------ immutables */

const mergeRefs = (refs) => ({ all: Object.values(refs).flat() });

/**
 * Name the immutables of an artifact. These artifacts have no AST, so a name counts as an immutable when the shared verifier can trace its
 * public getter to an immutable reference. Candidates follow the convention of this repository (public, UPPER_CASE, no arguments, one
 * static word); constants match the same pattern but trace to nothing. If the number of names and references differs, this throws: an
 * immutable we cannot name is one we cannot check.
 * @returns {Array<{name: string, type: string, internalType: string, fn: object}>} in ABI order
 */
export function listImmutables(artifact) {
  const code = artifact.deployedBytecode.object;
  const refs = artifact.deployedBytecode.immutableReferences || {};
  const count = Object.keys(refs).length;
  if (count === 0) return [];
  // One merged reference and all-zero words: the comparison succeeds exactly when the getter pushes any immutable at all.
  const merged = { deployedBytecode: { object: code, immutableReferences: mergeRefs(refs) } };
  const found = artifact.abi.filter((f) => f.type === 'function' && /^[A-Z][A-Z0-9_]*$/.test(f.name) && (f.inputs || []).length === 0
    && (f.outputs || []).length === 1 && /^(?:address|bool|u?int\d+|bytes\d+)$/.test(f.outputs[0].type)
    && verifyRuntimeBytecode(merged, code, { [f.name]: 0n }).ok);
  if (found.length !== count) {
    throw new AttestError(`the local build has ${count} immutables but ${found.length} of them have a public getter this tool can trace; refusing to check only some of them`);
  }
  return found.map((fn) => ({ name: fn.name, type: fn.outputs[0].type, internalType: String(fn.outputs[0].internalType || ''), fn }));
}

/** The one immutable whose Solidity type is `contract <iface>`, or null. Two of them would be ambiguous: throws. */
export function immutableOfType(immutables, iface) {
  const hits = immutables.filter((i) => i.internalType === `contract ${iface}`);
  if (hits.length > 1) throw new AttestError(`the local build has more than one immutable of type ${iface}; this tool does not know which one counts`);
  return hits[0] || null;
}

/** The bytes32 immutable that pins the claim params hash of a co-underwriting pool, or null. */
export function claimHashImmutable(immutables) {
  const hits = immutables.filter((i) => i.type === 'bytes32' && /CLAIM/.test(i.name));
  return hits.length === 1 ? hits[0] : null;
}

/** Parse a user-supplied expected value for an ABI type into its 32-byte word. Never echoes the value. */
export function expectedWord(type, raw, label) {
  const bad = (why) => new AttestError(`${label}: ${why}`);
  const enc = (t, v) => bytesToHex(encode([{ type: t }], [v]));
  if (typeof raw !== 'string' || raw === '') throw bad('a value is required');
  if (type === 'address') {
    const p = parseAddress(raw);
    if (!p.ok) throw bad(p.error);
    return enc('address', p.address);
  }
  if (type === 'bool') {
    if (raw !== 'true' && raw !== 'false') throw bad('must be true or false');
    return enc('bool', raw === 'true');
  }
  const fixed = /^bytes(\d+)$/.exec(type);
  if (fixed) {
    if (!isHexN(raw, Number(fixed[1]))) throw bad(`must be ${fixed[1]} bytes of 0x hex`);
    return enc(type, raw.toLowerCase());
  }
  if (/^uint\d+$/.test(type)) {
    let v;
    try {
      v = parseUint(raw, 'value');
      return enc(type, v);
    } catch (_) {
      throw bad(`must be a ${type} (decimal or 0x hex)`);
    }
  }
  throw bad(`values of type ${type} are not supported`);
}

/** Display form of a decoded immutable. */
export const showValue = (type, v) => (type === 'address' ? toChecksumAddress(v) : String(v));

/* ------------------------------------------------------------------ code */

/**
 * Compare live runtime code with the artifact: every byte outside the immutable ranges is equal, and every copy of one immutable holds the
 * same word. Says nothing about the values; attestImmutables does that.
 * @returns {{ok: boolean, detail: string, codehash?: string}}
 */
export function attestCode(artifact, liveCode, name) {
  const refs = artifact.deployedBytecode.immutableReferences || {};
  const expected = {};
  for (const [id, ranges] of Object.entries(refs)) {
    const start = 2 + 2 * Number(ranges?.[0]?.start);
    const word = '0x' + String(liveCode).slice(start, start + 64);
    expected['ref' + id] = isHexN(word, 32) ? word : 0n; // a short or odd answer is rejected by the length check below
  }
  const renamed = Object.fromEntries(Object.entries(refs).map(([id, ranges]) => ['ref' + id, ranges]));
  const probe = { deployedBytecode: { object: artifact.deployedBytecode.object, immutableReferences: renamed } };
  const none = Object.keys(refs).length === 0;
  const r = verifyRuntimeBytecode(probe, liveCode, none ? null : expected, { allowSynthetic: true });
  if (!r.ok) return { ok: false, detail: `the code does NOT match the local build of ${name}: ${r.error}`, codehash: r.onchainCodehash };
  return {
    ok: true,
    detail: `matches the local build of ${name}, which is unaudited: ${r.staticByteCount} bytes equal${none ? '' : `, ${r.maskedByteCount} immutable bytes compared separately`}; codehash ${r.onchainCodehash}`,
    codehash: r.onchainCodehash,
  };
}

/** Compare the immutable words embedded in the live code with the getter answers ({NAME: 32-byte word}). */
export function attestImmutables(artifact, liveCode, words) {
  const names = Object.keys(words);
  const r = verifyRuntimeBytecode(artifact, liveCode, names.length === 0 ? null : words);
  return r.ok ? { ok: true } : { ok: false, error: r.error };
}

/** Delegation designator, minimal proxy and forbidden opcodes, on the live code and on the artifact. */
export function checkShape(kind, artifact, liveCode) {
  const { allowedOpcodes, contract } = KINDS[kind];
  const reasons = [...checkDelegationBytecode(liveCode).reasons];
  let allowedSeen = 0;
  for (const [label, code] of [['live code', liveCode], ['local build', artifact.deployedBytecode.object]]) {
    const scan = scanForbiddenOpcodes(code);
    for (const f of scan.findings) {
      if (!allowedOpcodes.includes(f.name)) reasons.push(`${label}: ${f.name} at pc ${f.pc} is not allowed for ${contract}`);
      else if (label === 'live code') allowedSeen++;
    }
  }
  if (reasons.length) return { ok: false, detail: reasons.slice(0, 6).join('; ') };
  return {
    ok: true,
    detail: 'no EIP-7702 delegation, no EIP-1167 proxy, no DELEGATECALL, CALLCODE, CREATE or SELFDESTRUCT'
      + (allowedOpcodes.length ? `; ${allowedSeen} CREATE2 (${contract} deploys one escrow per commit with it)` : ', no CREATE2'),
  };
}
