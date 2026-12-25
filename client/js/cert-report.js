// cert-report.js - "popper-verification-report/v1": a certificate verdict laid out as separate questions with a stable failure
// class. It wraps the result of certificate.js and never verifies on its own authority. The optional inputs (registry code
// check, current state, anchor) are made by other modules, passed in by the caller and checked strictly here. No report ever
// says anything about the truth of the claim: claim.status is always NOT_PROVEN. Pure, no I/O.
//
// Added to v1 when popper-verify learned to take optional evidence (no member was renamed or removed):
//   members          manifest {status, manifestId, code}, evidenceProblems [{input, status, code, message}]
//   failure classes  EVIDENCE_INVALID (an evidence file could not be used) and EVIDENCE_CONTRADICTS (it was used, and speaks
//                    against the report). Neither is a failure of the certificate itself.
// Two answers changed with it. authenticity and historicalState.basis now give the result of the block hash proof alone, so a
// registry code MISMATCH no longer turns them around: read `status`, `ok` and `failure` for the report as a whole. And a current
// state that is IMPOSSIBLE makes the report fail, where it used to be a warning only.
//
// Added later, again without renaming anything: currentState has ageSeconds, endpoints and notes (what the tool that looked at the
// present said about its own look), and a current state that cannot follow from the certified bond is refused.
// In no audit wave: needs an owner decision before real use. Licence: MIT.

import { CLAIM_STATEMENT, STATUS, VERDICT_FORMAT } from './certificate.js';
import { verifyAnyVersion } from './cert-formats.js';
import { phase1Verifier, classifyVerifier, claimKindForCodehash, EMPTY_TIERS } from './tiers.js';
import { decodeClaim } from './claims.js';
import { BOND_RULES } from './cert-compare.js';
import { BOND_LAYOUT } from './storage-layout.js';
import { STATE } from './metrics.js';
import { isHexN } from './bytes.js';
import { sanitizeLine } from './format.js';

export const REPORT_FORMAT = 'popper-verification-report/v1';

export const FAILURE_CLASS = Object.freeze({
  MALFORMED: 'MALFORMED', // not a certificate this client can read
  UNSUPPORTED_VERSION: 'UNSUPPORTED_VERSION',
  PROOF_INVALID: 'PROOF_INVALID', // the file does not hang together: header, Merkle proofs, slots
  ANCHOR_MISMATCH: 'ANCHOR_MISMATCH', // consistent in itself, but not the block the reader trusts
  IDENTITY_MISMATCH: 'IDENTITY_MISMATCH', // another chain or registry than the reader expects
  STATE_IMPOSSIBLE: 'STATE_IMPOSSIBLE', // proven storage that a real registry cannot hold
  EVIDENCE_INVALID: 'EVIDENCE_INVALID', // optional evidence that cannot be used; says nothing about the certificate
  EVIDENCE_CONTRADICTS: 'EVIDENCE_CONTRADICTS', // optional evidence that was checked and does not go with the certificate
  TOOL_ERROR: 'TOOL_ERROR', // this tool or its inputs; says nothing about the certificate
});

const byClass = {
  MALFORMED: ['INPUT', 'CANONICAL', 'SIZE', 'SCHEMA', 'BYTES', 'FORMAT'],
  UNSUPPORTED_VERSION: ['UNSUPPORTED_VERSION'],
  PROOF_INVALID: [
    'HEADER', 'HEADER_HASH', 'ACCOUNT', 'SLOT',
    'RLP_INPUT', 'RLP_SIZE', 'RLP_TRUNCATED', 'RLP_NONCANONICAL', 'RLP_ITEMS', 'RLP_DEPTH', 'RLP_TRAILING', 'RLP_INTEGER',
    'MPT_INPUT', 'MPT_NODE', 'MPT_MISSING', 'MPT_HASH', 'MPT_EXTRA', 'MPT_VALUE',
  ],
  ANCHOR_MISMATCH: ['BLOCK_HASH'],
  IDENTITY_MISMATCH: ['CHAIN', 'REGISTRY', 'REGISTRY_CODE'],
  STATE_IMPOSSIBLE: ['BOND'],
  EVIDENCE_INVALID: ['EVIDENCE_FILE', 'EVIDENCE_FORMAT', 'EVIDENCE_ANCHOR', 'EVIDENCE_OTHER_CERTIFICATE'],
  EVIDENCE_CONTRADICTS: ['CURRENT_IMPOSSIBLE', 'MANIFEST_NOT_AUTHENTIC', 'MANIFEST_NOT_LISTED'],
  TOOL_ERROR: ['OPTIONS', 'INTERNAL', 'RPC', 'FILE', 'ERROR'],
};
const CODE_CLASS = new Map(Object.entries(byClass).flatMap(([c, codes]) => codes.map((code) => [code, FAILURE_CLASS[c]])));

/** Failure code to class. A code nobody listed is our problem, not a statement about the file: TOOL_ERROR. */
export function classifyFailure(code) {
  return CODE_CLASS.get(code) ?? FAILURE_CLASS.TOOL_ERROR;
}

export class ReportError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ReportError';
    this.code = 'OPTIONS';
  }
}
const bad = (message) => {
  throw new ReportError(message);
};

/**
 * verifyAnyVersion, plus one refinement: BLOCK_HASH is raised both for a wrong trusted hash and for a header that does not hash
 * to the declared hash. The file is checked again with no outside input to tell them apart (never by message text). If it fails
 * on its own, that failure is the answer (the header case becomes HEADER_HASH).
 */
export function verifyForReport(cert, options = {}) {
  const verdict = verifyAnyVersion(cert, options);
  if (verdict.failure?.code !== 'BLOCK_HASH') return verdict;
  const alone = verifyAnyVersion(cert).failure;
  if (alone === null) return verdict;
  return { ...verdict, failure: alone.code === 'BLOCK_HASH' ? { code: 'HEADER_HASH', message: alone.message } : alone };
}

/** A verdict for something that never reached the verifier (unreadable file, parse error). */
export function errorVerdict(code, message) {
  return {
    format: VERDICT_FORMAT, status: STATUS.INVALID, verified: false, failure: { code, message: sanitizeLine(message, 200) }, certificateId: null,
    trust: { blockHash: 'not-supplied', registryAddress: 'not-supplied', registryCodehash: 'not-supplied', chainId: 'not-supplied' },
    proven: null, claimed: null, unproven: [], protocolState: null, statement: CLAIM_STATEMENT,
  };
}

/* ------------------------------------------------------------------ strict optional inputs */

/** An object with exactly the `required` keys, and nothing outside `required` and `optional`. */
function exact(o, where, required, optional = []) {
  if (o === null || typeof o !== 'object' || Array.isArray(o)) bad(`${where} must be an object`);
  if (required.some((k) => !Object.hasOwn(o, k))) bad(`${where} is missing a field`);
  if (Object.keys(o).some((k) => !required.includes(k) && !optional.includes(k))) bad(`${where} has an unknown field`);
}
function oneOf(v, list, where) {
  if (!list.includes(v)) bad(`${where} is not a known value`);
  return v;
}
function hex(v, size, where) {
  if (!isHexN(v, size)) bad(`${where} must be ${size} bytes of 0x hex`);
  return v.toLowerCase();
}
/** Unsigned 256-bit integer as bigint, safe integer or decimal string; always returned as a decimal string. */
function uint(v, where) {
  const typed = typeof v === 'bigint' || Number.isSafeInteger(v) || (typeof v === 'string' && /^(?:0|[1-9][0-9]{0,77})$/.test(v));
  if (!typed || BigInt(v) < 0n || BigInt(v) >> 256n !== 0n) bad(`${where} must be a non-negative integer below 2^256`);
  return String(v);
}

function readRegistryCode(x) {
  if (x === undefined) return { status: 'NOT_CHECKED' };
  exact(x, 'registryCodeCheck', ['status', 'code', 'immutables']);
  const status = oneOf(x.status, ['MATCH', 'MISMATCH'], 'registryCodeCheck.status');
  if (x.code !== null && !(typeof x.code === 'string' && /^[A-Z0-9_]{1,40}$/.test(x.code))) bad('registryCodeCheck.code must be a short upper-case code or null');
  if (status === 'MATCH' && x.code !== null) bad('registryCodeCheck has a failure code although the code matched');
  let immutables = null;
  if (x.immutables !== null) {
    const i = x.immutables;
    exact(i, 'registryCodeCheck.immutables', ['feeSink', 'minCommitDeposit', 'maxCommitDeposit']);
    immutables = {
      feeSink: hex(i.feeSink, 20, 'feeSink'),
      minCommitDeposit: uint(i.minCommitDeposit, 'minCommitDeposit'),
      maxCommitDeposit: uint(i.maxCommitDeposit, 'maxCommitDeposit'),
    };
  }
  return { status, code: x.code, immutables };
}

/** A block older than this, when the current state was read, gets a warning: the endpoint may have been behind. */
export const CURRENT_STALE_SECONDS = 3600;

const NOTE_TEXT = {
  FUTURE_TIMESTAMP: 'The block used for the current state had a timestamp in the future when it was checked, so its age says nothing.',
  VERIFIER_CODE_CHANGED: 'In the current state the verifier code differs from the code pinned at creation: the registry rejects every challenge.',
  COMMIT_PENDING: 'In the current state a commit is posted and its reveal window is still open.',
  SETTLEABLE: 'In the current state the unbonding period has passed: the bond can be settled by anyone.',
  OTHER: 'The current state came with a warning this tool does not know. Read the warnings in the file it came from.',
};
/** What a look at the present can add to its result besides age and endpoints. Codes, so that no text of a file is passed on. */
export const CURRENT_NOTES = Object.freeze(Object.keys(NOTE_TEXT));

const BOND_MEMBERS = new Set(BOND_LAYOUT.members.map((m) => m.name));
const CODE_HASHES = ['verifierCodeHash', 'vaultCodeHash'];

/**
 * Why SAME_STATE, CHANGED or CLOSED with these changes cannot follow from the certified bond, or null. The rules are those of
 * compareProven (cert-compare.js) that names of fields can show a break of, with one exception that is let through: a new state
 * without the time that is stored with it (unbondReadyAt under CHANGED, closedAt under CLOSED).
 */
function contradiction(status, changed, facts) {
  const { state } = facts.bond;
  if (changed.includes('vaultCodeHash') && facts.vault === null) return 'the certificate has no vault code to compare with';
  if (state === STATE.FALSIFIED || state === STATE.WITHDRAWN) {
    if (status !== 'CLOSED') return 'the certified bond is closed, so it can only be CLOSED now';
    return changed.some((k) => BOND_MEMBERS.has(k)) ? 'nothing stored in a closed bond can change' : null;
  }
  if (changed.some((k) => BOND_RULES.fixed.includes(k))) return 'a field that is fixed at creation cannot change';
  if (state === STATE.UNBONDING && ['principalAssets', 'scdAccum', 'scdCheckpoint', 'unbondReadyAt'].some((k) => changed.includes(k))) return 'a field that is final once unbonding has started cannot change';
  // closing writes the state and the closing time together (settle and the slash in the registry), so one without the other
  // is not something the chain can show
  if (status === 'CLOSED') return changed.includes('state') && changed.includes('closedAt') ? null : 'an open bond cannot be CLOSED without a change of its state and of its closing time';
  if (changed.includes('closedAt')) return 'a bond that is still open has no closing time';
  if (changed.includes('state') && state === STATE.UNBONDING) return 'unbonding cannot be undone';
  // the only other change of state is initiateUnbond, which writes the state and the time unbonding ends together
  if (changed.includes('unbondReadyAt') && !changed.includes('state')) return 'unbonding cannot start without a change of the state';
  if (changed.includes('state') && !changed.includes('unbondReadyAt')) return 'an open bond changes its state only by starting to unbond, which sets the time unbonding ends';
  return null;
}

/** `facts` is what the certificate says (proven or claimed), or null when it gave nothing to compare with. */
function readCurrent(x, facts) {
  if (x === undefined) return { status: 'NOT_CHECKED' };
  exact(x, 'current', ['status', 'changed', 'blockNumber', 'blockHash'], ['ageSeconds', 'endpoints', 'notes']);
  const status = oneOf(x.status, ['SAME_STATE', 'CHANGED', 'CLOSED', 'IMPOSSIBLE', 'UNKNOWN'], 'current.status');
  const names = Array.isArray(x.changed) ? Array.from(x.changed) : [null];
  if (names.some((n) => !BOND_MEMBERS.has(n) && !CODE_HASHES.includes(n)) || new Set(names).size !== names.length) {
    bad('current.changed must be a list of different names of stored fields');
  }
  if (status === 'SAME_STATE' ? names.length > 0 : status === 'CHANGED' && names.length === 0) bad('current.changed contradicts current.status');
  const absent = (v) => status === 'UNKNOWN' && v === null; // a failed check has no block to name
  const notes = x.notes === undefined ? [] : x.notes;
  if (!Array.isArray(notes) || Array.from(notes).some((n) => !CURRENT_NOTES.includes(n)) || new Set(notes).size !== notes.length) bad('current.notes must be a list of different known codes');
  const out = {
    status,
    changed: names,
    blockNumber: absent(x.blockNumber) ? null : uint(x.blockNumber, 'current.blockNumber'),
    blockHash: absent(x.blockHash) ? null : hex(x.blockHash, 32, 'current.blockHash'),
    ageSeconds: x.ageSeconds === undefined || x.ageSeconds === null ? null : uint(x.ageSeconds, 'current.ageSeconds'), // null: not known
    endpoints: x.endpoints === undefined || x.endpoints === null ? null : String(oneOf(x.endpoints, [1, 2], 'current.endpoints')),
    notes: CURRENT_NOTES.filter((n) => notes.includes(n)),
  };
  if (out.blockNumber === null && out.ageSeconds !== null) bad('current.ageSeconds is given, but no block');
  // Only a state at the certified block or later is "current". IMPOSSIBLE is how a check reports that very contradiction.
  if (facts !== null && ['SAME_STATE', 'CHANGED', 'CLOSED'].includes(status)) {
    const { block } = facts;
    const number = BigInt(out.blockNumber);
    if (number < block.number) bad('current.blockNumber is before the certified block');
    if (number === block.number && out.blockHash !== block.hash) bad('current names another block at the certified height: that is a fork');
    if (number !== block.number && out.blockHash === block.hash) bad('current names the certified block at another height');
    if (number === block.number && out.changed.length > 0) bad('current names a change within the certified block itself');
    const why = contradiction(status, out.changed, facts);
    if (why !== null) bad(`current cannot belong to this bond: ${why}`);
  }
  return out;
}

/** What to say about how good that look at the present was. Fixed text around validated numbers. */
function currentWarnings(c) {
  if (c.status === 'NOT_CHECKED') return [];
  const out = [];
  if (c.blockNumber !== null) {
    if (c.ageSeconds === null) out.push('The age of the block used for the current state is not known, so it may be old.');
    else if (BigInt(c.ageSeconds) > BigInt(CURRENT_STALE_SECONDS)) out.push(`The block used for the current state was ${c.ageSeconds} seconds old when it was checked: the endpoint may have been behind.`);
    if (c.endpoints === null) out.push('It is not known how many endpoints the current state was checked against.');
    if (c.endpoints === '1') out.push('The current state comes from one endpoint only, not cross-checked.');
  }
  return [...out, ...c.notes.map((n) => NOTE_TEXT[n])];
}

const DERIVED_ANCHORS = ['PARENT_CHAIN', 'HISTORY_CONTRACT'];

function readAnchor(x, anchored, block) {
  if (x === undefined) return { kind: anchored ? 'READER_SUPPLIED' : 'NONE' };
  if (!anchored) bad('anchor was given, but no trusted block hash');
  const fields = ['fromNumber', 'fromHash', 'depth'];
  exact(x, 'anchor', ['kind'], fields);
  const kind = oneOf(x.kind, [...DERIVED_ANCHORS, 'RPC', 'READER_SUPPLIED'], 'anchor.kind');
  const out = { kind };
  for (const k of fields) {
    if (x[k] === undefined || x[k] === null) {
      if (DERIVED_ANCHORS.includes(kind)) bad(`anchor.${k} is needed for this kind`);
    } else out[k] = k === 'fromHash' ? hex(x[k], 32, 'anchor.fromHash') : uint(x[k], 'anchor.' + k);
  }
  if (block !== null && DERIVED_ANCHORS.includes(kind) && BigInt(out.fromNumber) - BigInt(out.depth) !== block.number) {
    bad('anchor does not lead to the certified block (fromNumber - depth)');
  }
  return out;
}

function readManifestCheck(x) {
  if (x === undefined) return { status: 'NOT_CHECKED' };
  exact(x, 'manifest', ['status', 'manifestId', 'code']);
  const status = oneOf(x.status, ['LISTED', 'NOT_LISTED', 'NOT_AUTHENTIC'], 'manifest.status');
  if (status === 'LISTED' ? x.code !== null : !(typeof x.code === 'string' && /^[A-Z_]{1,40}$/.test(x.code))) bad('manifest.code does not go with manifest.status');
  return { status, manifestId: hex(x.manifestId, 32, 'manifest.manifestId'), code: x.code };
}

/** Names of the optional evidence, as used in evidenceProblems. */
export const EVIDENCE_INPUTS = Object.freeze(['registry-code', 'anchor', 'current', 'manifest']);

/**
 * Evidence the reader gave that is in no section: UNUSABLE (with the reason) or NOT_EVALUATED, because the certificate was not
 * proven and there was nothing to hold it against. Evidence is never dropped without a trace.
 */
function readProblems(x, given, proven) {
  if (x === undefined) return [];
  if (!Array.isArray(x) || x.length > EVIDENCE_INPUTS.length) bad('evidenceProblems must be a short list');
  const out = Array.from(x, (p) => {
    exact(p, 'evidenceProblems', ['input', 'status', 'code', 'message']);
    oneOf(p.input, EVIDENCE_INPUTS, 'evidenceProblems.input');
    oneOf(p.status, ['UNUSABLE', 'NOT_EVALUATED'], 'evidenceProblems.status');
    if (p.status === 'UNUSABLE' ? classifyFailure(p.code) !== FAILURE_CLASS.EVIDENCE_INVALID : p.code !== null) bad('evidenceProblems.code does not go with its status');
    if (p.status === 'NOT_EVALUATED' && proven) bad('evidence for a proven certificate must be evaluated');
    if (typeof p.message !== 'string') bad('evidenceProblems.message must be text');
    if (given[p.input] !== undefined) bad('one piece of evidence is both used and a problem');
    return { input: p.input, status: p.status, code: p.code, message: sanitizeLine(p.message, 200) };
  });
  if (new Set(out.map((p) => p.input)).size !== out.length) bad('evidenceProblems names an input twice');
  return out;
}

/** The first reason not to accept the report although the certificate itself did not fail, or null. Contradictions come first. */
function evidenceFailure(registryCode, current, manifest, problems) {
  const failure = (code, message) => ({ class: classifyFailure(code), code, message });
  if (registryCode.status === 'MISMATCH') {
    return failure('REGISTRY_CODE', registryCode.code === 'CODE_HASH'
      ? 'the supplied registry code does not have the code hash that the certificate states'
      : 'the supplied registry code is not the frozen PopperRegistry build');
  }
  if (current.status === 'IMPOSSIBLE') return failure('CURRENT_IMPOSSIBLE', 'the current state cannot follow from the certified one');
  if (manifest.status === 'NOT_AUTHENTIC') return failure('MANIFEST_NOT_AUTHENTIC', 'the manifest does not have the manifest id you gave');
  if (manifest.status === 'NOT_LISTED') return failure('MANIFEST_NOT_LISTED', 'the manifest does not list this certificate');
  const unusable = problems.find((p) => p.status === 'UNUSABLE');
  return unusable === undefined ? null : failure(unusable.code, `--${unusable.input}: ${unusable.message}`);
}

/* ------------------------------------------------------------------ sections */

const CLOSED_STATES = ['FALSIFIED', 'WITHDRAWN'];

function historicalState(facts, protocolState, basis, tiers) {
  if (facts === null) return { status: 'NOT_AVAILABLE' };
  const b = facts.bond;
  const closed = CLOSED_STATES.includes(protocolState.state);
  const kind = claimKindForCodehash(tiers, b.verifierCodehash);
  const principal = b.principalAssets.toString();
  return {
    status: 'AVAILABLE',
    basis, // 'proven', or 'claimed' when the reader's trust inputs are incomplete
    blockNumber: facts.block.number.toString(),
    blockTimestamp: facts.block.timestamp.toString(),
    bondId: facts.bondId.toString(),
    bondCount: facts.bondCount.toString(),
    bondState: protocolState.state,
    challengePending: protocolState.challengePending,
    challengeDeadline: protocolState.challengeDeadline.toString(),
    settlementHeld: protocolState.settlementHeld,
    holdUntil: protocolState.holdUntil.toString(),
    unbondReadyAt: protocolState.unbondReadyAt.toString(),
    settleable: protocolState.settleable,
    vault: { address: b.vault, codeHash: facts.vault === null ? null : facts.vault.codeHash },
    valueAtStake: closed
      ? {
        status: 'NOTHING_AT_STAKE', assets: '0', asset: b.asset, principalAtClose: principal,
        note: 'This bond is closed: nothing is at stake now. The principalAssets of a closed bond is not locked value.',
      }
      : {
        status: 'AT_STAKE', assets: principal, asset: b.asset,
        note: 'Principal recorded at that block, in asset base units. What the vault shares are worth is not proven.',
      },
    claimant: b.claimant,
    specHash: b.specHash,
    survivalCapitalSeconds: facts.survivalCapitalSeconds.toString(),
    claimParams: b.claimParams,
    decodedClaim: kind === null ? null : decodeClaim(kind, b.claimParams),
  };
}

function verifierIdentity(facts, tiers, warnings) {
  if (facts === null) return { status: 'NOT_CHECKED' };
  const { address, codeHash, codeHashAtCreation, unchanged } = facts.verifier;
  // Identity is judged by the hash pinned at creation; the live hash is a separate question, reported next to it.
  const pinned = phase1Verifier(codeHashAtCreation);
  const listed = pinned ? null : classifyVerifier(tiers, codeHashAtCreation).entry;
  const status = pinned ? 'PINNED' : listed ? 'LISTED_BY_HOST' : 'UNKNOWN';
  if (status === 'LISTED_BY_HOST') warnings.push('The verifier is only named by a tiers file, which whoever supplies it controls. That is a label, not a check.');
  if (status === 'UNKNOWN') warnings.push('Unknown verifier code: such a verifier may never return true, so the bond may be impossible to falsify.');
  if (!unchanged) warnings.push('The verifier code changed since the bond was created: the registry refuses challenges, so the bond cannot be falsified.');
  return {
    status,
    name: pinned ? pinned.name : listed ? sanitizeLine(listed.name, 80) : null,
    address,
    creationCodeHash: codeHashAtCreation,
    liveCodeHash: codeHash,
    liveCodeUnchanged: unchanged,
  };
}

/**
 * Lay out a verdict (from verifyForReport / verifyAnyVersion / errorVerdict) as a report. All integers are decimal strings.
 * @param {object} verdict
 * @param {{tiers?: object, registryCodeCheck?: object, current?: object, anchor?: object,
 *   manifest?: {status: string, manifestId: string, code: string | null},
 *   evidenceProblems?: {input: string, status: string, code: string | null, message: string}[]}} [opts] bad input throws ReportError
 */
export function buildReport(verdict, opts = {}) {
  exact(opts, 'options', [], ['tiers', 'registryCodeCheck', 'current', 'anchor', 'manifest', 'evidenceProblems']);
  const tiers = opts.tiers ?? EMPTY_TIERS;
  const registryCode = readRegistryCode(opts.registryCodeCheck);
  const facts = verdict.proven ?? verdict.claimed;
  const certified = facts === null ? null : facts.block;
  const current = readCurrent(opts.current, facts);
  const anchored = verdict.trust.blockHash === 'supplied';
  const anchor = readAnchor(opts.anchor, anchored, certified);

  const manifest = readManifestCheck(opts.manifest);
  const given = { 'registry-code': opts.registryCodeCheck, anchor: opts.anchor, current: opts.current, manifest: opts.manifest };
  const evidenceProblems = readProblems(opts.evidenceProblems, given, verdict.status === STATUS.PROVEN);

  // The proof result is verdict.status and stays what it is. `status` is about the report as a whole.
  const failure = verdict.failure !== null
    ? { class: classifyFailure(verdict.failure.code), code: verdict.failure.code, message: verdict.failure.message }
    : evidenceFailure(registryCode, current, manifest, evidenceProblems);
  const status = failure === null ? verdict.status : STATUS.INVALID;

  const warnings = [];
  const identity = verifierIdentity(facts, tiers, warnings);
  let chainBinding = { status: 'NOT_CHECKED' };
  if (facts !== null) {
    const matched = verdict.trust.chainId === 'supplied';
    const chainId = verdict.unproven.find((u) => u.what === 'chainId')?.value;
    chainBinding = {
      status: matched ? 'MATCHED' : 'DECLARED',
      chainId: chainId === undefined ? null : String(chainId),
      note: 'A block header does not name its chain, so no certificate can prove a chain id.',
    };
    if (!matched) warnings.push('The chain id is only declared by the file. The real chain is the one your trusted block hash came from.');
    if (facts.vault === null) warnings.push('The file has no vault proof: the code of the vault at that block is not shown.');
    if (anchored) warnings.push('Finality of the block is not checked here: a block that is reorganised away proves nothing.');
  }
  if (verdict.status === STATUS.UNANCHORED) warnings.push('No trusted block hash: the file agrees with itself, which says nothing about any real chain.');
  if (verdict.status === STATUS.UNKNOWN_REGISTRY) warnings.push('No expected registry address: any contract can store bond-shaped data.');
  if (registryCode.status === 'MISMATCH') warnings.push('The registry code check failed. The storage proof is a separate question, but storage of another contract does not have to mean what it means in a Popper registry.');
  if (anchor.kind === 'RPC') warnings.push('The trusted block hash came from an RPC node, so you are trusting that node for it.');
  if (current.status === 'IMPOSSIBLE') warnings.push('The current state cannot follow from the certified one (a fork, a wrong node or a different contract).');
  if (current.status === 'UNKNOWN') warnings.push('The current state could not be checked.');
  warnings.push(...currentWarnings(current));
  for (const p of evidenceProblems) warnings.push(`${p.status === 'UNUSABLE' ? 'Not used' : 'Not looked at'}, --${p.input}: ${p.message}`);
  for (const w of tiers.warnings) warnings.push(sanitizeLine(w, 200));

  return {
    format: REPORT_FORMAT,
    ok: status === STATUS.PROVEN,
    status,
    certificateId: verdict.certificateId,
    authenticity: {
      status: verdict.status, // of the proof alone; the status of the report is above
      trustedBlockHash: verdict.trust.blockHash, // was one supplied at all
      provenAgainstTrustedHash: verdict.status === STATUS.PROVEN || verdict.status === STATUS.UNKNOWN_REGISTRY,
      registryAddress: verdict.trust.registryAddress,
      block: facts === null ? null : { number: facts.block.number.toString(), hash: facts.block.hash },
      registry: facts === null ? null : { address: facts.registry.address, codeHash: facts.registry.codeHash },
    },
    historicalState: historicalState(facts, verdict.protocolState, verdict.status === STATUS.PROVEN ? 'proven' : 'claimed', tiers),
    currentState: current,
    claim: { status: 'NOT_PROVEN', statement: CLAIM_STATEMENT },
    verifierIdentity: identity,
    chainBinding,
    registryCode,
    anchor,
    manifest,
    evidenceProblems,
    warnings,
    failure,
  };
}
