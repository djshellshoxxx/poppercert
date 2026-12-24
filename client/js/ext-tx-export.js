// ext-tx-export.js - pure: turns one validated call to an extension contract (HuntPool, HuntCommitEscrow) into a
// wallet-neutral UNSIGNED transaction of exactly the shape buildUnsignedTx (tx-export.js) returns, so buildSafeBatch and the
// existing panels accept it unchanged. Nothing here signs, sends or reads the network, and nothing here knows whether the
// contract at the given address really is a HuntPool: the caller has to establish that. Calls are encoded from the generated
// extension ABI by name; a name that is gone is an error, never a guess. The extensions are in no audit wave: they need an
// owner decision before real use. Another contract gets its own entries in ACTIONS, the API stays the same. Licence: MIT.

import { encodeCall } from './abi.js';
import { parseAddress, ZERO_ADDRESS } from './address.js';
import { isHex, isHexN, bytesToHex } from './bytes.js';
import { HUNT_POOL_ABI, ERC20_ABI } from './extensions-abi.js';
import { GAS_UNBOND, GAS_WITHDRAW_SHARES, GAS_WITHDRAW_ETH } from './claimant.js';
import { GAS_APPROVE, MAX_PROOF_BYTES, REVEAL_WARNING, TxError } from './tx-export.js';

const MAX_UINT256 = (1n << 256n) - 1n;
const MAX_UINT96 = (1n << 96n) - 1n;
/** HuntPool.MAX_AMOUNT: the ceiling on the pledges of one pool. */
export const HUNT_MAX_AMOUNT = (1n << 128n) - 1n;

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

/** Suggested gas limits, the same numbers tools/popper-pools.mjs prints (compared in the test). */
export const EXTENSION_GAS = Object.freeze({
  'hunt.approve': GAS_APPROVE,
  'hunt.pledge': 1_000_000,
  'hunt.commit': 2_000_000, // deploys the escrow of this commit, then commits on the registry
  'hunt.reveal': 1_000_000, // base, see huntRevealGas
  'hunt.resolve': GAS_UNBOND,
  'hunt.claimBounty': GAS_UNBOND,
  'hunt.claimShares': GAS_WITHDRAW_SHARES,
  'hunt.withdrawEth': GAS_WITHDRAW_ETH,
  'hunt.refund': 1_000_000,
  'escrow.withdrawEth': GAS_WITHDRAW_ETH,
});
const GAS_REVEAL_PER_PROOF_BYTE = 50; // calldata floor (40 per non-zero byte) plus the copies through pool, escrow and registry

/** Gas limit for a reveal through a pool. It needs more than a direct registry reveal: never reuse that limit here. */
export const huntRevealGas = (proofBytes) => EXTENSION_GAS['hunt.reveal'] + GAS_REVEAL_PER_PROOF_BYTE * proofBytes;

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

function proofHex(raw) {
  if (raw instanceof Uint8Array && raw.length > MAX_PROOF_BYTES) throw new TxError(`Proof must be at most ${MAX_PROOF_BYTES} bytes`);
  const h = raw instanceof Uint8Array ? bytesToHex(raw) : raw;
  if (typeof h !== 'string' || h.length > 2 + 2 * MAX_PROOF_BYTES || !isHex(h)) throw new TxError(`Proof must be even-length 0x hex of at most ${MAX_PROOF_BYTES} bytes`);
  return h.toLowerCase();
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
const INSIDER = 'Whoever holds the secret or key behind an insider-provable claim, the claimant included, can falsify the bond and collect the pledges.';

/** action -> {contractName, abi, name, params (accepted fields), build(params, ctx) -> {args, to?, value?, gas?, secret?, description}} */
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
  'hunt.reveal': {
    contractName: POOL, abi: HUNT_POOL_ABI, name: 'revealAndFalsify', params: ['commitNonce', 'proof', 'salt'],
    build(q, { contract, warnings }) {
      const nonce = hex32(q.commitNonce, 'Commit nonce');
      const proof = proofHex(q.proof);
      const salt = hex32(q.salt, 'Salt');
      warnings.push(
        REVEAL_WARNING,
        'Nothing here checked the timing, the pool or the proof. Reveal only when the commit is mature and its window is still open: a reveal that reverts still publishes the proof and salt.',
        'Set the suggested gas limit yourself: a reveal through a pool needs more gas than a direct one, and an automatic wallet estimate can fall short.',
      );
      return { args: [nonce, proof, salt], secret: true, gas: huntRevealGas((proof.length - 2) / 2), description: `revealAndFalsify: reveal the proof through pool ${contract} (contains secrets until mined)` };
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
};

/** Every action name buildExtensionTx accepts. */
export const EXTENSION_ACTIONS = Object.freeze(Object.keys(ACTIONS));

/**
 * Build one unsigned transaction to an extension contract.
 * @param {{action: string, chainId: bigint|number|string, contract: string, params?: object, known?: object}} req
 *        `contract` is the pool (also for hunt.approve, where it is the spender) or the escrow. `known` may hold
 *        {registry, pool, escrow, winningEscrow, token, vault} read before: a recipient or token that contradicts them is refused.
 * @returns {{chainId: string, to: string, value: string, data: string, gas: string, description: string, action: string, secret: boolean, warnings: string[]}}
 */
export function buildExtensionTx({ action, chainId, contract, params = {}, known = undefined } = {}) {
  if (typeof action !== 'string' || !Object.hasOwn(ACTIONS, action)) throw new TxError(`Unknown extension action (one of: ${EXTENSION_ACTIONS.join(', ')})`);
  const a = ACTIONS[action];
  const chain = uint(typeof chainId === 'number' ? String(chainId) : chainId, 'Chain id', { max: (1n << 64n) - 1n, positive: true });
  const warnings = [];
  const target = address(contract, a.contractName, warnings);
  const k = knownAddresses(known);
  if (target === k.registry) throw new TxError(`${a.contractName} must not be the registry address`);
  plain(params, a.params, 'parameters');
  const built = a.build(params, { contract: target, contractName: a.contractName, known: k, warnings });
  const secret = built.secret === true;
  warnings.push(`This client does not verify that the contract at this address is a genuine ${a.contractName}. The extension contracts are in no audit wave: they need an owner decision before real use.`);
  return {
    chainId: chain.toString(),
    to: built.to || target,
    value: (built.value ?? 0n).toString(),
    data: encodeCall(extFunction(a.abi, a.name), built.args),
    gas: String(built.gas ?? EXTENSION_GAS[action]),
    description: built.description,
    action,
    secret,
    warnings,
  };
}
