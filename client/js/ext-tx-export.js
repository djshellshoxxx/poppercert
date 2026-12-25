// ext-tx-export.js - pure: turns one validated call to an extension contract (HuntPool, HuntCommitEscrow, CoUnderwritingPool)
// into a wallet-neutral UNSIGNED transaction of exactly the shape buildUnsignedTx (tx-export.js) returns, so buildSafeBatch and
// the existing panels accept it unchanged. Nothing here signs, sends or reads the network, and nothing here knows whether the
// contract at the given address really is the one it is named after: the caller has to establish that. Calls are encoded from
// the generated extension ABI by name; a name that is gone is an error, never a guess. There is NO reveal here: reveals are
// prepared by the pools tool only (tools/popper-pools.mjs hunt reveal), and asking for one throws RevealNotExportedError.
// PopperTrustGate has no state-changing function, so it has no action here. The extension contracts are not audited (a human
// audit is planned and has not happened), and this module is in no audit wave: it needs an owner decision before real use.
// Another contract gets its own entries in ACTIONS, the API stays the same. Licence: MIT.

import { encodeCall } from './abi.js';
import { parseAddress, ZERO_ADDRESS } from './address.js';
import { isHexN } from './bytes.js';
import { HUNT_POOL_ABI, CO_POOL_ABI, ERC20_ABI } from './extensions-abi.js';
import { GAS_CREATE_OR_VAULT, GAS_UNBOND, GAS_WITHDRAW_SHARES, GAS_WITHDRAW_ETH, MAX_AMOUNT, MAX_UINT96, MIN_UNBONDING_DAYS, validateCreateBondInput } from './claimant.js';
import { GAS_APPROVE, TxError } from './tx-export.js';

const MAX_UINT256 = (1n << 256n) - 1n;
/** HuntPool.MAX_AMOUNT, the ceiling on the pledges of one pool: the same number as the registry's. */
export const HUNT_MAX_AMOUNT = MAX_AMOUNT;

const fn = (name, inputs, outputs, stateMutability) => Object.freeze({
  type: 'function', name, stateMutability,
  inputs: inputs.map(([type, n]) => ({ name: n, type })), outputs: outputs.map((type) => ({ name: '', type })),
});
/**
 * HuntCommitEscrow, written by hand because the generated file carries only its creation code; ext-tx-export.test.js
 * compares every item with the compiled contract. Only withdrawEth is open to a person (the escrow OWNER): the three other
 * writes are for the pool alone and are listed so that tx-status.js can name them.
 */
export const HUNT_ESCROW_ABI = Object.freeze([
  fn('REGISTRY', [], ['address'], 'view'),
  fn('BOND_ID', [], ['uint256'], 'view'),
  fn('POOL', [], ['address'], 'view'),
  fn('OWNER', [], ['address'], 'view'),
  fn('committed', [], ['bool'], 'view'),
  fn('commit', [['bytes32', 'commitHash']], [], 'payable'),
  fn('revealAndFalsify', [['bytes', 'proof'], ['bytes32', 'salt']], [], 'nonpayable'),
  fn('withdrawShares', [['address', 'vault'], ['address', 'to'], ['uint256', 'amount']], [], 'nonpayable'),
  fn('withdrawEth', [['address', 'to'], ['uint256', 'amount']], [], 'nonpayable'),
]);

/** The escrow's own errors that the generated EXTENSION_ERRORS lacks (compared with the artifact in the same test). */
export const HUNT_ESCROW_ERRORS = Object.freeze(['Unauthorized', 'AlreadyCommitted'].map((name) => Object.freeze({ type: 'error', name, inputs: [] })));

/** The function `name` of an ABI list. Throws when it is missing, so a regenerated ABI can not silently change a call. */
export function extFunction(abi, name) {
  const hit = abi.filter((i) => i.type === 'function' && i.name === name);
  if (hit.length !== 1) throw new Error('extension ABI function missing or ambiguous: ' + name);
  return hit[0];
}

/** Suggested gas limits, the same numbers tools/popper-pools.mjs prints, except for a higher co.launchBond (compared in the test). */
export const EXTENSION_GAS = Object.freeze({
  'hunt.approve': GAS_APPROVE,
  'hunt.pledge': 1_000_000,
  'hunt.commit': 2_000_000, // deploys the escrow of this commit, then commits on the registry
  'hunt.resolve': GAS_UNBOND,
  'hunt.claimBounty': GAS_UNBOND,
  'hunt.claimShares': GAS_WITHDRAW_SHARES,
  'hunt.withdrawEth': GAS_WITHDRAW_ETH,
  'hunt.refund': 1_000_000,
  'escrow.withdrawEth': GAS_WITHDRAW_ETH,
  // The e2e test (tools/popper-ext-tx.e2e.test.mjs) measures the least limit each of these works with and asks for headroom.
  'co.approve': GAS_APPROVE,
  'co.fundSponsor': GAS_UNBOND,
  'co.underwrite': GAS_UNBOND,
  'co.withdrawUnderwriting': GAS_WITHDRAW_SHARES,
  'co.cancelFunding': 200_000,
  // 2.44M measured with 2048 bytes of claimParams and a mock vault. A real vault can need several 100k more, so 3M is too tight.
  'co.launchBond': 4_000_000,
  'co.initiateUnbond': GAS_UNBOND,
  'co.finalize': GAS_CREATE_OR_VAULT,
  'co.claimUnderwriter': GAS_WITHDRAW_SHARES,
  'co.claimSponsor': GAS_WITHDRAW_SHARES,
});

/* ------------------------------------------------------------------ input checks: messages never repeat a value */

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

function hex32(raw, label) {
  if (!isHexN(raw, 32)) throw new TxError(`${label} must be 32 bytes of hex (0x + 64 characters)`);
  return raw.toLowerCase();
}

const KNOWN = ['registry', 'pool', 'escrow', 'winningEscrow', 'token', 'vault'];

/** Addresses the caller already knows (from ext-read.js): they only ever make the recipient checks stricter. */
function knownAddresses(raw) {
  if (raw === undefined) return {};
  plain(raw, KNOWN, 'known addresses');
  return Object.fromEntries(Object.entries(raw).filter(([, v]) => v !== undefined && v !== null).map(([k, v]) => [k, address(v, `Known ${k}`, [])]));
}

function plain(o, allowed, what) {
  if (o === null || typeof o !== 'object' || Array.isArray(o)) throw new TxError(`The ${what} must be an object`);
  if (Object.keys(o).some((k) => !allowed.includes(k))) throw new TxError(`Unknown field in the ${what} (allowed: ${allowed.join(', ')})`);
}

/** A recipient the contract would refuse, or that would strand the funds, is an error. */
function recipient(raw, { contract, contractName, known, warnings }) {
  const to = address(raw, 'Recipient', warnings);
  const refuse = [[contract, `the ${contractName} itself`], [known.pool, 'the pool'], [known.escrow, 'the commit escrow'], [known.winningEscrow, 'the winning escrow'], [known.registry, 'the registry']];
  for (const [a, what] of refuse) if (a === to) throw new TxError(`Recipient must not be ${what}: the call would revert or the funds would be stuck`);
  if (to === known.token || to === known.vault) warnings.push('The recipient is the token or vault contract itself: funds sent there are normally lost.');
  warnings.push('Check the recipient: funds sent to a pool, a registry, a token or a vault contract can not be recovered.');
  return to;
}

/* ------------------------------------------------------------------ actions */

const POOL = 'HuntPool';
const ESCROW = 'HuntCommitEscrow';
const CO_POOL = 'CoUnderwritingPool';
const INSIDER = 'Whoever holds the secret or key behind an insider-provable claim, the claimant included, can falsify the bond and collect the pledges.';
const INSIDER_CO = 'Whoever can prove the claim false, the sponsor included when it holds the secret or key behind an insider-provable claim, can falsify the bond. Underwriters then lose their whole stake and keep only their part of the premium.';
const SPONSOR_ONLY = 'The signer must be the SPONSOR of the pool (for a Safe: the Safe itself).';

/** action -> {contractName, abi, name, params (accepted fields), build(params, ctx) -> {args, to?, value?, description}} */
const ACTIONS = {
  'hunt.approve': {
    contractName: POOL, abi: ERC20_ABI, name: 'approve', params: ['token', 'amount'],
    build(q, { contract, known, warnings }) {
      const token = address(q.token, 'Token', warnings);
      if (token === contract) throw new TxError('Token must not be the pool itself');
      if (known.token && known.token !== token) throw new TxError('Token is not the BOUNTY_TOKEN of this pool');
      const amount = uint(q.amount, 'Amount');
      if (amount > HUNT_MAX_AMOUNT) warnings.push('This allowance is larger than anything the pool can ever accept: approve only what you pledge.');
      warnings.push('Check that the token is the BOUNTY_TOKEN of the pool, and that the pool address is one you trust: an allowance lets that contract take the tokens.');
      return { to: token, args: [contract, amount], description: `approve: let the hunt pool ${contract} take up to ${amount} raw units of token ${token}` };
    },
  },
  'hunt.pledge': {
    contractName: POOL, abi: HUNT_POOL_ABI, name: 'pledge', params: ['amount'],
    build(q, { contract, warnings }) {
      const amount = uint(q.amount, 'Amount', { max: HUNT_MAX_AMOUNT, positive: true });
      warnings.push('Needs a prior approve on the bounty token. The pledge is locked until the pool opens refunds; if someone wins, all of it goes to the winner.', INSIDER);
      return { args: [amount], description: `pledge: add ${amount} raw token units to the side bounty of pool ${contract}` };
    },
  },
  'hunt.commit': {
    contractName: POOL, abi: HUNT_POOL_ABI, name: 'commitChallenge', params: ['commitNonce', 'commitHash', 'depositWei'],
    build(q, { contract, warnings }) {
      const nonce = hex32(q.commitNonce, 'Commit nonce');
      const hash = hex32(q.commitHash, 'Commit hash');
      const value = uint(q.depositWei, 'Commit deposit (wei)', { max: MAX_UINT96, positive: true });
      warnings.push(
        'The commit hash must be bound to the ESCROW address of (signer, nonce), not to the signer: a hash made for a direct registry commit can never be revealed here. The deposit must equal the bond commitDepositWei exactly. A successful commit is not a falsification.',
        'The same account must reveal later. A Safe has to share its reveal with co-signers first, so this client will not batch it: commit from an account that can send privately.',
      );
      return { args: [nonce, hash], value, description: `commitChallenge: post a blinded commitment through pool ${contract} with a deposit of ${value} wei` };
    },
  },
  'hunt.resolve': {
    contractName: POOL, abi: HUNT_POOL_ABI, name: 'resolveCommit', params: ['committer', 'commitNonce'],
    build(q, { contract, warnings }) {
      const committer = address(q.committer, 'Committer', warnings);
      warnings.push('Anyone may call this. After the reveal window has closed on an open bond the deposit is burned, not refunded.');
      return { args: [committer, hex32(q.commitNonce, 'Commit nonce')], description: `resolveCommit: refund or forfeit the unrevealed commit of ${committer} in pool ${contract}` };
    },
  },
  'hunt.claimBounty': {
    contractName: POOL, abi: HUNT_POOL_ABI, name: 'claimBounty', params: ['to'],
    build(q, ctx) {
      const to = recipient(q.to, ctx);
      ctx.warnings.push('The signer must be the pool winner.');
      return { args: [to], description: `claimBounty: send the whole side bounty of pool ${ctx.contract} to ${to}` };
    },
  },
  'hunt.claimShares': {
    contractName: POOL, abi: HUNT_POOL_ABI, name: 'claimRegistryShares', params: ['to', 'amount'],
    build(q, ctx) {
      const to = recipient(q.to, ctx);
      const amount = uint(q.amount, 'Amount', { positive: true });
      ctx.warnings.push('The signer must be the pool winner.');
      return { args: [to, amount], description: `claimRegistryShares: send ${amount} won vault shares of pool ${ctx.contract} to ${to}` };
    },
  },
  'hunt.withdrawEth': {
    contractName: POOL, abi: HUNT_POOL_ABI, name: 'withdrawEth', params: ['commitNonce', 'to', 'amount'],
    build(q, ctx) {
      const nonce = hex32(q.commitNonce, 'Commit nonce');
      const to = recipient(q.to, ctx);
      const amount = uint(q.amount, 'Amount (wei)', { max: MAX_UINT96, positive: true });
      ctx.warnings.push('The signer must be the account that made this commit.');
      return { args: [nonce, to, amount], description: `withdrawEth: send ${amount} wei of returned commit deposit from pool ${ctx.contract} to ${to}` };
    },
  },
  'hunt.refund': {
    contractName: POOL, abi: HUNT_POOL_ABI, name: 'refundPledge', params: ['to'],
    build(q, ctx) {
      const to = recipient(q.to, ctx);
      ctx.warnings.push('The signer must be the pledger. It reverts until canRefund() is true.');
      return { args: [to], description: `refundPledge: return your whole pledge in pool ${ctx.contract} to ${to}` };
    },
  },
  'escrow.withdrawEth': {
    contractName: ESCROW, abi: HUNT_ESCROW_ABI, name: 'withdrawEth', params: ['to', 'amount'],
    build(q, ctx) {
      const to = recipient(q.to, ctx);
      const amount = uint(q.amount, 'Amount (wei)', { max: MAX_UINT96, positive: true });
      ctx.warnings.push('The signer must be the OWNER of this escrow (the account that committed). This path does not need the pool.');
      return { args: [to, amount], description: `withdrawEth: send ${amount} wei of returned commit deposit from escrow ${ctx.contract} to ${to}` };
    },
  },
  'co.approve': {
    contractName: CO_POOL, abi: ERC20_ABI, name: 'approve', params: ['token', 'amount'],
    build(q, { contract, known, warnings }) {
      const token = address(q.token, 'Token', warnings);
      if (token === contract) throw new TxError('Token must not be the pool itself');
      if (token === known.vault) throw new TxError('Token must not be the vault of the pool: the pool takes the ASSET of that vault, not its shares');
      if (known.token && known.token !== token) throw new TxError('Token is not the ASSET of this pool');
      // A first loss and a premium may each reach MAX_AMOUNT. Anything above both together can only be an unlimited allowance.
      const amount = uint(q.amount, 'Amount', { max: 2n * MAX_AMOUNT });
      warnings.push('Check that the token is the ASSET of the pool, and that the pool address is one you trust: an allowance lets that contract take the tokens. Approve exactly what the next call takes.');
      return { to: token, args: [contract, amount], description: `approve: let the co-underwriting pool ${contract} take up to ${amount} raw units of token ${token}; it stays in force until it is used or replaced` };
    },
  },
  'co.fundSponsor': {
    contractName: CO_POOL, abi: CO_POOL_ABI, name: 'fundSponsor', params: ['firstLoss', 'premium'],
    build(q, { contract, warnings }) {
      const firstLoss = uint(q.firstLoss, 'First loss', { max: MAX_AMOUNT });
      const premium = uint(q.premium, 'Premium', { max: MAX_AMOUNT });
      if (firstLoss + premium === 0n) throw new TxError('First loss and premium must not both be 0');
      warnings.push(`Needs a prior approve of ${firstLoss + premium} raw units (first loss plus premium) on the ASSET of the pool. ${SPONSOR_ONLY}`);
      return { args: [firstLoss, premium], description: `fundSponsor: add ${firstLoss} raw units of first loss and ${premium} of premium to pool ${contract}; locked until the pool is canceled or finalized; after a launch the premium goes to the underwriters, if there are any, and a falsified bond takes the first loss` };
    },
  },
  'co.underwrite': {
    contractName: CO_POOL, abi: CO_POOL_ABI, name: 'underwrite', params: ['assets'],
    build(q, { contract, warnings }) {
      const assets = uint(q.assets, 'Assets', { max: MAX_AMOUNT, positive: true });
      warnings.push(
        `Needs a prior approve of ${assets} raw units on the ASSET of the pool. The first loss of the sponsor covers neither a falsification nor a loss of the vault.`,
        INSIDER_CO,
      );
      return { args: [assets], description: `underwrite: put ${assets} raw units at risk in pool ${contract}; they can be taken back only until the sponsor launches the bond` };
    },
  },
  'co.withdrawUnderwriting': {
    contractName: CO_POOL, abi: CO_POOL_ABI, name: 'withdrawUnderwriting', params: ['assets', 'to'],
    build(q, ctx) {
      const assets = uint(q.assets, 'Assets', { max: MAX_AMOUNT, positive: true });
      const to = recipient(q.to, ctx);
      ctx.warnings.push('The signer must be the underwriter. It reverts once the bond is launched or the pool is canceled: a launch mined first keeps the stake in.');
      return { args: [assets, to], description: `withdrawUnderwriting: send ${assets} raw units of your own stake in pool ${ctx.contract} to ${to}; a transfer to a wrong recipient can not be undone` };
    },
  },
  'co.cancelFunding': {
    contractName: CO_POOL, abi: CO_POOL_ABI, name: 'cancelFunding', params: [],
    build(q, { contract, warnings }) {
      warnings.push('Anyone may call this, but only after FUNDING_DEADLINE and only when no bond was launched. Deposits are then pulled with claimUnderwriter and claimSponsor.');
      return { args: [], description: `cancelFunding: close pool ${contract} without a bond; this is final, the pool can never launch afterwards` };
    },
  },
  'co.launchBond': {
    contractName: CO_POOL, abi: CO_POOL_ABI, name: 'launchBond', params: ['verifier', 'claimParams', 'specHash', 'uri', 'minShares', 'minUnderwritten'],
    build(q, { contract, warnings }) {
      const verifier = address(q.verifier, 'Verifier', warnings);
      if (typeof q.claimParams !== 'string' || q.claimParams.trim() === '') throw new TxError('claimParams must be given (0x for empty)');
      const { uri = '' } = q;
      if (typeof uri !== 'string') throw new TxError('Metadata reference must be a string');
      // The registry checks these fields in createBond, so they go through the same validator. What the pool fixed at
      // deployment (vault, period, tranche, deposit) and the pooled amount are not inputs here: fillers that always pass.
      const v = validateCreateBondInput({
        vault: contract, verifier, claimParams: q.claimParams, specHash: q.specHash, metadataRef: uri,
        unbondingDays: String(MIN_UNBONDING_DAYS), trancheBps: '0', commitDepositWei: '1', assets: '1',
      });
      if (!v.ok) throw new TxError(v.error);
      const minShares = uint(q.minShares ?? '0', 'minShares');
      const minUnderwritten = uint(q.minUnderwritten, 'minUnderwritten', { max: MAX_AMOUNT });
      if (minShares === 0n) warnings.push('minShares is 0, so that bound is off: the deposit-loss limit of the registry is the only protection against a bad vault entry price.');
      else warnings.push('minShares counts the shares of the whole deposit. Quote it for the first loss plus minUnderwritten: quoted for a larger total, a small withdrawal before the launch makes it revert.');
      if (minUnderwritten === 0n) warnings.push('minUnderwritten is 0, so that bound is off: underwriters can leave until the launch is mined, and one base unit left behind can then collect the whole premium.');
      warnings.push(
        `${SPONSOR_ONLY} Verifier, claimParams and specHash must be the ones the pool pinned, or the call reverts. The metadata reference is published in an event log and never checked.`,
        INSIDER_CO,
        'A bond that has not been falsified is never proof that its claim is true.',
      );
      const c = v.value;
      return { args: [c.verifier, c.claimParams, c.specHash, c.metadataRef, minShares, minUnderwritten], description: `launchBond: stake everything in pool ${contract} in one registry bond behind verifier ${verifier}; IRREVERSIBLE, nobody can withdraw before the bond has ended` };
    },
  },
  'co.initiateUnbond': {
    contractName: CO_POOL, abi: CO_POOL_ABI, name: 'initiateUnbond', params: [],
    build(q, { contract, warnings }) {
      warnings.push('The SPONSOR may call this at any time after the launch, anyone else only after TERM_SECONDS. The bond stays slashable until it is settled.');
      return { args: [], description: `initiateUnbond: start unbonding the bond of pool ${contract}; IRREVERSIBLE, the bond can not go back to active` };
    },
  },
  'co.finalize': {
    contractName: CO_POOL, abi: CO_POOL_ABI, name: 'finalize', params: [],
    build(q, { contract, warnings }) {
      warnings.push('Anyone may call this. It reverts until the bond is falsified, or until the unbonding period and any holdback are over. Payouts are then pulled with claimUnderwriter and claimSponsor.');
      return { args: [], description: `finalize: settle the bond of pool ${contract} if it is due and fix how the outcome is split; the split is final` };
    },
  },
  'co.claimUnderwriter': {
    contractName: CO_POOL, abi: CO_POOL_ABI, name: 'claimUnderwriter', params: ['to'],
    build(q, ctx) {
      const to = recipient(q.to, ctx);
      ctx.warnings.push('The signer must be the underwriter. It reverts until the pool is canceled or finalized.');
      return { args: [to], description: `claimUnderwriter: send your whole underwriter payout from pool ${ctx.contract} to ${to}; it works once and can not be redirected afterwards` };
    },
  },
  'co.claimSponsor': {
    contractName: CO_POOL, abi: CO_POOL_ABI, name: 'claimSponsor', params: ['to'],
    build(q, ctx) {
      const to = recipient(q.to, ctx);
      ctx.warnings.push(`${SPONSOR_ONLY} It reverts until the pool is canceled or finalized.`);
      return { args: [to], description: `claimSponsor: send the whole sponsor payout from pool ${ctx.contract} to ${to}; it works once and can not be redirected afterwards` };
    },
  },
};

/** Every action name buildExtensionTx accepts. */
export const EXTENSION_ACTIONS = Object.freeze(Object.keys(ACTIONS));

/** action -> the names of the fields it takes in `params`, so a front end never keeps its own list. */
export const EXTENSION_FIELDS = Object.freeze(Object.fromEntries(Object.entries(ACTIONS).map(([n, a]) => [n, Object.freeze([...a.params])])));

/** What a caller is told instead of getting a reveal. */
export const REVEAL_NOT_EXPORTED = 'Reveals are prepared by the pools tool only: use node tools/popper-pools.mjs hunt reveal --backup <file>. Nothing here builds, prints or exports a reveal.';

/** Asked for a reveal. The one rule that decides whether a reveal may be printed is not in this module. */
export class RevealNotExportedError extends TxError {
  constructor() {
    super(REVEAL_NOT_EXPORTED);
    this.name = 'RevealNotExportedError';
    this.code = 'REVEAL_NOT_EXPORTED';
  }
}

/** True for any action name that asks for a reveal, whatever its prefix or spelling. */
export const isRevealAction = (action) => typeof action === 'string' && /reveal/i.test(action);

/**
 * Build one unsigned transaction to an extension contract.
 * @param {{action: string, chainId: bigint|number|string, contract: string, params?: object, known?: object}} req
 *        `contract` is the pool (also for hunt.approve and co.approve, where it is the spender) or the escrow. `known` may hold
 *        {registry, pool, escrow, winningEscrow, token, vault} read before: a recipient or token that contradicts them is refused.
 * @returns {{chainId: string, to: string, value: string, data: string, gas: string, description: string, action: string, secret: boolean, warnings: string[]}}
 */
export function buildExtensionTx({ action, chainId, contract, params = {}, known = undefined } = {}) {
  if (isRevealAction(action)) throw new RevealNotExportedError();
  if (typeof action !== 'string' || !Object.hasOwn(ACTIONS, action)) throw new TxError(`Unknown extension action (one of: ${EXTENSION_ACTIONS.join(', ')})`);
  const a = ACTIONS[action];
  const chain = uint(typeof chainId === 'number' ? String(chainId) : chainId, 'Chain id', { max: (1n << 64n) - 1n, positive: true });
  const warnings = [];
  const target = address(contract, a.contractName, warnings);
  const k = knownAddresses(known);
  if (target === k.registry) throw new TxError(`${a.contractName} must not be the registry address`);
  plain(params, a.params, 'parameters');
  const built = a.build(params, { contract: target, contractName: a.contractName, known: k, warnings });
  warnings.push(`This client does not verify that the contract at this address is a genuine ${a.contractName}. The extension contracts are not audited: a human audit is planned for them and has not happened. This client code is in no audit wave: it needs an owner decision before real use.`);
  return {
    chainId: chain.toString(),
    to: built.to || target,
    value: (built.value ?? 0n).toString(),
    data: encodeCall(extFunction(a.abi, a.name), built.args),
    gas: String(EXTENSION_GAS[action]),
    description: built.description,
    action,
    secret: false, // nothing this module can build carries a secret
    warnings,
  };
}

/** Calls that take tokens from the signer: the approve action that goes before each, and the exact amount it needs. */
const PULLS = {
  'hunt.pledge': ['hunt.approve', (q) => BigInt(q.amount)],
  'co.fundSponsor': ['co.approve', (q) => BigInt(q.firstLoss) + BigInt(q.premium)],
  'co.underwrite': ['co.approve', (q) => BigInt(q.assets)],
};

/** The actions buildApprovedExtensionTxs accepts. */
export const EXTENSION_PULLS = Object.freeze(Object.keys(PULLS));

/**
 * [approve, call] for a call that takes tokens, with an allowance of exactly what the call takes. Made for buildSafeBatch.
 * @param {object} req as for buildExtensionTx, plus `token` (the BOUNTY_TOKEN or ASSET of the pool)
 */
export function buildApprovedExtensionTxs({ token, ...req } = {}) {
  const call = buildExtensionTx(req); // first: it validates the amounts that are added up below
  if (!Object.hasOwn(PULLS, req.action)) throw new TxError(`This action takes no tokens, so it needs no approve (only: ${EXTENSION_PULLS.join(', ')})`);
  const [approve, amount] = PULLS[req.action];
  return [buildExtensionTx({ ...req, action: approve, params: { token, amount: amount(req.params) } }), call];
}
