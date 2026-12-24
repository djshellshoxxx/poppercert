// certificate.js - portable, independently verifiable bond certificate ("popper-certificate/v1"). Pure, no I/O.
//
// A certificate is a JSON file that carries everything needed to check, offline, what a PopperRegistry stored about one bond at
// one block. The only outside input is a block hash the reader already trusts (own node, several explorers, a friend's node):
//
//   trusted block hash = keccak(headerRlp) -> state root -> account proof (registry code hash and storage root)
//     -> one storage proof per slot of the Bond struct, bondCount and claimParams -> decoded Bond
//     -> account proof of the verifier (is its code still the code pinned at creation?), optionally of the vault
//
// Every hash in that chain is recomputed here; the file, its author and whoever delivered it are not trusted. The verdict keeps
// four things apart: chain state that is PROVEN, values that are only DECLARED or cannot be proven, what the PROTOCOL says about
// the bond, and the claim itself, which no certificate can prove. It never reads as verified without a trusted block hash AND the
// registry address the reader expects: anyone can deploy a look-alike contract and prove its storage just as well. The code hash
// is only an extra check, never a substitute for the address: init code can write any storage and then return the genuine code.
//
// Canonical JSON: keys sorted, no insignificant whitespace, only objects, arrays and strings (integers are decimal strings, bytes
// are lower-case 0x hex). The certificate id is keccak256 of those bytes. Licence: MIT.

import { BytesError, hexToBytes, bytesToHex, isHex, isHexN, bigintToBytes, bytesToBigint, concatBytes, utf8ToBytes } from './bytes.js';
import { keccak256, keccak256Hex } from './keccak.js';
import { RlpError, encodeRlp, decodeRlp, uintToRlpBytes, rlpBytesToUint } from './rlp.js';
import { MptError, MAX_NODE_BYTES, MAX_PROOF_NODES, verifyAccountProof, verifyStorageProof } from './mpt.js';
import { REGISTRY_SLOTS, BOND_LAYOUT, BOND_STATES } from './storage-layout.js';
import { STATE } from './metrics.js';
import { sanitizeLine } from './format.js';

export const CERTIFICATE_FORMAT = 'popper-certificate/v1';
export const VERDICT_FORMAT = 'popper-certificate-verdict/v1';
/** PopperRegistry.MAX_CLAIM_PARAMS: longest claimParams the registry accepts. */
export const MAX_CLAIM_PARAMS = 2048;
/** Largest certificate text accepted (room for 77 slots in a trie 50 nodes deep; real files are tens to hundreds of KB). */
export const MAX_CERTIFICATE_CHARS = 4 * 1024 * 1024;
const MAX_HEADER_BYTES = 16 * 1024;
const ZERO_HASH = '0x' + '0'.repeat(64);

export const STATUS = Object.freeze({
  PROVEN: 'PROVEN', // trusted block hash, expected registry address, every proof holds
  UNKNOWN_REGISTRY: 'UNKNOWN_REGISTRY', // proofs hold under the trusted hash, but no expected registry address was given
  UNANCHORED: 'UNANCHORED', // the file is consistent with itself, but no trusted block hash was given
  INVALID: 'INVALID',
});

/** Shown with every verdict, whatever the state of the bond. */
export const CLAIM_STATEMENT =
  'This is about what a contract stored at one block, not about the claim: a bond that was not falsified is unchallenged so far, not proven true.';

/** `code`: INPUT, SCHEMA, CANONICAL, SIZE, HEADER, BLOCK_HASH, CHAIN, REGISTRY, ACCOUNT, SLOT, BOND, OPTIONS. In a verdict, RLP_* and MPT_* are proof errors. */
export class CertificateError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'CertificateError';
    this.code = code;
  }
}
const fail = (code, message) => {
  throw new CertificateError(code, message);
};

/* ------------------------------------------------------------------ canonical JSON */

// Printable ASCII without space, quote and backslash: such strings never need escaping, so every JSON library agrees on them.
const PLAIN = /^[\x21\x23-\x5b\x5d-\x7e]*$/;

/** The one canonical text of a value made of objects, arrays and plain strings. Anything else (numbers included) is refused. */
export function canonicalJson(value, depth = 0) {
  if (depth > 8) fail('CANONICAL', 'nesting too deep');
  if (typeof value === 'string') return PLAIN.test(value) ? `"${value}"` : fail('CANONICAL', 'string with a character that is not allowed');
  if (Array.isArray(value)) return '[' + value.map((v) => canonicalJson(v, depth + 1)).join(',') + ']';
  if (value === null || typeof value !== 'object') fail('CANONICAL', 'only objects, arrays and strings are allowed (integers are decimal strings)');
  return '{' + Object.keys(value).sort().map((k) => canonicalJson(k) + ':' + canonicalJson(value[k], depth + 1)).join(',') + '}';
}

/** Certificate id: keccak256 over the canonical bytes. Same bond, same block, same contents: same id, whoever exported it. */
export function certificateId(cert) {
  return keccak256Hex(utf8ToBytes(canonicalJson(cert)));
}

/**
 * Parse certificate text. Whitespace between tokens may differ from the canonical form (pretty printers, a final newline);
 * anything else that JSON.parse would silently paper over (duplicate keys, escapes, unsorted keys) is refused.
 */
export function parseCertificate(text) {
  if (typeof text !== 'string') fail('INPUT', 'certificate text expected');
  if (text.length > MAX_CERTIFICATE_CHARS) fail('SIZE', 'certificate is too large');
  let value;
  try {
    value = JSON.parse(text);
  } catch (_) {
    fail('INPUT', 'not valid JSON');
  }
  if (text.replace(/[ \t\r\n]+/g, '') !== canonicalJson(value)) fail('CANONICAL', 'not canonical JSON: keys must be sorted and unique, strings unescaped');
  return value;
}

/* ------------------------------------------------------------------ schema */

const HEX = /^0x(?:[0-9a-f]{2})*$/;
const DEC = /^(?:0|[1-9][0-9]{0,77})$/;

function shape(o, where, required, optional = []) {
  if (o === null || typeof o !== 'object' || Array.isArray(o)) fail('SCHEMA', `${where} must be an object`);
  for (const k of required) if (!Object.hasOwn(o, k)) fail('SCHEMA', `${where}.${k} is missing`);
  for (const k of Object.keys(o)) {
    if (!required.includes(k) && !optional.includes(k)) fail('SCHEMA', `${where} has an unknown field "${sanitizeLine(k, 40)}"`);
  }
}
function hexField(v, where, { size = null, max = size } = {}) {
  if (typeof v !== 'string' || v.length > 2 + 2 * max || !HEX.test(v) || (size !== null && v.length !== 2 + 2 * size)) {
    fail('SCHEMA', `${where} must be lower-case 0x hex of ${size === null ? 'at most ' + max : size} bytes`);
  }
  return v;
}
function uintField(v, where, bits) {
  if (typeof v !== 'string' || !DEC.test(v) || BigInt(v) >> BigInt(bits) !== 0n) fail('SCHEMA', `${where} must be a decimal string below 2^${bits}`);
  return BigInt(v);
}
function proofField(v, where) {
  if (!Array.isArray(v) || v.length > MAX_PROOF_NODES) fail('SCHEMA', `${where} must be a list of at most ${MAX_PROOF_NODES} trie nodes`);
  return v.map((n, i) => hexToBytes(hexField(n, `${where}[${i}]`, { max: MAX_NODE_BYTES })));
}
function accountField(o, where) {
  shape(o, where, ['accountProof', 'address', 'codeHash']);
  return {
    address: hexField(o.address, where + '.address', { size: 20 }),
    codeHash: hexField(o.codeHash, where + '.codeHash', { size: 32 }),
    proof: proofField(o.accountProof, where + '.accountProof'),
  };
}

/** Strict schema check: exact fields, exact types, everything size-capped. Returns the typed contents. */
function readCertificate(c) {
  shape(c, 'certificate', ['block', 'bondId', 'chainId', 'format', 'registry', 'registryProof', 'verifierProof'], ['vaultProof']);
  if (c.format !== CERTIFICATE_FORMAT) fail('SCHEMA', `format must be ${CERTIFICATE_FORMAT}`);
  shape(c.block, 'block', ['hash', 'headerRlp', 'number', 'timestamp']);
  const rp = c.registryProof;
  shape(rp, 'registryProof', ['accountProof', 'codeHash', 'storageHash', 'storageProof']);
  const maxSlots = 1 + BOND_LAYOUT.words + MAX_CLAIM_PARAMS / 32;
  if (!Array.isArray(rp.storageProof) || rp.storageProof.length > maxSlots) fail('SCHEMA', `registryProof.storageProof must be a list of at most ${maxSlots} slots`);
  return {
    chainId: uintField(c.chainId, 'chainId', 64),
    registry: hexField(c.registry, 'registry', { size: 20 }),
    bondId: uintField(c.bondId, 'bondId', 256),
    block: {
      number: uintField(c.block.number, 'block.number', 64),
      timestamp: uintField(c.block.timestamp, 'block.timestamp', 64),
      hash: hexField(c.block.hash, 'block.hash', { size: 32 }),
      headerRlp: hexToBytes(hexField(c.block.headerRlp, 'block.headerRlp', { max: MAX_HEADER_BYTES })),
    },
    accountProof: proofField(rp.accountProof, 'registryProof.accountProof'),
    codeHash: hexField(rp.codeHash, 'registryProof.codeHash', { size: 32 }),
    storageHash: hexField(rp.storageHash, 'registryProof.storageHash', { size: 32 }),
    slots: rp.storageProof.map((s, i) => {
      const where = `registryProof.storageProof[${i}]`;
      shape(s, where, ['key', 'proof', 'value']);
      return {
        key: BigInt(hexField(s.key, where + '.key', { size: 32 })),
        value: BigInt(hexField(s.value, where + '.value', { size: 32 })),
        proof: proofField(s.proof, where + '.proof'),
      };
    }),
    verifier: accountField(c.verifierProof, 'verifierProof'),
    vault: c.vaultProof === undefined ? null : accountField(c.vaultProof, 'vaultProof'),
  };
}

/* ------------------------------------------------------------------ block header */

// Execution-layer header fields in RLP order, by their JSON-RPC names. The last six were added by forks (London, Shanghai,
// Cancun x3, Prague) and are present or absent as a group, so only these field counts exist. A chain or a future fork with
// another shape is refused, never guessed at: extend the table once its header is specified.
const HEADER_FIELDS = [
  ['parentHash', 32], ['sha3Uncles', 32], ['miner', 20], ['stateRoot', 32], ['transactionsRoot', 32], ['receiptsRoot', 32], ['logsBloom', 256],
  ['difficulty', 'uint', 32], ['number', 'uint', 8], ['gasLimit', 'uint', 8], ['gasUsed', 'uint', 8], ['timestamp', 'uint', 8],
  ['extraData', 'any'], ['mixHash', 32], ['nonce', 8],
  ['baseFeePerGas', 'uint', 32], ['withdrawalsRoot', 32], ['blobGasUsed', 'uint', 8], ['excessBlobGas', 'uint', 8], ['parentBeaconBlockRoot', 32], ['requestsHash', 32],
];
const REQUIRED_HEADER_FIELDS = 15;
const HEADER_FIELD_COUNTS = new Set([15, 16, 17, 20, 21]);

/** Decode a header: integers as BigInt, everything else as hex. Throws unless it has one of the known shapes exactly. */
export function decodeHeader(rlp) {
  const items = decodeRlp(rlp, { maxBytes: MAX_HEADER_BYTES, maxDepth: 1, maxItems: 64 });
  if (!Array.isArray(items) || !HEADER_FIELD_COUNTS.has(items.length)) fail('HEADER', 'unknown block header shape');
  const out = {};
  items.forEach((item, i) => {
    const [name, type, width] = HEADER_FIELDS[i];
    if (type === 'uint') out[name] = rlpBytesToUint(item, width);
    else if (!(item instanceof Uint8Array) || (type !== 'any' && item.length !== type)) fail('HEADER', `block header field ${name} has the wrong size`);
    else out[name] = bytesToHex(item);
  });
  return out;
}

/** RLP of a JSON-RPC block object. The result is only a header if it hashes to the block hash; the caller must check that. */
export function encodeHeader(block) {
  const absent = (name) => block[name] === undefined || block[name] === null;
  let count = HEADER_FIELDS.length;
  while (count > REQUIRED_HEADER_FIELDS && absent(HEADER_FIELDS[count - 1][0])) count--;
  if (!HEADER_FIELD_COUNTS.has(count)) fail('HEADER', 'unknown block header shape');
  return encodeRlp(HEADER_FIELDS.slice(0, count).map(([name, type]) => {
    const v = block[name];
    if (absent(name) || typeof v !== 'string') fail('HEADER', `block header field ${name} is missing`);
    if (type === 'uint' ? !/^0x[0-9a-f]{1,64}$/i.test(v) : !isHex(v)) fail('HEADER', `block header field ${name} is malformed`);
    return type === 'uint' ? uintToRlpBytes(BigInt(v)) : hexToBytes(v, MAX_HEADER_BYTES);
  }));
}

/* ------------------------------------------------------------------ storage slots and Bond decoding */

const CLAIM_WORD = BOND_LAYOUT.members.find((m) => m.kind === 'bytes').slot;
const word = (v) => bytesToHex(bigintToBytes(v, 32));
const hashToInt = (...parts) => bytesToBigint(keccak256(concatBytes(...parts)));

/** First slot of `_bonds[bondId]`: keccak256(abi.encode(bondId, slot of _bonds)). */
export function bondBaseSlot(bondId) {
  return hashToInt(bigintToBytes(bondId, 32), bigintToBytes(BigInt(REGISTRY_SLOTS._bonds), 32));
}

/**
 * Every registry slot a certificate for `bondId` proves, in the order used in the file: bondCount, the Bond struct word by word,
 * then the data words of claimParams (none when it is shorter than 32 bytes: it then lives inside the struct).
 */
export function certificateSlots(bondId, claimParamsLength) {
  if (!Number.isInteger(claimParamsLength) || claimParamsLength < 0 || claimParamsLength > MAX_CLAIM_PARAMS) fail('BOND', 'claimParams length out of range');
  const base = bondBaseSlot(bondId);
  const at = (from, n) => Array.from({ length: n }, (_, i) => BigInt.asUintN(256, from + BigInt(i)));
  const claim = BigInt.asUintN(256, base + BigInt(CLAIM_WORD));
  const data = claimParamsLength < 32 ? [] : at(hashToInt(bigintToBytes(claim, 32)), Math.ceil(claimParamsLength / 32));
  return [BigInt(REGISTRY_SLOTS.bondCount), ...at(base, BOND_LAYOUT.words), ...data];
}

/** Byte length held by the head word of a Solidity storage `bytes`. Rejects encodings the compiler never writes. */
function storedBytesLength(head) {
  const long = (head & 1n) === 1n;
  const len = long ? head >> 1n : (head & 0xffn) >> 1n;
  if (long ? len < 32n || len > BigInt(MAX_CLAIM_PARAMS) : len > 31n) fail('BOND', 'claimParams has an impossible length');
  return Number(len);
}

function storedBytes(head, dataWords) {
  const len = storedBytesLength(head);
  const raw = len < 32 ? bigintToBytes(head, 32).subarray(0, 31) : concatBytes(...dataWords.map((w) => bigintToBytes(w, 32)));
  if (raw.subarray(len).some((b) => b !== 0)) fail('BOND', 'claimParams has non-zero padding');
  return bytesToHex(raw.subarray(0, len));
}

/** Decode the struct words (and claimParams data words) into the object that getBond's ABI decoding gives. */
function decodeBond(words, dataWords) {
  const bond = {};
  const covered = new Array(BOND_LAYOUT.words).fill(0n);
  for (const m of BOND_LAYOUT.members) {
    const mask = (1n << BigInt(8 * m.bytes)) - 1n;
    const v = (words[m.slot] >> BigInt(8 * m.offset)) & mask;
    covered[m.slot] |= mask << BigInt(8 * m.offset);
    if (m.kind === 'bytes') bond[m.name] = storedBytes(words[m.slot], dataWords);
    else if (m.kind === 'address' || m.kind === 'bytes32') bond[m.name] = bytesToHex(bigintToBytes(v, m.bytes));
    else bond[m.name] = v; // uint and enum
  }
  // Bits that belong to no member are always zero in a real registry; anything else is a different contract.
  if (words.some((w, i) => (w & ~covered[i]) !== 0n)) fail('BOND', 'unexpected data in the unused bits of the bond');
  return bond;
}

/** PopperRegistry.survivalCapitalSeconds at `timestamp`: while ACTIVE the principal keeps accruing since the last checkpoint. */
export function survivalAt(bond, timestamp) {
  if (bond.state !== STATE.ACTIVE) return bond.scdAccum;
  if (timestamp < bond.scdCheckpoint) fail('BOND', 'the bond was updated after the block it is read at');
  const scs = bond.scdAccum + bond.principalAssets * (timestamp - bond.scdCheckpoint);
  if (scs >> 256n !== 0n) fail('BOND', 'survival capital-seconds overflow');
  return scs;
}

/** What the protocol's own rules say about the bond at `timestamp` (mirrors isChallenged and the time checks of settle). */
function protocolStateOf(bond, timestamp, verifierCodeUnchanged) {
  const unbonding = bond.state === STATE.UNBONDING;
  const open = bond.state === STATE.ACTIVE || unbonding;
  return {
    state: BOND_STATES[Number(bond.state)],
    challengePending: open && timestamp <= bond.challengeDeadline, // a commit was posted whose reveal deadline has not passed
    challengeDeadline: bond.challengeDeadline,
    settlementHeld: unbonding && timestamp <= bond.holdUntil, // that commit also blocks settle until holdUntil
    holdUntil: bond.holdUntil,
    unbondReadyAt: bond.unbondReadyAt,
    settleable: unbonding && timestamp > bond.unbondReadyAt && timestamp > bond.holdUntil,
    verifierCodeUnchanged, // false: the registry refuses commits and reveals, so the bond can no longer be falsified
  };
}

/* ------------------------------------------------------------------ verification */

/** Walk the whole chain of hashes from the header to the decoded bond. Throws on the first thing that does not hold. */
function proveFacts(c) {
  const { block, registry, bondId } = c;
  const headerHash = keccak256Hex(block.headerRlp);
  if (headerHash !== block.hash) fail('BLOCK_HASH', 'the block header does not hash to block.hash');
  const header = decodeHeader(block.headerRlp);
  if (header.number !== block.number || header.timestamp !== block.timestamp) fail('HEADER', 'block.number or block.timestamp differs from the header');

  const codeHashOf = (address, proof, declared, where) => {
    const account = verifyAccountProof(header.stateRoot, address, proof);
    const codeHash = account === null ? ZERO_HASH : account.codeHash; // like EXTCODEHASH of an account that does not exist
    if (codeHash !== declared) fail('ACCOUNT', `${where} code hash differs from the proven account`);
    return { account, codeHash };
  };
  const { account } = codeHashOf(registry, c.accountProof, c.codeHash, 'registry');
  if (account === null) fail('ACCOUNT', 'the registry account does not exist at this block');
  if (account.storageHash !== c.storageHash) fail('ACCOUNT', 'registry storage root differs from the proven account');

  // The slots of the struct are fixed; the claimParams head among them says how many data words must follow.
  const listed = (slots) => slots.every((slot, i) => c.slots[i]?.key === slot);
  const fixed = 1 + BOND_LAYOUT.words;
  if (!listed(certificateSlots(bondId, 0))) fail('SLOT', 'storageProof does not cover the slots of this bond, in order');
  const words = c.slots.map((s, i) => {
    if (verifyStorageProof(account.storageHash, s.key, s.proof) !== s.value) fail('SLOT', `storageProof[${i}].value differs from the proven value`);
    return s.value;
  });
  const expected = certificateSlots(bondId, storedBytesLength(words[1 + CLAIM_WORD]));
  if (expected.length !== words.length || !listed(expected)) fail('SLOT', 'storageProof does not list exactly the claimParams words of this bond, in order');

  const bondCount = words[0];
  if (bondId === 0n || bondId > bondCount) fail('BOND', `bond #${bondId} does not exist at this block`);
  const bond = decodeBond(words.slice(1, fixed), words.slice(fixed));
  if (bond.state === STATE.NONE || bond.state >= BigInt(BOND_STATES.length)) fail('BOND', 'the bond has no valid state');

  if (c.verifier.address !== bond.verifier) fail('ACCOUNT', 'verifierProof is for a different address than the verifier of the bond');
  const verifierCode = codeHashOf(bond.verifier, c.verifier.proof, c.verifier.codeHash, 'verifier').codeHash;
  let vault = null;
  if (c.vault !== null) {
    if (c.vault.address !== bond.vault) fail('ACCOUNT', 'vaultProof is for a different address than the vault of the bond');
    vault = { address: bond.vault, codeHash: codeHashOf(bond.vault, c.vault.proof, c.vault.codeHash, 'vault').codeHash };
  }
  return {
    block: { number: header.number, hash: headerHash, timestamp: header.timestamp, stateRoot: header.stateRoot },
    registry: { address: registry, codeHash: c.codeHash, storageHash: c.storageHash },
    bondId,
    bondCount,
    bond,
    survivalCapitalSeconds: survivalAt(bond, header.timestamp),
    verifier: { address: bond.verifier, codeHash: verifierCode, codeHashAtCreation: bond.verifierCodehash, unchanged: verifierCode === bond.verifierCodehash },
    vault,
  };
}

const OPTION_SIZES = { trustedBlockHash: 32, expectedRegistryCodehash: 32, expectedRegistry: 20 };

/** A malformed or misspelt option must never silently weaken the check, so it throws instead of being ignored. */
function readOptions(options) {
  const out = { trustedBlockHash: null, expectedRegistryCodehash: null, expectedRegistry: null, expectedChainId: null };
  for (const [k, v] of Object.entries(options)) {
    if (!Object.hasOwn(out, k)) fail('OPTIONS', 'unknown option: ' + sanitizeLine(k, 40));
    if (v === undefined || v === null) continue;
    if (k === 'expectedChainId') {
      if (typeof v !== 'bigint' || v <= 0n) fail('OPTIONS', 'expectedChainId must be a positive bigint');
      out[k] = v;
    } else {
      if (!isHexN(v, OPTION_SIZES[k])) fail('OPTIONS', `${k} must be ${OPTION_SIZES[k]} bytes of 0x hex`);
      out[k] = v.toLowerCase();
    }
  }
  return out;
}

function unprovenList(c, o) {
  const list = [
    {
      what: 'chainId',
      value: c.chainId,
      why: 'declared by the file. A block header does not name its chain: the chain is the one your trusted block hash came from.',
    },
    { what: 'slashableAssets', value: null, why: 'the asset value of the vault shares is computed by the vault contract and is not stored in the registry.' },
    { what: 'claim text', value: null, why: 'only its hash (specHash) and the verifier parameters (claimParams) are on chain.' },
    { what: 'later blocks', value: null, why: 'the bond may have been changed, challenged, falsified or withdrawn after this block.' },
  ];
  if (o.trustedBlockHash === null) {
    list.unshift({ what: 'block hash', value: c.block.hash, why: 'no trusted block hash was given, so the whole file could describe an invented chain.' });
  }
  if (o.expectedRegistry === null) {
    const why = o.expectedRegistryCodehash === null
      ? 'no expected registry address was given: any contract can store bond-shaped data.'
      : 'only a code hash was given, no address: the same code can be deployed at another address with forged storage.';
    list.unshift({ what: 'registry identity', value: c.registry, why });
  }
  return list;
}

/**
 * Check a certificate. Never throws for a bad certificate (status INVALID, with the reason); throws only for bad options.
 * `verified` is true only for status PROVEN; in every other case `proven` is null and the contents are under `claimed`.
 * @param {object} cert parsed certificate (see parseCertificate)
 * @param {{trustedBlockHash?: string, expectedRegistry?: string, expectedRegistryCodehash?: string, expectedChainId?: bigint}} [options]
 *   trustedBlockHash and expectedRegistry (the registry address) must come from somewhere other than the certificate; both are
 *   needed for PROVEN. expectedRegistryCodehash is an additional check: a mismatch is INVALID, but a match without the address
 *   stays UNKNOWN_REGISTRY, because a code hash says nothing about how the storage was written.
 */
export function verifyCertificate(cert, options = {}) {
  const o = readOptions(options);
  const verdict = {
    format: VERDICT_FORMAT,
    status: STATUS.INVALID,
    verified: false,
    failure: null,
    certificateId: null,
    trust: {
      blockHash: o.trustedBlockHash === null ? 'not-supplied' : 'supplied',
      registryAddress: o.expectedRegistry === null ? 'not-supplied' : 'supplied',
      registryCodehash: o.expectedRegistryCodehash === null ? 'not-supplied' : 'supplied',
      chainId: o.expectedChainId === null ? 'not-supplied' : 'supplied',
    },
    proven: null,
    claimed: null,
    unproven: [],
    protocolState: null,
    statement: CLAIM_STATEMENT,
  };
  try {
    verdict.certificateId = certificateId(cert);
    const c = readCertificate(cert);
    if (o.trustedBlockHash !== null && c.block.hash !== o.trustedBlockHash) fail('BLOCK_HASH', 'block.hash is not the trusted block hash');
    if (o.expectedChainId !== null && c.chainId !== o.expectedChainId) fail('CHAIN', `the file declares chain id ${c.chainId}, expected ${o.expectedChainId}`);
    if (o.expectedRegistry !== null && c.registry !== o.expectedRegistry) fail('REGISTRY', 'the certificate is for a different registry address');
    if (o.expectedRegistryCodehash !== null && c.codeHash !== o.expectedRegistryCodehash) fail('REGISTRY', 'the registry code hash is not the expected one');
    const facts = proveFacts(c);
    if (o.trustedBlockHash === null) verdict.status = STATUS.UNANCHORED;
    else if (o.expectedRegistry === null) verdict.status = STATUS.UNKNOWN_REGISTRY; // whatever the code hash says
    else verdict.status = STATUS.PROVEN;
    verdict.verified = verdict.status === STATUS.PROVEN;
    verdict[verdict.verified ? 'proven' : 'claimed'] = facts;
    verdict.protocolState = { basis: verdict.verified ? 'proven' : 'claimed', ...protocolStateOf(facts.bond, facts.block.timestamp, facts.verifier.unchanged) };
    verdict.unproven = unprovenList(c, o);
  } catch (e) {
    verdict.failure = describe(e);
  }
  return verdict;
}

function describe(e) {
  const prefix = e instanceof RlpError ? 'RLP_' : e instanceof MptError ? 'MPT_' : e instanceof BytesError ? 'BYTES' : e instanceof CertificateError ? '' : 'INTERNAL';
  return { code: prefix + (e.code ?? ''), message: sanitizeLine(e && e.message ? e.message : String(e), 200) };
}

/* ------------------------------------------------------------------ construction */

/**
 * Normalise the node list of an eth_getProof answer. Some clients repeat nodes that are embedded in their parent (shorter than
 * 32 bytes) as separate entries; they are on no hash path, so the canonical form leaves them out.
 */
function rpcNodes(list, where) {
  if (!Array.isArray(list) || list.length > 2 * MAX_PROOF_NODES || !list.every((n) => isHex(n) && n.length <= 2 + 2 * MAX_NODE_BYTES)) {
    fail('INPUT', `malformed ${where} in the eth_getProof answer`);
  }
  return list.map((n) => n.toLowerCase()).filter((n, i) => i === 0 || n.length >= 2 + 2 * 32);
}

/**
 * Build a certificate from raw JSON-RPC answers for one block. Only proofs, header fields and the chain id are taken from them;
 * every value in the file is derived from the proofs, so a wrong answer throws here instead of producing a wrong file.
 * @param {{chainId: bigint, registry: string, bondId: bigint, block: object, registryProof: object, verifier: string,
 *   verifierProof: object, vault?: string, vaultProof?: object}} input `*Proof` are eth_getProof results;
 *   registryProof must have been requested for certificateSlots(bondId, claimParams length), in that order
 */
export function buildCertificate({ chainId, registry, bondId, block, registryProof, verifier, verifierProof, vault, vaultProof }) {
  const headerRlp = encodeHeader(block);
  const hash = keccak256Hex(headerRlp);
  if (typeof block.hash !== 'string' || hash !== block.hash.toLowerCase()) {
    fail('HEADER', 'the block header fields do not hash to the block hash (unsupported header format, or a wrong RPC answer)');
  }
  const header = decodeHeader(headerRlp);
  const account = (address, answer, where) => {
    const accountProof = rpcNodes(answer?.accountProof, where);
    const proven = verifyAccountProof(header.stateRoot, address, accountProof.map((n) => hexToBytes(n)));
    return { accountProof, proven, address: address.toLowerCase(), codeHash: proven === null ? ZERO_HASH : proven.codeHash };
  };
  const reg = account(registry, registryProof, 'registry accountProof');
  if (reg.proven === null) fail('ACCOUNT', 'the registry account does not exist at this block');
  if (!Array.isArray(registryProof.storageProof)) fail('INPUT', 'malformed storageProof in the eth_getProof answer');
  const storageProof = registryProof.storageProof.map((s, i) => {
    if (typeof s?.key !== 'string' || !/^0x[0-9a-f]{1,64}$/i.test(s.key)) fail('INPUT', `malformed storageProof[${i}] in the eth_getProof answer`);
    const key = BigInt(s.key);
    const proof = rpcNodes(s.proof, `storageProof[${i}]`);
    return { key: word(key), value: word(verifyStorageProof(reg.proven.storageHash, key, proof.map((n) => hexToBytes(n)))), proof };
  });
  const entry = ({ accountProof, address, codeHash }) => ({ accountProof, address, codeHash });
  const cert = {
    format: CERTIFICATE_FORMAT,
    chainId: chainId.toString(),
    registry: registry.toLowerCase(),
    bondId: bondId.toString(),
    block: { number: header.number.toString(), hash, headerRlp: bytesToHex(headerRlp), timestamp: header.timestamp.toString() },
    registryProof: { accountProof: reg.accountProof, codeHash: reg.codeHash, storageHash: reg.proven.storageHash, storageProof },
    verifierProof: entry(account(verifier, verifierProof, 'verifier accountProof')),
  };
  if (vaultProof) cert.vaultProof = entry(account(vault, vaultProof, 'vault accountProof'));
  const check = verifyCertificate(cert, { trustedBlockHash: hash, expectedRegistry: registry, expectedChainId: chainId });
  if (!check.verified) fail(check.failure.code, check.failure.message);
  return cert;
}
