// block-anchor.js - carry trust from ONE recent block hash back to an older one. Pure, no I/O.
//
// A certificate (certificate.js) is checked against the hash of the block it was made at. A reader who only trusts a newer block
// hash can get the older one from here and pass it to verifyCertificate as trustedBlockHash. Two independent ways:
//
//   parent chain      every header names the hash of the block before it, so a run of headers from the trusted block down to the
//                     older one proves the older hash. Nothing else is assumed, and it works on any chain whose header shape
//                     decodeHeader knows.
//   history contract  EIP-2935 chains keep recent block hashes in the storage of a system contract. An account proof and a
//                     storage proof at the trusted block then prove one of them, without the headers in between.
//
// Nothing supplied with the proof is trusted, only the block hash the reader brings. A wrong or reorged trusted hash gives a
// wrong or reorged result: finality and chain id cannot be read from a header, so the reader has to judge both. An older block
// hash also says nothing about any bond by itself, and a proven bond state is not proof that the claim behind it is true.
//
// In no audit wave: needs an owner decision before real use. Licence: MIT.

import { BytesError, hexToBytes, isHexN, bigintToBytes, bytesToHex } from './bytes.js';
import { keccak256Hex } from './keccak.js';
import { RlpError } from './rlp.js';
import { MptError, MAX_NODE_BYTES, MAX_PROOF_NODES, verifyAccountProof, verifyStorageProof } from './mpt.js';
import { CertificateError, canonicalJson, decodeHeader } from './certificate.js';

export const ANCHOR_FORMAT = 'popper-block-anchor/v1';

/**
 * Longest header list, trusted block included: 8191 steps back. On a chain with 2 second blocks that is 16,382 seconds, about
 * 4 hours 33 minutes. For a longer distance check several anchors in a row, each one from the hash the one before it derived.
 */
export const MAX_ANCHOR_HEADERS = 8192;
/** Same limit as certificate.js puts on one header; real ones are about 600 bytes. */
export const MAX_ANCHOR_HEADER_BYTES = 16 * 1024;
/** Hex characters of all headers together: a full list still has room for about 1 KB per header. */
export const MAX_ANCHOR_HEADER_CHARS = 16 * 1024 * 1024;
/** Largest anchor file text: the headers plus quotes, commas and a pretty printer's whitespace. */
export const MAX_ANCHOR_CHARS = MAX_ANCHOR_HEADER_CHARS + 256 * 1024;

/**
 * `code`, parent chain: EMPTY, TOO_LONG (list or total size), HASH (the first header is not the trusted block), LINK (a header is
 * not the parent of the one before it), NUMBER (block numbers do not go down by exactly one), RLP (not a known header).
 * History contract: HASH, RLP, WINDOW, PROOF, ACCOUNT, CODE, NOT_STORED. Anchor files: FORMAT, MISMATCH. Any of them: INPUT.
 */
export class AnchorError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'AnchorError';
    this.code = code;
  }
}
const fail = (code, message) => {
  throw new AnchorError(code, message);
};

/** Run `body`; a check that does not hold becomes {ok: false, code, message}, a bug in this file still throws. */
function guarded(body) {
  try {
    return body();
  } catch (e) {
    if (e instanceof AnchorError) return { ok: false, code: e.code, message: e.message };
    throw e;
  }
}

const isHash = (v) => typeof v === 'string' && v.length === 66 && isHexN(v, 32);

function trustedHash(v) {
  if (!isHash(v)) fail('INPUT', 'the trusted block hash must be 32 bytes of 0x hex');
  return v.toLowerCase();
}

function headerBytes(hex, where) {
  // The length is checked first, so no pattern ever runs over an unbounded string.
  if (typeof hex !== 'string' || hex.length > 2 + 2 * MAX_ANCHOR_HEADER_BYTES) fail('RLP', `${where} is not a hex string of a sane size`);
  try {
    return hexToBytes(hex);
  } catch (e) {
    if (e instanceof BytesError) fail('RLP', `${where} is not 0x hex`);
    throw e;
  }
}

function readHeader(raw, where) {
  try {
    return decodeHeader(raw);
  } catch (e) {
    if (e instanceof RlpError || e instanceof CertificateError) fail('RLP', `${where} is not a block header of a known shape`);
    throw e;
  }
}

/* ------------------------------------------------------------------ parent chain */

/**
 * Follow parentHash from the trusted block down to an older one.
 * @param {{trustedBlockHash: string, headers: string[]}} input RLP headers as 0x hex, newest (the trusted block) first
 * @returns {{ok: true, kind: 'PARENT_CHAIN', blockHash: string, blockNumber: bigint, depth: number, from: {number: bigint, hash: string}}
 *   | {ok: false, code: string, message: string}} the oldest header of the list. A list of one is the trusted block itself, depth 0.
 */
export function deriveByParentChain({ trustedBlockHash, headers } = {}) {
  return guarded(() => {
    const trusted = trustedHash(trustedBlockHash);
    if (!Array.isArray(headers)) fail('INPUT', 'headers must be a list');
    if (headers.length === 0) fail('EMPTY', 'the header list is empty');
    if (headers.length > MAX_ANCHOR_HEADERS) fail('TOO_LONG', `more than ${MAX_ANCHOR_HEADERS} headers; use several shorter anchors in a row`);
    let chars = 0;
    for (const h of headers) chars += typeof h === 'string' ? h.length : 0;
    if (chars > MAX_ANCHOR_HEADER_CHARS) fail('TOO_LONG', 'the headers are too large in total');

    let expected = trusted;
    let from = null;
    let number = null;
    for (let i = 0; i < headers.length; i++) {
      const raw = headerBytes(headers[i], `header ${i}`);
      if (keccak256Hex(raw) !== expected) {
        if (i === 0) fail('HASH', 'the first header does not hash to the trusted block hash');
        fail('LINK', `header ${i} is not the parent of the header before it`);
      }
      const header = readHeader(raw, `header ${i}`);
      if (number !== null && header.number !== number - 1n) fail('NUMBER', `the block number of header ${i} is not one below the header before it`);
      number = header.number;
      from ??= { number, hash: trusted };
      if (i < headers.length - 1) expected = header.parentHash;
    }
    return { ok: true, kind: 'PARENT_CHAIN', blockHash: expected, blockNumber: number, depth: headers.length - 1, from };
  });
}

/* ------------------------------------------------------------------ EIP-2935 history contract */

/** HISTORY_STORAGE_ADDRESS, EIP-2935 "Specification" (parameter table). */
export const HISTORY_CONTRACT = '0x0000f90827f1c53a10cb7a02335b175320002935';
/** HISTORY_SERVE_WINDOW, EIP-2935 "Specification" (parameter table): slots in the ring, and blocks it reaches back. */
export const HISTORY_WINDOW = 8191n;
/**
 * keccak256 of the 83 bytes of runtime code in EIP-2935 "Deployment" (the `input` field without its 9 byte constructor). Offered
 * for comparison only. deriveByHistoryContract never falls back to it: the caller has to say which code it expects.
 */
export const HISTORY_SPEC_CODE_HASH = '0x6e49e66782037c0555897870e29fa5e552daf4719552131a0abce779daec0a5d';

/** Slot of block `number`: EIP-2935 "set" stores the parent hash at `block.number-1 % HISTORY_SERVE_WINDOW`. */
export const historySlot = (number) => number % HISTORY_WINDOW;

function proofNodes(list, where) {
  if (!Array.isArray(list) || list.length > MAX_PROOF_NODES) fail('INPUT', `${where} must be a list of at most ${MAX_PROOF_NODES} trie nodes`);
  return list.map((n) => {
    if (typeof n !== 'string' || n.length > 2 + 2 * MAX_NODE_BYTES) fail('INPUT', `${where} has a node that is not a hex string of a sane size`);
    try {
      return hexToBytes(n);
    } catch (e) {
      if (e instanceof BytesError) fail('INPUT', `${where} has a node that is not 0x hex`);
      throw e;
    }
  });
}

function proven(where, check) {
  try {
    return check();
  } catch (e) {
    if (e instanceof MptError || e instanceof RlpError) fail('PROOF', `the ${where} proof does not hold at the trusted block`);
    throw e;
  }
}

/**
 * Read an older block hash out of the EIP-2935 history contract as it stood at the trusted block.
 *
 * WHETHER THE TARGET CHAIN RUNS THIS SYSTEM CONTRACT IS FOR THE READER TO CHECK. The proof shows what is stored at the address,
 * not that the chain's rules put it there: that takes a chain that has activated EIP-2935 unchanged. Some chains use another
 * window or another code at the same address. That is why `expectedHistoryCodeHash` is required and has to come from the reader's
 * own source for that chain, never from the proof. If in doubt use deriveByParentChain, which needs no such assumption.
 *
 * At trusted block B the ring holds B-1 down to B-8191 (EIP-2935 "Block processing": block B writes the hash of B-1 before its
 * transactions). Anything else is refused, because its slot already belongs to a newer block.
 * @param {{trustedBlockHash: string, headerRlp: string, targetBlockNumber: bigint, expectedHistoryCodeHash: string,
 *   accountProof: string[], storageProof: string[]}} input headerRlp is the trusted block's header; the proofs are the node lists
 *   of an EIP-1186 answer for HISTORY_CONTRACT and historySlot(targetBlockNumber) at the trusted block
 * @returns same shape as deriveByParentChain, with kind 'HISTORY_CONTRACT'
 */
export function deriveByHistoryContract({ trustedBlockHash, headerRlp, targetBlockNumber, expectedHistoryCodeHash, accountProof, storageProof } = {}) {
  return guarded(() => {
    const trusted = trustedHash(trustedBlockHash);
    if (typeof targetBlockNumber !== 'bigint' || targetBlockNumber < 0n) fail('INPUT', 'the target block number must be a non-negative bigint');
    if (!isHash(expectedHistoryCodeHash)) fail('INPUT', 'the expected code hash of the history contract is required (32 bytes of 0x hex)');
    const accountNodes = proofNodes(accountProof, 'accountProof');
    const storageNodes = proofNodes(storageProof, 'storageProof');

    const raw = headerBytes(headerRlp, 'the trusted header');
    if (keccak256Hex(raw) !== trusted) fail('HASH', 'the header does not hash to the trusted block hash');
    const { number, stateRoot } = readHeader(raw, 'the trusted header');
    if (targetBlockNumber >= number || number - targetBlockNumber > HISTORY_WINDOW) {
      fail('WINDOW', `the target must be 1 to ${HISTORY_WINDOW} blocks before the trusted block`);
    }

    const account = proven('account', () => verifyAccountProof(stateRoot, HISTORY_CONTRACT, accountNodes));
    if (account === null) fail('ACCOUNT', 'this chain has no history contract at the trusted block');
    if (account.codeHash !== expectedHistoryCodeHash.toLowerCase()) fail('CODE', 'the history contract does not have the expected code');
    const value = proven('storage', () => verifyStorageProof(account.storageHash, historySlot(targetBlockNumber), storageNodes));
    if (value === 0n) fail('NOT_STORED', 'the history contract holds no hash for the target block (it may be older than the activation)');
    return {
      ok: true, kind: 'HISTORY_CONTRACT', blockHash: bytesToHex(bigintToBytes(value, 32)), blockNumber: targetBlockNumber,
      depth: Number(number - targetBlockNumber), from: { number, hash: trusted },
    };
  });
}

/** JSON-safe note on where a derived block hash came from, for a verification report. Takes a result with ok: true. */
export function anchorSource(result) {
  if (result?.ok !== true) fail('INPUT', 'only a successful derivation has a source');
  return { kind: result.kind, fromNumber: result.from.number.toString(), fromHash: result.from.hash, depth: result.depth };
}

/* ------------------------------------------------------------------ anchor file */

const FIELDS = Object.freeze({ anchor: ['chainId', 'format', 'from', 'headers', 'to'], block: ['hash', 'number'] });
const UINT = /^(?:0|[1-9][0-9]{0,19})$/;

function exactFields(o, fields, where) {
  if (o === null || typeof o !== 'object' || Array.isArray(o)) fail('FORMAT', `${where} must be an object`);
  if (Object.keys(o).sort().join() !== fields.join()) fail('FORMAT', `${where} must have exactly these fields: ${fields.join(', ')}`);
}
function uint64(v, where) {
  if (typeof v !== 'string' || !UINT.test(v) || BigInt(v) >> 64n !== 0n) fail('FORMAT', `${where} must be a decimal string below 2^64`);
  return BigInt(v);
}
function readBlock(o, where) {
  exactFields(o, FIELDS.block, where);
  if (!isHash(o.hash) || o.hash !== o.hash.toLowerCase()) fail('FORMAT', `${where}.hash must be 32 bytes of lower-case 0x hex`);
  return { number: uint64(o.number, where + '.number'), hash: o.hash };
}

/** Parse anchor text. Same rule as certificates: canonical JSON up to whitespace, so duplicate or unsorted keys are refused. Throws AnchorError. */
export function parseAnchor(text) {
  if (typeof text !== 'string') fail('INPUT', 'anchor text expected');
  if (text.length > MAX_ANCHOR_CHARS) fail('TOO_LONG', 'the anchor file is too large');
  let value;
  try {
    value = JSON.parse(text);
  } catch (_) {
    fail('FORMAT', 'not valid JSON');
  }
  let canonical;
  try {
    canonical = canonicalJson(value);
  } catch (e) {
    if (e instanceof CertificateError) fail('FORMAT', 'only objects, lists and plain strings are allowed (integers are decimal strings)');
    throw e;
  }
  if (text.replace(/[ \t\r\n]+/g, '') !== canonical) fail('FORMAT', 'not canonical JSON: keys must be sorted and unique, strings unescaped');
  return value;
}

/** Build an anchor from headers (newest first). Throws AnchorError unless they really link up from the hash of the first one. */
export function buildAnchor({ chainId, headers }) {
  if (typeof chainId !== 'bigint' || chainId <= 0n || chainId >> 64n !== 0n) fail('INPUT', 'bad chain id');
  if (!Array.isArray(headers) || headers.length === 0) fail('EMPTY', 'the header list is empty');
  const r = deriveByParentChain({ trustedBlockHash: keccak256Hex(headerBytes(headers[0], 'header 0')), headers });
  if (!r.ok) fail(r.code, r.message);
  const block = (number, hash) => ({ hash, number: number.toString() });
  return {
    chainId: chainId.toString(), format: ANCHOR_FORMAT, from: block(r.from.number, r.from.hash),
    headers: headers.map((h) => h.toLowerCase()), to: block(r.blockNumber, r.blockHash),
  };
}

/**
 * Check a parsed anchor against a block hash the reader trusts. The result is that of deriveByParentChain plus
 * `declaredChainId`, which is only what the file says: no header carries a chain id.
 */
export function verifyAnchor(anchor, { trustedBlockHash } = {}) {
  return guarded(() => {
    exactFields(anchor, FIELDS.anchor, 'anchor');
    if (anchor.format !== ANCHOR_FORMAT) fail('FORMAT', `format must be ${ANCHOR_FORMAT}`);
    const declaredChainId = uint64(anchor.chainId, 'chainId');
    if (declaredChainId === 0n) fail('FORMAT', 'chainId must not be 0');
    const from = readBlock(anchor.from, 'from');
    const to = readBlock(anchor.to, 'to');
    const r = deriveByParentChain({ trustedBlockHash, headers: anchor.headers });
    if (!r.ok) return r;
    // After the size checks above. One set of headers has one file text, like every other hex field of the file.
    if (anchor.headers.some((h) => h !== h.toLowerCase())) fail('FORMAT', 'headers must be lower-case 0x hex');
    const same = (declared, hash, number) => declared.hash === hash && declared.number === number;
    if (!same(from, r.from.hash, r.from.number) || !same(to, r.blockHash, r.blockNumber)) fail('MISMATCH', 'from or to in the file is not what its headers prove');
    return { ...r, declaredChainId };
  });
}
