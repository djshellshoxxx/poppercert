// tx-status.js - pure transaction tracking over an injected RPC: given a hash, read the receipt and the transaction from
// every configured endpoint and say what happened: not-found | pending | succeeded | reverted | disagree | reorged |
// wrong-chain, with a confirmation count against a capped target. Decodes registry calls (direct, or wrapped in a Safe
// execTransaction / MultiSend batch) and names calls that look like a HuntPool, HuntCommitEscrow or CoUnderwritingPool call,
// without ever taking the contract behind them for genuine. Read-only: eth_chainId, eth_getTransactionReceipt,
// eth_getTransactionByHash, eth_getBlockByNumber and, only for a mined revert, an eth_call replay. It reads the logs inside a
// receipt and never scans for logs. A registry call, token approve or pool call counts as confirmed only when the receipt holds
// the event it emits: a status of success is also what an address without any code returns. A mined transaction
// that no endpoint returned, and one that an endpoint reports for another chain, are unconfirmed too; `unconfirmedReason` says
// which. An escrow call emits no event, and a call that is not recognised has none to look for: a note says so, and
// `unconfirmed` stays false. The endpoints are untrusted: every field is shape-checked and nothing they say is markup.
// Licence: MIT.

import { decode, selector, describeRevert, topic0 } from './abi.js';
import { RpcError, parseQuantity } from './rpc.js';
import { isHex, isHexN, hexToBytes, bytesToBigint, bytesToHex } from './bytes.js';
import { isAddress, toChecksumAddress } from './address.js';
import { REGISTRY_ERRORS } from './registry-abi.js';
import { sanitizeLine } from './format.js';
import { WRITE_ABI } from './tx-export.js';
import { HUNT_POOL_ABI, CO_POOL_ABI, EXTENSION_ERRORS } from './extensions-abi.js';
import { HUNT_ESCROW_ABI, HUNT_ESCROW_ERRORS } from './ext-tx-export.js';

export const DEFAULT_CONFIRMATIONS = 12;
export const MAX_CONFIRMATIONS = 256;
const MAX_INPUT_CHARS = 2 + 2 * 256 * 1024;
const MAX_LOGS = 2000;
const MAX_INNER = 32;
const MAX_SHOWN_BYTES = 128;

export class TxStatusError extends Error {
  constructor(message) {
    super(message);
    this.name = 'TxStatusError';
  }
}

export function parseTxHash(s) {
  const h = typeof s === 'string' ? s.trim().toLowerCase() : '';
  return isHexN(h, 32) ? h : null;
}

/** Confirmation target: 1..MAX_CONFIRMATIONS (larger values are capped), DEFAULT_CONFIRMATIONS when empty; null if invalid. */
export function parseConfirmations(s) {
  if (s === undefined || s === null || s === '') return DEFAULT_CONFIRMATIONS;
  const t = String(s).trim();
  if (!/^[1-9][0-9]{0,8}$/.test(t)) return null;
  return Math.min(Number(t), MAX_CONFIRMATIONS);
}

/* ------------------------------------------------------------------ RPC shapes */

const shape = (what) => new RpcError('shape', `malformed ${what} from RPC`);
const lower = (v, n, what) => {
  if (!isHexN(v, n)) throw shape(what);
  return v.toLowerCase();
};
const optAddress = (v, what) => (v === null || v === undefined ? null : lower(v, 20, what));

async function readReceipt(rpc, hash) {
  const r = await rpc.request('eth_getTransactionReceipt', [hash]);
  if (r === null) return null;
  if (typeof r !== 'object') throw shape('receipt');
  if (lower(r.transactionHash, 32, 'receipt hash') !== hash) throw shape('receipt (another transaction)');
  if (r.status !== '0x1' && r.status !== '0x0') throw shape('receipt status');
  if (!Array.isArray(r.logs) || r.logs.length > MAX_LOGS) throw shape('receipt logs');
  const logs = r.logs.map((l) => {
    if (!l || !isAddress(l.address) || !Array.isArray(l.topics) || l.topics.length > 4) throw shape('receipt log');
    return { address: l.address.toLowerCase(), topics: l.topics.map((t) => lower(t, 32, 'log topic')) };
  });
  return {
    status: r.status === '0x1' ? 'success' : 'revert',
    blockNumber: parseQuantity(r.blockNumber, 'receipt block number'),
    blockHash: lower(r.blockHash, 32, 'receipt block hash'),
    from: lower(r.from, 20, 'receipt sender'),
    to: optAddress(r.to, 'receipt target'),
    gasUsed: parseQuantity(r.gasUsed, 'gas used'),
    revertData: typeof r.revertReason === 'string' && r.revertReason.length <= 2 + 2 * 4096 && isHex(r.revertReason) ? r.revertReason : null,
    logs,
  };
}

async function readTransaction(rpc, hash) {
  const t = await rpc.request('eth_getTransactionByHash', [hash]);
  if (t === null) return null;
  if (typeof t !== 'object') throw shape('transaction');
  if (lower(t.hash, 32, 'transaction hash') !== hash) throw shape('transaction (another hash)');
  if (typeof t.input !== 'string' || t.input.length > MAX_INPUT_CHARS || !isHex(t.input)) throw shape('transaction input');
  return {
    from: lower(t.from, 20, 'sender'),
    to: optAddress(t.to, 'target'),
    value: parseQuantity(t.value, 'value'),
    gas: parseQuantity(t.gas, 'gas'),
    input: t.input.toLowerCase(),
    chainId: t.chainId === undefined || t.chainId === null ? null : parseQuantity(t.chainId, 'transaction chain id'),
  };
}

async function blockHashAt(rpc, number) {
  const b = await rpc.request('eth_getBlockByNumber', ['0x' + number.toString(16), false]);
  if (b === null) return null;
  if (typeof b !== 'object') throw shape('block');
  return lower(b.hash, 32, 'block hash');
}

/** Everything one endpoint says about `hash`. */
async function observe(rpc, hash, chainId) {
  const chain = await rpc.chainId();
  if (chain !== chainId) return { kind: 'wrong-chain', chain };
  const receipt = await readReceipt(rpc, hash);
  const tx = await readTransaction(rpc, hash);
  if (!receipt) return { kind: tx ? 'pending' : 'not-found', tx };
  if (tx && (tx.from !== receipt.from || tx.to !== receipt.to)) throw shape('transaction (does not match its receipt)');
  const canonical = await blockHashAt(rpc, receipt.blockNumber);
  const head = parseQuantity((await rpc.request('eth_getBlockByNumber', ['latest', false]))?.number, 'block number');
  // Only another hash at that height shows a reorg. No answer can be a lagging backend behind a load balancer.
  if (canonical !== null && canonical !== receipt.blockHash) return { kind: 'reorged', tx, receipt, confirmations: 0n };
  const blockUnconfirmed = canonical === null && head >= receipt.blockNumber;
  const confirmations = head >= receipt.blockNumber ? head - receipt.blockNumber + 1n : 0n;
  return { kind: receipt.status === 'success' ? 'succeeded' : 'reverted', tx, receipt, confirmations, blockUnconfirmed };
}

/* ------------------------------------------------------------------ decoding the call */

const SELECTORS = new Map(Object.entries(WRITE_ABI).map(([name, item]) => [selector(item), name]));
/** kind of a call named after its extension selector: any contract can carry that selector, so nothing is verified about it. */
export const EXTENSION_KIND = 'extension-unverified';
// Selector -> {contract, item} for every state-changing extension call. Add a contract by adding a row.
const EXTENSION_SELECTORS = new Map([['HuntPool', HUNT_POOL_ABI], ['HuntCommitEscrow', HUNT_ESCROW_ABI], ['CoUnderwritingPool', CO_POOL_ABI]].flatMap(([contract, abi]) => abi
  .filter((i) => i.type === 'function' && !['view', 'pure'].includes(i.stateMutability)).map((item) => [selector(item), { contract, item }])));
const SAFE_EXEC = {
  type: 'function',
  name: 'execTransaction',
  inputs: ['address', 'uint256', 'bytes', 'uint8', 'uint256', 'uint256', 'uint256', 'address', 'address', 'bytes'].map((type) => ({ type })),
};
const MULTISEND = { type: 'function', name: 'multiSend', inputs: [{ type: 'bytes' }] };
const SAFE_SUCCESS = topic0({ name: 'ExecutionSuccess', inputs: [{ type: 'bytes32' }, { type: 'uint256' }] });
const SAFE_FAILURE = topic0({ name: 'ExecutionFailure', inputs: [{ type: 'bytes32' }, { type: 'uint256' }] });
const event = (name, types) => ({ type: 'event', name, inputs: types ? types.split(',').map((type) => ({ type })) : [] });

/** The events that prove a call had its effect. The registry emits all of them except Approval, which the token emits. */
export const EFFECT_EVENTS = Object.freeze({
  BondCreated: event('BondCreated', 'uint256,address,address,address,bytes32,bytes32,uint40,uint16,uint96,address,uint256,uint256'),
  BondMetadata: event('BondMetadata', 'uint256,bytes,string'),
  ToppedUp: event('ToppedUp', 'uint256,address,uint256,uint256'),
  YieldSkimmed: event('YieldSkimmed', 'uint256,uint256,uint256'),
  YieldHarvested: event('YieldHarvested', 'uint256,uint256'),
  UnbondingStarted: event('UnbondingStarted', 'uint256,uint40'),
  ChallengeCommitted: event('ChallengeCommitted', 'uint256,address,bytes32,uint40'),
  BondFalsified: event('BondFalsified', 'uint256,address,uint256,uint256,uint256'),
  BondWithdrawn: event('BondWithdrawn', 'uint256,uint256'),
  CommitRefunded: event('CommitRefunded', 'uint256,address,bytes32,uint96'),
  CommitForfeited: event('CommitForfeited', 'uint256,address,bytes32,uint96'),
  SharesWithdrawn: event('SharesWithdrawn', 'address,address,address,uint256'),
  EthWithdrawn: event('EthWithdrawn', 'address,address,uint256'),
  Approval: event('Approval', 'address,address,uint256'),
});
/**
 * The events of the extension contracts that prove a call had its effect, by contract. Written out here because the generated
 * extensions-abi.js carries functions and errors only; tx-status-ext.test.js holds them against the compiled contracts.
 */
export const EXTENSION_EVENTS = Object.freeze({
  HuntPool: Object.freeze({
    Pledged: event('Pledged', 'address,uint256'),
    ChallengeCommitted: event('ChallengeCommitted', 'address,address,bytes32,bytes32,uint96,uint40'),
    PoolWon: event('PoolWon', 'address,address,bytes32,bytes32,uint256,uint256,uint256'),
    CommitResolved: event('CommitResolved', 'address,address,bytes32,bytes32,uint256'),
    BountyClaimed: event('BountyClaimed', 'address,address,uint256'),
    RegistrySharesClaimed: event('RegistrySharesClaimed', 'address,address,uint256'),
    EthWithdrawn: event('EthWithdrawn', 'address,address,address,uint256'),
    PledgeRefunded: event('PledgeRefunded', 'address,address,uint256'),
  }),
  CoUnderwritingPool: Object.freeze({
    SponsorFunded: event('SponsorFunded', 'uint256,uint256'),
    Underwritten: event('Underwritten', 'address,uint256'),
    UnderwritingWithdrawn: event('UnderwritingWithdrawn', 'address,address,uint256'),
    FundingCanceled: event('FundingCanceled', ''),
    BondLaunched: event('BondLaunched', 'uint256,uint256,uint256'),
    UnbondingInitiated: event('UnbondingInitiated', 'uint256,address'),
    Finalized: event('Finalized', 'uint8,uint256,uint256,uint256'),
    UnderwriterClaimed: event('UnderwriterClaimed', 'address,address,uint256,uint256'),
    SponsorClaimed: event('SponsorClaimed', 'address,uint256,uint256'),
  }),
});
const TOPIC = Object.fromEntries(Object.entries(EFFECT_EVENTS).map(([k, v]) => [k, topic0(v)]));
const uintWord = (v) => '0x' + BigInt(v).toString(16).padStart(64, '0');
const addressWord = (a) => '0x' + '0'.repeat(24) + a.slice(2).toLowerCase();

/** action -> [event names, indexed topics 1.. it must carry (null = any)]; `me` is the sender the registry saw: the Safe, or the signer of a direct call. */
const EFFECTS = {
  createBond: (a, me) => [['BondCreated'], [null, addressWord(me), addressWord(a.vault)]],
  approve: (a, me, registry) => [['Approval'], [addressWord(me), addressWord(registry)]],
  topUp: (a, me) => [['ToppedUp'], [uintWord(a.bondId), addressWord(me)]],
  harvestYield: (a) => [['YieldHarvested'], [uintWord(a.bondId)]],
  skimYield: (a) => [['YieldSkimmed'], [uintWord(a.bondId)]],
  initiateUnbond: (a) => [['UnbondingStarted'], [uintWord(a.bondId)]],
  settle: (a) => [['BondWithdrawn'], [uintWord(a.bondId)]],
  withdrawShares: (a, me) => [['SharesWithdrawn'], [addressWord(a.vault), addressWord(me)]],
  withdrawEth: (a, me) => [['EthWithdrawn'], [addressWord(me)]],
  sweepFees: (a) => [['SharesWithdrawn'], [addressWord(a.vault)]],
  commitChallenge: (a, me) => [['ChallengeCommitted'], [uintWord(a.bondId), addressWord(me)]],
  resolveCommit: (a) => [['CommitRefunded', 'CommitForfeited'], [uintWord(a.bondId), addressWord(a.hunter)]],
  revealAndFalsify: (a, me) => [['BondFalsified'], [uintWord(a.bondId), addressWord(me)]],
};

/** As EFFECTS, for a pool call: its event comes from the called address. An escrow call has no row, because the escrow emits nothing. */
const EXTENSION_EFFECTS = {
  'HuntPool.pledge': (a, me) => ['Pledged', [addressWord(me)]],
  'HuntPool.commitChallenge': (a, me) => ['ChallengeCommitted', [null, addressWord(me), a.commitNonce]],
  // arguments that could not be read (a.commitNonce missing) match no log
  'HuntPool.revealAndFalsify': (a, me) => ['PoolWon', [addressWord(me), null, a.commitNonce]],
  'HuntPool.resolveCommit': (a) => ['CommitResolved', [null, addressWord(a.committer), a.commitNonce]],
  'HuntPool.claimBounty': (a, me) => ['BountyClaimed', [addressWord(me), addressWord(a.to)]],
  'HuntPool.claimRegistryShares': (a, me) => ['RegistrySharesClaimed', [addressWord(me), addressWord(a.to)]],
  'HuntPool.withdrawEth': (a, me) => ['EthWithdrawn', [addressWord(me), null, addressWord(a.to)]],
  'HuntPool.refundPledge': (a, me) => ['PledgeRefunded', [addressWord(me), addressWord(a.to)]],
  'CoUnderwritingPool.fundSponsor': () => ['SponsorFunded', []],
  'CoUnderwritingPool.underwrite': (a, me) => ['Underwritten', [addressWord(me)]],
  'CoUnderwritingPool.withdrawUnderwriting': (a, me) => ['UnderwritingWithdrawn', [addressWord(me), addressWord(a.to)]],
  'CoUnderwritingPool.cancelFunding': () => ['FundingCanceled', []],
  'CoUnderwritingPool.launchBond': () => ['BondLaunched', [null]],
  'CoUnderwritingPool.initiateUnbond': (a, me) => ['UnbondingInitiated', [null, addressWord(me)]],
  'CoUnderwritingPool.finalize': () => ['Finalized', [null]],
  'CoUnderwritingPool.claimUnderwriter': (a, me) => ['UnderwriterClaimed', [addressWord(me), addressWord(a.to)]],
  'CoUnderwritingPool.claimSponsor': (a) => ['SponsorClaimed', [addressWord(a.to)]],
};

/** Calls whose effect the registry (or the token, for approve) reports; an extension call is named but never one of these. */
const onRegistry = (c) => c.kind === 'registry' || c.kind === 'approve';
const onExtension = (c) => c.kind === EXTENSION_KIND;
const isUnknown = (c) => !onRegistry(c) && !onExtension(c);
const isEscrow = (c) => onExtension(c) && c.name.startsWith('HuntCommitEscrow.');
/** Does this call put a proof and salt into public calldata? Decided by the selector: unreadable arguments are public too. */
const isReveal = (c) => c.name === 'revealAndFalsify' || c.name === 'HuntPool.revealAndFalsify' || c.name === 'HuntCommitEscrow.revealAndFalsify';

/** What must be in the receipt for `c`: {emitter, topic0s, topics}, or null for a call without an event to look for. */
function expectedEvent(c, sender, registry) {
  if (onRegistry(c)) {
    const [events, topics] = EFFECTS[c.name](c.args, sender, registry);
    return { emitter: c.name === 'approve' ? c.to.toLowerCase() : registry, events, topic0s: events.map((e) => TOPIC[e]), topics };
  }
  if (!onExtension(c) || isEscrow(c)) return null;
  const [name, topics] = EXTENSION_EFFECTS[c.name](c.args, sender);
  return { emitter: c.to.toLowerCase(), events: [name], topic0s: [topic0(EXTENSION_EVENTS[c.name.split('.')[0]][name])], topics };
}

/** For each call, the receipt log that proves it (or null). One log proves one call. */
function matchEffects(expected, logs) {
  const used = new Set();
  return expected.map((x) => {
    if (!x) return null;
    const log = logs.find((l) => !used.has(l) && l.address === x.emitter && x.topic0s.includes(l.topics[0])
      && x.topics.every((t, i) => (t === null ? l.topics.length > i + 1 : t !== undefined && l.topics[i + 1] === t)));
    if (log) used.add(log);
    return log || null;
  });
}

/** MultiSend packed encoding: (uint8 operation, address to, uint256 value, uint256 length, bytes data)*. */
function unpackMultiSend(hex) {
  const b = hexToBytes(hex, MAX_INPUT_CHARS);
  const out = [];
  let o = 0;
  while (o < b.length) {
    if (out.length >= MAX_INNER || o + 85 > b.length) throw new Error('bad batch');
    const len = bytesToBigint(b.subarray(o + 53, o + 85));
    if (len > BigInt(b.length - o - 85)) throw new Error('bad batch');
    const end = o + 85 + Number(len);
    out.push({ operation: b[o], to: bytesToHex(b.subarray(o + 1, o + 21)), value: bytesToBigint(b.subarray(o + 21, o + 53)), data: bytesToHex(b.subarray(o + 85, end)) });
    o = end;
  }
  return out;
}

const show = (a) => (a ? toChecksumAddress(a) : null);

/** claimParams for display: anyone can put 2 KiB there, so only the start is shown, next to the real length. */
const showClaimParams = (hex) => ({
  claimParams: hex.length > 2 + 2 * MAX_SHOWN_BYTES ? hex.slice(0, 2 + 2 * MAX_SHOWN_BYTES) + '... (truncated)' : hex,
  claimParamsBytes: String((hex.length - 2) / 2),
});

/** Arguments by name: a proof is reported by its length only, a salt not at all. Free text from the chain is sanitised, as for createBond. */
function summariseArgs(inputs, values) {
  const args = {};
  inputs.forEach((input, i) => {
    const v = values[i];
    if (input.name === 'proof') args.proofBytes = String((v.length - 2) / 2);
    else if (input.name === 'claimParams') Object.assign(args, showClaimParams(v));
    else if (input.type === 'string') args.metadataRef = sanitizeLine(v, 200);
    else if (input.name !== 'salt') args[input.name] = input.type === 'address' ? show(v) : v.toString();
  });
  return args;
}

/** Describe one call. Arguments are summarised; proofs and salts are never reproduced. */
function describeCall(to, data, value, registry) {
  const name = SELECTORS.get(data.slice(0, 10)) || null;
  const toRegistry = to === registry;
  const call = { name, to: show(to), value: value.toString(), toRegistry, kind: 'other', args: {} };
  const ext = toRegistry ? undefined : EXTENSION_SELECTORS.get(data.slice(0, 10));
  if (ext) {
    // The escrow and the registry share the selectors of withdrawEth and withdrawShares: sent anywhere but to the configured registry it is
    // read as the escrow's, and the note says that the contract is not verified.
    call.name = `${ext.contract}.${ext.item.name}`;
    call.kind = EXTENSION_KIND;
    try {
      call.args = summariseArgs(ext.item.inputs, decode(ext.item.inputs, '0x' + data.slice(10)));
    } catch (_) {
      if (!isReveal(call)) Object.assign(call, { name: null, kind: 'undecodable' });
    }
    return call;
  }
  if (!name) {
    call.kind = toRegistry ? 'unknown-registry-call' : 'other';
    return call;
  }
  if (name !== 'approve' && !toRegistry) {
    call.name = null; // same selector, another contract: say nothing about registry effects
    return call;
  }
  let values;
  try {
    values = decode(WRITE_ABI[name].inputs, '0x' + data.slice(10));
  } catch (_) {
    call.kind = 'undecodable';
    call.name = null; // unreadable arguments: claim nothing about what it did
    return call;
  }
  if (name === 'approve') {
    if (values[0] !== registry) {
      call.name = null;
      return call;
    }
    call.kind = 'approve';
    call.args = { spender: show(values[0]), amount: values[1].toString() };
    return call;
  }
  call.kind = 'registry';
  if (name === 'createBond') {
    const c = values[0];
    call.args = {
      vault: show(c.vault), verifier: show(c.verifier),
      ...showClaimParams(c.claimParams), specHash: c.specHash, metadataRef: sanitizeLine(c.metadataRef, 200),
      assets: c.assets.toString(), minShares: c.minShares.toString(), unbondingPeriod: c.unbondingPeriod.toString(),
      trancheBps: c.trancheBps.toString(), commitDepositWei: c.commitDepositWei.toString(),
    };
    return call;
  }
  call.args = summariseArgs(WRITE_ABI[name].inputs, values);
  return call;
}

/** The calls a transaction carries: direct, or inside a Safe execTransaction (optionally a MultiSend batch). */
export function decodeTransaction(tx, registry) {
  if (tx.to === null) return { via: 'create', safe: null, calls: [] };
  if (tx.to !== registry && tx.input.slice(0, 10) === selector(SAFE_EXEC)) {
    try {
      const v = decode(SAFE_EXEC.inputs, '0x' + tx.input.slice(10));
      const [to, value, data, operation] = v;
      let inner = [{ operation: Number(operation), to, value, data }];
      let via = 'safe';
      if (operation === 1n && data.slice(0, 10) === selector(MULTISEND)) {
        inner = unpackMultiSend(decode(MULTISEND.inputs, '0x' + data.slice(10))[0]);
        via = 'safe-multisend';
      }
      // A delegatecall runs foreign code as the Safe: never present it as a registry call.
      const calls = inner.map((c) => (c.operation === 0 ? describeCall(c.to, c.data, c.value, registry) : { name: null, kind: 'delegatecall', to: show(c.to), value: c.value.toString(), toRegistry: false, args: {} }));
      return { via, safe: show(tx.to), calls };
    } catch (_) {
      /* not a Safe call after all: describe it as it stands */
    }
  }
  return { via: 'direct', safe: null, calls: [describeCall(tx.to, tx.input, tx.value, registry)] };
}

/* ------------------------------------------------------------------ wording */

/** What a SUCCEEDED call does and does not mean. */
export const MEANING = Object.freeze({
  createBond: 'The bond exists. That does not mean its claim is true: it only means collateral now stands behind it.',
  approve: 'The registry may now pull up to this amount of the token. No collateral moved yet.',
  topUp: 'Collateral was added to the bond.',
  harvestYield: 'Recognised yield was moved to the claimant share credit; pull it with withdrawShares.',
  skimYield: 'The protocol fee accounting ran; a fee is only charged when there is recognised yield.',
  initiateUnbond: 'Unbonding started and cannot be undone. The bond stays slashable until it is settled.',
  settle: 'The bond is closed and the shares are credited to the claimant. Ending unfalsified does not prove the claim was true.',
  withdrawShares: 'The shares were sent to the recipient.',
  withdrawEth: 'The ETH was sent to the recipient.',
  sweepFees: 'Accrued fee shares were pushed to the fee sink.',
  commitChallenge: 'A commitment was posted. This is NOT a falsification: nothing is proven or slashed unless a later revealAndFalsify succeeds.',
  resolveCommit: 'The unrevealed commit was closed: its deposit was either credited back or burned. It falsified nothing.',
  revealAndFalsify: 'The registry accepted the proof: the bond verifier returned true and the bond is FALSIFIED under that verifier.',
});

const SUMMARY = {
  'not-found': 'Not found: no endpoint knows this hash.',
  pending: 'Pending: sent, not yet in a block.',
  disagree: 'The RPC endpoints disagree about this transaction.',
  reorged: 'Reorged: the block that held this transaction is no longer part of the chain.',
  'wrong-chain': 'Wrong chain.',
};

const NEXT = {
  'not-found': 'Check the hash and that your wallet sent it on the expected chain. If it was just sent, or went through a private relay, it is invisible until it spreads or is mined: refresh later.',
  pending: 'Wait, then refresh. If it stays pending, use your wallet to speed it up or cancel it (a replacement gets a new hash).',
  disagree: 'Do not rely on either answer. Refresh in a minute; if it persists, replace the endpoint that is behind or wrong.',
  reorged: 'Wait and refresh: it is usually mined again. Check in your wallet that it is still queued before sending anything new.',
  'wrong-chain': 'Point the RPC endpoint at the expected chain, or correct the chain id in the connection settings.',
};

/* ------------------------------------------------------------------ classification */

/** Why a call without its event is not taken as done. `wrapped`: it was sent through a Safe. */
function unprovenNote(name, wrapped, registry) {
  if (name === 'skimYield') return 'skimYield emits nothing when there is no fee to charge, so a successful skim can be silent: its effect is unconfirmed.';
  if (name === 'approve') return `${wrapped ? 'The wrapper reports success' : 'The transaction succeeded'} but the token emitted no matching Approval: do not treat this as an allowance.`;
  if (wrapped) return `The wrapper reports success but the registry emitted nothing matching ${name}: do not treat this as a registry action.`;
  return `The transaction succeeded but the configured registry ${show(registry)} emitted nothing matching ${name}: do not treat this as a registry action. A call to an address without code succeeds too, so check the registry address and the chain.`;
}

/** The same for a pool call: `event` is what the contract at that address did not emit. */
const unprovenPoolNote = (c, wrapped, event) => `${wrapped ? 'The wrapper reports success' : 'The transaction succeeded'} but ${c.to} emitted no matching ${event}: do not treat ${c.name} as done. A call to an address without code succeeds too, so check the address and the chain.`;

/** What two endpoints must agree on. */
function fingerprint(o) {
  const t = o.tx;
  const r = o.receipt;
  const logs = r ? r.logs.map((l) => [l.address, ...l.topics].join()).join(';') : '';
  return [o.kind, t ? [t.from, t.to, t.value, t.input].join() : '', r ? [r.blockHash, r.status, r.from, r.to].join() : '', logs].join('|');
}

/** Merge what the answering endpoints saw into one observation, or 'disagree'. */
function merge(seen, notes) {
  const wrong = seen.find((o) => o.kind === 'wrong-chain');
  if (wrong) return wrong;
  if (seen.length === 1) return seen[0];
  const [a, b] = seen;
  const unmined = ['pending', 'not-found'];
  if (a.kind !== b.kind && unmined.includes(a.kind) && unmined.includes(b.kind)) {
    notes.push('Only one of the two endpoints has this pending transaction.');
    return { ...(a.kind === 'pending' ? a : b), oneSided: true };
  }
  const withTx = a.tx && b.tx;
  const same = a.kind === b.kind && (withTx || !a.receipt ? fingerprint(a) === fingerprint(b) : fingerprint({ ...a, tx: null }) === fingerprint({ ...b, tx: null }));
  if (!same) return { kind: 'disagree', detail: `one endpoint says ${a.kind}, the other ${b.kind}` + (a.kind === b.kind ? ' with different transaction or block data' : '') };
  const out = a.tx ? a : b;
  if (!a.receipt) return out;
  if (!withTx && out.tx) notes.push('Only one of the two endpoints returned the transaction itself: the decoded call is not cross-checked.');
  return {
    ...out,
    oneSided: !withTx && !!out.tx,
    blockUnconfirmed: a.blockUnconfirmed || b.blockUnconfirmed,
    confirmations: a.confirmations < b.confirmations ? a.confirmations : b.confirmations,
  };
}

/** Reason for a mined revert: the node's own, else an eth_call replay at that block (not the exact original state). */
async function revertReason(rpc, o, extension) {
  const abi = extension ? [...REGISTRY_ERRORS, ...EXTENSION_ERRORS, ...HUNT_ESCROW_ERRORS] : REGISTRY_ERRORS;
  if (o.receipt.revertData) return { text: describeRevert(o.receipt.revertData, abi), replayed: false };
  if (!o.tx || o.tx.to === null) return null;
  const call = { from: o.tx.from, to: o.tx.to, data: o.tx.input, value: '0x' + o.tx.value.toString(16), gas: '0x' + o.tx.gas.toString(16) };
  try {
    await rpc.request('eth_call', [call, '0x' + o.receipt.blockNumber.toString(16)]);
  } catch (e) {
    if (e instanceof RpcError && e.kind === 'revert') return { text: e.data ? describeRevert(e.data, abi) : sanitizeLine(e.message, 120), replayed: true };
  }
  return null;
}

/**
 * @param {object} p
 * @param {Array<{request: Function, chainId: Function}>} p.clients one or two RpcClient-like endpoints
 * @param {string} p.hash transaction hash
 * @param {string} p.registry configured registry address
 * @param {bigint} p.chainId expected chain id
 * @param {number} [p.confirmations] target (capped)
 * @param {object} [p.previous] the last result for this hash: a mined transaction that vanishes is reported as reorged
 * @returns {Promise<object>} JSON-safe status (integers as decimal strings). `unconfirmed` is false whenever `unconfirmedReason` is
 *   null; else that is 'chain-mismatch', 'transaction-not-returned', 'safe-silent' or 'no-event'
 */
export async function checkTransaction({ clients, hash, registry, chainId, confirmations, previous = null }) {
  const h = parseTxHash(hash);
  if (!h) throw new TxStatusError('Transaction hash must be 0x followed by 64 hex characters.');
  if (!isAddress(registry) || typeof chainId !== 'bigint') throw new TxStatusError('A registry address and chain id are required.');
  const target = parseConfirmations(confirmations);
  if (target === null) throw new TxStatusError('Confirmations must be a positive integer.');
  if (!Array.isArray(clients) || clients.length < 1 || clients.length > 2) throw new TxStatusError('One or two RPC endpoints are required.');
  const reg = registry.toLowerCase();

  const settled = await Promise.allSettled(clients.map((c) => observe(c, h, chainId)));
  const seen = settled.filter((s) => s.status === 'fulfilled').map((s) => s.value);
  if (seen.length === 0) throw settled[0].reason;
  const notes = [];
  settled.forEach((s, i) => {
    if (s.status === 'rejected') notes.push(`Endpoint ${i + 1} could not be read (${sanitizeLine(String(s.reason?.message || 'error'), 120)}): this answer is from one endpoint only.`);
  });
  let o = merge(seen, notes);
  // The last block it was seen mined in outlives answers that carry none (a disagreement, say).
  const before = previous && previous.hash === h ? (previous.lastMined ?? null) : null;
  if (before && (o.kind === 'pending' || o.kind === 'not-found')) {
    notes.push(`It was seen in block ${before.blockNumber} before and is not there now.`);
    o = { ...o, kind: 'reorged', lost: before };
  }

  const crossChecked = clients.length === 2 && seen.length === 2 && o.kind !== 'disagree' && !o.oneSided;
  const res = {
    hash: h, state: o.kind, confirmations: null, target, final: false, crossChecked, endpoints: clients.length,
    blockNumber: o.receipt ? o.receipt.blockNumber.toString() : (o.lost?.blockNumber ?? null), blockHash: o.receipt?.blockHash ?? o.lost?.blockHash ?? null,
    from: show(o.tx?.from ?? o.receipt?.from), to: show(o.tx?.to ?? o.receipt?.to ?? null),
    via: null, safe: null, calls: [], bondId: null, revertReason: null, summary: SUMMARY[o.kind] || '', meaning: [], notes, next: NEXT[o.kind] || '',
    unconfirmed: false, unconfirmedReason: null, lastMined: before,
  };
  const doubt = (reason) => Object.assign(res, { unconfirmed: true, unconfirmedReason: reason });
  if (o.kind === 'wrong-chain') res.summary = `Wrong chain: an endpoint reports chain ${o.chain}, expected ${chainId}.`;
  if (o.kind === 'disagree') res.notes.push(o.detail);
  // Either endpoint can contradict the configured chain: the two are not compared on this field.
  const otherChain = o.tx ? seen.map((s) => s.tx?.chainId ?? null).find((id) => id !== null && id !== chainId) : undefined;
  if (otherChain !== undefined) res.notes.push(`The endpoint reports this transaction for chain ${otherChain}, not ${chainId}.`);
  /** Last word on a transaction of another chain: neither waiting nor the bond settles which of the two is wrong. */
  const finish = () => {
    if (otherChain === undefined) return res;
    doubt('chain-mismatch');
    res.summary += ' But the endpoint contradicts the configured chain: it reports this transaction for another one.';
    res.next = 'Do not rely on this answer: use another RPC endpoint, or correct the chain id in the connection settings.';
    return Object.assign(res, { meaning: [], bondId: null });
  };

  if (o.tx) {
    const d = decodeTransaction(o.tx, reg);
    Object.assign(res, { via: d.via, safe: d.safe, calls: d.calls });
    const extensions = [...new Set(d.calls.filter(onExtension).map((c) => c.name))];
    if (extensions.length) {
      res.notes.push(`Named by selector only: ${extensions.join(', ')}. This client does not verify that the contract there is genuine, and any contract can carry the same selector. Do not read its status as anything about a bond.`);
      for (const n of ['withdrawEth', 'withdrawShares']) if (extensions.includes('HuntCommitEscrow.' + n)) res.notes.push(`A PopperRegistry has a ${n} with the same selector: if the target is another registry, this is a plain credit withdrawal there.`);
    } else if (!d.calls.some(onRegistry)) {
      res.notes.push(`Not a call this client recognises on the configured registry ${show(reg)}. Do not read its status as anything about a bond.`);
    }
    if (o.kind === 'pending' && d.calls.some(isReveal)) {
      res.notes.push('This pending reveal exposes the proof and salt to anyone watching the mempool that holds it.');
    }
  } else if (o.receipt) {
    res.notes.push('The endpoint did not return the transaction itself, so the call could not be decoded.');
  }
  const reveals = res.calls.some(isReveal) || !!before?.reveal;
  if (o.receipt) res.lastMined = { blockNumber: res.blockNumber, blockHash: res.blockHash, reveal: reveals };
  const exposed = () => {
    if (!reveals) return;
    res.notes.push('The proof and salt in this transaction are now public. If your commit is still in its reveal window, fix the cause and reveal again immediately.');
  };

  if (!o.receipt || !['succeeded', 'reverted'].includes(o.kind)) {
    if (o.kind === 'reorged') exposed();
    return finish();
  }

  res.confirmations = o.confirmations.toString();
  const enough = o.confirmations >= BigInt(target);
  res.final = enough && !o.blockUnconfirmed && (clients.length === 1 || crossChecked);
  if (o.blockUnconfirmed) res.notes.push(`An endpoint could not return block ${res.blockNumber}, so it is not confirmed as part of the chain yet.`);

  // A Safe's outer transaction can succeed while the call inside it failed: its own event says which.
  let safeFailed = false;
  let safeUnknown = false;
  if (res.safe && o.kind === 'succeeded') {
    const own = o.receipt.logs.filter((l) => l.address === o.tx.to);
    safeFailed = own.some((l) => l.topics[0] === SAFE_FAILURE);
    safeUnknown = !safeFailed && !own.some((l) => l.topics[0] === SAFE_SUCCESS);
  }
  if (res.safe) res.notes.push('Read from the Safe calldata and its own event; this client does not verify that the sending contract is a genuine Safe.');
  if (safeFailed) {
    res.state = 'reverted';
    res.revertReason = 'The Safe executed the transaction but the call inside it failed (ExecutionFailure); no registry change.';
  }

  let onlyPools = false; // every call without its event is a pool call, and none a reveal
  const depth = `${res.confirmations} of ${target} confirmations`;
  if (res.state === 'succeeded') {
    const missing = new Set(); // the calls whose event is not there
    let proven = [];
    let created = null;
    let matched = [];
    if (!safeUnknown) {
      // Status success is not enough, direct or wrapped: any contract can accept this calldata, and an address without code always does.
      const expected = res.calls.map((c) => expectedEvent(c, res.safe ? o.tx.to : o.receipt.from, reg));
      matched = matchEffects(expected, o.receipt.logs);
      proven = res.calls.filter((c, i) => matched[i] && onRegistry(c));
      res.calls.forEach((c, i) => {
        if (isEscrow(c) && !isReveal(c)) res.notes.push(`${c.name} emits no event: there is no event to check, so this rests on the status alone.`);
        if (!expected[i] || matched[i]) return;
        missing.add(c);
        res.notes.push(onExtension(c) ? unprovenPoolNote(c, !!res.safe, expected[i].events[0]) : unprovenNote(c.name, !!res.safe, reg));
      });
      created = matched[res.calls.findIndex((c, i) => c.name === 'createBond' && matched[i])] ?? null;
    }
    // A contract that is not verified can accept a reveal and do nothing. Only the configured registry's own event shows a
    // falsification, and one event answers for one reveal.
    if (!safeUnknown) {
      const falsified = o.receipt.logs.filter((l) => l.address === reg && l.topics[0] === TOPIC.BondFalsified && l.topics.length === 3 && !matched.includes(l));
      for (const c of res.calls.filter((x) => onExtension(x) && isReveal(x))) {
        const log = falsified.shift();
        if (log) res.notes.push(`The configured registry reports bond #${BigInt(log.topics[1])} as FALSIFIED in this transaction.`);
        else {
          missing.add(c);
          res.notes.push(`${c.name} was accepted but the configured registry reports no falsification: do not treat this as a win.`);
        }
      }
    }
    if (safeUnknown) doubt('safe-silent');
    else if (missing.size) doubt('no-event');
    else if (!o.tx) doubt('transaction-not-returned');
    if (!o.tx) {
      // Only the receipt was read. Its target may be a Safe whose inner call failed: the log says so even without the calldata.
      const failure = o.receipt.logs.some((l) => l.address === o.receipt.to && l.topics[0] === SAFE_FAILURE);
      res.summary = `Mined with status success, ${depth}, but no endpoint returned the transaction itself: what it did could not be read.`
        + (failure ? ' Its target emitted ExecutionFailure: if it is a Safe, the call inside failed and changed nothing.' : '');
    } else if (safeUnknown) res.summary = `Mined with status success, ${depth}, but the Safe did not report the result of its inner call.`;
    else if (missing.size) res.summary = `Mined with status success, ${depth}, but the effect of ${missing.size} of its calls is not shown by any event.`;
    else res.summary = `Succeeded, ${depth}.`;
    res.meaning = o.oneSided ? [] : proven.map((c) => MEANING[c.name]);
    if (created && !o.oneSided) res.bondId = BigInt(created.topics[1]).toString();
    if (res.unconfirmed) exposed();
    onlyPools = missing.size > 0 && [...missing].every((c) => onExtension(c) && !isReveal(c));
  } else {
    res.summary = `Reverted, ${depth}. Nothing it tried to change on chain happened; gas was still spent.`;
    if (!safeFailed) {
      const why = await revertReason(clients[settled.findIndex((s) => s.status === 'fulfilled')], o, res.calls.some(onExtension));
      if (why) {
        res.revertReason = why.text;
        if (why.replayed) res.notes.push('The reason comes from replaying the call at that block and may differ from the original failure.');
      } else {
        res.notes.push('The revert reason is not available from this endpoint.');
      }
      if (o.tx && o.receipt.gasUsed >= o.tx.gas) res.notes.push('It used its whole gas limit: probably out of gas. Raise the limit to the suggested value.');
    }
    exposed();
  }
  if (!enough) res.next = 'Wait for more confirmations before relying on this: a short reorganisation can still remove it.';
  else if (o.blockUnconfirmed) res.next = 'Refresh until the endpoint returns the block before relying on this.';
  else if (!res.final) res.next = 'The two endpoints did not both confirm this transaction: refresh until they do before relying on it.';
  else if (res.state === 'reverted') res.next = 'Fix the cause (bond state, signer, deposit, allowance or gas limit) before building a new transaction.';
  else if (res.unconfirmedReason === 'transaction-not-returned') res.next = 'Do not rely on it: try another RPC endpoint, or check the bond itself.';
  else if (onlyPools) res.next = 'Check the address, then read the pool or escrow itself before relying on this transaction.';
  else if (res.unconfirmed) res.next = 'Check the bond itself before relying on this transaction.';
  else if (!res.calls.some((c) => !isUnknown(c))) res.next = `This client does not recognise the call: a status of success means only that it did not revert. Check the contract it ${res.via === 'create' ? 'created' : 'was sent to'}; this says nothing about a bond.`;
  else if (res.calls.some(isUnknown)) res.next = `This client does not recognise ${res.calls.filter(isUnknown).length} of its calls: check the contract each of those was sent to, and reload the bond or read the pool for the others.`;
  else if (res.calls.some(onExtension)) res.next = 'Read the pool or escrow itself before relying on this: only its own state shows what the call did.';
  else res.next = 'Nothing else to do for this transaction. Reload the bond to see its current state.';
  return finish();
}
