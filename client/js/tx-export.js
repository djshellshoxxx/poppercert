// tx-export.js - pure: turns one validated registry action into a wallet-neutral UNSIGNED transaction
// {chainId, to, value, data, gas, description} and into a Safe Transaction Builder batch file. Nothing here signs, sends
// or reads the network: the output is data for a person to review and sign elsewhere. Validation reuses claimant.js
// (createBond) and the gas limits of claimant.js / actions.js. registry-abi.js carries only the read functions the client
// calls, so the state-changing signatures live here (checked against the compiled artifact in tx-export.test.js).
// Licence: MIT.

import { encodeCall } from './abi.js';
import { parseAddress, ZERO_ADDRESS } from './address.js';
import { isHex, isHexN, hexToBytes, bytesToHex, utf8ToBytes } from './bytes.js';
import { keccak256 } from './keccak.js';
import { parseBondId, sanitizeLine } from './format.js';
import { validateCreateBondInput, GAS_CREATE_OR_VAULT, GAS_UNBOND, GAS_WITHDRAW_SHARES, GAS_WITHDRAW_ETH, GAS_REVEAL, SECONDS_PER_DAY } from './claimant.js';
import { GAS_RESOLVE_COMMIT, MAX_AMOUNT } from './actions.js';

/** Suggested limit for an ERC-20 approve (no protocol floor applies). */
export const GAS_APPROVE = 100_000;
/** commitChallenge makes no vault call; reuse the small limit. */
export const GAS_COMMIT = GAS_UNBOND;
const MAX_UNBONDING_SECONDS = 365n * SECONDS_PER_DAY;
const MAX_UINT256 = (1n << 256n) - 1n;
const MAX_UINT96 = (1n << 96n) - 1n;
export const MAX_PROOF_BYTES = 64 * 1024;
export const MAX_BATCH_TXS = 16;

const p = (type, name, components) => (components ? { type, name, components } : { type, name });
const fn = (name, inputs, stateMutability = 'nonpayable') => Object.freeze({ type: 'function', name, inputs, outputs: [], stateMutability });
const id = p('uint256', 'bondId');
// The fifth createBond member is named metadataRef here: names do not enter the selector.
const CREATE_PARAMS = p('tuple', 'params', [
  p('address', 'vault'), p('address', 'verifier'), p('bytes', 'claimParams'), p('bytes32', 'specHash'), p('string', 'metadataRef'),
  p('uint40', 'unbondingPeriod'), p('uint16', 'trancheBps'), p('uint96', 'commitDepositWei'), p('uint256', 'assets'), p('uint256', 'minShares'),
]);

/** Every state-changing call the client can describe: ABI item and suggested gas limit. `approve` targets the token. */
export const WRITE_ABI = Object.freeze({
  createBond: fn('createBond', [CREATE_PARAMS]),
  approve: fn('approve', [p('address', 'spender'), p('uint256', 'amount')]),
  topUp: fn('topUp', [id, p('uint256', 'assets'), p('uint256', 'minShares')]),
  harvestYield: fn('harvestYield', [id]),
  skimYield: fn('skimYield', [id]),
  initiateUnbond: fn('initiateUnbond', [id]),
  settle: fn('settle', [id]),
  withdrawShares: fn('withdrawShares', [p('address', 'vault'), p('address', 'to'), p('uint256', 'amount')]),
  withdrawEth: fn('withdrawEth', [p('address', 'to'), p('uint256', 'amount')]),
  sweepFees: fn('sweepFees', [p('address', 'vault')]),
  commitChallenge: fn('commitChallenge', [id, p('bytes32', 'commitHash')], 'payable'),
  resolveCommit: fn('resolveCommit', [id, p('address', 'hunter'), p('bytes32', 'commitHash')]),
  revealAndFalsify: fn('revealAndFalsify', [id, p('bytes', 'proof'), p('bytes32', 'salt')]),
});

export const ACTION_GAS = Object.freeze({
  createBond: GAS_CREATE_OR_VAULT,
  approve: GAS_APPROVE,
  topUp: GAS_CREATE_OR_VAULT,
  harvestYield: GAS_CREATE_OR_VAULT,
  skimYield: GAS_CREATE_OR_VAULT,
  initiateUnbond: GAS_UNBOND,
  settle: GAS_CREATE_OR_VAULT,
  withdrawShares: GAS_WITHDRAW_SHARES,
  withdrawEth: GAS_WITHDRAW_ETH,
  sweepFees: GAS_WITHDRAW_SHARES,
  commitChallenge: GAS_COMMIT,
  resolveCommit: GAS_RESOLVE_COMMIT,
  revealAndFalsify: GAS_REVEAL,
});

export const REVEAL_WARNING = 'SECRET: this data contains your proof and salt. Anyone who sees it before it is mined can copy them. Send it only through a private relay or private mempool where one is available, never paste it into a chat, a ticket or a shared service, and sign it with the same account that committed.';

/** Thrown for any invalid input. */
export class TxError extends Error {
  constructor(message) {
    super(message);
    this.name = 'TxError';
  }
}

function address(raw, label, warnings) {
  const a = parseAddress(typeof raw === 'string' ? raw : '');
  if (!a.ok) throw new TxError(`${label}: ${a.error}`);
  if (a.address === ZERO_ADDRESS) throw new TxError(`${label} must not be the zero address`);
  if (a.unchecksummed) warnings.push(`${label} has no EIP-55 checksum: compare every character with your source.`);
  return a.checksum;
}

function uint(raw, label, { max = MAX_UINT256, positive = false } = {}) {
  const s = typeof raw === 'bigint' ? raw.toString() : typeof raw === 'string' ? raw.trim() : '';
  if (!/^(?:0|[1-9][0-9]{0,77})$/.test(s)) throw new TxError(`${label} must be a non-negative decimal integer`);
  const v = BigInt(s);
  if (positive && v === 0n) throw new TxError(`${label} must be greater than 0`);
  if (v > max) throw new TxError(`${label} is too large`);
  return v;
}

function bondId(raw) {
  const v = parseBondId(typeof raw === 'bigint' ? raw.toString() : raw);
  if (v === null) throw new TxError('Bond id must be a positive integer');
  return v;
}

function hex32(raw, label) {
  if (!isHexN(raw, 32)) throw new TxError(`${label} must be 32 bytes of hex (0x + 64 characters)`);
  return raw.toLowerCase();
}

/**
 * Gas limit for a reveal. GAS_REVEAL covers a proof up to 1 KiB. A larger one adds its calldata, the copying, hashing and
 * memory the registry spends on it, and must also reach the EIP-7623 calldata floor (10 gas per token, non-zero = 4).
 */
export function revealGas(proof, data) {
  const words = Math.ceil((proof.length - 2) / 64);
  if (words <= 32) return GAS_REVEAL;
  let zero = 0;
  let nonZero = 0;
  for (let i = 2; i < data.length; i += 2) {
    if (data[i] === '0' && data[i + 1] === '0') zero++;
    else nonZero++;
  }
  const spent = GAS_REVEAL + 16 * nonZero + 4 * zero + 24 * words + Math.ceil((words * words) / 64);
  const floor = 21_000 + 10 * (zero + 4 * nonZero);
  return Math.ceil(Math.max(spent, floor) / 1000) * 1000;
}

function proofHex(raw) {
  const h = raw instanceof Uint8Array ? bytesToHex(raw) : raw;
  if (typeof h !== 'string' || h.length > 2 + 2 * MAX_PROOF_BYTES || !isHex(h)) throw new TxError(`Proof must be even-length 0x hex of at most ${MAX_PROOF_BYTES} bytes`);
  return h.toLowerCase();
}

/** Per action: (params, ctx) -> {to, args, value, description}. `ctx` = {registry, warnings}. */
const BUILDERS = {
  createBond(q, { registry, warnings }) {
    const v = validateCreateBondInput(q.input || {}, q.bounds || {});
    if (!v.ok) throw new TxError(v.error);
    const c = v.value;
    if (c.unbondingPeriod > MAX_UNBONDING_SECONDS) throw new TxError('Unbonding period must be at most 365 days (MAX_UNBONDING)');
    if (c.assets > MAX_AMOUNT) throw new TxError('Collateral assets exceed MAX_AMOUNT (uint128 max)');
    if (c.commitDepositWei > MAX_UINT96) throw new TxError('Commit deposit exceeds uint96 max');
    warnings.push(...v.warnings, 'The collateral must be approved first (approve on the vault asset). Vault, verifier, claim parameters, unbonding period, tranche and deposit are immutable for the bond.');
    const params = [c.vault, c.verifier, c.claimParams, c.specHash, c.metadataRef, c.unbondingPeriod, c.trancheBps, c.commitDepositWei, c.assets, c.minSharesOut];
    return { to: registry, args: [params], description: `createBond: stake ${c.assets} raw asset units in vault ${c.vault} behind verifier ${c.verifier}` };
  },
  approve(q, { registry, warnings }) {
    const token = address(q.token, 'Token', warnings);
    const amount = uint(q.amount, 'Amount');
    warnings.push('Check that the token is the asset of the vault you mean to use (vault.asset()).');
    return { to: token, args: [registry, amount], description: `approve: let the registry ${registry} take up to ${amount} raw units of token ${token}` };
  },
  topUp(q) {
    const b = bondId(q.bondId);
    const assets = uint(q.assets, 'Assets', { max: MAX_AMOUNT, positive: true });
    return { args: [b, assets, uint(q.minSharesOut ?? '0', 'minSharesOut')], description: `topUp: add ${assets} raw asset units to bond #${b} (needs a prior approve)` };
  },
  harvestYield: (q) => simple('harvestYield', q, 'move recognised yield to the claimant share credit; claimant only'),
  skimYield: (q) => simple('skimYield', q, 'charge the protocol yield fee; anyone may call'),
  initiateUnbond: (q) => simple('initiateUnbond', q, 'IRREVERSIBLE; claimant only; the bond stays slashable until it is settled'),
  settle: (q) => simple('settle', q, 'close an unbonded bond and credit the claimant; anyone may call'),
  withdrawShares(q, { warnings }) {
    const vault = address(q.vault, 'Vault', warnings);
    const to = address(q.to, 'Recipient', warnings);
    const amount = uint(q.amount, 'Amount', { positive: true });
    warnings.push('The signer must be the account that holds the share credit.');
    return { args: [vault, to, amount], description: `withdrawShares: send ${amount} credited shares of vault ${vault} to ${to}` };
  },
  withdrawEth(q, { warnings }) {
    const to = address(q.to, 'Recipient', warnings);
    const amount = uint(q.amount, 'Amount', { positive: true });
    warnings.push('The signer must be the account that holds the ETH credit.');
    return { args: [to, amount], description: `withdrawEth: send ${amount} wei of credit to ${to}` };
  },
  sweepFees(q, { warnings }) {
    const vault = address(q.vault, 'Vault', warnings);
    return { args: [vault], description: `sweepFees: push the fee shares of vault ${vault} to the fee sink; anyone may call` };
  },
  commitChallenge(q, { warnings }) {
    const b = bondId(q.bondId);
    const hash = hex32(q.commitHash, 'Commit hash');
    const value = uint(q.depositWei, 'Commit deposit (wei)', { max: MAX_UINT96, positive: true });
    warnings.push('The commit hash is bound to the signing address (for a Safe: the Safe). The deposit must equal the bond commitDepositWei exactly. A successful commit is not a falsification.');
    return { args: [b, hash], value, description: `commitChallenge: post a blinded commitment on bond #${b} with a deposit of ${value} wei` };
  },
  resolveCommit(q, { warnings }) {
    const b = bondId(q.bondId);
    const hunter = address(q.hunter, 'Hunter', warnings);
    return { args: [b, hunter, hex32(q.commitHash, 'Commit hash')], description: `resolveCommit: refund or forfeit the unrevealed commit of ${hunter} on bond #${b}` };
  },
  revealAndFalsify(q, { warnings }) {
    const b = bondId(q.bondId);
    const proof = proofHex(q.proof);
    const salt = hex32(q.salt, 'Salt');
    warnings.push(REVEAL_WARNING);
    if (proof.length > 2 + 2 * 1024) warnings.push('Large proof: the suggested gas limit is raised to cover it. Set that limit yourself; do not use an automatic wallet estimate, which can fall short and leave the proof public with nothing falsified.');
    return { args: [b, proof, salt], gas: (data) => revealGas(proof, data), description: `revealAndFalsify: reveal the proof against bond #${b} (contains secrets until mined)` };
  },
};

function simple(name, q, what) {
  const b = bondId(q.bondId);
  return { args: [b], description: `${name}: bond #${b} (${what})` };
}

/**
 * Build one unsigned transaction.
 * @param {{action: string, chainId: bigint|string, registry: string, params?: object}} req
 * @returns {{chainId: string, to: string, value: string, data: string, gas: string, description: string, action: string, secret: boolean, warnings: string[]}}
 *          chainId, value (wei) and gas are decimal strings.
 */
export function buildUnsignedTx({ action, chainId, registry, params = {} }) {
  if (!Object.hasOwn(BUILDERS, action)) throw new TxError('Unknown action: ' + sanitizeLine(String(action), 40));
  const chain = uint(typeof chainId === 'number' ? String(chainId) : chainId, 'Chain id', { max: (1n << 64n) - 1n, positive: true });
  const warnings = [];
  const reg = address(registry, 'Registry', warnings);
  const built = BUILDERS[action](params, { registry: reg, warnings });
  const data = encodeCall(WRITE_ABI[action], built.args);
  return {
    chainId: chain.toString(),
    to: built.to || reg,
    value: (built.value ?? 0n).toString(),
    data,
    gas: String(built.gas ? built.gas(data) : ACTION_GAS[action]),
    description: built.description,
    action,
    secret: action === 'revealAndFalsify',
    warnings,
  };
}

/** Unsigned transaction for one entry of actions.js (analyzeBond / dueActions / accountActions). */
export function txFromDueAction(a, { registry, chainId }) {
  const [x, y, z] = a.args;
  const params = {
    resolveCommit: { bondId: x, hunter: y, commitHash: z },
    sweepFees: { vault: x },
    withdrawShares: { vault: x, to: y, amount: z },
    withdrawEth: { to: x, amount: y },
  }[a.action] || { bondId: x };
  return buildUnsignedTx({ action: a.action, registry, chainId, params });
}

/* ------------------------------------------------------------------ Safe Transaction Builder */

// Format and checksum follow safe-global/safe-react-apps apps/tx-builder (typings/models.ts, lib/checksum.ts, version "1.0").
function serialize(v) {
  if (Array.isArray(v)) return `[${v.map(serialize).join(',')}]`;
  if (typeof v === 'object' && v !== null) {
    const keys = Object.keys(v).sort();
    return `{${JSON.stringify(keys)}${keys.map((k) => serialize(v[k]) + ',').join('')}}`;
  }
  return JSON.stringify(v);
}

/** The checksum the Transaction Builder verifies when loading a file: without a match it warns "file was modified". */
export function safeChecksum(batch) {
  const { checksum: _ignored, ...meta } = batch.meta;
  return bytesToHex(keccak256(utf8ToBytes(serialize({ ...batch, meta: { ...meta, name: null } }))));
}

/**
 * A Transaction Builder batch file. Refuses secret transactions: proposing a Safe transaction shares its calldata with the
 * co-signers and Safe's transaction service before it executes, which would publish the proof and salt early.
 * The format has no gas field: the signer's wallet chooses the execution gas.
 * @param {object[]} txs results of buildUnsignedTx on one chain
 */
export function buildSafeBatch(txs, { name = 'Popper transactions', createdAt = Date.now(), safeAddress = null } = {}) {
  if (!Array.isArray(txs) || txs.length === 0 || txs.length > MAX_BATCH_TXS) throw new TxError(`A batch needs 1 to ${MAX_BATCH_TXS} transactions`);
  if (txs.some((t) => t.secret || t.action === 'revealAndFalsify')) {
    throw new TxError('revealAndFalsify is not exported as a Safe batch: a Safe proposal shares the calldata (proof and salt) before execution');
  }
  if (txs.some((t) => t.chainId !== txs[0].chainId)) throw new TxError('All transactions of a batch must be on the same chain');
  if (!Number.isSafeInteger(createdAt) || createdAt < 0) throw new TxError('createdAt must be a time in milliseconds');
  const meta = {
    name: sanitizeLine(name, 80),
    description: sanitizeLine(txs.map((t) => `${t.description} [suggested gas ${t.gas}]`).join('; '), 1000),
  };
  if (safeAddress !== null) meta.createdFromSafeAddress = address(safeAddress, 'Safe address', []);
  const batch = { version: '1.0', chainId: txs[0].chainId, createdAt, meta, transactions: txs.map((t) => ({ to: t.to, value: t.value, data: t.data })) };
  meta.checksum = safeChecksum(batch);
  return batch;
}
