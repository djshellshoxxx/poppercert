// deploy-tx-check.mjs - read-only checks on the transaction that created a contract, and on what kind of account a fee sink is.
//   checkDeployTx    the creation of a PopperRegistry, against the pinned creation code hash (tools/verify-deployment.mjs --deploy-tx)
//   checkCreationTx  the creation of any contract, against the full creation code and arguments of the caller
//                    (tools/verify-extension.mjs --deploy-tx)
//   checkFeeSink     tools/verify-deployment.mjs --fee-sink-kind
// Every endpoint is asked and all of them must give the same answer; anything unreadable, malformed or different fails the
// check. Nothing is signed or sent.
//
// The deploy scripts have exactly two creation paths, and only these two are accepted:
//   CREATE   a contract-creation transaction whose input is creationCode ++ abi.encode(constructor arguments)
//   CREATE2  a call to the standard deterministic factory whose input is salt ++ creationCode ++ the same arguments
// A contract created any other way (a Safe, another factory, an internal call) fails here even if its code is right.
//
// In no audit wave: needs an owner decision before real use. Licence: MIT.

import { isHex, isHexN, hexToBytes, bytesToHex, bigintToBytes, concatBytes } from '../../client/js/bytes.js';
import { keccak256 } from '../../client/js/keccak.js';
import { parseQuantity, RpcError } from '../../client/js/rpc.js';
import { parseTxHash } from '../../client/js/tx-status.js';
import { describeFailure } from '../../client/js/registry.js';
import { toChecksumAddress } from '../../client/js/address.js';

export { parseTxHash };

/** Arachnid's deterministic deployment proxy, which forge uses for `new X{salt: s}` in a broadcast, and its runtime code. */
export const CREATE2_FACTORY = '0x4e59b44847b379578588920ca78fbf26c0b4956c';
export const CREATE2_FACTORY_CODE = '0x7fffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffe03601600081602082378035828234f58015156039578182fd5b8082525050506014600cf3';
export const FEE_SINK_KINDS = Object.freeze(['eoa', 'contract']);

const MAX_INPUT_CHARS = 2 + 2 * 256 * 1024;
const ARG_NAMES = ['FEE_SINK', 'MIN_COMMIT_DEPOSIT', 'MAX_COMMIT_DEPOSIT'];

const shape = (what) => new RpcError('shape', `malformed ${what} from RPC`);
const keccakHex = (bytes) => bytesToHex(keccak256(bytes));

function hexField(v, n, what) {
  if (!isHexN(v, n)) throw shape(what);
  return v.toLowerCase();
}
const optAddress = (v, what) => (v === null || v === undefined ? null : hexField(v, 20, what));

/* ------------------------------------------------------------------ pure helpers */

/** abi.encode(address, uint256, uint256) as lower-case hex without 0x. */
export function encodeConstructorArgs({ feeSink, minDeposit, maxDeposit }) {
  if (!isHexN(feeSink, 20)) throw new TypeError('feeSink must be an address');
  return '0'.repeat(24) + feeSink.slice(2).toLowerCase()
    + bytesToHex(bigintToBytes(minDeposit, 32)).slice(2) + bytesToHex(bigintToBytes(maxDeposit, 32)).slice(2);
}

/** Address a plain CREATE from `sender` at `nonce` gives: keccak256(rlp([sender, nonce]))[12:]. */
export function createAddress(sender, nonce) {
  let n = nonce.toString(16);
  if (n.length % 2) n = '0' + n;
  const nonceRlp = nonce === 0n ? '80' : nonce < 128n ? n : (0x80 + n.length / 2).toString(16) + n;
  const body = '94' + sender.slice(2) + nonceRlp;
  return '0x' + keccakHex(hexToBytes('0x' + (0xc0 + body.length / 2).toString(16) + body)).slice(26);
}

/** Address CREATE2 gives: keccak256(0xff ++ factory ++ salt ++ keccak256(initCode))[12:]. */
export function create2Address(factory, salt, initCodeHash) {
  return '0x' + keccakHex(concatBytes(hexToBytes('0xff'), hexToBytes(factory), hexToBytes(salt), hexToBytes(initCodeHash))).slice(26);
}

/**
 * Kind of account behind an eth_getCode answer. 'eoa' really means "no code at this block": an address where a contract is
 * only deployed later looks the same. An EIP-7702 account is a key whose behaviour is currently delegated to other code.
 */
export function classifyAccountCode(code) {
  if (!isHex(code)) throw shape('account code');
  const c = code.toLowerCase();
  if (c === '0x') return { kind: 'eoa', codeSize: 0 };
  if (c.startsWith('0xef0100')) {
    return { kind: 'eip7702-delegated', codeSize: (c.length - 2) / 2, delegate: c.length === 48 ? toChecksumAddress('0x' + c.slice(8)) : null };
  }
  return { kind: 'contract', codeSize: (c.length - 2) / 2, codehash: keccakHex(hexToBytes(c)) };
}

/* ------------------------------------------------------------------ reads */

async function readCreation(client, hash) {
  const [tx, r] = await Promise.all([
    client.request('eth_getTransactionByHash', [hash]),
    client.request('eth_getTransactionReceipt', [hash]),
  ]);
  if (tx === null && r === null) return null;
  if (tx === null || r === null) throw new RpcError('shape', 'the transaction is still pending, or only half of it is available');
  if (typeof tx !== 'object' || typeof r !== 'object') throw shape('transaction');
  if (hexField(tx.hash, 32, 'transaction hash') !== hash || hexField(r.transactionHash, 32, 'receipt hash') !== hash) {
    throw shape('transaction (it answered for another hash)');
  }
  if (r.status !== '0x1' && r.status !== '0x0') throw shape('receipt status');
  if (typeof tx.input !== 'string' || tx.input.length > MAX_INPUT_CHARS || !isHex(tx.input)) throw shape('transaction input');
  const out = {
    success: r.status === '0x1',
    from: hexField(tx.from, 20, 'sender'),
    to: optAddress(tx.to, 'target'),
    nonce: parseQuantity(tx.nonce, 'nonce'),
    value: parseQuantity(tx.value, 'value'),
    chainId: tx.chainId === null || tx.chainId === undefined ? null : parseQuantity(tx.chainId, 'transaction chain id'),
    input: tx.input.toLowerCase(),
    contractAddress: optAddress(r.contractAddress, 'created address'),
    block: parseQuantity(r.blockNumber, 'receipt block number'),
    blockHash: hexField(r.blockHash, 32, 'receipt block hash'),
  };
  if (hexField(r.from, 20, 'receipt sender') !== out.from || optAddress(r.to, 'receipt target') !== out.to
    || parseQuantity(tx.blockNumber, 'block number') !== out.block || hexField(tx.blockHash, 32, 'block hash') !== out.blockHash) {
    throw shape('receipt (it does not match its transaction)');
  }
  const block = await client.blockAt('0x' + out.block.toString(16));
  if (block.number !== out.block || block.hash !== out.blockHash) {
    throw new RpcError('shape', 'the receipt is not in the block the endpoint has at that height (reorg?)');
  }
  return out;
}

const describe = (rows) => rows.map((r) => (r.status === 'fulfilled' ? 'answered' : describeFailure(r.reason))).join(' / ');

/** Ask every client. {value} when all gave the same readable answer, otherwise {error}. */
async function agreed(clients, read, what) {
  if (!Array.isArray(clients) || clients.length === 0) return { error: `${what} not checked: no endpoint` };
  const rows = await Promise.allSettled(clients.map(read));
  if (rows.some((r) => r.status === 'rejected')) return { error: `${what} not checked: ${describe(rows)}` };
  const keys = rows.map((r) => JSON.stringify(r.value, (_, v) => (typeof v === 'bigint' ? v.toString() : v)));
  if (keys.some((k) => k !== keys[0])) return { error: `RPC endpoints disagree on ${what}` };
  return { value: rows[0].value };
}

/* ------------------------------------------------------------------ checks */

/**
 * The part both creation checks share: read the transaction, accept only the two creation paths, let `judgeInit` compare the init
 * code (hex without 0x, without the CREATE2 salt), and require the address that follows from the transaction to be `address`.
 * `noun` names the contract in messages.
 */
async function checkCreation({ clients, hash, address, chainId, pinnedBlock }, noun, judgeInit) {
  const fail = (...reasons) => ({ ok: false, reasons, deployment: null });
  const id = parseTxHash(hash);
  if (id === null) return fail('the deployment transaction hash is malformed');
  const got = await agreed(clients, (c) => readCreation(c, id), 'the deployment transaction');
  if (got.error) return fail(got.error);
  const tx = got.value;
  if (tx === null) return fail('no endpoint knows the deployment transaction');

  const reasons = [];
  if (!tx.success) reasons.push('the deployment transaction reverted');
  if (tx.chainId !== null && tx.chainId !== chainId) reasons.push(`the transaction was signed for chain ${tx.chainId}, not ${chainId}`);
  if (tx.block > pinnedBlock) reasons.push(`the transaction is in block ${tx.block}, after the pinned block ${pinnedBlock}`);
  if (tx.value !== 0n) reasons.push('the transaction carries a value, which the deploy script never does');

  let mode;
  let salt = null;
  let init = tx.input.slice(2);
  if (tx.to === null) {
    mode = 'CREATE';
  } else if (tx.to === CREATE2_FACTORY) {
    mode = 'CREATE2';
    salt = init.length >= 64 ? '0x' + init.slice(0, 64) : null;
    init = init.slice(64);
    const code = await agreed(clients, (c) => c.getCode(CREATE2_FACTORY, '0x' + pinnedBlock.toString(16)), 'the CREATE2 factory code');
    if (code.error) reasons.push(code.error);
    else if (code.value !== CREATE2_FACTORY_CODE) reasons.push('the CREATE2 factory address does not hold the standard factory code');
  } else {
    reasons.push('the transaction neither creates a contract directly nor calls the standard CREATE2 factory');
    return { ok: false, reasons, deployment: null };
  }

  // 1. input == [salt] ++ creation code ++ constructor arguments, nothing missing and nothing appended
  reasons.push(...judgeInit(init));

  // 2. the address follows from the transaction itself; for CREATE the receipt has to say the same
  const initHash = keccakHex(hexToBytes('0x' + init));
  const created = mode === 'CREATE' ? createAddress(tx.from, tx.nonce) : salt && create2Address(CREATE2_FACTORY, salt, initHash);
  if (mode === 'CREATE' && tx.contractAddress !== created) reasons.push('the receipt names another created address than the sender and nonce give');
  if (created !== address.toLowerCase()) {
    reasons.push(created ? `the transaction created ${toChecksumAddress(created)}, not the ${noun}` : 'the factory call is too short to hold a salt');
  }

  return {
    ok: reasons.length === 0,
    reasons,
    deployment: { txHash: id, mode, deployer: toChecksumAddress(tx.from), block: tx.block, blockHash: tx.blockHash, salt },
  };
}

/** Names of the argument words in which two equally long encodings differ. */
const differingArgs = (args, want, names) => names.filter((_, i) => args.slice(i * 64, i * 64 + 64) !== want.slice(i * 64, i * 64 + 64));

/**
 * Was `registry` created by transaction `hash`, from the pinned creation code and exactly these constructor arguments?
 * `creation` is {keccak256, size} of the creation code without arguments. `expected` is {feeSink, minDeposit, maxDeposit}.
 * @returns {Promise<{ok: boolean, reasons: string[], deployment: object|null}>}
 */
export async function checkDeployTx({ clients, hash, registry, chainId, creation, expected, pinnedBlock }) {
  return checkCreation({ clients, hash, address: registry, chainId, pinnedBlock }, 'registry', (init) => {
    const codeChars = creation.size * 2;
    if (init.length !== codeChars + 3 * 64) {
      return [`the input is not the pinned creation code plus three constructor words (${Math.floor(init.length / 2)} bytes, expected ${creation.size + 96})`];
    }
    const reasons = [];
    if (keccakHex(hexToBytes('0x' + init.slice(0, codeChars))) !== creation.keccak256.toLowerCase()) {
      reasons.push('the creation code in the transaction is not the pinned one');
    }
    const wrong = differingArgs(init.slice(codeChars), encodeConstructorArgs(expected), ARG_NAMES);
    return [...reasons, ...wrong.map((name) => `constructor argument ${name} is not the expected value`)];
  });
}

/**
 * Was the contract at `address` created by transaction `hash`, from exactly `creationCode` (0x hex) followed by exactly `args` (0x hex,
 * the ABI-encoded constructor arguments)? Every byte is compared. `argNames` only improves messages: one name per argument word, used
 * when the encoding is that many words. A pass means this constructor, with these arguments, wrote the first storage of the contract.
 * @returns {Promise<{ok: boolean, reasons: string[], deployment: object|null}>}
 */
export async function checkCreationTx({ clients, hash, address, chainId, creationCode, args = '0x', argNames = [], pinnedBlock }) {
  if (!isHex(creationCode) || creationCode.length <= 2) throw new TypeError('creationCode must be non-empty 0x hex');
  if (!isHex(args)) throw new TypeError('args must be 0x hex');
  const code = creationCode.slice(2).toLowerCase();
  const want = args.slice(2).toLowerCase();
  return checkCreation({ clients, hash, address, chainId, pinnedBlock }, 'instance', (init) => {
    if (init === code + want) return [];
    if (!init.startsWith(code)) return ['the creation code in the transaction is not the expected one'];
    if (init.length !== code.length + want.length) {
      return [`the constructor arguments in the transaction are ${Math.floor((init.length - code.length) / 2)} bytes, expected ${want.length / 2}`];
    }
    const wrong = argNames.length * 64 === want.length ? differingArgs(init.slice(code.length), want, argNames) : [];
    return wrong.length ? wrong.map((name) => `constructor argument ${name} is not the expected value`) : ['the constructor arguments in the transaction are not the expected ones'];
  });
}

/**
 * What the fee sink is at the pinned block. `expectedKind` is 'eoa', 'contract' or null. A delegated account satisfies neither.
 * @returns {Promise<{ok: boolean, reasons: string[], sink: object|null}>}
 */
export async function checkFeeSink({ clients, address, tag, expectedKind = null }) {
  const got = await agreed(clients, async (c) => classifyAccountCode(await c.getCode(address, tag)), 'the fee sink code');
  if (got.error) return { ok: false, reasons: [got.error], sink: null };
  const sink = got.value;
  const reasons = expectedKind !== null && sink.kind !== expectedKind ? [`the fee sink is ${sink.kind}, expected ${expectedKind}`] : [];
  return { ok: reasons.length === 0, reasons, sink };
}
