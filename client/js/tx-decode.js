// tx-decode.js - pure, offline calldata decoder for Popper core and extension write calls.
// Builds its selector catalog directly from WRITE_ABI (tx-export.js) and the extension ABIs (extensions-abi.js,
// ext-tx-export.js), decodes arguments via abi.js, and re-encodes with encodeCall to prove canonical ABI encoding
// (rejecting dirty padding, trailing bytes, invalid UTF-8, and non-canonical dynamic offsets).
// Sensitive reveal arguments (proof and salt) are redacted by default and never appear in summary strings.
// Browser- and Node-safe, zero Node imports, no I/O. Licence: MIT.

import { decode, encodeCall, selector, signature, AbiError } from './abi.js';
import { toChecksumAddress } from './address.js';
import { isHex, hexToBytes } from './bytes.js';
import { proofDigestOf } from './commit.js';
import { sanitizeLine } from './format.js';
import { WRITE_ABI } from './tx-export.js';
import { HUNT_POOL_ABI, CO_POOL_ABI, ERC20_ABI } from './extensions-abi.js';
import { HUNT_ESCROW_ABI, extFunction } from './ext-tx-export.js';

/** Upper bound on accepted calldata size (bytes), matching tx-status.js. */
export const MAX_CALLDATA_BYTES = 256 * 1024;
/** Placeholder substituted for redacted proof and salt values. */
export const REDACTED = '[REDACTED]';

function entry({ action, domain, contract, abi, secret = false, exportable = true, safeForbidden = false }) {
  return Object.freeze({
    action,
    domain,
    contract,
    name: abi.name,
    signature: signature(abi),
    selector: selector(abi),
    abi,
    payable: abi.stateMutability === 'payable',
    secret,
    exportable,
    safeForbidden,
  });
}

const CORE_ENTRIES = Object.entries(WRITE_ABI).map(([action, abi]) => entry({
  action,
  domain: 'core',
  contract: action === 'approve' ? 'ERC20' : 'PopperRegistry',
  abi,
  secret: action === 'revealAndFalsify',
  exportable: true,
  safeForbidden: action === 'revealAndFalsify',
}));

const EXTENSION_SPECS = [
  ['hunt.approve', 'ERC20', ERC20_ABI, 'approve', {}],
  ['hunt.pledge', 'HuntPool', HUNT_POOL_ABI, 'pledge', {}],
  ['hunt.commit', 'HuntPool', HUNT_POOL_ABI, 'commitChallenge', { safeForbidden: true }],
  ['hunt.reveal', 'HuntPool', HUNT_POOL_ABI, 'revealAndFalsify', { secret: true, exportable: false, safeForbidden: true }],
  ['hunt.resolve', 'HuntPool', HUNT_POOL_ABI, 'resolveCommit', {}],
  ['hunt.claimBounty', 'HuntPool', HUNT_POOL_ABI, 'claimBounty', {}],
  ['hunt.claimShares', 'HuntPool', HUNT_POOL_ABI, 'claimRegistryShares', {}],
  ['hunt.withdrawEth', 'HuntPool', HUNT_POOL_ABI, 'withdrawEth', {}],
  ['hunt.refund', 'HuntPool', HUNT_POOL_ABI, 'refundPledge', {}],
  ['escrow.commit', 'HuntCommitEscrow', HUNT_ESCROW_ABI, 'commit', { exportable: false, safeForbidden: true }],
  ['escrow.reveal', 'HuntCommitEscrow', HUNT_ESCROW_ABI, 'revealAndFalsify', { secret: true, exportable: false, safeForbidden: true }],
  ['escrow.withdrawShares', 'HuntCommitEscrow', HUNT_ESCROW_ABI, 'withdrawShares', { exportable: false }],
  ['escrow.withdrawEth', 'HuntCommitEscrow', HUNT_ESCROW_ABI, 'withdrawEth', {}],
  ['co.approve', 'ERC20', ERC20_ABI, 'approve', {}],
  ['co.fundSponsor', 'CoUnderwritingPool', CO_POOL_ABI, 'fundSponsor', {}],
  ['co.underwrite', 'CoUnderwritingPool', CO_POOL_ABI, 'underwrite', {}],
  ['co.withdrawUnderwriting', 'CoUnderwritingPool', CO_POOL_ABI, 'withdrawUnderwriting', {}],
  ['co.cancelFunding', 'CoUnderwritingPool', CO_POOL_ABI, 'cancelFunding', {}],
  ['co.launchBond', 'CoUnderwritingPool', CO_POOL_ABI, 'launchBond', {}],
  ['co.initiateUnbond', 'CoUnderwritingPool', CO_POOL_ABI, 'initiateUnbond', {}],
  ['co.finalize', 'CoUnderwritingPool', CO_POOL_ABI, 'finalize', {}],
  ['co.claimUnderwriter', 'CoUnderwritingPool', CO_POOL_ABI, 'claimUnderwriter', {}],
  ['co.claimSponsor', 'CoUnderwritingPool', CO_POOL_ABI, 'claimSponsor', {}],
];

const EXTENSION_ENTRIES = EXTENSION_SPECS.map(([action, contract, abiList, fnName, flags]) => entry({
  action,
  domain: 'extension',
  contract,
  abi: extFunction(abiList, fnName),
  ...flags,
}));

/** Complete frozen catalog of every known Popper core and extension write call. */
export const CALL_CATALOG = Object.freeze([...CORE_ENTRIES, ...EXTENSION_ENTRIES]);

const ACTION_MAP = new Map(CALL_CATALOG.map((e) => [e.action, e]));
const SELECTOR_MAP = new Map();
for (const e of CALL_CATALOG) {
  const list = SELECTOR_MAP.get(e.selector);
  if (list) list.push(e);
  else SELECTOR_MAP.set(e.selector, [e]);
}
for (const [sel, list] of SELECTOR_MAP) SELECTOR_MAP.set(sel, Object.freeze(list));

/** Frozen map from 4-byte lowercase 0x selector to frozen array of matching catalog entries. */
export const SELECTOR_TABLE = Object.freeze(Object.fromEntries([...SELECTOR_MAP.entries()]));

function candidateView(e) {
  return Object.freeze({
    action: e.action,
    domain: e.domain,
    contract: e.contract,
    name: e.name,
    signature: e.signature,
    selector: e.selector,
    payable: e.payable,
    secret: e.secret,
    exportable: e.exportable,
    safeForbidden: e.safeForbidden,
  });
}

function extractSelector(dataOrSelector) {
  if (typeof dataOrSelector !== 'string' || dataOrSelector.length < 10) return null;
  const sel = dataOrSelector.slice(0, 10).toLowerCase();
  return /^0x[0-9a-f]{8}$/.test(sel) ? sel : null;
}

/**
 * Look up catalog entries for a 4-byte 0x selector (or full calldata), optionally filtered by `action` and/or `domain`.
 * @param {string} dataOrSelector 4-byte selector or calldata hex
 * @param {{action?: string, domain?: 'core'|'extension'}} [opts]
 * @returns {ReadonlyArray<object>}
 */
export function lookupSelector(dataOrSelector, { action, domain } = {}) {
  const sel = extractSelector(dataOrSelector);
  if (!sel) return Object.freeze([]);
  let matches = SELECTOR_MAP.get(sel) || [];
  if (action !== undefined && action !== null) matches = matches.filter((e) => e.action === action);
  if (domain !== undefined && domain !== null) matches = matches.filter((e) => e.domain === domain);
  return Object.freeze(matches.map(candidateView));
}

/** True if the selector belongs to any revealAndFalsify function (core, HuntPool, or HuntCommitEscrow). */
export function isRevealSelector(dataOrSelector) {
  const sel = extractSelector(dataOrSelector);
  if (!sel) return false;
  const list = SELECTOR_MAP.get(sel);
  return !!list && list.some((e) => e.secret);
}

/** True if the selector is forbidden in a Safe Transaction Builder batch (any reveal, hunt.commit, escrow.commit). */
export function isSafeForbiddenSelector(dataOrSelector) {
  const sel = extractSelector(dataOrSelector);
  if (!sel) return false;
  const list = SELECTOR_MAP.get(sel);
  return !!list && list.some((e) => e.safeForbidden);
}

/** True if `action` is in the known core or extension call catalog. */
export function getActionDescriptor(action) {
  const hit = typeof action === 'string' ? ACTION_MAP.get(action) : undefined;
  return hit ? candidateView(hit) : null;
}

function formatParamValue(param, value) {
  if (param.type === 'address') return toChecksumAddress(value);
  if (param.type === 'bool') return value;
  if (param.type === 'string') return sanitizeLine(value, 256);
  if (param.type === 'bytes' || /^bytes\d+$/.test(param.type)) return value.toLowerCase();
  if (/^u?int\d*$/.test(param.type)) return value.toString();
  if (param.type === 'tuple') {
    const obj = {};
    for (const comp of param.components) {
      const cv = value[comp.name];
      obj[comp.name] = formatParamValue(comp, cv);
      if (comp.name === 'claimParams' && typeof cv === 'string') {
        obj.claimParamsBytes = (cv.length - 2) / 2;
      }
    }
    return obj;
  }
  if (Array.isArray(value)) return value.map((v) => (typeof v === 'bigint' ? v.toString() : v));
  return String(value);
}

function buildDecodedArgs(abi, rawValues, { secret, includeSecrets }) {
  const inputs = abi.inputs || [];
  const args = {};
  let proofHex = null;
  let saltHex = null;
  if (secret) {
    inputs.forEach((input, i) => {
      if (input.name === 'proof') proofHex = rawValues[i].toLowerCase();
      else if (input.name === 'salt') saltHex = rawValues[i].toLowerCase();
    });
  }
  const proofBytes = proofHex !== null ? (proofHex.length - 2) / 2 : null;
  const proofDigest = proofHex !== null && saltHex !== null
    ? proofDigestOf(hexToBytes(proofHex, MAX_CALLDATA_BYTES), saltHex)
    : null;

  inputs.forEach((input, i) => {
    const key = input.name || `arg${i}`;
    if (secret && input.name === 'proof') {
      args.proof = includeSecrets ? proofHex : REDACTED;
      args.proofBytes = proofBytes;
      if (proofDigest !== null) args.proofDigest = proofDigest;
      return;
    }
    if (secret && input.name === 'salt') {
      args.salt = includeSecrets ? saltHex : REDACTED;
      return;
    }
    args[key] = formatParamValue(input, rawValues[i]);
    if (input.name === 'claimParams' && typeof rawValues[i] === 'string') {
      args.claimParamsBytes = (rawValues[i].length - 2) / 2;
    }
  });
  return { args, proofBytes, proofDigest };
}

function summarizeArg(name, param, value, { secret, proofBytes, proofDigest }) {
  if (secret && name === 'proof') {
    return `proof=[REDACTED ${proofBytes} bytes, proofDigest=${proofDigest}]`;
  }
  if (secret && name === 'salt') {
    return `salt=${REDACTED}`;
  }
  if (param.type === 'tuple') {
    const parts = param.components.map((c) => {
      const v = value[c.name];
      if (c.name === 'claimParams') return `claimParamsBytes=${(v.length - 2) / 2}`;
      if (c.type === 'string') return `${c.name}=${JSON.stringify(sanitizeLine(v, 120))}`;
      return `${c.name}=${formatParamValue(c, v)}`;
    });
    return parts.join(', ');
  }
  if (name === 'claimParams') return `claimParamsBytes=${(value.length - 2) / 2}`;
  if (param.type === 'string') return `${name}=${JSON.stringify(sanitizeLine(value, 120))}`;
  return `${name}=${formatParamValue(param, value)}`;
}

function buildSummary(label, abi, rawValues, secretInfo) {
  const inputs = abi.inputs || [];
  if (inputs.length === 0) return `${label}()`;
  const parts = inputs.map((input, i) => summarizeArg(input.name || `arg${i}`, input, rawValues[i], secretInfo));
  return `${label}(${parts.join(', ')})`;
}

function redactRawValues(abi, rawValues) {
  const inputs = abi.inputs || [];
  return rawValues.map((v, i) => (inputs[i]?.name === 'proof' || inputs[i]?.name === 'salt' ? REDACTED : v));
}

/**
 * Decode calldata against Popper core and extension ABIs, proving canonical ABI encoding by re-encoding with encodeCall.
 * Sensitive arguments (`proof`, `salt`) are redacted unless `opts.includeSecrets === true`, and are NEVER shown in `summary`.
 * @param {string} data 0x-prefixed hex calldata
 * @param {{action?: string, domain?: 'core'|'extension', includeSecrets?: boolean, includeRaw?: boolean}} [opts]
 * @returns {object} structured result `{ ok: true, ... }` or `{ ok: false, code, error, selector }`
 */
export function decodeCalldata(data, opts = {}) {
  const { action, domain, includeSecrets = false, includeRaw = false } = opts || {};

  if (typeof data !== 'string' || !isHex(data)) {
    return { ok: false, code: 'INVALID_HEX', error: 'Calldata must be even-length 0x hex', selector: null };
  }
  const byteLength = (data.length - 2) / 2;
  if (byteLength > MAX_CALLDATA_BYTES) {
    return { ok: false, code: 'TOO_LARGE', error: `Calldata exceeds maximum size of ${MAX_CALLDATA_BYTES} bytes`, selector: null };
  }
  if (byteLength < 4) {
    return { ok: false, code: 'TOO_SHORT', error: 'Calldata must be at least 4 bytes (a function selector)', selector: null };
  }

  const lowerData = data.toLowerCase();
  const sel = lowerData.slice(0, 10);

  if (domain !== undefined && domain !== null && domain !== 'core' && domain !== 'extension') {
    return { ok: false, code: 'INVALID_OPTION', error: 'domain hint must be "core" or "extension"', selector: sel };
  }
  if (action !== undefined && action !== null && (typeof action !== 'string' || !ACTION_MAP.has(action))) {
    return { ok: false, code: 'UNKNOWN_ACTION', error: 'Unknown action hint', selector: sel };
  }

  const allMatches = SELECTOR_MAP.get(sel);
  if (!allMatches || allMatches.length === 0) {
    return { ok: false, code: 'UNKNOWN_SELECTOR', error: `Unknown function selector ${sel}`, selector: sel };
  }

  let matches = allMatches;
  if (action !== undefined && action !== null) matches = matches.filter((e) => e.action === action);
  if (domain !== undefined && domain !== null) matches = matches.filter((e) => e.domain === domain);
  if (matches.length === 0) {
    return {
      ok: false,
      code: 'HINT_MISMATCH',
      error: `Calldata selector ${sel} does not match the expected action or domain`,
      selector: sel,
      candidates: allMatches.map(candidateView),
    };
  }

  const primary = matches[0];
  const body = '0x' + lowerData.slice(10);
  let rawValues;
  try {
    rawValues = decode(primary.abi.inputs || [], body);
  } catch (e) {
    const abiCode = e instanceof AbiError ? e.code : 'DECODE';
    return {
      ok: false,
      code: 'DECODE_ERROR',
      abiCode,
      error: `Calldata arguments could not be decoded (${abiCode})`,
      selector: sel,
      secret: primary.secret,
      safeForbidden: matches.some((m) => m.safeForbidden),
    };
  }

  let canonicalHex;
  try {
    canonicalHex = encodeCall(primary.abi, rawValues);
  } catch (_) {
    return {
      ok: false,
      code: 'NON_CANONICAL',
      error: 'Calldata could not be canonically re-encoded',
      selector: sel,
      secret: primary.secret,
      safeForbidden: matches.some((m) => m.safeForbidden),
    };
  }

  if (canonicalHex !== lowerData) {
    return {
      ok: false,
      code: 'NON_CANONICAL',
      error: 'Calldata is not canonically ABI-encoded (non-zero padding, trailing bytes, invalid UTF-8, or non-canonical offsets)',
      selector: sel,
      secret: primary.secret,
      safeForbidden: matches.some((m) => m.safeForbidden),
    };
  }

  const domains = new Set(matches.map((m) => m.domain));
  const contracts = new Set(matches.map((m) => m.contract));
  const ambiguous = matches.length > 1;
  const resolvedAction = ambiguous ? null : primary.action;
  const resolvedDomain = domains.size === 1 ? primary.domain : null;
  const resolvedContract = contracts.size === 1 ? primary.contract : null;
  const label = resolvedAction || primary.name;

  const { args, proofBytes, proofDigest } = buildDecodedArgs(primary.abi, rawValues, {
    secret: primary.secret,
    includeSecrets: !!includeSecrets,
  });
  const summary = buildSummary(label, primary.abi, rawValues, {
    secret: primary.secret,
    proofBytes,
    proofDigest,
  });

  const result = {
    ok: true,
    selector: sel,
    signature: primary.signature,
    name: primary.name,
    ambiguous,
    action: resolvedAction,
    domain: resolvedDomain,
    contract: resolvedContract,
    payable: primary.payable,
    secret: primary.secret,
    redacted: primary.secret && !includeSecrets,
    exportable: ambiguous ? matches.some((m) => m.exportable) : primary.exportable,
    safeForbidden: matches.some((m) => m.safeForbidden),
    canonical: true,
    lowercase: data === canonicalHex,
    calldataBytes: byteLength,
    candidates: matches.map(candidateView),
    args,
    summary,
  };

  if (includeRaw) {
    result.rawValues = primary.secret && !includeSecrets ? redactRawValues(primary.abi, rawValues) : rawValues;
  }
  return result;
}
