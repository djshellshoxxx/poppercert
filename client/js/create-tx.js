// create-tx.js - the logic behind the #/create page: read what createBond depends on through the two-source reader, all at
// one pinned block, run preflight.js on it and, only when there is no blocker, build the UNSIGNED transactions (approve when
// the allowance is short, then createBond, plus one Safe batch for the pair). It reads only; nothing here signs or sends.
// A read that fails or cannot be cross-checked throws, so there is never any output built on a guess. An empty blocker list
// is not a promise that the transaction succeeds (the calls are not simulated here). readForDeposit is the deposit side
// alone, for the top-up preflight (topup-tx.js).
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
    const failed = new CreateError('read', `Could not read ${label}: ${describeFailure(e)}`, label);
    failed.cause = e;
    throw failed;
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

/*
 * The reads of the deposit side, shared by readForCreate and readForDeposit: key -> (q) => [label, what to ask one endpoint].
 * Each names what it stands for in topUp (src/PopperRegistry.sol:147-160), which createBond shares through _deposit.
 * balance and allowance are asked of the token in `q.token`.
 */
const DEPOSIT_READS = {
  // not a revert of topUp: a verifier whose code changed can no longer be falsified, and preflight.js warns about it
  verifierCode: (q) => ['the code at the verifier address', code(q.verifier)],
  // :525 _vaultAsset, checked against the pinned asset at :526 and against the vault at :527
  vaultAsset: (q) => ['the vault asset (vault.asset())', wordCall(q.vault, abiFn(VAULT_ABI, 'asset'), [])],
  // :535 vault.deposit(assets, address(this)): the registry is the receiver, so its cap is the one that counts
  maxDeposit: (q) => ['the vault deposit cap (maxDeposit)', call(q.vault, MAX_DEPOSIT, [q.registry])],
  // :530 asset.safeTransferFrom(msg.sender, address(this), assets) needs the balance and the allowance
  balance: (q) => ['the sender asset balance (balanceOf)', call(q.token, BALANCE_OF, [q.from])],
  allowance: (q) => ['the sender allowance (allowance)', call(q.token, ALLOWANCE, [q.from, q.registry])],
  // :535-540 the shares received must be above 0 and at least minShares (previewed here)
  previewShares: (q) => ['the vault preview (previewDeposit)', call(q.vault, PREVIEW_DEPOSIT, [q.assets])],
  // :542-546 the value of those shares (SafeCalls.staticWord) and the entry loss bound
  previewValue: (q) => ['the vault share value (convertToAssets)', wordCall(q.vault, CONVERT_TO_ASSETS, [q.shares])],
};

/**
 * The order and the conditions of the vault and token reads. `get(key, q)` makes one read and gives its value, 'revert', or
 * undefined when there is no usable answer. A read that hangs on another one is made only when that one gave what it needs.
 */
async function depositSide(q, get) {
  const asset = await get('vaultAsset', q);
  await get('maxDeposit', q);
  // An asset() that answered with a refusal or the zero address stops the registry first: nothing more to ask.
  if (asset === 'revert' || (asset !== undefined && BigInt(asset) === 0n)) return;
  if (asset !== undefined) {
    await get('balance', { ...q, token: asset });
    await get('allowance', { ...q, token: asset });
  }
  // Above MAX_AMOUNT preflight blocks anyway, and the vault may overflow on it: that must not hide the real reason.
  if (q.assets <= MAX_AMOUNT) {
    const shares = await get('previewShares', q);
    if (typeof shares === 'bigint') await get('previewValue', { ...q, shares });
  }
}

/**
 * The reads preflightCreate needs, plus the registry constants. The first failed read throws.
 * @param {object} reader connected Sources
 * @param {{registry: string, from: string, vault: string, verifier: string, claimParams: string, assets: bigint}} q
 *   lower or checksum case addresses that were already validated
 * @returns {Promise<{reads: object, constants: object}>}
 */
export async function readForCreate(reader, { registry, from, vault, verifier, claimParams, assets }) {
  pinnedTag(reader);
  const q = { registry, from, vault, verifier, assets };
  const constants = {};
  for (const [key, name] of CONSTANTS) constants[key] = await read(reader, `the registry ${name}`, call(registry, abiFn(REGISTRY_ABI, name), []));

  const reads = { vaultCode: await read(reader, 'the code at the vault address', code(vault)) };
  const get = async (key, args, allowRevert = key === 'vaultAsset' || key === 'maxDeposit') => {
    // A revert of asset() is a blocker and one of maxDeposit only "not checked" (preflight says so).
    reads[key] = await read(reader, ...DEPOSIT_READS[key](args), allowRevert);
    return reads[key];
  };
  await get('verifierCode', q);
  // Calling an address with no code says nothing: preflight blocks on the empty code itself.
  if (reads.vaultCode !== '0x') await depositSide(q, get);
  if (reads.verifierCode !== '0x' && !isDelegationDesignator(reads.verifierCode)) {
    // A verifier without validateClaim is allowed by the registry, so a revert is "not checked" (preflight says so).
    reads.claimValid = await read(reader, 'validateClaim on the verifier', call(verifier, abiFn(VERIFIER_ABI, 'validateClaim'), [claimParams]), true);
  }
  return { reads, constants };
}

/**
 * Only what a top-up depends on, at the pinned block, through every endpoint in use, with readForCreate's cross-check. Each
 * read is judged on its own: one that fails does not throw away the others. The registry constants, the vault code and
 * validateClaim are not asked (topUp uses none of them; an address with no code gives no asset() answer). The state and the
 * yield skim (:153, :156) are in the bond view the page already has.
 * @param {object} reader connected Sources
 * @param {{registry: string, from: string, vault: string, verifier: string, assets: bigint}} q validated addresses
 * @returns {Promise<{reads: object, outcomes: Object<string, {status: 'answered'|'reverted'|'failed'|'undecodable',
 *   problem?: string}>}>} `outcomes` has one entry per read that was made (a read that hangs on an unanswered
 *   one is not made). `reads` has the value of an answered one and 'revert' where preflight.js takes a refusal as an answer;
 *   anything else is absent, which preflight calls "not checked".
 * @throws {SourceDisagreement} the endpoints differ on one of these reads (its message names the read; the session is red)
 * @throws {CreateError} an endpoint does not serve block-pinned reads
 */
export async function readForDeposit(reader, { registry, from, vault, verifier, assets }) {
  pinnedTag(reader);
  const q = { registry, from, vault, verifier, assets };
  const reads = {};
  const outcomes = {};
  const get = async (key, args) => {
    const [label, ask] = DEPOSIT_READS[key](args);
    try {
      reads[key] = await read(reader, label, ask);
      outcomes[key] = { status: 'answered' };
    } catch (e) {
      if (!(e instanceof CreateError)) throw e;
      const cause = e.cause;
      const status = cause instanceof AbiError ? 'undecodable' : cause instanceof RpcError && cause.kind === 'revert' ? 'reverted' : 'failed';
      outcomes[key] = { status, problem: e.message };
      // 'revert' is what preflight.js reads as "the chain answered with a refusal". asset() and maxDeposit() that do not
      // decode are that refusal too, as for createBond.
      const refusalIsAnswer = key === 'vaultAsset' || key === 'maxDeposit';
      if (status !== 'failed' && (refusalIsAnswer || (status === 'reverted' && (key === 'previewShares' || key === 'previewValue')))) reads[key] = 'revert';
    }
    return reads[key];
  };
  await depositSide(q, get);
  await get('verifierCode', q);
  return { reads, outcomes };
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
