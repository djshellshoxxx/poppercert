// create-tx.js - the logic behind the #/create page: read what createBond depends on through the two-source reader, all at
// one pinned block, run preflight.js on it and, only when there is no blocker, build the UNSIGNED transactions (approve when
// the allowance is short, then createBond, plus one Safe batch for the pair). It reads only; nothing here signs or sends.
// A read that fails or cannot be cross-checked throws, so there is never any output built on a guess. An empty blocker list
// is not a promise that the transaction succeeds (the calls are not simulated here).
// In no audit wave: needs an owner decision before real use. Licence: MIT.

import { encodeCall, decodeOutputs, AbiError } from './abi.js';
import { parseAddress, toChecksumAddress } from './address.js';
import { isHex } from './bytes.js';
import { validateCreateBondInput } from './claimant.js';
import { bondConditions } from './conditions.js';
import { preflightCreate, isDelegationDesignator, MAX_AMOUNT } from './preflight.js';
import { REGISTRY_ABI, VAULT_ABI, VERIFIER_ABI } from './registry-abi.js';
import { describeFailure } from './registry.js';
import { RpcError } from './rpc.js';
import { SourceDisagreement } from './sources.js';
import { classifyVault, EMPTY_TIERS } from './tiers.js';
import { buildUnsignedTx, buildSafeBatch } from './tx-export.js';
import { STATE } from './metrics.js';

/** `kind` is 'input' (nothing was read) or 'read' (`read` names the read that failed). The message is safe to show. */
export class CreateError extends Error {
  constructor(kind, message, read = null) {
    super(message);
    this.name = 'CreateError';
    this.kind = kind;
    this.read = read;
  }
}

const view = (name, inputs, type) => ({
  type: 'function',
  name,
  inputs: inputs.map((t, i) => ({ name: 'a' + i, type: t })),
  outputs: [{ name: '', type }],
  stateMutability: 'view',
});
const BALANCE_OF = view('balanceOf', ['address'], 'uint256');
const ALLOWANCE = view('allowance', ['address', 'address'], 'uint256');
const PREVIEW_DEPOSIT = view('previewDeposit', ['uint256'], 'uint256');
const CONVERT_TO_ASSETS = view('convertToAssets', ['uint256'], 'uint256');
const MAX_DEPOSIT = view('maxDeposit', ['address'], 'uint256');
const abiFn = (abi, name) => abi.find((f) => f.type === 'function' && f.name === name);
const CONSTANTS = [
  ['minCommitDeposit', 'MIN_COMMIT_DEPOSIT'],
  ['maxCommitDeposit', 'MAX_COMMIT_DEPOSIT'],
  ['maxTrancheBps', 'MAX_TRANCHE_BPS'],
  ['yieldFeeBps', 'YIELD_FEE_BPS'],
  ['slashFeeBps', 'SLASH_FEE_BPS'],
];

/**
 * One cross-checked read. Returns the value, or 'revert' when `allowRevert` and every endpoint gave the same kind of
 * deterministic refusal (a revert or an undecodable answer). Everything else throws.
 */
async function read(reader, label, ask, allowRevert = false) {
  try {
    return await reader._agreeCall(ask, 'CREATE_DISAGREE', `The two RPC endpoints disagree on ${label}.`);
  } catch (e) {
    if (e instanceof SourceDisagreement || e?.name === 'SourceDisagreement') throw e;
    const answered = (e instanceof RpcError && e.kind === 'revert') || e instanceof AbiError;
    if (answered && allowRevert) return 'revert';
    throw new CreateError('read', `Could not read ${label}: ${describeFailure(e)}`, label);
  }
}

const call = (to, fn, args) => async (r) => {
  const [value] = decodeOutputs(fn, await r.rpc.ethCall(to, encodeCall(fn, args), r.tag));
  return value;
};
/** For the two vault views the registry reads with SafeCalls.staticWord: any length but 32 bytes is VaultCallFailed there. */
const wordCall = (to, fn, args) => async (r) => {
  const data = await r.rpc.ethCall(to, encodeCall(fn, args), r.tag);
  if (data.length !== 2 + 64) throw new AbiError('SIZE', 'the answer is not exactly one word');
  return decodeOutputs(fn, data)[0];
};
const code = (address) => async (r) => {
  const hex = await r.rpc.getCode(address, r.tag);
  if (!isHex(hex)) throw new RpcError('shape', 'code is not hex');
  return hex.toLowerCase();
};

/** Every active endpoint must be pinned to the same block, or "at one block" would not be true. */
function pinnedTag(reader) {
  const tags = (reader.active || []).map((r) => r.tag);
  if (tags.length === 0 || tags.some((t) => t === 'latest' || t !== tags[0])) {
    throw new CreateError('read', 'Could not read at one pinned block: an endpoint does not serve block-pinned reads.', 'the pinned block');
  }
  return tags[0];
}

/**
 * The reads preflightCreate needs, plus the registry constants.
 * @param {object} reader connected Sources
 * @param {{registry: string, from: string, vault: string, verifier: string, claimParams: string, assets: bigint}} q
 *   lower or checksum case addresses that were already validated
 * @returns {Promise<{reads: object, constants: object}>}
 */
export async function readForCreate(reader, { registry, from, vault, verifier, claimParams, assets }) {
  pinnedTag(reader);
  const constants = {};
  for (const [key, name] of CONSTANTS) constants[key] = await read(reader, `the registry ${name}`, call(registry, abiFn(REGISTRY_ABI, name), []));

  const reads = {
    vaultCode: await read(reader, 'the code at the vault address', code(vault)),
    verifierCode: await read(reader, 'the code at the verifier address', code(verifier)),
  };
  // Calling an address with no code says nothing: preflight blocks on the empty code itself.
  if (reads.vaultCode !== '0x') {
    reads.vaultAsset = await read(reader, 'the vault asset (vault.asset())', wordCall(vault, abiFn(VAULT_ABI, 'asset'), []), true);
    // The registry is the receiver of the deposit (src/PopperRegistry.sol:535). A revert is "not checked", not a failure.
    reads.maxDeposit = await read(reader, 'the vault deposit cap (maxDeposit)', call(vault, MAX_DEPOSIT, [registry]), true);
    if (reads.vaultAsset !== 'revert' && BigInt(reads.vaultAsset) !== 0n) {
      const token = reads.vaultAsset;
      reads.balance = await read(reader, 'the sender asset balance (balanceOf)', call(token, BALANCE_OF, [from]));
      reads.allowance = await read(reader, 'the sender allowance (allowance)', call(token, ALLOWANCE, [from, registry]));
      // Above MAX_AMOUNT preflight blocks anyway, and the vault may overflow on it: that must not hide the real reason.
      if (assets <= MAX_AMOUNT) {
        reads.previewShares = await read(reader, 'the vault preview (previewDeposit)', call(vault, PREVIEW_DEPOSIT, [assets]));
        reads.previewValue = await read(reader, 'the vault share value (convertToAssets)', wordCall(vault, CONVERT_TO_ASSETS, [reads.previewShares]));
      }
    }
  }
  if (reads.verifierCode !== '0x' && !isDelegationDesignator(reads.verifierCode)) {
    // A verifier without validateClaim is allowed by the registry, so a revert is "not checked" (preflight says so).
    reads.claimValid = await read(reader, 'validateClaim on the verifier', call(verifier, abiFn(VERIFIER_ABI, 'validateClaim'), [claimParams]), true);
  }
  return { reads, constants };
}

/**
 * Preflight and, if nothing blocks, the unsigned transactions.
 * @param {{reader: object, info: {chainId: bigint, block: {number: bigint, timestamp: bigint}}, registry: string,
 *   tiers?: object, from: string, input: object, createdAt?: number}} req
 *   input: the createBond fields as claimant.js validateCreateBondInput takes them, plus an optional `kind`.
 * @returns {Promise<{blockers: object[], warnings: object[], suggestedMinShares: bigint|null, facts: object,
 *   txs: object[], batch: object|null, conditions: object[], from: string, block: object, endpoints: number}>}
 *   `txs` is empty and `batch` null whenever there is a blocker.
 */
export async function prepareCreate({ reader, info, registry, tiers = EMPTY_TIERS, from, input, createdAt }) {
  const sender = parseAddress(typeof from === 'string' ? from.trim() : '');
  if (!sender.ok || BigInt(sender.address) === 0n) throw new CreateError('input', 'Sender address: ' + (sender.ok ? 'must not be the zero address' : sender.error));
  const reg = parseAddress(registry);
  if (!reg.ok) throw new CreateError('input', 'Registry address: ' + reg.error);
  const valid = validateCreateBondInput(input, {});
  if (!valid.ok) throw new CreateError('input', valid.error);
  const v = valid.value;

  const { reads, constants } = await readForCreate(reader, {
    registry: reg.address, from: sender.address, vault: v.vault.toLowerCase(), verifier: v.verifier.toLowerCase(), claimParams: v.claimParams, assets: v.assets,
  });
  const result = preflightCreate({ input, reads, constants, tiers });
  const warnings = [...result.warnings, ...valid.warnings.map((message) => ({ code: 'AddressChecksum', message }))];
  if (sender.unchecksummed) warnings.push({ code: 'AddressChecksum', message: 'Sender address has no EIP-55 checksum: verify every character.' });
  if (!classifyVault(tiers, info.chainId, v.vault).known) {
    warnings.push({ code: 'UnvettedVault', message: 'this vault is not on the client list of known vaults' });
  }

  const txs = [];
  let batch = null;
  if (result.blockers.length === 0) {
    const chain = { chainId: info.chainId, registry: toChecksumAddress(reg.address) };
    if (result.facts.needsApprove) {
      txs.push(buildUnsignedTx({ action: 'approve', ...chain, params: { token: toChecksumAddress(result.facts.asset), amount: v.assets } }));
    }
    txs.push(buildUnsignedTx({ action: 'createBond', ...chain, params: { input, bounds: constants } }));
    if (txs.length > 1) batch = buildSafeBatch(txs, { name: 'Popper create bond', safeAddress: sender.checksum, createdAt });
  }

  const bond = { state: STATE.ACTIVE, unbondingPeriod: v.unbondingPeriod, trancheBps: v.trancheBps, holdUntil: 0n, unbondReadyAt: 0n };
  return {
    blockers: result.blockers,
    warnings,
    suggestedMinShares: result.suggestedMinShares,
    facts: result.facts,
    txs,
    batch,
    conditions: bondConditions({ bond, info: constants, kind: result.facts.verifierKind ?? null, claim: result.facts.claim ?? null, now: info.block.timestamp }),
    from: sender.checksum,
    block: info.block,
    endpoints: reader.active.length,
  };
}
