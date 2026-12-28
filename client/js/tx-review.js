// tx-review.js - pure, offline transaction reviewer for Popper unsigned transactions (core and extension)
// and Safe Transaction Builder batches. Parses JSON strictly (rejecting duplicate keys and deep nesting),
// decodes calldata canonically via tx-decode.js, rebuilds single transactions through the canonical exporters
// (buildUnsignedTx / buildExtensionTx) to verify every field byte for byte, verifies Safe batch checksums and
// refuses forbidden Safe batch calls (reveals, hunt.commit). Never echoes raw proof or salt.
// Browser- and Node-safe, zero Node imports, no I/O. Licence: MIT.

import { parseAddress, toChecksumAddress, ZERO_ADDRESS } from './address.js';
import { isHex, utf8ToBytes } from './bytes.js';
import { MAX_CLAIM_PARAMS, SECONDS_PER_DAY, revealGasLimit } from './claimant.js';
import { parseChainId } from './config.js';
import { sanitizeLine } from './format.js';
import { parseStrictJson, StrictJsonError } from './strict-json.js';
import { buildUnsignedTx, safeChecksum, WRITE_ABI, MAX_BATCH_TXS, TxError } from './tx-export.js';
import { buildExtensionTx, EXTENSION_ACTIONS, isRevealAction } from './ext-tx-export.js';
import { decodeCalldata, isRevealSelector, isSafeForbiddenSelector, getActionDescriptor } from './tx-decode.js';

/** Maximum UTF-8 byte length accepted by reviewTransaction for raw JSON strings (4 MiB). */
export const MAX_REVIEW_BYTES = 4 * 1024 * 1024;
/** Valid formats accepted by reviewTransaction. */
export const REVIEW_FORMATS = Object.freeze(['unsigned-tx', 'ext-unsigned-tx', 'safe-batch']);

const MAX_UINT256 = (1n << 256n) - 1n;
const MAX_CHAIN_ID = (1n << 64n) - 1n;
const DECIMAL_UINT_RE = /^(?:0|[1-9][0-9]{0,77})$/;
const POSITIVE_DECIMAL_RE = /^[1-9][0-9]{0,77}$/;
const LOWER_CALLDATA_RE = /^0x(?:[0-9a-f]{2})*$/;
const LOWER_HEX32_RE = /^0x[0-9a-f]{64}$/;

const CORE_ACTIONS = new Set(Object.keys(WRITE_ABI));
const EXT_ACTIONS = new Set(EXTENSION_ACTIONS);
const UNSIGNED_TX_KEYS = Object.freeze(['chainId', 'to', 'value', 'data', 'gas', 'description', 'action', 'secret', 'warnings']);
const SAFE_BATCH_KEYS = Object.freeze(['version', 'chainId', 'createdAt', 'meta', 'transactions']);
const SAFE_META_KEYS = Object.freeze(['name', 'description', 'createdFromSafeAddress', 'checksum']);
const SAFE_TX_KEYS = Object.freeze(['to', 'value', 'data']);

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function parseChainString(raw) {
  if (typeof raw !== 'string' || !/^[1-9][0-9]{0,19}$/.test(raw)) return null;
  const v = BigInt(raw);
  return v > 0n && v <= MAX_CHAIN_ID ? v : null;
}

function parseExpectedChain(raw) {
  if (raw === undefined || raw === null) return { ok: true, value: null };
  if (typeof raw === 'bigint') {
    return raw > 0n && raw <= MAX_CHAIN_ID ? { ok: true, value: raw } : { ok: false, error: 'expectedChainId must be a positive 64-bit integer' };
  }
  if (typeof raw === 'number') {
    if (!Number.isSafeInteger(raw) || raw <= 0) return { ok: false, error: 'expectedChainId must be a positive integer' };
    return { ok: true, value: BigInt(raw) };
  }
  if (typeof raw === 'string') {
    const parsed = parseChainId(raw);
    return parsed !== null ? { ok: true, value: parsed } : { ok: false, error: 'expectedChainId must be a positive chain id' };
  }
  return { ok: false, error: 'expectedChainId must be a positive chain id' };
}

function parseExpectedAddr(raw, label) {
  if (raw === undefined || raw === null) return { ok: true, value: null };
  const a = parseAddress(typeof raw === 'string' ? raw : '');
  if (!a.ok) return { ok: false, error: `${label}: ${a.error}` };
  if (a.address === ZERO_ADDRESS) return { ok: false, error: `${label} must not be the zero address` };
  return { ok: true, value: a.checksum };
}

function parseExpectedAction(raw) {
  if (raw === undefined || raw === null) return { ok: true, value: null };
  if (typeof raw !== 'string' || !getActionDescriptor(raw)) {
    return { ok: false, error: 'expectedAction must be a known Popper core or extension action' };
  }
  return { ok: true, value: raw };
}

function parseClaimParamsOption(raw) {
  if (raw === undefined) return { ok: true, provided: false, hex: null };
  if (raw === null) return { ok: true, provided: true, hex: null };
  if (typeof raw === 'string') {
    if (!isHex(raw)) return { ok: false, error: 'claimParams option must be even-length 0x hex' };
    if ((raw.length - 2) / 2 > MAX_CLAIM_PARAMS) return { ok: false, error: `claimParams option exceeds ${MAX_CLAIM_PARAMS} bytes` };
    return { ok: true, provided: true, hex: raw.toLowerCase() };
  }
  if (raw instanceof Uint8Array) {
    if (raw.length > MAX_CLAIM_PARAMS) return { ok: false, error: `claimParams option exceeds ${MAX_CLAIM_PARAMS} bytes` };
    return { ok: true, provided: true, hex: '0x' + '00'.repeat(raw.length) };
  }
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0 && raw <= MAX_CLAIM_PARAMS) {
    return { ok: true, provided: true, hex: '0x' + '00'.repeat(raw) };
  }
  return { ok: false, error: `claimParams option must be null, 0x hex, Uint8Array, or byte length 0..${MAX_CLAIM_PARAMS}` };
}

function detectKind(doc, requestedFormat) {
  if (requestedFormat !== undefined && requestedFormat !== null) {
    return REVIEW_FORMATS.includes(requestedFormat) ? requestedFormat : 'invalid-format';
  }
  if (!isPlainObject(doc)) return 'unknown';
  if (Object.hasOwn(doc, 'transactions') || Object.hasOwn(doc, 'version') || Object.hasOwn(doc, 'meta')) {
    return 'safe-batch';
  }
  if (typeof doc.action === 'string') {
    if (CORE_ACTIONS.has(doc.action)) return 'unsigned-tx';
    if (EXT_ACTIONS.has(doc.action) || doc.action.includes('.') || isRevealAction(doc.action)) return 'ext-unsigned-tx';
  }
  if (Object.hasOwn(doc, 'data') && Object.hasOwn(doc, 'gas') && Object.hasOwn(doc, 'action')) {
    return 'unsigned-tx';
  }
  return 'unknown';
}

function resolveRevealClaimParams(proofHex, gasStr, claimParamsOpt) {
  if (claimParamsOpt.provided) {
    return { claimParams: claimParamsOpt.hex, matched: true, warning: null };
  }
  const worstGas = String(revealGasLimit({ proof: proofHex, claimParams: null }));
  if (gasStr === worstGas) {
    return { claimParams: null, matched: true, warning: null };
  }
  const maxWords = Math.ceil(MAX_CLAIM_PARAMS / 32);
  for (let w = 1; w <= maxWords; w++) {
    const candidate = w === maxWords ? null : w * 32;
    if (String(revealGasLimit({ proof: proofHex, claimParams: candidate })) === gasStr) {
      const hex = w === maxWords ? null : '0x' + '00'.repeat(w * 32);
      const warning = `revealAndFalsify gas limit ${gasStr} is sized for claimParams of up to ${w * 32} bytes (offline worst-case is ${worstGas}); verify the bond's claimParams length or pass claimParams to check exact gas.`;
      return { claimParams: hex, matched: true, warning };
    }
  }
  const minGas = String(revealGasLimit({ proof: proofHex, claimParams: 0 }));
  return {
    claimParams: null,
    matched: false,
    warning: null,
    rangeHint: `${minGas}..${worstGas}`,
  };
}

function rebuildCoreTx({ action, chainId, toChecksum, valueStr, gasStr, rawValues, claimParamsOpt, bounds }) {
  try {
    switch (action) {
      case 'createBond': {
        const c = rawValues[0];
        if (c.unbondingPeriod % SECONDS_PER_DAY !== 0n) {
          return { ok: false, error: 'createBond unbondingPeriod must be a whole number of days' };
        }
        const input = {
          vault: toChecksumAddress(c.vault),
          verifier: toChecksumAddress(c.verifier),
          claimParams: c.claimParams,
          specHash: c.specHash,
          metadataRef: c.metadataRef,
          unbondingDays: (c.unbondingPeriod / SECONDS_PER_DAY).toString(),
          trancheBps: c.trancheBps.toString(),
          commitDepositWei: c.commitDepositWei.toString(),
          assets: c.assets.toString(),
          minSharesOut: c.minShares.toString(),
        };
        return { ok: true, tx: buildUnsignedTx({ action, chainId, registry: toChecksum, params: { input, bounds: bounds || {} } }), extraWarnings: [] };
      }
      case 'approve': {
        const [spender, amount] = rawValues;
        return { ok: true, tx: buildUnsignedTx({ action, chainId, registry: toChecksumAddress(spender), params: { token: toChecksum, amount } }), extraWarnings: [] };
      }
      case 'topUp': {
        const [bondId, assets, minShares] = rawValues;
        return { ok: true, tx: buildUnsignedTx({ action, chainId, registry: toChecksum, params: { bondId, assets, minSharesOut: minShares } }), extraWarnings: [] };
      }
      case 'harvestYield':
      case 'skimYield':
      case 'initiateUnbond':
      case 'settle': {
        const [bondId] = rawValues;
        return { ok: true, tx: buildUnsignedTx({ action, chainId, registry: toChecksum, params: { bondId } }), extraWarnings: [] };
      }
      case 'withdrawShares': {
        const [vault, to, amount] = rawValues;
        return { ok: true, tx: buildUnsignedTx({ action, chainId, registry: toChecksum, params: { vault: toChecksumAddress(vault), to: toChecksumAddress(to), amount } }), extraWarnings: [] };
      }
      case 'withdrawEth': {
        const [to, amount] = rawValues;
        return { ok: true, tx: buildUnsignedTx({ action, chainId, registry: toChecksum, params: { to: toChecksumAddress(to), amount } }), extraWarnings: [] };
      }
      case 'sweepFees': {
        const [vault] = rawValues;
        return { ok: true, tx: buildUnsignedTx({ action, chainId, registry: toChecksum, params: { vault: toChecksumAddress(vault) } }), extraWarnings: [] };
      }
      case 'commitChallenge': {
        const [bondId, commitHash] = rawValues;
        return { ok: true, tx: buildUnsignedTx({ action, chainId, registry: toChecksum, params: { bondId, commitHash, depositWei: valueStr } }), extraWarnings: [] };
      }
      case 'resolveCommit': {
        const [bondId, hunter, commitHash] = rawValues;
        return { ok: true, tx: buildUnsignedTx({ action, chainId, registry: toChecksum, params: { bondId, hunter: toChecksumAddress(hunter), commitHash } }), extraWarnings: [] };
      }
      case 'revealAndFalsify': {
        const [bondId, proof, salt] = rawValues;
        const resolved = resolveRevealClaimParams(proof, gasStr, claimParamsOpt);
        const tx = buildUnsignedTx({ action, chainId, registry: toChecksum, params: { bondId, proof, salt, claimParams: resolved.claimParams } });
        return {
          ok: true,
          tx,
          extraWarnings: resolved.warning ? [resolved.warning] : [],
          gasRangeHint: resolved.rangeHint || null,
        };
      }
      default:
        return { ok: false, error: 'Unknown core action' };
    }
  } catch (e) {
    if (e instanceof TxError) {
      return { ok: false, error: sanitizeLine(e.message, 240) };
    }
    return { ok: false, error: 'Canonical exporter rejected the decoded transaction parameters' };
  }
}

function rebuildExtTx({ action, chainId, toChecksum, valueStr, rawValues }) {
  try {
    let contract = toChecksum;
    let params;
    switch (action) {
      case 'hunt.approve':
      case 'co.approve': {
        const [spender, amount] = rawValues;
        contract = toChecksumAddress(spender);
        params = { token: toChecksum, amount };
        break;
      }
      case 'hunt.pledge':
        params = { amount: rawValues[0] };
        break;
      case 'hunt.commit':
        params = { commitNonce: rawValues[0], commitHash: rawValues[1], depositWei: valueStr };
        break;
      case 'hunt.resolve':
        params = { committer: toChecksumAddress(rawValues[0]), commitNonce: rawValues[1] };
        break;
      case 'hunt.claimBounty':
      case 'hunt.refund':
      case 'co.claimUnderwriter':
      case 'co.claimSponsor':
        params = { to: toChecksumAddress(rawValues[0]) };
        break;
      case 'hunt.claimShares':
      case 'escrow.withdrawEth':
        params = { to: toChecksumAddress(rawValues[0]), amount: rawValues[1] };
        break;
      case 'hunt.withdrawEth':
        params = { commitNonce: rawValues[0], to: toChecksumAddress(rawValues[1]), amount: rawValues[2] };
        break;
      case 'co.fundSponsor':
        params = { firstLoss: rawValues[0], premium: rawValues[1] };
        break;
      case 'co.underwrite':
        params = { assets: rawValues[0] };
        break;
      case 'co.withdrawUnderwriting':
        params = { assets: rawValues[0], to: toChecksumAddress(rawValues[1]) };
        break;
      case 'co.cancelFunding':
      case 'co.initiateUnbond':
      case 'co.finalize':
        params = {};
        break;
      case 'co.launchBond': {
        const [verifier, claimParams, specHash, metadataRef, minShares, minUnderwritten] = rawValues;
        params = { verifier: toChecksumAddress(verifier), claimParams, specHash, minShares, minUnderwritten };
        params['uri'] = metadataRef;
        break;
      }
      default:
        return { ok: false, error: 'Unknown extension action' };
    }
    return { ok: true, tx: buildExtensionTx({ action, chainId, contract, params }), extraWarnings: [] };
  } catch (e) {
    if (e instanceof TxError) {
      return { ok: false, error: sanitizeLine(e.message, 240) };
    }
    return { ok: false, error: 'Canonical extension exporter rejected the decoded transaction parameters' };
  }
}

function makeRecorder() {
  const findings = [];
  const errors = [];
  const warnings = [];
  const seenWarnings = new Set();

  return {
    findings,
    errors,
    warnings,
    addError(code, message, index = undefined, txRec = null) {
      const entry = index === undefined ? { level: 'error', code, message } : { level: 'error', code, message, index };
      findings.push(entry);
      errors.push(message);
      if (txRec) txRec.errors.push(message);
    },
    addWarning(code, message, index = undefined, txRec = null) {
      const key = `${index ?? 'root'}:${message}`;
      if (!seenWarnings.has(key)) {
        seenWarnings.add(key);
        const entry = index === undefined ? { level: 'warning', code, message } : { level: 'warning', code, message, index };
        findings.push(entry);
        if (!warnings.includes(message)) warnings.push(message);
        if (txRec && !txRec.warnings.includes(message)) txRec.warnings.push(message);
      }
    },
    addInfo(code, message, index = undefined) {
      const entry = index === undefined ? { level: 'info', code, message } : { level: 'info', code, message, index };
      findings.push(entry);
    },
  };
}

function blankTxReport(index) {
  return {
    index,
    ok: false,
    action: null,
    domain: null,
    contract: null,
    signature: null,
    selector: null,
    to: null,
    value: null,
    gas: null,
    secret: false,
    ambiguous: false,
    candidates: [],
    args: null,
    summary: null,
    description: null,
    errors: [],
    warnings: [],
  };
}

function reviewSingleUnsigned(doc, kind, expectations, rec) {
  const isExt = kind === 'ext-unsigned-tx';
  const domain = isExt ? 'extension' : 'core';
  const txRec = blankTxReport(0);

  if (!isPlainObject(doc)) {
    rec.addError('INVALID_SHAPE', 'Transaction document must be a JSON object');
    return { kind, chainId: null, secret: false, meta: null, transactions: [] };
  }

  for (const key of Object.keys(doc)) {
    if (!UNSIGNED_TX_KEYS.includes(key)) {
      rec.addError('EXTRA_FIELD', `Unexpected field "${sanitizeLine(key, 40)}" in ${kind}`, 0, txRec);
    }
  }
  for (const key of UNSIGNED_TX_KEYS) {
    if (!Object.hasOwn(doc, key)) {
      rec.addError('MISSING_FIELD', `Missing required field "${key}" in ${kind}`, 0, txRec);
    }
  }

  // Action validation
  const action = typeof doc.action === 'string' ? doc.action : null;
  const actionValid = action !== null && (isExt ? EXT_ACTIONS.has(action) : CORE_ACTIONS.has(action));
  if (action === null) {
    rec.addError('INVALID_ACTION', 'Field "action" must be a string', 0, txRec);
  } else if (isExt && isRevealAction(action)) {
    rec.addError('FORBIDDEN_EXTENSION_REVEAL', 'Extension reveals are never exported as unsigned transactions', 0, txRec);
    txRec.secret = true;
  } else if (!actionValid) {
    rec.addError('UNKNOWN_ACTION', `Action "${sanitizeLine(action, 40)}" is not valid for ${kind}`, 0, txRec);
  } else {
    txRec.action = action;
    txRec.domain = domain;
  }

  // ChainId validation
  const parsedChain = parseChainString(doc.chainId);
  const chainIdStr = parsedChain !== null ? parsedChain.toString() : null;
  if (parsedChain === null) {
    rec.addError('INVALID_CHAIN_ID', 'Field "chainId" must be a positive decimal string fitting in 64 bits', 0, txRec);
  }

  // Address validation
  let toChecksum = null;
  if (typeof doc.to !== 'string') {
    rec.addError('INVALID_TO', 'Field "to" must be a 0x address string', 0, txRec);
  } else {
    const parsedTo = parseAddress(doc.to);
    if (!parsedTo.ok) {
      rec.addError('INVALID_TO', `Invalid "to" address: ${parsedTo.error}`, 0, txRec);
    } else if (parsedTo.address === ZERO_ADDRESS) {
      rec.addError('ZERO_ADDRESS', 'Field "to" must not be the zero address', 0, txRec);
    } else {
      toChecksum = parsedTo.checksum;
      txRec.to = toChecksum;
      if (parsedTo.unchecksummed) {
        rec.addWarning('UNCHECKSUMMED_TO', 'Target address "to" has no EIP-55 checksum: verify every character against your source.', 0, txRec);
      }
    }
  }

  // Value validation
  let valueValid = false;
  if (typeof doc.value !== 'string' || !DECIMAL_UINT_RE.test(doc.value) || BigInt(doc.value) > MAX_UINT256) {
    rec.addError('INVALID_VALUE', 'Field "value" must be a non-negative decimal wei string', 0, txRec);
  } else {
    valueValid = true;
    txRec.value = doc.value;
  }

  // Gas validation
  let gasValid = false;
  if (typeof doc.gas !== 'string' || !POSITIVE_DECIMAL_RE.test(doc.gas) || BigInt(doc.gas) > MAX_UINT256) {
    rec.addError('INVALID_GAS', 'Field "gas" must be a positive decimal integer string', 0, txRec);
  } else {
    gasValid = true;
    txRec.gas = doc.gas;
  }

  // Description & warnings shape validation
  if (typeof doc.description !== 'string') {
    rec.addError('INVALID_DESCRIPTION', 'Field "description" must be a string', 0, txRec);
  }
  if (!Array.isArray(doc.warnings) || !doc.warnings.every((w) => typeof w === 'string')) {
    rec.addError('INVALID_WARNINGS', 'Field "warnings" must be an array of strings', 0, txRec);
  } else if (isExt && doc.warnings.length === 0) {
    rec.addError('MISSING_WARNINGS', 'Extension unsigned transactions must include at least one warning', 0, txRec);
  }

  // Secret flag validation
  const expectedSecret = action === 'revealAndFalsify';
  const dataIsRevealSel = typeof doc.data === 'string' && isRevealSelector(doc.data);
  if (expectedSecret || dataIsRevealSel) txRec.secret = true;
  if (typeof doc.secret !== 'boolean') {
    rec.addError('INVALID_SECRET', 'Field "secret" must be a boolean', 0, txRec);
  } else if (expectedSecret && doc.secret !== true) {
    rec.addError('SECRET_FLAG_MISMATCH', 'revealAndFalsify must set secret: true (calldata contains proof and salt)', 0, txRec);
  } else if (!expectedSecret && doc.secret !== false) {
    rec.addError('SECRET_FLAG_MISMATCH', 'Non-reveal transaction must set secret: false', 0, txRec);
  }

  // Data hex & decode validation
  let decoded = null;
  let publicDecoded = null;
  if (typeof doc.data !== 'string' || !LOWER_CALLDATA_RE.test(doc.data) || doc.data.length < 10) {
    rec.addError('INVALID_DATA', 'Field "data" must be lowercase even-length 0x hex with at least a 4-byte selector', 0, txRec);
  } else {
    const decodeOpts = actionValid ? { action, domain } : { domain };
    publicDecoded = decodeCalldata(doc.data, decodeOpts);
    decoded = decodeCalldata(doc.data, { ...decodeOpts, includeSecrets: true, includeRaw: true });
    if (!decoded.ok || !publicDecoded.ok) {
      txRec.selector = decoded.selector;
      if (decoded.secret || dataIsRevealSel) txRec.secret = true;
      rec.addError(decoded.code || 'DECODE_ERROR', decoded.error || 'Calldata decoding failed', 0, txRec);
    } else {
      txRec.selector = publicDecoded.selector;
      txRec.signature = publicDecoded.signature;
      txRec.contract = publicDecoded.contract;
      txRec.secret = publicDecoded.secret;
      txRec.ambiguous = publicDecoded.ambiguous;
      txRec.candidates = publicDecoded.candidates;
      txRec.args = publicDecoded.args;
      txRec.summary = publicDecoded.summary;
      if (!decoded.lowercase) {
        rec.addError('NON_LOWERCASE_DATA', 'Field "data" must be lowercase hex', 0, txRec);
      }
    }
  }

  // Reconstruct via canonical exporter and compare every field
  if (actionValid && parsedChain !== null && toChecksum !== null && valueValid && gasValid && decoded && decoded.ok) {
    const rebuiltRes = isExt
      ? rebuildExtTx({ action, chainId: parsedChain, toChecksum, valueStr: doc.value, rawValues: decoded.rawValues })
      : rebuildCoreTx({
        action,
        chainId: parsedChain,
        toChecksum,
        valueStr: doc.value,
        gasStr: doc.gas,
        rawValues: decoded.rawValues,
        claimParamsOpt: expectations.claimParams,
        bounds: expectations.bounds,
      });

    if (!rebuiltRes.ok) {
      rec.addError('CANONICAL_BUILD_FAILED', rebuiltRes.error, 0, txRec);
    } else {
      const rebuilt = rebuiltRes.tx;
      txRec.description = rebuilt.description;

      if (doc.action !== rebuilt.action) {
        rec.addError('ACTION_MISMATCH', `Action mismatch: expected "${rebuilt.action}"`, 0, txRec);
      }
      if (toChecksum !== rebuilt.to) {
        rec.addError('TO_MISMATCH', `Target "to" (${toChecksum}) does not match canonical target (${rebuilt.to})`, 0, txRec);
      }
      if (doc.value !== rebuilt.value) {
        rec.addError('VALUE_MISMATCH', `Value mismatch: file has ${doc.value} wei, canonical exporter produces ${rebuilt.value} wei`, 0, txRec);
      }
      if (doc.data !== rebuilt.data) {
        rec.addError('DATA_MISMATCH', 'Calldata does not match canonical exporter output byte for byte', 0, txRec);
      }
      if (chainIdStr !== rebuilt.chainId) {
        rec.addError('CHAIN_ID_MISMATCH', `Chain id mismatch: file has ${chainIdStr}, canonical exporter produces ${rebuilt.chainId}`, 0, txRec);
      }
      if (doc.gas !== rebuilt.gas) {
        const hint = rebuiltRes.gasRangeHint ? ` (valid range for this proof: ${rebuiltRes.gasRangeHint})` : '';
        rec.addError('GAS_MISMATCH', `Gas limit mismatch: file has ${doc.gas}, canonical exporter produces ${rebuilt.gas}${hint}`, 0, txRec);
      }
      if (doc.secret !== rebuilt.secret) {
        rec.addError('SECRET_FLAG_MISMATCH', `Secret flag mismatch: file has ${String(doc.secret)}, canonical exporter requires ${String(rebuilt.secret)}`, 0, txRec);
      }
      if (typeof doc.description === 'string' && doc.description !== rebuilt.description) {
        rec.addError('DESCRIPTION_MISMATCH', 'Field "description" does not match the canonical description for the decoded transaction', 0, txRec);
      }
      for (const w of rebuilt.warnings) rec.addWarning('EXPORTER_WARNING', w, 0, txRec);
      for (const w of rebuiltRes.extraWarnings) rec.addWarning('REVIEW_WARNING', w, 0, txRec);
    }
  }

  // User-supplied expectations
  if (expectations.chainId !== null && parsedChain !== null && parsedChain !== expectations.chainId) {
    rec.addError('EXPECTED_CHAIN_MISMATCH', `Chain id ${parsedChain} does not match expected chain ${expectations.chainId}`, 0, txRec);
  }
  if (expectations.to !== null && toChecksum !== null && toChecksum !== expectations.to) {
    rec.addError('EXPECTED_TO_MISMATCH', `Target ${toChecksum} does not match expected target ${expectations.to}`, 0, txRec);
  }
  if (expectations.contract !== null && toChecksum !== null && decoded && decoded.ok) {
    const isApprove = action === 'approve' || action === 'hunt.approve' || action === 'co.approve';
    const actualContract = isApprove ? toChecksumAddress(decoded.rawValues[0]) : toChecksum;
    if (actualContract !== expectations.contract) {
      rec.addError('EXPECTED_CONTRACT_MISMATCH', `Contract ${actualContract} does not match expected contract ${expectations.contract}`, 0, txRec);
    }
  }
  if (expectations.action !== null && action !== null && action !== expectations.action) {
    rec.addError('EXPECTED_ACTION_MISMATCH', `Action "${sanitizeLine(action, 40)}" does not match expected action "${expectations.action}"`, 0, txRec);
  }

  txRec.ok = txRec.errors.length === 0;
  return {
    kind,
    chainId: chainIdStr,
    secret: txRec.secret,
    meta: null,
    transactions: [txRec],
  };
}

function reviewSafeBatch(doc, expectations, rec) {
  const metaOut = {
    version: null,
    createdAt: null,
    name: null,
    description: null,
    createdFromSafeAddress: null,
    checksum: null,
    checksumValid: false,
  };

  if (!isPlainObject(doc)) {
    rec.addError('INVALID_SHAPE', 'Safe batch document must be a JSON object');
    return { kind: 'safe-batch', chainId: null, secret: false, meta: metaOut, transactions: [] };
  }

  for (const key of Object.keys(doc)) {
    if (!SAFE_BATCH_KEYS.includes(key)) {
      rec.addError('EXTRA_FIELD', `Unexpected field "${sanitizeLine(key, 40)}" in safe-batch`);
    }
  }
  for (const key of SAFE_BATCH_KEYS) {
    if (!Object.hasOwn(doc, key)) {
      rec.addError('MISSING_FIELD', `Missing required field "${key}" in safe-batch`);
    }
  }

  if (doc.version !== '1.0') {
    rec.addError('INVALID_VERSION', 'Safe batch "version" must be "1.0"');
  } else {
    metaOut.version = '1.0';
  }

  const parsedChain = parseChainString(doc.chainId);
  const chainIdStr = parsedChain !== null ? parsedChain.toString() : null;
  if (parsedChain === null) {
    rec.addError('INVALID_CHAIN_ID', 'Safe batch "chainId" must be a positive decimal string fitting in 64 bits');
  } else if (expectations.chainId !== null && parsedChain !== expectations.chainId) {
    rec.addError('EXPECTED_CHAIN_MISMATCH', `Safe batch chain id ${parsedChain} does not match expected chain ${expectations.chainId}`);
  }

  if (typeof doc.createdAt !== 'number' || !Number.isSafeInteger(doc.createdAt) || doc.createdAt < 0) {
    rec.addError('INVALID_CREATED_AT', 'Safe batch "createdAt" must be a non-negative integer timestamp in milliseconds');
  } else {
    metaOut.createdAt = doc.createdAt;
  }

  // Validate meta and checksum
  if (!isPlainObject(doc.meta)) {
    rec.addError('INVALID_META', 'Safe batch "meta" must be an object');
  } else {
    for (const key of Object.keys(doc.meta)) {
      if (!SAFE_META_KEYS.includes(key)) {
        rec.addError('EXTRA_META_FIELD', `Unexpected field "${sanitizeLine(key, 40)}" in safe-batch meta`);
      }
    }
    if (typeof doc.meta.name !== 'string' || doc.meta.name.length > 81) {
      rec.addError('INVALID_META_NAME', 'Safe batch "meta.name" must be a string of at most 81 characters');
    } else {
      metaOut.name = sanitizeLine(doc.meta.name, 81);
    }
    if (typeof doc.meta.description !== 'string' || doc.meta.description.length > 1001) {
      rec.addError('INVALID_META_DESCRIPTION', 'Safe batch "meta.description" must be a string of at most 1001 characters');
    } else {
      metaOut.description = sanitizeLine(doc.meta.description, 1001);
    }
    if (Object.hasOwn(doc.meta, 'createdFromSafeAddress')) {
      const sa = parseAddress(typeof doc.meta.createdFromSafeAddress === 'string' ? doc.meta.createdFromSafeAddress : '');
      if (!sa.ok) {
        rec.addError('INVALID_SAFE_ADDRESS', `Invalid "meta.createdFromSafeAddress": ${sa.error}`);
      } else if (sa.address === ZERO_ADDRESS) {
        rec.addError('ZERO_SAFE_ADDRESS', 'Safe batch "meta.createdFromSafeAddress" must not be the zero address');
      } else {
        metaOut.createdFromSafeAddress = sa.checksum;
        if (sa.unchecksummed) {
          rec.addWarning('UNCHECKSUMMED_SAFE_ADDRESS', 'meta.createdFromSafeAddress has no EIP-55 checksum: verify every character.');
        }
      }
    }
    if (typeof doc.meta.checksum !== 'string' || !LOWER_HEX32_RE.test(doc.meta.checksum)) {
      rec.addError('INVALID_CHECKSUM', 'Safe batch "meta.checksum" must be a 32-byte lowercase 0x hex string');
    } else {
      metaOut.checksum = doc.meta.checksum;
      const computed = safeChecksum(doc);
      if (computed !== doc.meta.checksum) {
        rec.addError('CHECKSUM_MISMATCH', 'Safe batch "meta.checksum" does not match the batch contents (file was modified)');
      } else {
        metaOut.checksumValid = true;
      }
    }
  }

  // Validate transactions array
  if (!Array.isArray(doc.transactions) || doc.transactions.length < 1 || doc.transactions.length > MAX_BATCH_TXS) {
    rec.addError('INVALID_TRANSACTIONS', `Safe batch "transactions" must be an array of 1 to ${MAX_BATCH_TXS} entries`);
    return { kind: 'safe-batch', chainId: chainIdStr, secret: false, meta: metaOut, transactions: [] };
  }

  const txReports = [];
  let hasSecret = false;

  for (let i = 0; i < doc.transactions.length; i++) {
    const t = doc.transactions[i];
    const txRec = blankTxReport(i);
    txReports.push(txRec);

    if (!isPlainObject(t)) {
      rec.addError('INVALID_TX_SHAPE', `Transaction #${i + 1} must be an object`, i, txRec);
      continue;
    }

    for (const key of Object.keys(t)) {
      if (!SAFE_TX_KEYS.includes(key)) {
        rec.addError('EXTRA_TX_FIELD', `Transaction #${i + 1} has unexpected field "${sanitizeLine(key, 40)}"`, i, txRec);
      }
    }
    for (const key of SAFE_TX_KEYS) {
      if (!Object.hasOwn(t, key)) {
        rec.addError('MISSING_TX_FIELD', `Transaction #${i + 1} is missing required field "${key}"`, i, txRec);
      }
    }

    let toChecksum = null;
    if (typeof t.to !== 'string') {
      rec.addError('INVALID_TO', `Transaction #${i + 1} "to" must be a 0x address string`, i, txRec);
    } else {
      const parsedTo = parseAddress(t.to);
      if (!parsedTo.ok) {
        rec.addError('INVALID_TO', `Transaction #${i + 1} invalid "to" address: ${parsedTo.error}`, i, txRec);
      } else if (parsedTo.address === ZERO_ADDRESS) {
        rec.addError('ZERO_ADDRESS', `Transaction #${i + 1} "to" must not be the zero address`, i, txRec);
      } else {
        toChecksum = parsedTo.checksum;
        txRec.to = toChecksum;
        if (parsedTo.unchecksummed) {
          rec.addWarning('UNCHECKSUMMED_TO', `Transaction #${i + 1} target address has no EIP-55 checksum: verify every character.`, i, txRec);
        }
      }
    }

    let valueValid = false;
    if (typeof t.value !== 'string' || !DECIMAL_UINT_RE.test(t.value) || BigInt(t.value) > MAX_UINT256) {
      rec.addError('INVALID_VALUE', `Transaction #${i + 1} "value" must be a non-negative decimal wei string`, i, txRec);
    } else {
      valueValid = true;
      txRec.value = t.value;
    }

    if (typeof t.data !== 'string' || !LOWER_CALLDATA_RE.test(t.data) || t.data.length < 10) {
      rec.addError('INVALID_DATA', `Transaction #${i + 1} "data" must be lowercase even-length 0x hex with at least a 4-byte selector`, i, txRec);
      continue;
    }

    // Refuse forbidden Safe batch selectors immediately, even if calldata body is malformed
    const forbiddenBySelector = isSafeForbiddenSelector(t.data);
    const revealBySelector = isRevealSelector(t.data);
    if (revealBySelector) {
      hasSecret = true;
      txRec.secret = true;
    }

    const publicDecoded = decodeCalldata(t.data);
    const rawDecoded = decodeCalldata(t.data, { includeSecrets: true, includeRaw: true });

    if (forbiddenBySelector) {
      const desc = revealBySelector
        ? `Transaction #${i + 1} contains a revealAndFalsify call, which is forbidden in a Safe batch (proposing it exposes proof and salt before execution)`
        : `Transaction #${i + 1} contains a call forbidden in a Safe batch (hunt.commit / HuntCommitEscrow.commit cannot be safely batched in a Safe)`;
      rec.addError('FORBIDDEN_SAFE_TX', desc, i, txRec);
    }

    if (!publicDecoded.ok || !rawDecoded.ok) {
      txRec.selector = publicDecoded.selector;
      rec.addError(publicDecoded.code || 'DECODE_ERROR', `Transaction #${i + 1}: ${publicDecoded.error || 'Calldata decoding failed'}`, i, txRec);
      continue;
    }

    txRec.selector = publicDecoded.selector;
    txRec.signature = publicDecoded.signature;
    txRec.action = publicDecoded.action;
    txRec.domain = publicDecoded.domain;
    txRec.contract = publicDecoded.contract;
    txRec.secret = publicDecoded.secret;
    txRec.ambiguous = publicDecoded.ambiguous;
    txRec.candidates = publicDecoded.candidates;
    txRec.args = publicDecoded.args;
    txRec.summary = publicDecoded.summary;

    if (publicDecoded.secret) hasSecret = true;
    if (!publicDecoded.lowercase) {
      rec.addError('NON_LOWERCASE_DATA', `Transaction #${i + 1} "data" must be lowercase hex`, i, txRec);
    }

    if (publicDecoded.ambiguous) {
      rec.addInfo(
        'AMBIGUOUS_SELECTOR',
        `Transaction #${i + 1} selector ${publicDecoded.selector} matches multiple actions: ${publicDecoded.candidates.map((c) => c.action).join(', ')}`,
        i,
      );
    }

    if (valueValid && !publicDecoded.payable && BigInt(t.value) !== 0n) {
      rec.addError('NONZERO_VALUE', `Transaction #${i + 1} (${publicDecoded.signature}) is non-payable but carries ${t.value} wei`, i, txRec);
    }

    // Validate against canonical exporter(s) for non-forbidden exportable calls
    if (!forbiddenBySelector && parsedChain !== null && toChecksum !== null && valueValid) {
      const exportable = publicDecoded.candidates.filter((c) => c.exportable);
      if (exportable.length === 0) {
        rec.addError('NON_EXPORTABLE_CALL', `Transaction #${i + 1} (${publicDecoded.signature}) is not a user-exportable action`, i, txRec);
      } else {
        const matched = [];
        const failureReasons = [];
        for (const c of exportable) {
          const res = c.domain === 'core'
            ? rebuildCoreTx({
              action: c.action,
              chainId: parsedChain,
              toChecksum,
              valueStr: t.value,
              gasStr: null,
              rawValues: rawDecoded.rawValues,
              claimParamsOpt: expectations.claimParams,
              bounds: expectations.bounds,
            })
            : rebuildExtTx({
              action: c.action,
              chainId: parsedChain,
              toChecksum,
              valueStr: t.value,
              rawValues: rawDecoded.rawValues,
            });
          if (res.ok && res.tx.to === toChecksum && res.tx.value === t.value && res.tx.data === t.data) {
            matched.push({ candidate: c, rebuilt: res.tx });
          } else {
            failureReasons.push(res.ok ? 'canonical target, value, or data mismatch' : res.error);
          }
        }
        if (matched.length === 0) {
          const reason = exportable.length === 1
            ? failureReasons[0]
            : `failed canonical exporter checks for all candidate actions (${failureReasons[0]})`;
          rec.addError('CANONICAL_BUILD_FAILED', `Transaction #${i + 1}: ${reason}`, i, txRec);
        } else {
          if (matched.some((m) => m.candidate.action === 'commitChallenge')) {
            rec.addWarning(
              'SAFE_COMMIT_WARNING',
              `Transaction #${i + 1} calls commitChallenge from a Safe: only the Safe can reveal later, and a Safe reveal proposal exposes proof and salt to co-signers.`,
              i,
              txRec,
            );
          }
          if (matched.every((m) => m.candidate.domain === 'extension')) {
            rec.addWarning(
              'UNVERIFIED_EXTENSION',
              `Transaction #${i + 1} targets an extension contract (${toChecksum}) that offline review does not verify; run tools/verify-extension.mjs first.`,
              i,
              txRec,
            );
          }
        }
      }
    }

    // Expectations per batch transaction
    if (expectations.to !== null && toChecksum !== null && toChecksum !== expectations.to) {
      rec.addError('EXPECTED_TO_MISMATCH', `Transaction #${i + 1} target ${toChecksum} does not match expected target ${expectations.to}`, i, txRec);
    }
    if (expectations.contract !== null && toChecksum !== null) {
      const isApprove = publicDecoded.name === 'approve';
      const actualContract = isApprove ? toChecksumAddress(rawDecoded.rawValues[0]) : toChecksum;
      if (actualContract !== expectations.contract) {
        rec.addError('EXPECTED_CONTRACT_MISMATCH', `Transaction #${i + 1} contract ${actualContract} does not match expected contract ${expectations.contract}`, i, txRec);
      }
    }
    if (expectations.action !== null && !publicDecoded.candidates.some((c) => c.action === expectations.action)) {
      rec.addError('EXPECTED_ACTION_MISMATCH', `Transaction #${i + 1} (${publicDecoded.signature}) does not match expected action "${expectations.action}"`, i, txRec);
    }

    txRec.ok = txRec.errors.length === 0;
  }

  return {
    kind: 'safe-batch',
    chainId: chainIdStr,
    secret: hasSecret,
    meta: metaOut,
    transactions: txReports,
  };
}

/**
 * Review an unsigned Popper transaction (`unsigned-tx` or `ext-unsigned-tx`) or Safe Transaction Builder batch (`safe-batch`).
 * Accepts either a JSON string (parsed via parseStrictJson to reject duplicate keys and deep nesting) or a parsed object.
 * Never echoes raw proof or salt in any field of the returned object.
 * @param {string|object} input raw JSON text or parsed document
 * @param {{
 *   format?: 'unsigned-tx'|'ext-unsigned-tx'|'safe-batch',
 *   expectedChainId?: bigint|number|string|null,
 *   expectedTo?: string|null,
 *   expectedContract?: string|null,
 *   expectedAction?: string|null,
 *   claimParams?: string|Uint8Array|number|null,
 *   bounds?: object,
 * }} [opts]
 * @returns {{ok: boolean, kind: string, chainId: string|null, secret: boolean, meta: object|null, findings: object[], transactions: object[], warnings: string[], errors: string[]}}
 */
export function reviewTransaction(input, opts = {}) {
  const rec = makeRecorder();
  const options = opts && typeof opts === 'object' ? opts : {};

  // Validate expectations first (fail closed on bad caller expectations)
  const expChain = parseExpectedChain(options.expectedChainId);
  if (!expChain.ok) rec.addError('INVALID_OPTION', expChain.error);
  const expTo = parseExpectedAddr(options.expectedTo, 'expectedTo');
  if (!expTo.ok) rec.addError('INVALID_OPTION', expTo.error);
  const expContract = parseExpectedAddr(options.expectedContract, 'expectedContract');
  if (!expContract.ok) rec.addError('INVALID_OPTION', expContract.error);
  const expAction = parseExpectedAction(options.expectedAction);
  if (!expAction.ok) rec.addError('INVALID_OPTION', expAction.error);
  const claimParamsOpt = parseClaimParamsOption(options.claimParams);
  if (!claimParamsOpt.ok) rec.addError('INVALID_OPTION', claimParamsOpt.error);

  let doc;
  if (typeof input === 'string') {
    if (utf8ToBytes(input).length > MAX_REVIEW_BYTES) {
      rec.addError('TOO_LARGE', `Input exceeds maximum size of ${MAX_REVIEW_BYTES} bytes`);
      return { ok: false, kind: 'unknown', chainId: null, secret: false, meta: null, findings: rec.findings, transactions: [], warnings: rec.warnings, errors: rec.errors };
    }
    try {
      doc = parseStrictJson(input);
    } catch (e) {
      const code = e instanceof StrictJsonError ? `JSON_${e.code}` : 'JSON_SYNTAX';
      const message = e instanceof StrictJsonError ? e.message : 'not valid JSON';
      rec.addError(code, message);
      return { ok: false, kind: 'unknown', chainId: null, secret: false, meta: null, findings: rec.findings, transactions: [], warnings: rec.warnings, errors: rec.errors };
    }
  } else if (isPlainObject(input)) {
    doc = input;
  } else {
    rec.addError('INVALID_INPUT', 'Input must be a JSON string or a transaction object');
    return { ok: false, kind: 'unknown', chainId: null, secret: false, meta: null, findings: rec.findings, transactions: [], warnings: rec.warnings, errors: rec.errors };
  }

  const kind = detectKind(doc, options.format);
  if (kind === 'invalid-format') {
    rec.addError('INVALID_FORMAT', `format must be one of: ${REVIEW_FORMATS.join(', ')}`);
    return { ok: false, kind: 'unknown', chainId: null, secret: false, meta: null, findings: rec.findings, transactions: [], warnings: rec.warnings, errors: rec.errors };
  }
  if (kind === 'unknown') {
    rec.addError('UNKNOWN_FORMAT', 'Document does not match unsigned-tx, ext-unsigned-tx, or safe-batch format');
    return { ok: false, kind: 'unknown', chainId: null, secret: false, meta: null, findings: rec.findings, transactions: [], warnings: rec.warnings, errors: rec.errors };
  }

  const expectations = {
    chainId: expChain.ok ? expChain.value : null,
    to: expTo.ok ? expTo.value : null,
    contract: expContract.ok ? expContract.value : null,
    action: expAction.ok ? expAction.value : null,
    claimParams: claimParamsOpt.ok ? claimParamsOpt : { provided: false, hex: null },
    bounds: options.bounds,
  };

  const reviewed = kind === 'safe-batch'
    ? reviewSafeBatch(doc, expectations, rec)
    : reviewSingleUnsigned(doc, kind, expectations, rec);

  return {
    ok: rec.errors.length === 0,
    kind: reviewed.kind,
    chainId: reviewed.chainId,
    secret: reviewed.secret,
    meta: reviewed.meta,
    findings: rec.findings,
    transactions: reviewed.transactions,
    warnings: rec.warnings,
    errors: rec.errors,
  };
}
