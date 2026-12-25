#!/usr/bin/env node
// verify-deployment.mjs - zero-dependency, portable, reproducible deployment & immutability verifier
// for PopperRegistry and Phase-1 IFalsifier contracts (docs/SPEC.md §9.3, docs/deployment-checklist.md §1/§6).
//
// Usage:
//   node tools/verify-deployment.mjs --rpc <url> --registry <0x..> [--rpc2 <url>] [--chain <id>]
//                                    [--fee-sink <0x..>] [--min-deposit <wei>] [--max-deposit <wei>]
//                                    [--verifiers name=0x...,...] [--artifact-root <dir>] [--json] [--strict]
//                                    [--deploy-tx <hash>] [--fee-sink-kind eoa|contract] [--allow-unpinned-artifacts]
//
// The local artifacts are the reference for checks 2, 3 and 5, so they are first compared with deploy/build-manifest.json
// (found next to this tool, not under --artifact-root). A mismatch fails under --strict and warns otherwise.
// --allow-unpinned-artifacts turns the failure into a warning; a run that uses it is never strictOk.
//
// Checks performed (all reads pinned to one common block):
//   1. Multi-RPC pin & agreement: chainId, MAX_BLOCK_SKEW, common block lo, block number/hash/timestamp agreement.
//   2. Exact runtime bytecode match against `forge build` artifact (masking ONLY immutableReferences offsets,
//      asserting byte-for-byte equality on every static byte, internal consistency across every immutable offset,
//      and exact match of decoded embedded immutables against on-chain FEE_SINK / MIN_COMMIT_DEPOSIT / MAX_COMMIT_DEPOSIT).
//   3. Phase-1 verifier exact bytecode match for every verifier in --verifiers (no immutables, byte-for-byte).
//   4. Zero proxy & delegation checks: EIP-1967 (impl/admin/beacon/rollback), EIP-1822 (UUPS proxiable),
//      ERC-7201 (Ownable/Initializable zero; ReentrancyGuard status 0 or 1), slot 0 == bondCount (not an owner address),
//      plus runtime checks rejecting EIP-1167 minimal proxies and EIP-7702 delegation designators.
//   5. Static EVM opcode scanner (skipping PUSH1..PUSH32 immediate bytes, handling truncated pushes safely):
//      asserts zero CREATE (0xf0), CALLCODE (0xf2), DELEGATECALL (0xf4), CREATE2 (0xf5), SELFDESTRUCT (0xff)
//      in PopperRegistry + all 4 Phase-1 verifier artifacts AND live deployed bytecode.
//   6. On-chain protocol constants & immutables verification across all RPC endpoints.
//   7. Fee sink account kind (no code, contract, or EIP-7702 delegated), compared with --fee-sink-kind when given.
//   8. With --deploy-tx: the creation transaction used the pinned creation code and the expected constructor arguments,
//      through one of the two paths script/Deploy.s.sol has, and created this registry (tools/lib/deploy-tx-check.mjs).
//
// WITHOUT --deploy-tx, a pass says nothing about storage written by the constructor, also under --strict. Equal runtime
// code does not cover it: anyone can deploy the same runtime code from another constructor that first writes storage, such
// as a withdrawable credit for themselves. The deploy_tx check is then listed with ok null and state "not_checked",
// summary.creationChecked is false, and the text output says so next to the result. ok, strictOk and the exit code do not
// depend on it, so read creationChecked before you rely on a pass.
//
// Exit codes: 0 = all checks passed (and no warnings under --strict), 1 = verification failed or a runtime error,
// 2 = CLI usage error. Under --json an error is printed as {ok:false, strictOk:false, exitCode, error}.
// Licence: MIT.

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { RpcClient, validateRpcUrl } from '../client/js/rpc.js';
import { hashCode, describeFailure } from '../client/js/registry.js';
import { encodeCall, decodeOutputs, selector } from '../client/js/abi.js';
import { isHex, isHexN, hexToBytes, bytesToHex, bytesToBigint, bigintToBytes } from '../client/js/bytes.js';
import { toChecksumAddress, parseAddress, ZERO_ADDRESS } from '../client/js/address.js';
import { parseChainId } from '../client/js/config.js';
import { MAX_BLOCK_SKEW, hostKey } from '../client/js/sources.js';
import { sanitizeText, sanitizeLine } from '../client/js/format.js';
import { PHASE1_VERIFIERS, artifactPath, REPO_ROOT } from '../client/tools/phase1.mjs';
import { MANIFEST_NAME, PINNED_CONTRACTS, artifactFingerprint, comparePins, loadManifest } from './build-manifest.mjs';
import { FEE_SINK_KINDS, checkDeployTx, checkFeeSink, parseTxHash } from './lib/deploy-tx-check.mjs';
import { isMain } from './lib/is-main.mjs';

/** Bad input, found before any network access. The CLI exits 2 for these and 1 for everything that fails later. */
export class UsageError extends Error {}

export const ZERO_WORD = '0x' + '0'.repeat(64);
export const MAX_UINT96 = (1n << 96n) - 1n;
export const MAX_AMOUNT = (1n << 128n) - 1n;
export const MAX_PLAUSIBLE_BOND_COUNT = 1n << 64n;

/** Expected PopperRegistry on-chain protocol constants (src/PopperRegistry.sol). */
export const EXPECTED_CONSTANTS = Object.freeze({
  YIELD_FEE_BPS: 1000n,
  SLASH_FEE_BPS: 300n,
  MAX_TRANCHE_BPS: 1500n,
  MAX_YIELD_BPS_PER_YEAR: 10000n,
  MAX_SKIM_ELAPSED: 7776000n, // 90 days
  MAX_DEPOSIT_LOSS_BPS: 100n,
  MIN_UNBONDING: 1209600n, // 14 days
  MAX_UNBONDING: 31536000n, // 365 days
  COMMIT_MATURITY: 600n, // 10 minutes
  REVEAL_WINDOW: 86400n, // 24 hours
  MAX_CLAIM_PARAMS: 2048n,
  VAULT_VIEW_GAS: 500000n,
  VERIFIER_GAS: 300000n,
  MAX_AMOUNT,
  BURN_ADDRESS: '0x000000000000000000000000000000000000dead',
});

/** Storage slots that MUST be zero (EIP-1967, EIP-1822 UUPS, OZ ERC-7201 Ownable & Initializable). */
export const PROXY_SLOTS = Object.freeze({
  EIP1967_IMPLEMENTATION: '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc',
  EIP1967_ADMIN: '0xb53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103',
  EIP1967_BEACON: '0xa3f0ad74e5423aebfd80d3ef4346578335a9a72aeaee59ff6cb3582b35133d50',
  EIP1967_ROLLBACK: '0x4910fdfa16fed3260ed0e7147f7cc6da11a60208b5b9406d12a635614ffd9143',
  EIP1822_PROXIABLE: '0xc5f16f0fcc639fa48a6947836d9850f504798523bf8c9a3a87d5876cf622bcf7',
});

export const ERC7201_ZERO_SLOTS = Object.freeze({
  ERC7201_OWNABLE: '0x9016d09d72d40fdae2fd8ceac6b6234c7706214fd39c1cd1e609a0528c199300',
  ERC7201_INITIALIZABLE: '0xf0c57e16840df040f15088dc2f81fe391c3923bec73e23a9662efc9c229c6a00',
});

/** OpenZeppelin v5.6.1 ReentrancyGuard ERC-7201 storage slot (NOT_ENTERED = 1). */
export const REENTRANCY_GUARD_SLOT = '0x9b779b17422d0df92223018b32b4d1fa46e071723d6817e2486d003becc55f00';
/** Storage slot 0 (PopperRegistry.bondCount in OZ 5.6.1 layout; also guards against Ownable._owner at slot 0). */
export const SLOT_ZERO = ZERO_WORD;

/** Forbidden EVM opcodes for immutable, non-delegating, non-factory contracts. */
export const FORBIDDEN_OPCODES = Object.freeze({
  0xf0: 'CREATE',
  0xf2: 'CALLCODE',
  0xf4: 'DELEGATECALL',
  0xf5: 'CREATE2',
  0xff: 'SELFDESTRUCT',
});

/** Minimal ABI items for every zero-arg constant, immutable, and bondCount() getter on PopperRegistry. */
const GETTER_SPECS = Object.freeze([
  { name: 'YIELD_FEE_BPS', type: 'uint16', kind: 'constant' },
  { name: 'SLASH_FEE_BPS', type: 'uint16', kind: 'constant' },
  { name: 'MAX_TRANCHE_BPS', type: 'uint16', kind: 'constant' },
  { name: 'MAX_YIELD_BPS_PER_YEAR', type: 'uint16', kind: 'constant' },
  { name: 'MAX_SKIM_ELAPSED', type: 'uint40', kind: 'constant' },
  { name: 'MAX_DEPOSIT_LOSS_BPS', type: 'uint16', kind: 'constant' },
  { name: 'MIN_UNBONDING', type: 'uint40', kind: 'constant' },
  { name: 'MAX_UNBONDING', type: 'uint40', kind: 'constant' },
  { name: 'COMMIT_MATURITY', type: 'uint40', kind: 'constant' },
  { name: 'REVEAL_WINDOW', type: 'uint40', kind: 'constant' },
  { name: 'MAX_CLAIM_PARAMS', type: 'uint256', kind: 'constant' },
  { name: 'VAULT_VIEW_GAS', type: 'uint256', kind: 'constant' },
  { name: 'VERIFIER_GAS', type: 'uint256', kind: 'constant' },
  { name: 'MAX_AMOUNT', type: 'uint256', kind: 'constant' },
  { name: 'BURN_ADDRESS', type: 'address', kind: 'constant' },
  { name: 'FEE_SINK', type: 'address', kind: 'immutable' },
  { name: 'MIN_COMMIT_DEPOSIT', type: 'uint256', kind: 'immutable' },
  { name: 'MAX_COMMIT_DEPOSIT', type: 'uint256', kind: 'immutable' },
  { name: 'bondCount', type: 'uint256', kind: 'state' },
].map((g) => ({
  ...g,
  fn: { type: 'function', name: g.name, inputs: [], outputs: [{ name: '', type: g.type }], stateMutability: 'view' },
})));

const PHASE1_NAMES = new Set(PHASE1_VERIFIERS.map((v) => v.name));

/* ------------------------------------------------------------------ pure helpers & parsers */

const ANSI_ESCAPE_RE = /\x1b\][^\x07\x1b\x9c]*(?:\x07|\x1b\\|\x9c)|\x1b[PX^_][^\x1b\x9c]*(?:\x1b\\|\x9c)|[\x90\x98\x9d\x9e\x9f][^\x07\x1b\x9c]*(?:\x07|\x1b\\|\x9c)|\x1b\[[0-?]*[ -/]*[@-~]|\x9b[0-?]*[ -/]*[@-~]|\x1b[@-Z\\-_]/g;

function sanitizeStderr(raw, maxLen = 300) {
  return sanitizeLine(String(raw ?? '').replace(ANSI_ESCAPE_RE, ''), maxLen);
}

/**
 * How an error names the argument at `index`. A key typed as an option name must not be repeated, so only a short name
 * shaped like an option (lower-case words joined by hyphens, value cut off at "=") is quoted; the rest is a position.
 */
export function redactUnknownToken(token, index) {
  const head = String(token ?? '').split('=', 1)[0];
  const optionShaped = head.length <= 40 && /^--[a-z][a-z0-9]{0,15}(?:-[a-z0-9]{1,16})*$/.test(head);
  const hexDigits = (head.match(/[0-9a-f]/g) ?? []).length;
  return optionShaped && hexDigits < 32 ? head : `at position ${index + 1}`;
}

/** Canonical host key of an RPC URL for same-host detection (delegates to client/js/sources.js hostKey). */
export function normalizedHostKey(url) {
  return hostKey(url);
}

/** Parse a non-negative integer (decimal or 0x hex) to BigInt. Throws on malformed input. */
export function parseUint(raw, label = 'value') {
  const s = typeof raw === 'string' ? raw.trim() : String(raw ?? '').trim();
  if (!/^(?:0x[0-9a-fA-F]+|0|[1-9][0-9]*)$/.test(s)) {
    throw new Error(`${label} must be a non-negative integer (decimal or 0x hex)`);
  }
  const v = BigInt(s);
  if (v < 0n || v >= 1n << 256n) throw new Error(`${label} out of uint256 range`);
  return v;
}

/** Normalize an eth_getStorageAt hex result to a 32-byte lower-case 0x + 64-hex word. Throws on malformed input. */
export function normalizeStorageWord(raw) {
  if (typeof raw !== 'string' || !/^0x[0-9a-fA-F]{1,64}$/.test(raw)) {
    throw new Error(`malformed storage word from RPC: ${sanitizeText(String(raw), 80)}`);
  }
  return '0x' + raw.slice(2).toLowerCase().padStart(64, '0');
}

/**
 * Parse a `--verifiers` value ("Name=0x...,Name2=0x...") into [{ name, address, checksum }].
 * Validates contract names against path traversal and enforces EIP-55 checksums on mixed-case addresses.
 */
export function parseVerifiersArg(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') throw new Error('--verifiers cannot be empty');
  const out = [];
  const seenNames = new Set();
  for (const part of raw.split(',')) {
    const trimmed = part.trim();
    if (!trimmed) throw new Error('empty entry in --verifiers');
    const eq = trimmed.indexOf('=');
    if (eq <= 0 || eq === trimmed.length - 1 || trimmed.indexOf('=', eq + 1) >= 0) {
      throw new Error(`invalid --verifiers entry ${out.length + 1} (expected ContractName=0xAddress)`);
    }
    const name = trimmed.slice(0, eq).trim();
    const addrRaw = trimmed.slice(eq + 1).trim();
    // later messages quote the name, so anything that looks like a hex key or address is refused here, unquoted
    if (!/^(?!0x|[0-9a-fA-F]{40})[A-Za-z0-9_]+$/.test(name)) throw new Error(`invalid verifier contract name in --verifiers entry ${out.length + 1}`);
    if (seenNames.has(name)) throw new Error(`duplicate verifier "${name}" in --verifiers`);
    const pa = parseAddress(addrRaw);
    if (!pa.ok) throw new Error(`verifier ${name}: ${pa.error}`);
    seenNames.add(name);
    out.push({ name, address: pa.address, checksum: pa.checksum });
  }
  return out;
}

/**
 * Parse CLI arguments for verify-deployment.mjs.
 * Throws on unknown flags, missing values, or duplicate conflicting flags.
 */
export function parseArgs(argv) {
  const valueFlags = new Set([
    'rpc',
    'rpc2',
    'registry',
    'chain',
    'fee-sink',
    'min-deposit',
    'max-deposit',
    'verifiers',
    'artifact-root',
    'deploy-tx',
    'fee-sink-kind',
  ]);
  const boolFlags = new Set(['json', 'strict', 'help', 'allow-unpinned-artifacts']);
  const out = { verifiers: [], json: false, strict: false, help: false, 'allow-unpinned-artifacts': false };
  const seenNames = new Set();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h') {
      out.help = true;
      continue;
    }
    // a stray value can be a pasted key or a keyed URL: name its position, never its text
    if (!a.startsWith('--')) throw new Error(`unknown argument at position ${i + 1} (not an option)`);
    const key = a.slice(2);
    if (boolFlags.has(key)) {
      out[key] = true;
      continue;
    }
    if (!valueFlags.has(key)) throw new Error('unknown argument: ' + redactUnknownToken(a, i));
    if (i + 1 >= argv.length) throw new Error('missing value for ' + redactUnknownToken(a, i));
    const val = argv[++i];
    if (key === 'verifiers') {
      for (const entry of parseVerifiersArg(val)) {
        if (seenNames.has(entry.name)) throw new Error(`duplicate verifier "${entry.name}" in --verifiers`);
        seenNames.add(entry.name);
        out.verifiers.push(entry);
      }
    } else {
      if (out[key] !== undefined) throw new Error(`duplicate flag: --${key}`);
      out[key] = val;
    }
  }
  return out;
}

/** Load and validate a Foundry compiled artifact from `<artifactRoot>/out/<Name>.sol/<Name>.json`. */
export function loadArtifact(name, artifactRoot = REPO_ROOT) {
  if (typeof name !== 'string' || !/^[A-Za-z0-9_]+$/.test(name)) {
    throw new Error(`invalid contract name: ${name}`);
  }
  const path = artifactPath(name, artifactRoot);
  let art;
  try {
    art = JSON.parse(readFileSync(path, 'utf8'));
  } catch (_) {
    // the message of a JSON error quotes the file, and the path can name the operator's home directory: print neither
    throw new Error(`cannot read Foundry artifact for ${name} at out/${name}.sol/${name}.json (run "forge build" first)`);
  }
  const obj = art && art.deployedBytecode && art.deployedBytecode.object;
  if (typeof obj !== 'string' || !/^0x([0-9a-fA-F]{2})+$/.test(obj)) {
    throw new Error(`${name}: artifact has missing or invalid deployedBytecode.object`);
  }
  if (/__\$[0-9a-fA-F]{34}\$__/.test(obj)) {
    throw new Error(`${name}: deployedBytecode contains unlinked library placeholders`);
  }
  return art;
}

/* ------------------------------------------------------------------ static EVM opcode scanner */

/**
 * Walk EVM bytecode, skipping PUSH1 (0x60)..PUSH32 (0x7f) immediate data bytes (and handling truncated
 * trailing PUSH instructions safely), reporting any CREATE (0xf0), CALLCODE (0xf2), DELEGATECALL (0xf4),
 * CREATE2 (0xf5), or SELFDESTRUCT (0xff) instructions.
 * @param {string} bytecodeHex 0x-prefixed even-length hex string
 * @returns {{ok: boolean, byteLength: number, instructionsScanned: number, findings: Array<{pc: number, opcode: string, name: string}>, truncatedPush: null|{pc: number, opcode: string, expectedBytes: number, availableBytes: number}}}
 */
export function scanForbiddenOpcodes(bytecodeHex) {
  if (!isHex(bytecodeHex)) throw new Error('bytecode is not valid 0x hex');
  const bytes = hexToBytes(bytecodeHex, 1 << 20);
  const findings = [];
  let instructionsScanned = 0;
  let truncatedPush = null;
  let pc = 0;
  while (pc < bytes.length) {
    const op = bytes[pc];
    instructionsScanned++;
    if (Object.prototype.hasOwnProperty.call(FORBIDDEN_OPCODES, op)) {
      findings.push({
        pc,
        opcode: '0x' + op.toString(16).padStart(2, '0'),
        name: FORBIDDEN_OPCODES[op],
      });
    }
    if (op >= 0x60 && op <= 0x7f) {
      const immLen = op - 0x5f; // PUSH1=1 .. PUSH32=32
      if (pc + 1 + immLen > bytes.length) {
        truncatedPush = {
          pc,
          opcode: '0x' + op.toString(16).padStart(2, '0'),
          expectedBytes: immLen,
          availableBytes: bytes.length - pc - 1,
        };
        break;
      }
      pc += 1 + immLen;
    } else {
      pc += 1;
    }
  }
  return {
    ok: findings.length === 0,
    byteLength: bytes.length,
    instructionsScanned,
    findings,
    truncatedPush,
  };
}

/* ------------------------------------------------------------------ proxy & delegation checks */

/**
 * Verify that runtime bytecode is neither an EIP-1167 minimal proxy nor an EIP-7702 delegation designator.
 * @param {string} bytecodeHex
 * @returns {{ok: boolean, isEip1167: boolean, isEip7702: boolean, reasons: string[]}}
 */
export function checkDelegationBytecode(bytecodeHex) {
  if (!isHex(bytecodeHex) || bytecodeHex === '0x') {
    return { ok: false, isEip1167: false, isEip7702: false, reasons: ['bytecode is empty or invalid hex'] };
  }
  const hex = bytecodeHex.toLowerCase();
  const bytes = hexToBytes(hex, 1 << 20);
  const reasons = [];

  // EIP-7702 delegation designator: exactly 23 bytes starting with 0xef0100 (also reject any 0xef0100 prefix).
  const isEip7702 = (bytes.length === 23 && bytes[0] === 0xef && bytes[1] === 0x01 && bytes[2] === 0x00) ||
    hex.startsWith('0xef0100');
  if (isEip7702) {
    reasons.push(`EIP-7702 delegation designator detected (${bytes.length} bytes starting 0xef0100)`);
  }

  // EIP-1167 minimal proxy: standard 45-byte runtime `363d3d373d3d3d363d73<20B>5af43d82803e903d91602b57fd5bf3`,
  // zero-trimmed vanity clone `363d3d373d3d3d363d<PUSH(n)><nB>5af43d82803e903d9160<23+n>57fd5bf3`,
  // and immutable-arg clones that append data after `5bf3`.
  const eip1167Re = /^0x363d3d373d3d3d363d(6[0-9a-f]|7[0-3])([0-9a-f]{2,40}?)5af43d82803e903d9160([0-9a-f]{2})57fd5bf3/;
  let isEip1167 = false;
  const m1167 = eip1167Re.exec(hex);
  if (m1167) {
    const pushOp = parseInt(m1167[1], 16);
    const addrByteLen = pushOp - 0x5f; // PUSH1=1 .. PUSH20=20
    const expectedJumpdest = 23 + addrByteLen; // 0x2b - (20 - addrByteLen)
    const actualJumpdest = parseInt(m1167[3], 16);
    if (m1167[2].length === 2 * addrByteLen && actualJumpdest === expectedJumpdest) {
      isEip1167 = true;
    }
  }
  if (isEip1167) {
    reasons.push(`EIP-1167 minimal proxy bytecode detected (${bytes.length} bytes)`);
  }

  return { ok: reasons.length === 0, isEip1167, isEip7702, reasons };
}

/**
 * Pure check of storage slot values read via eth_getStorageAt.
 * Asserts:
 *  - Every EIP-1967 (impl, admin, beacon, rollback), EIP-1822 (proxiable), and (when provided) ERC-7201
 *    Ownable/Initializable slot is 0x00..00.
 *  - ERC-7201 ReentrancyGuard slot (when provided) is 0 or 1 (NOT_ENTERED = 1 at rest; never an owner address).
 *  - Storage slot 0 equals `bondCount` when `bondCount` is given (PopperRegistry OZ 5.6.1 layout places bondCount
 *    at slot 0 and ReentrancyGuard in ERC-7201 storage), AND is < 2^64 (cannot be an Ownable owner address);
 *    when `bondCount` is omitted (e.g. direct slot-0 status check), asserts slot 0 is 0 or 1.
 *
 * @param {Record<string, string>} storageSlots map from slot hex (lower-case 32-byte 0x hex) to raw storage value hex
 * @param {{bondCount?: bigint|null, requireErc7201?: boolean}} opts
 * @returns {{ok: boolean, reasons: string[], slots: Record<string, string>}}
 */
export function checkProxyStorage(storageSlots, opts = {}) {
  const { bondCount = null, requireErc7201 = false } = opts;
  const reasons = [];
  const normalized = {};

  const getWord = (slotKey) => {
    const k = slotKey.toLowerCase();
    for (const [sk, sv] of Object.entries(storageSlots || {})) {
      if (sk.toLowerCase() === k) return normalizeStorageWord(sv);
    }
    return null;
  };

  // 1. All 5 EIP-1967 / EIP-1822 proxy slots MUST be present and zero.
  for (const [name, slot] of Object.entries(PROXY_SLOTS)) {
    let word;
    try {
      word = getWord(slot);
    } catch (e) {
      reasons.push(`${name}: ${e.message}`);
      continue;
    }
    if (word === null) {
      reasons.push(`${name} (${slot}): missing storage read`);
      continue;
    }
    normalized[name] = word;
    if (word !== ZERO_WORD) {
      reasons.push(`${name} (${slot}) is non-zero: ${word}`);
    }
  }

  // 2. OZ ERC-7201 Ownable & Initializable slots MUST be zero (when present or required).
  for (const [name, slot] of Object.entries(ERC7201_ZERO_SLOTS)) {
    let word;
    try {
      word = getWord(slot);
    } catch (e) {
      reasons.push(`${name}: ${e.message}`);
      continue;
    }
    if (word === null) {
      if (requireErc7201) reasons.push(`${name} (${slot}): missing storage read`);
      continue;
    }
    normalized[name] = word;
    if (word !== ZERO_WORD) {
      reasons.push(`${name} (${slot}) is non-zero: ${word}`);
    }
  }

  // 3. OZ v5.6.1 ERC-7201 ReentrancyGuard._status slot MUST be 0 or 1 (NOT_ENTERED = 1 at rest).
  {
    let word = null;
    try {
      word = getWord(REENTRANCY_GUARD_SLOT);
    } catch (e) {
      reasons.push(`REENTRANCY_GUARD_SLOT: ${e.message}`);
    }
    if (word === null) {
      if (requireErc7201) reasons.push(`REENTRANCY_GUARD_SLOT (${REENTRANCY_GUARD_SLOT}): missing storage read`);
    } else {
      normalized.REENTRANCY_GUARD_SLOT = word;
      const val = BigInt(word);
      if (val !== 0n && val !== 1n) {
        reasons.push(`REENTRANCY_GUARD_SLOT (${REENTRANCY_GUARD_SLOT}) is ${word} (expected 0 or 1)`);
      }
    }
  }

  // 4. Storage slot 0: must match bondCount (and be small, not an Ownable owner address), or be 0/1 if bondCount not given.
  {
    let word = null;
    try {
      word = getWord(SLOT_ZERO);
    } catch (e) {
      reasons.push(`SLOT_ZERO: ${e.message}`);
    }
    if (word === null) {
      reasons.push(`SLOT_ZERO (${SLOT_ZERO}): missing storage read`);
    } else {
      normalized.SLOT_ZERO = word;
      const val = BigInt(word);
      if (bondCount !== null && bondCount !== undefined) {
        const expected = BigInt(bondCount);
        if (val !== expected) {
          reasons.push(`storage slot 0 is ${word} (${val}), expected bondCount ${expected} (possible Ownable owner or layout mismatch)`);
        } else if (val >= MAX_PLAUSIBLE_BOND_COUNT) {
          reasons.push(`storage slot 0 value ${word} is implausibly large for bondCount (looks like an address)`);
        }
      } else if (val !== 0n && val !== 1n) {
        reasons.push(`storage slot 0 is ${word} (expected 0 or 1, not an Ownable owner address)`);
      }
    }
  }

  return { ok: reasons.length === 0, reasons, slots: normalized };
}

/* ------------------------------------------------------------------ exact runtime bytecode verification */

/** Encode an expected immutable value (address, bigint, numeric string, or 32-byte hex) as a 32-byte lower-case hex word. */
function encodeExpectedImmutableWord(name, value) {
  if (typeof value === 'bigint') {
    return bytesToHex(bigintToBytes(value, 32));
  }
  if (typeof value === 'string') {
    if (isHexN(value, 20)) return '0x' + '0'.repeat(24) + value.slice(2).toLowerCase();
    if (isHexN(value, 32)) return value.toLowerCase();
    return bytesToHex(bigintToBytes(parseUint(value, name), 32));
  }
  throw new Error(`unsupported expected immutable value for ${name}`);
}

/**
 * Resolve immutable reference IDs from a Foundry artifact's AST (when present).
 * Maps variable name -> refId string, verifying mutability === 'immutable' when present.
 */
function resolveImmutableNamesFromAst(ast, refIdSet) {
  const nameToRefId = new Map();
  if (!ast || typeof ast !== 'object') return { ok: true, map: nameToRefId };
  const visited = new Set();
  const stack = [ast];
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node || typeof node !== 'object' || visited.has(node)) continue;
    visited.add(node);
    if (node.id !== undefined && refIdSet.has(String(node.id))) {
      const refId = String(node.id);
      if (typeof node.name !== 'string' || node.name.length === 0) {
        return { ok: false, error: `AST node ${refId} matching immutableReferences has no name` };
      }
      if (node.mutability !== undefined && node.mutability !== 'immutable') {
        return { ok: false, error: `AST node ${refId} (${node.name}) has mutability "${node.mutability}", expected "immutable"` };
      }
      if (nameToRefId.has(node.name) && nameToRefId.get(node.name) !== refId) {
        return { ok: false, error: `duplicate AST immutable name "${node.name}" (${nameToRefId.get(node.name)} vs ${refId})` };
      }
      nameToRefId.set(node.name, refId);
    }
    if (Array.isArray(node)) {
      for (const item of node) stack.push(item);
    } else {
      for (const val of Object.values(node)) {
        if (val && typeof val === 'object') stack.push(val);
      }
    }
  }
  return { ok: true, map: nameToRefId };
}

/**
 * Trace a Solidity public immutable getter (`name()`) inside compiled runtime bytecode to find which
 * `immutableReferences` refId it pushes via PUSH32. Works purely from the artifact bytecode (no AST/source needed).
 */
function traceGetterImmutableRef(artBytes, funcName, offsetToRefId) {
  const selHex = selector({ name: funcName, inputs: [] }).slice(2);
  const selBytes = hexToBytes('0x' + selHex);

  // Build instruction stream so we never match selector bytes inside PUSH data.
  const instrs = [];
  for (let pc = 0; pc < artBytes.length; ) {
    const op = artBytes[pc];
    const immLen = op >= 0x60 && op <= 0x7f ? op - 0x5f : 0;
    if (pc + 1 + immLen > artBytes.length) break;
    instrs.push({ pc, op, immLen });
    pc += 1 + immLen;
  }

  const dests = [];
  for (let i = 0; i < instrs.length; i++) {
    const ins = instrs[i];
    if (ins.op !== 0x63) continue; // PUSH4
    if (
      artBytes[ins.pc + 1] !== selBytes[0] ||
      artBytes[ins.pc + 2] !== selBytes[1] ||
      artBytes[ins.pc + 3] !== selBytes[2] ||
      artBytes[ins.pc + 4] !== selBytes[3]
    ) {
      continue;
    }
    // Look ahead up to 6 instructions for EQ (0x14), PUSH1..PUSH3 <dest>, JUMPI (0x57).
    let sawEq = false;
    for (let j = i + 1; j < Math.min(instrs.length, i + 7); j++) {
      const next = instrs[j];
      if (next.op === 0x14) {
        sawEq = true;
        continue;
      }
      if (sawEq && next.op >= 0x60 && next.op <= 0x62 && j + 1 < instrs.length && instrs[j + 1].op === 0x57) {
        const target = Number(bytesToBigint(artBytes.subarray(next.pc + 1, next.pc + 1 + next.immLen)));
        if (target < artBytes.length && artBytes[target] === 0x5b) dests.push(target);
        break;
      }
    }
  }

  for (const startPc of dests) {
    let pc = startPc;
    let lastSmallPush = null;
    const visited = new Set();
    for (let steps = 0; steps < 64 && pc < artBytes.length; steps++) {
      if (visited.has(pc)) break;
      visited.add(pc);
      const op = artBytes[pc];
      if (op === 0x7f) {
        // PUSH32: check if its 32-byte immediate offset is a registered immutable reference.
        const refId = offsetToRefId.get(pc + 1);
        if (refId !== undefined) return refId;
      }
      if (op >= 0x60 && op <= 0x7f) {
        const immLen = op - 0x5f;
        if (pc + 1 + immLen > artBytes.length) break;
        if (immLen <= 3) {
          lastSmallPush = Number(bytesToBigint(artBytes.subarray(pc + 1, pc + 1 + immLen)));
        }
        pc += 1 + immLen;
        continue;
      }
      if (op === 0x57 || op === 0x56) {
        // JUMPI (e.g. non-payable CALLVALUE == 0 check) or JUMP: follow the pushed target JUMPDEST.
        if (lastSmallPush !== null && lastSmallPush < artBytes.length && artBytes[lastSmallPush] === 0x5b) {
          pc = lastSmallPush;
          lastSmallPush = null;
          continue;
        }
        break;
      }
      if (op === 0x00 || op === 0xf3 || op === 0xfd || op === 0xfe || op === 0xff) break;
      pc += 1;
    }
  }
  return null;
}

/**
 * Verify on-chain runtime bytecode against a compiled Foundry artifact.
 *
 * Masks ONLY the exact byte offsets listed in `artifact.deployedBytecode.immutableReferences` (each validated
 * to be a 32-byte all-zero placeholder immediately preceded by PUSH32 0x7f), asserts every non-immutable byte
 * matches byte-for-byte, asserts all occurrences of each immutable reference hold identical bytes, and resolves
 * each immutable via `artifact.ast` (when present) cross-checked against bytecode getter dispatch tracing,
 * failing closed if any immutable cannot be uniquely mapped.
 * When `expectedImmutables` is null/empty, asserts the artifact has zero immutableReferences (exact 100% match).
 *
 * @param {object} artifact Foundry artifact object ({ deployedBytecode: { object, immutableReferences? }, ast? })
 * @param {string} onchainCodeHex 0x-prefixed hex returned by eth_getCode
 * @param {Record<string, string|bigint>|null} expectedImmutables e.g. { FEE_SINK, MIN_COMMIT_DEPOSIT, MAX_COMMIT_DEPOSIT }
 * @param {{allowSynthetic?: boolean}} opts explicit opt-in for synthetic unit-test artifacts whose immutableReferences keys are named directly
 * @returns {{ok: boolean, error?: string, artifactLength?: number, onchainLength?: number, maskedByteCount?: number, staticByteCount?: number, firstMismatchOffset?: number, mismatchCount?: number, onchainCodehash?: string, immutables?: Record<string, {refId: string, occurrences: number, offsets: number[], word: string}>}}
 */
export function verifyRuntimeBytecode(artifact, onchainCodeHex, expectedImmutables = null, opts = {}) {
  const { allowSynthetic = false } = opts;
  if (!artifact || !artifact.deployedBytecode || typeof artifact.deployedBytecode.object !== 'string') {
    return { ok: false, error: 'missing or malformed Foundry artifact (no deployedBytecode.object)' };
  }
  const artHex = artifact.deployedBytecode.object;
  if (!/^0x([0-9a-fA-F]{2})+$/.test(artHex)) {
    return { ok: false, error: 'artifact deployedBytecode.object is empty or not valid hex' };
  }
  if (/__\$[0-9a-fA-F]{34}\$__/.test(artHex)) {
    return { ok: false, error: 'artifact deployedBytecode.object contains unlinked library placeholders' };
  }
  if (!isHex(onchainCodeHex) || onchainCodeHex === '0x') {
    return { ok: false, error: 'on-chain bytecode is empty or not valid hex' };
  }

  const artBytes = hexToBytes(artHex, 1 << 20);
  const liveBytes = hexToBytes(onchainCodeHex, 1 << 20);
  const onchainCodehash = hashCode(onchainCodeHex).hash;

  if (artBytes.length !== liveBytes.length) {
    return {
      ok: false,
      error: `runtime bytecode length mismatch: on-chain ${liveBytes.length} bytes vs artifact ${artBytes.length} bytes`,
      artifactLength: artBytes.length,
      onchainLength: liveBytes.length,
      onchainCodehash,
    };
  }

  const rawRefs = artifact.deployedBytecode.immutableReferences || {};
  if (typeof rawRefs !== 'object' || Array.isArray(rawRefs)) {
    return { ok: false, error: 'artifact immutableReferences is malformed' };
  }

  const mask = new Uint8Array(artBytes.length);
  const refEntries = Object.entries(rawRefs);
  const refIdSet = new Set(refEntries.map(([k]) => k));
  const offsetToRefId = new Map();
  let maskedByteCount = 0;

  for (const [refId, refs] of refEntries) {
    if (!Array.isArray(refs) || refs.length === 0) {
      return { ok: false, error: `immutableReferences[${refId}] must be a non-empty array` };
    }
    for (const r of refs) {
      if (
        !r ||
        !Number.isSafeInteger(r.start) ||
        !Number.isSafeInteger(r.length) ||
        r.length !== 32 ||
        r.start < 1 ||
        r.start + r.length > artBytes.length
      ) {
        return {
          ok: false,
          error: `immutableReferences[${refId}] has invalid range ${JSON.stringify(r)} (expected length 32, start >= 1, within bytecode bounds)`,
        };
      }
      if (artBytes[r.start - 1] !== 0x7f) {
        return {
          ok: false,
          error: `immutableReferences[${refId}] at offset ${r.start} is not preceded by PUSH32 (0x7f), found 0x${artBytes[r.start - 1].toString(16).padStart(2, '0')}`,
        };
      }
      for (let i = r.start; i < r.start + r.length; i++) {
        if (artBytes[i] !== 0x00) {
          return {
            ok: false,
            error: `immutableReferences[${refId}] at offset ${r.start} has non-zero artifact placeholder byte 0x${artBytes[i].toString(16).padStart(2, '0')} at offset ${i}`,
          };
        }
        if (mask[i] !== 0) {
          return { ok: false, error: `overlapping immutableReferences at byte offset ${i}` };
        }
        mask[i] = 1;
        maskedByteCount++;
      }
      offsetToRefId.set(r.start, refId);
    }
  }

  // Exact byte-for-byte comparison on EVERY non-immutable byte.
  let firstMismatchOffset = -1;
  let mismatchCount = 0;
  for (let i = 0; i < artBytes.length; i++) {
    if (mask[i] === 0 && artBytes[i] !== liveBytes[i]) {
      if (firstMismatchOffset === -1) firstMismatchOffset = i;
      mismatchCount++;
    }
  }
  if (mismatchCount > 0) {
    return {
      ok: false,
      error: `non-immutable bytecode mismatch: ${mismatchCount} byte(s) differ (first at offset ${firstMismatchOffset}: on-chain 0x${liveBytes[firstMismatchOffset].toString(16).padStart(2, '0')} vs artifact 0x${artBytes[firstMismatchOffset].toString(16).padStart(2, '0')})`,
      artifactLength: artBytes.length,
      onchainLength: liveBytes.length,
      maskedByteCount,
      staticByteCount: artBytes.length - maskedByteCount,
      firstMismatchOffset,
      mismatchCount,
      onchainCodehash,
    };
  }

  // Extract each immutable refId's embedded bytes and verify all occurrences of that refId are identical.
  const extractedByRefId = new Map();
  for (const [refId, refs] of refEntries) {
    let firstHex = null;
    const offsets = [];
    for (const r of refs) {
      const sliceHex = bytesToHex(liveBytes.subarray(r.start, r.start + r.length));
      if (firstHex === null) firstHex = sliceHex;
      else if (sliceHex !== firstHex) {
        return {
          ok: false,
          error: `immutable ref ${refId} has inconsistent embedded values across offsets (${offsets[0]}: ${firstHex} vs ${r.start}: ${sliceHex})`,
          artifactLength: artBytes.length,
          onchainLength: liveBytes.length,
          maskedByteCount,
          staticByteCount: artBytes.length - maskedByteCount,
          onchainCodehash,
        };
      }
      offsets.push(r.start);
    }
    extractedByRefId.set(refId, { refId, occurrences: refs.length, offsets, word: firstHex, length: refs[0].length });
  }

  // Contracts expected to have ZERO immutables (e.g. Phase-1 verifiers).
  if (expectedImmutables === null || expectedImmutables === undefined) {
    if (refEntries.length > 0) {
      return {
        ok: false,
        error: `artifact declares ${refEntries.length} immutable reference(s) but none were expected`,
        artifactLength: artBytes.length,
        onchainLength: liveBytes.length,
        maskedByteCount,
        staticByteCount: artBytes.length - maskedByteCount,
        onchainCodehash,
      };
    }
    return {
      ok: true,
      artifactLength: artBytes.length,
      onchainLength: liveBytes.length,
      maskedByteCount: 0,
      staticByteCount: artBytes.length,
      onchainCodehash,
      immutables: {},
    };
  }

  const expectedNames = Object.keys(expectedImmutables);
  if (refEntries.length !== expectedNames.length) {
    return {
      ok: false,
      error: `artifact immutable count (${refEntries.length}) does not match expected immutable count (${expectedNames.length})`,
      artifactLength: artBytes.length,
      onchainLength: liveBytes.length,
      maskedByteCount,
      staticByteCount: artBytes.length - maskedByteCount,
      onchainCodehash,
    };
  }

  // Encode expected words and verify canonical address padding when applicable.
  const expectedWords = new Map();
  for (const name of expectedNames) {
    try {
      expectedWords.set(name, encodeExpectedImmutableWord(name, expectedImmutables[name]));
    } catch (e) {
      return { ok: false, error: e.message, onchainCodehash };
    }
  }

  // Resolve refId -> expectedName via artifact.ast (preferred when present) cross-checked with bytecode getter trace.
  // Fails closed if any immutable cannot be uniquely mapped (no silent multiset fallback).
  const astRes = resolveImmutableNamesFromAst(artifact.ast, refIdSet);
  if (!astRes.ok) {
    return { ok: false, error: astRes.error, onchainCodehash };
  }
  const astNameToRefId = astRes.map;

  const nameToRefId = new Map();
  const usedRefIds = new Set();
  for (const name of expectedNames) {
    const fromAst = astNameToRefId.has(name) ? astNameToRefId.get(name) : null;
    const fromTrace = traceGetterImmutableRef(artBytes, name, offsetToRefId);
    if (fromAst !== null && fromTrace !== null && fromAst !== fromTrace) {
      return {
        ok: false,
        error: `AST and bytecode getter trace disagree for immutable ${name} (AST ref ${fromAst} vs bytecode ref ${fromTrace})`,
        onchainCodehash,
      };
    }
    let refId = fromAst ?? fromTrace;
    if (refId === null && allowSynthetic && extractedByRefId.has(name)) {
      refId = name;
    }
    if (refId === null) {
      return {
        ok: false,
        error: `cannot uniquely map immutable "${name}" to an immutableReferences id (no matching AST node and no bytecode getter trace)`,
        onchainCodehash,
      };
    }
    if (usedRefIds.has(refId)) {
      return {
        ok: false,
        error: `multiple expected immutables resolved to the same immutableReferences id ${refId}`,
        onchainCodehash,
      };
    }
    nameToRefId.set(name, refId);
    usedRefIds.add(refId);
  }

  const resolvedImmutables = {};
  for (const name of expectedNames) {
    const refId = nameToRefId.get(name);
    const ext = extractedByRefId.get(refId);
    const want = expectedWords.get(name);
    if (ext.word !== want) {
      return {
        ok: false,
        error: `embedded immutable ${name} (ref ${refId}, ${ext.occurrences} occurrence(s)) is ${ext.word}, expected ${want}`,
        artifactLength: artBytes.length,
        onchainLength: liveBytes.length,
        maskedByteCount,
        staticByteCount: artBytes.length - maskedByteCount,
        onchainCodehash,
      };
    }
    resolvedImmutables[name] = { refId, occurrences: ext.occurrences, offsets: ext.offsets, word: ext.word };
  }

  return {
    ok: true,
    artifactLength: artBytes.length,
    onchainLength: liveBytes.length,
    maskedByteCount,
    staticByteCount: artBytes.length - maskedByteCount,
    onchainCodehash,
    immutables: resolvedImmutables,
  };
}

/* ------------------------------------------------------------------ full deployment verifier */

/** `ok` is true, false, or null for a check that was not made. null is not a pass: a reader has to test for `=== true`. */
function addCheck(checks, id, name, ok, detail, extra = {}) {
  checks.push({ id, name, ok, state: ok === null ? 'not_checked' : ok ? 'passed' : 'failed', detail, ...extra });
}

const DEPLOY_TX_NAME = 'Deployment transaction';
const CREATION_NOT_CHECKED = 'the creation transaction, the constructor that ran and the initial storage were NOT checked';

function serializeBigInt(value) {
  return JSON.stringify(value, (_, v) => (typeof v === 'bigint' ? v.toString() : v), 2);
}

/** Validates and normalises every option. Throws on the first bad one; collects the "not supplied" warnings. */
function validateOptions(options, warnings) {
  const {
    rpc,
    rpc2 = null,
    registry: registryRaw,
    chain: expectedChainRaw = null,
    feeSink: expectedFeeSinkRaw = null,
    minDeposit: expectedMinDepositRaw = null,
    maxDeposit: expectedMaxDepositRaw = null,
    verifiers = [],
    strict = false,
    deployTx: deployTxRaw = null,
    feeSinkKind = null,
  } = options || {};

  const urls = [validateRpcUrl(rpc).toString()];
  if (rpc2 !== null && rpc2 !== undefined && String(rpc2).trim() !== '') {
    const u2 = validateRpcUrl(rpc2).toString();
    if (u2 === urls[0]) throw new Error('--rpc2 must be a different URL from --rpc');
    urls.push(u2);
  }
  const paReg = parseAddress(registryRaw);
  if (!paReg.ok) throw new Error('registry address: ' + paReg.error);
  const registry = paReg.address;
  const registryChecksum = paReg.checksum;

  let expectedChain = null;
  if (expectedChainRaw !== null && expectedChainRaw !== undefined && String(expectedChainRaw).trim() !== '') {
    expectedChain = typeof expectedChainRaw === 'bigint' ? expectedChainRaw : parseChainId(String(expectedChainRaw));
    if (expectedChain === null || expectedChain <= 0n) throw new Error('invalid --chain value');
  }

  let expectedFeeSink = null;
  if (expectedFeeSinkRaw !== null && expectedFeeSinkRaw !== undefined && String(expectedFeeSinkRaw).trim() !== '') {
    const paSink = parseAddress(expectedFeeSinkRaw);
    if (!paSink.ok) throw new Error('--fee-sink: ' + paSink.error);
    expectedFeeSink = paSink.address;
  }

  const expectedMinDeposit =
    expectedMinDepositRaw !== null && expectedMinDepositRaw !== undefined && String(expectedMinDepositRaw).trim() !== ''
      ? parseUint(expectedMinDepositRaw, '--min-deposit')
      : null;
  const expectedMaxDeposit =
    expectedMaxDepositRaw !== null && expectedMaxDepositRaw !== undefined && String(expectedMaxDepositRaw).trim() !== ''
      ? parseUint(expectedMaxDepositRaw, '--max-deposit')
      : null;

  const deployTx = deployTxRaw === null || deployTxRaw === undefined ? null : parseTxHash(deployTxRaw);
  if (deployTx === null && deployTxRaw !== null && deployTxRaw !== undefined) throw new Error('--deploy-tx must be a 32-byte transaction hash');
  if (feeSinkKind !== null && !FEE_SINK_KINDS.includes(feeSinkKind)) throw new Error(`--fee-sink-kind must be ${FEE_SINK_KINDS.join(' or ')}`);

  const normVerifiers = verifiers.map((v) => {
    if (typeof v.name !== 'string' || !/^[A-Za-z0-9_]+$/.test(v.name)) throw new Error('invalid verifier contract name');
    if (!PHASE1_NAMES.has(v.name)) {
      const message = `verifier ${v.name}: strict deployment evidence accepts only the four Phase-1 verifiers. Check extensions separately.`;
      if (strict) throw new Error(message);
      warnings.push(message);
    }
    const pa = parseAddress(v.address);
    if (!pa.ok) throw new Error(`verifier ${v.name}: ${pa.error}`);
    return { name: v.name, address: pa.address, checksum: pa.checksum };
  });
  const verifierNames = normVerifiers.map((v) => v.name);
  if (new Set(verifierNames).size !== verifierNames.length) throw new Error('duplicate verifier name');
  for (const v of PHASE1_VERIFIERS) {
    if (!verifierNames.includes(v.name)) warnings.push(`${v.name} not supplied; Phase-1 verifier evidence is incomplete`);
  }

  if (urls.length === 1) {
    warnings.push('single RPC endpoint only; pass --rpc2 <independent url> to cross-check against a second source');
  } else if (normalizedHostKey(urls[0]) === normalizedHostKey(urls[1])) {
    warnings.push(`both RPC URLs share the same host (${normalizedHostKey(urls[0])}): that is one source, not two independent endpoints`);
  }
  if (expectedChain === null) {
    warnings.push('--chain not supplied; chain ID was read from RPC(s) without an independent expected chain check');
  }
  if (expectedFeeSink === null) {
    warnings.push('--fee-sink not supplied; FEE_SINK was verified self-consistent between bytecode and RPC(s) only');
  }
  if (expectedMinDeposit === null) {
    warnings.push('--min-deposit not supplied; MIN_COMMIT_DEPOSIT was verified self-consistent between bytecode and RPC(s) only');
  }
  if (expectedMaxDeposit === null) {
    warnings.push('--max-deposit not supplied; MAX_COMMIT_DEPOSIT was verified self-consistent between bytecode and RPC(s) only');
  }

  return { urls, registry, registryChecksum, expectedChain, expectedFeeSink, expectedMinDeposit, expectedMaxDeposit, normVerifiers, deployTx, feeSinkKind };
}

/**
 * Run the deployment & immutability verification checks against 1 or 2 RPC endpoints.
 * Throws UsageError for bad options, before any network access.
 *
 * @param {{
 *   rpc: string,
 *   rpc2?: string|null,
 *   registry: string,
 *   chain?: bigint|string|number|null,
 *   feeSink?: string|null,
 *   minDeposit?: bigint|string|null,
 *   maxDeposit?: bigint|string|null,
 *   verifiers?: Array<{name: string, address: string}>,
 *   artifactRoot?: string,
 *   strict?: boolean,
 *   deployTx?: string|null,
 *   feeSinkKind?: 'eoa'|'contract'|null,
 *   allowUnpinnedArtifacts?: boolean,
 *   mkClient?: (url: string) => RpcClient,
 * }} options
 */
export async function verifyDeployment(options) {
  const {
    artifactRoot = REPO_ROOT,
    strict = false,
    allowUnpinnedArtifacts = false,
    mkClient = (u) => new RpcClient(u),
  } = options || {};

  const checks = [];
  const warnings = [];
  let valid;
  try {
    valid = validateOptions(options, warnings);
  } catch (e) {
    throw new UsageError(e.message);
  }
  const { urls, registry, registryChecksum, expectedChain, expectedFeeSink, expectedMinDeposit, expectedMaxDeposit, normVerifiers, deployTx, feeSinkKind } = valid;

  // Each artifact is read once, so the bytes that are compared with the manifest are the bytes every later check uses.
  const artifacts = {};
  const artifactErrors = {};
  for (const name of new Set([...PINNED_CONTRACTS, ...normVerifiers.map((v) => v.name)])) {
    try {
      artifacts[name] = loadArtifact(name, artifactRoot);
    } catch (e) {
      artifactErrors[name] = e.message;
    }
  }
  const getArtifact = (name) => {
    if (!artifacts[name]) throw new Error(artifactErrors[name]);
    return artifacts[name];
  };
  let manifest = null;
  let manifestSha256 = null;
  let pinProblems;
  try {
    ({ manifest, sha256: manifestSha256 } = loadManifest());
    pinProblems = comparePins(manifest, artifacts);
  } catch (e) {
    pinProblems = [e.message];
  }
  const pinned = pinProblems.length === 0;
  if (allowUnpinnedArtifacts) {
    warnings.push(`--allow-unpinned-artifacts: LOCAL ARTIFACTS ARE NOT REQUIRED TO BE THE PINNED BUILD, this report is not deployment evidence${pinned ? '' : ` (${pinProblems.join('; ')})`}`);
  } else if (!pinned && !strict) {
    warnings.push(`local artifacts are not the pinned build, so a match with them proves little: ${pinProblems.join('; ')}`);
  }

  const clients = urls.map((u) => mkClient(u));
  const summary = {
    registry: registryChecksum,
    sources: urls.length,
    rpcHosts: urls.map(normalizedHostKey),
    chainId: null,
    block: null,
    blockHash: null,
    blockTimestamp: null,
    registryCodehash: null,
    immutables: null,
    bondCount: null,
    artifacts: { pinned, manifest: MANIFEST_NAME, manifestSha256 },
    feeSink: null,
    deployment: null,
    creationChecked: false,
  };

  const finish = () => {
    if (!checks.some((c) => c.id === 'deploy_tx')) {
      addCheck(checks, 'deploy_tx', DEPLOY_TX_NAME, null, `${CREATION_NOT_CHECKED}: ${deployTx === null
        ? '--deploy-tx was not supplied. Equal runtime code does not show what another constructor wrote to storage'
        : 'the run stopped before this check'}`);
    }
    const passed = checks.filter((c) => c.ok === true).length;
    const failed = checks.filter((c) => c.ok === false).length;
    const ok = failed === 0;
    const strictOk = ok && warnings.length === 0;
    return {
      ok,
      strictOk,
      exitCode: (strict ? strictOk : ok) ? 0 : 1,
      passed,
      failed,
      notChecked: checks.length - passed - failed,
      warnings,
      summary,
      checks,
    };
  };

  // =========================================================================
  // Check 1: Multi-RPC pin & agreement
  // =========================================================================
  let chainId;
  let commonBlock;
  let tag;
  let pinnedBlocks;
  try {
    const probes = await Promise.all(
      clients.map(async (c) => ({ chainId: await c.chainId(), block: await c.latestBlock() })),
    );
    chainId = probes[0].chainId;
    if (probes.some((p) => p.chainId !== chainId)) {
      addCheck(checks, 'rpc_agreement', 'Multi-RPC pin & agreement', false, `RPC endpoints report different chain ids: ${probes.map((p) => p.chainId).join(' vs ')}`);
      return finish();
    }
    if (expectedChain !== null && chainId !== expectedChain) {
      addCheck(checks, 'rpc_agreement', 'Multi-RPC pin & agreement', false, `chain id mismatch: RPC reports ${chainId}, expected ${expectedChain}`);
      return finish();
    }
    const lo = probes.reduce((m, p) => (p.block.number < m ? p.block.number : m), probes[0].block.number);
    const hi = probes.reduce((m, p) => (p.block.number > m ? p.block.number : m), probes[0].block.number);
    if (hi - lo > MAX_BLOCK_SKEW) {
      addCheck(checks, 'rpc_agreement', 'Multi-RPC pin & agreement', false, `head skew ${hi - lo} blocks exceeds MAX_BLOCK_SKEW (${MAX_BLOCK_SKEW}): ${probes.map((p) => p.block.number).join(' vs ')}`);
      return finish();
    }
    commonBlock = lo;
    tag = '0x' + commonBlock.toString(16);
    pinnedBlocks = await Promise.all(clients.map((c) => c.blockAt(tag)));

    if (pinnedBlocks.some((b) => b.number !== commonBlock)) {
      addCheck(checks, 'rpc_agreement', 'Multi-RPC pin & agreement', false, `RPC returned wrong block number for pinned block ${commonBlock}: ${pinnedBlocks.map((b) => b.number).join(' vs ')}`);
      return finish();
    }
    const ts = pinnedBlocks[0].timestamp;
    if (pinnedBlocks.some((b) => b.timestamp !== ts)) {
      addCheck(checks, 'rpc_agreement', 'Multi-RPC pin & agreement', false, `RPC endpoints disagree on block timestamp at block ${commonBlock}: ${pinnedBlocks.map((b) => b.timestamp).join(' vs ')}`);
      return finish();
    }
    const hashes = pinnedBlocks.map((b) => b.hash);
    if (urls.length > 1) {
      if (hashes.some((h) => h === null)) {
        addCheck(checks, 'rpc_agreement', 'Multi-RPC pin & agreement', false, `at least one RPC endpoint omitted block.hash for pinned block ${commonBlock}; cannot verify agreement`);
        return finish();
      }
      if (hashes.some((h) => h !== hashes[0])) {
        addCheck(checks, 'rpc_agreement', 'Multi-RPC pin & agreement', false, `RPC endpoints disagree on block hash at block ${commonBlock}: ${hashes.join(' vs ')}`);
        return finish();
      }
    } else if (hashes[0] === null) {
      warnings.push(`RPC endpoint omitted block.hash for pinned block ${commonBlock}`);
    }

    summary.chainId = chainId;
    summary.block = commonBlock;
    summary.blockHash = hashes[0];
    summary.blockTimestamp = ts;
    addCheck(
      checks,
      'rpc_agreement',
      'Multi-RPC pin & agreement',
      true,
      `chain ${chainId}, pinned block ${commonBlock}${hashes[0] ? ` (${hashes[0]})` : ''}, timestamp ${ts}, ${urls.length} RPC source${urls.length === 1 ? '' : 's'}`,
    );
  } catch (e) {
    addCheck(checks, 'rpc_agreement', 'Multi-RPC pin & agreement', false, `RPC probe/pin failed: ${describeFailure(e)}`);
    return finish();
  }

  // The reference itself: local artifacts against the committed manifest. An unpinned reference makes checks 2, 3 and 5 pass
  // for whatever happened to be compiled, so --strict refuses it. Outside --strict it is the warning recorded above.
  if (pinned) {
    addCheck(checks, 'artifact_pin', 'Local artifacts match the build manifest', true, `${PINNED_CONTRACTS.length} artifact(s) match ${MANIFEST_NAME} (sha256 ${manifestSha256})`, { manifestSha256 });
  } else if (strict && !allowUnpinnedArtifacts) {
    addCheck(checks, 'artifact_pin', 'Local artifacts match the build manifest', false, `artifact not pinned: ${pinProblems.join('; ')}`, { manifestSha256 });
  }

  // =========================================================================
  // Fetch on-chain registry code, constants/immutables, and storage slots across all RPCs
  // =========================================================================
  let liveRegistryCode = null;
  let registryCodeError = null;
  try {
    const codes = await Promise.all(clients.map((c) => c.getCode(registry, tag)));
    if (codes.some((c) => c === '0x')) {
      registryCodeError = `no contract code at ${registryChecksum} on chain ${chainId} at block ${commonBlock}`;
    } else if (codes.some((c) => c !== codes[0])) {
      registryCodeError = `RPC endpoints return DIFFERENT runtime bytecode for registry ${registryChecksum} (${codes.map((c) => hashCode(c).hash).join(' vs ')})`;
    } else {
      liveRegistryCode = codes[0];
      summary.registryCodehash = hashCode(liveRegistryCode).hash;
    }
  } catch (e) {
    registryCodeError = `eth_getCode failed for registry: ${describeFailure(e)}`;
  }

  // Fetch all 19 zero-arg getters (15 constants, 3 immutables, bondCount) from every RPC.
  const getterCalls = GETTER_SPECS.map((g) => ({ to: registry, data: encodeCall(g.fn, []) }));
  let onchainValues = null;
  const constFailures = [];
  try {
    const perRpcRaw = await Promise.all(clients.map((c) => c.ethCallBatch(getterCalls, tag)));
    const decodedPerRpc = perRpcRaw.map((rs, rpcIdx) => {
      const m = {};
      GETTER_SPECS.forEach((g, i) => {
        const r = rs[i];
        if (!r.ok) {
          m[g.name] = { ok: false, error: `RPC #${rpcIdx + 1} ${g.name}(): ${describeFailure(r.error)}` };
          return;
        }
        try {
          m[g.name] = { ok: true, value: decodeOutputs(g.fn, r.data)[0] };
        } catch (e) {
          m[g.name] = { ok: false, error: `RPC #${rpcIdx + 1} ${g.name}() decode failed: ${describeFailure(e)}` };
        }
      });
      return m;
    });

    onchainValues = {};
    for (const g of GETTER_SPECS) {
      const results = decodedPerRpc.map((m) => m[g.name]);
      const failedResult = results.find((r) => !r.ok);
      if (failedResult) {
        constFailures.push(failedResult.error);
        continue;
      }
      const firstVal = results[0].value;
      if (results.some((r) => r.value !== firstVal)) {
        constFailures.push(`RPC endpoints disagree on ${g.name}(): ${results.map((r) => String(r.value)).join(' vs ')}`);
        continue;
      }
      onchainValues[g.name] = firstVal;
    }
  } catch (e) {
    constFailures.push(`eth_call batch failed: ${describeFailure(e)}`);
  }

  const onchainImmutables =
    onchainValues &&
    onchainValues.FEE_SINK !== undefined &&
    onchainValues.MIN_COMMIT_DEPOSIT !== undefined &&
    onchainValues.MAX_COMMIT_DEPOSIT !== undefined
      ? {
          FEE_SINK: onchainValues.FEE_SINK,
          MIN_COMMIT_DEPOSIT: onchainValues.MIN_COMMIT_DEPOSIT,
          MAX_COMMIT_DEPOSIT: onchainValues.MAX_COMMIT_DEPOSIT,
        }
      : null;

  if (onchainImmutables) {
    summary.immutables = {
      FEE_SINK: toChecksumAddress(onchainImmutables.FEE_SINK),
      MIN_COMMIT_DEPOSIT: onchainImmutables.MIN_COMMIT_DEPOSIT,
      MAX_COMMIT_DEPOSIT: onchainImmutables.MAX_COMMIT_DEPOSIT,
    };
  }
  if (onchainValues && onchainValues.bondCount !== undefined) {
    summary.bondCount = onchainValues.bondCount;
  }

  // =========================================================================
  // Check 2: Exact runtime bytecode match against `forge build` artifact
  // =========================================================================
  let registryArtifact = null;
  let registryArtifactError = null;
  try {
    registryArtifact = getArtifact('PopperRegistry');
  } catch (e) {
    registryArtifactError = e.message;
  }

  if (registryCodeError) {
    addCheck(checks, 'registry_bytecode', 'Registry exact bytecode match', false, registryCodeError);
  } else if (registryArtifactError) {
    addCheck(checks, 'registry_bytecode', 'Registry exact bytecode match', false, registryArtifactError);
  } else if (!onchainImmutables) {
    // Fail closed: embedded immutables cannot be verified without consistent on-chain FEE_SINK / MIN_COMMIT_DEPOSIT / MAX_COMMIT_DEPOSIT reads.
    addCheck(
      checks,
      'registry_bytecode',
      'Registry exact bytecode match',
      false,
      'cannot verify embedded immutables because on-chain FEE_SINK / MIN_COMMIT_DEPOSIT / MAX_COMMIT_DEPOSIT could not be read consistently',
    );
  } else {
    const res = verifyRuntimeBytecode(registryArtifact, liveRegistryCode, onchainImmutables);
    if (res.ok) {
      addCheck(
        checks,
        'registry_bytecode',
        'Registry exact bytecode match',
        true,
        `${res.onchainLength} bytes matched (${res.staticByteCount} static bytes exact + ${res.maskedByteCount} immutable bytes verified against FEE_SINK, MIN_COMMIT_DEPOSIT, MAX_COMMIT_DEPOSIT); codehash ${res.onchainCodehash}`,
        { codehash: res.onchainCodehash, length: res.onchainLength, immutables: res.immutables },
      );
    } else {
      addCheck(checks, 'registry_bytecode', 'Registry exact bytecode match', false, res.error, {
        codehash: res.onchainCodehash,
        firstMismatchOffset: res.firstMismatchOffset,
        mismatchCount: res.mismatchCount,
      });
    }
  }

  // =========================================================================
  // Check 3: Phase-1 verifier exact bytecode match (for --verifiers)
  // =========================================================================
  const liveVerifierCodes = [];
  if (normVerifiers.length > 0) {
    const verifierResults = [];
    const verifierFailures = [];
    for (const v of normVerifiers) {
      let art;
      try {
        art = getArtifact(v.name);
      } catch (e) {
        verifierFailures.push(`${v.name} (${v.checksum}): ${e.message}`);
        continue;
      }
      let code;
      try {
        const codes = await Promise.all(clients.map((c) => c.getCode(v.address, tag)));
        if (codes.some((c) => c === '0x')) {
          verifierFailures.push(`${v.name} (${v.checksum}): no contract code on chain ${chainId}`);
          continue;
        }
        if (codes.some((c) => c !== codes[0])) {
          verifierFailures.push(`${v.name} (${v.checksum}): RPC endpoints return DIFFERENT bytecode`);
          continue;
        }
        code = codes[0];
      } catch (e) {
        verifierFailures.push(`${v.name} (${v.checksum}): eth_getCode failed (${describeFailure(e)})`);
        continue;
      }
      liveVerifierCodes.push({ name: v.name, address: v.checksum, code });
      const cmp = verifyRuntimeBytecode(art, code, null);
      const del = checkDelegationBytecode(code);
      if (!cmp.ok) {
        verifierFailures.push(`${v.name} (${v.checksum}): ${cmp.error}`);
      } else if (!del.ok) {
        verifierFailures.push(`${v.name} (${v.checksum}): ${del.reasons.join('; ')}`);
      } else {
        verifierResults.push({
          name: v.name,
          address: v.checksum,
          codehash: cmp.onchainCodehash,
          length: cmp.onchainLength,
          isPhase1: PHASE1_NAMES.has(v.name),
        });
      }
    }
    addCheck(
      checks,
      'verifier_bytecodes',
      'Verifier exact bytecode match',
      verifierFailures.length === 0,
      verifierFailures.length === 0
        ? `${verifierResults.length} verifier(s) matched compiled artifacts byte-for-byte (${verifierResults.map((r) => `${r.name}=${r.codehash}`).join(', ')})`
        : verifierFailures.join('; '),
      { verifiers: verifierResults },
    );
  }

  // =========================================================================
  // Check 4: Zero proxy & delegation checks
  // =========================================================================
  {
    const proxyReasons = [];
    if (liveRegistryCode) {
      const del = checkDelegationBytecode(liveRegistryCode);
      if (!del.ok) proxyReasons.push(...del.reasons);
    } else {
      proxyReasons.push(registryCodeError || 'registry bytecode unavailable for delegation check');
    }

    const slotsToRead = [
      ...Object.entries(PROXY_SLOTS),
      ...Object.entries(ERC7201_ZERO_SLOTS),
      ['REENTRANCY_GUARD_SLOT', REENTRANCY_GUARD_SLOT],
      ['SLOT_ZERO', SLOT_ZERO],
    ];
    try {
      const slotCalls = slotsToRead.map(([, slot]) => ({ method: 'eth_getStorageAt', params: [registry, slot, tag] }));
      const perRpcSlots = await Promise.all(clients.map((c) => c.batch(slotCalls)));
      const agreedSlotMap = {};
      let storageIoFailed = false;
      for (let i = 0; i < slotsToRead.length; i++) {
        const [name, slot] = slotsToRead[i];
        const words = [];
        let okAll = true;
        for (let r = 0; r < perRpcSlots.length; r++) {
          const item = perRpcSlots[r][i];
          if (!item.ok) {
            proxyReasons.push(`RPC #${r + 1} eth_getStorageAt(${name}) failed: ${describeFailure(item.error)}`);
            okAll = false;
            storageIoFailed = true;
            break;
          }
          try {
            words.push(normalizeStorageWord(item.result));
          } catch (e) {
            proxyReasons.push(`RPC #${r + 1} eth_getStorageAt(${name}): ${e.message}`);
            okAll = false;
            storageIoFailed = true;
            break;
          }
        }
        if (!okAll) continue;
        if (words.some((w) => w !== words[0])) {
          proxyReasons.push(`RPC endpoints disagree on storage slot ${name} (${slot}): ${words.join(' vs ')}`);
          storageIoFailed = true;
          continue;
        }
        agreedSlotMap[slot] = words[0];
      }
      // Always evaluate storage slots whenever eth_getStorageAt succeeded, even if checkDelegationBytecode failed.
      if (!storageIoFailed) {
        const storageCheck = checkProxyStorage(agreedSlotMap, {
          bondCount: onchainValues && onchainValues.bondCount !== undefined ? onchainValues.bondCount : null,
          requireErc7201: true,
        });
        if (!storageCheck.ok) proxyReasons.push(...storageCheck.reasons);
      }
    } catch (e) {
      proxyReasons.push(`eth_getStorageAt failed: ${describeFailure(e)}`);
    }

    addCheck(
      checks,
      'proxy_and_delegation',
      'Zero proxy & delegation checks',
      proxyReasons.length === 0,
      proxyReasons.length === 0
        ? 'EIP-1967 (impl/admin/beacon/rollback), EIP-1822, ERC-7201 (Ownable/Initializable) all zero; ReentrancyGuard status clean; slot 0 matches bondCount; no EIP-1167/EIP-7702 proxy'
        : proxyReasons.join('; '),
    );
  }

  // =========================================================================
  // Check 5: Static EVM opcode scanner (artifacts + live bytecode)
  // =========================================================================
  {
    const opcodeFailures = [];
    const scanned = [];

    const scanOne = (label, bytecodeHex) => {
      const res = scanForbiddenOpcodes(bytecodeHex);
      scanned.push({ label, bytes: res.byteLength, instructions: res.instructionsScanned, findings: res.findings.length });
      if (!res.ok) {
        const desc = res.findings.map((f) => `${f.name} (${f.opcode}) at pc=${f.pc}`).join(', ');
        opcodeFailures.push(`${label}: forbidden opcode(s) found: ${desc}`);
      }
    };

    if (registryArtifact) {
      scanOne('artifact:PopperRegistry', registryArtifact.deployedBytecode.object);
    } else {
      opcodeFailures.push(`artifact:PopperRegistry: ${registryArtifactError}`);
    }

    if (liveRegistryCode) {
      scanOne(`onchain:PopperRegistry(${registryChecksum})`, liveRegistryCode);
    } else {
      opcodeFailures.push(`onchain:PopperRegistry: ${registryCodeError || 'unavailable'}`);
    }

    for (const v of PHASE1_VERIFIERS) {
      try {
        const art = getArtifact(v.name);
        scanOne(`artifact:${v.name}`, art.deployedBytecode.object);
      } catch (e) {
        opcodeFailures.push(`artifact:${v.name}: ${e.message}`);
      }
    }

    for (const lv of liveVerifierCodes) {
      scanOne(`onchain:${lv.name}(${lv.address})`, lv.code);
    }

    addCheck(
      checks,
      'forbidden_opcodes',
      'Static EVM opcode scan (no CREATE / CREATE2 / SELFDESTRUCT / DELEGATECALL / CALLCODE)',
      opcodeFailures.length === 0,
      opcodeFailures.length === 0
        ? `0 forbidden opcodes across ${scanned.length} bytecode image(s) (${scanned.map((s) => `${s.label}:${s.bytes}B`).join(', ')})`
        : opcodeFailures.join('; '),
      { scanned },
    );
  }

  // =========================================================================
  // Check 6: On-chain constants & immutables verification
  // =========================================================================
  {
    const failures = [...constFailures];
    if (onchainValues) {
      for (const [name, expected] of Object.entries(EXPECTED_CONSTANTS)) {
        if (!(name in onchainValues)) continue; // already recorded in constFailures
        const actual = onchainValues[name];
        if (actual !== expected) {
          failures.push(`${name}: on-chain ${actual} !== expected ${expected}`);
        }
      }
      if ('FEE_SINK' in onchainValues) {
        if (onchainValues.FEE_SINK === ZERO_ADDRESS) {
          failures.push('FEE_SINK is the zero address');
        } else if (expectedFeeSink !== null && onchainValues.FEE_SINK !== expectedFeeSink) {
          failures.push(`FEE_SINK: on-chain ${toChecksumAddress(onchainValues.FEE_SINK)} !== expected --fee-sink ${toChecksumAddress(expectedFeeSink)}`);
        }
      }
      if ('MIN_COMMIT_DEPOSIT' in onchainValues) {
        if (onchainValues.MIN_COMMIT_DEPOSIT === 0n) {
          failures.push('MIN_COMMIT_DEPOSIT is 0');
        }
        if (expectedMinDeposit !== null && onchainValues.MIN_COMMIT_DEPOSIT !== expectedMinDeposit) {
          failures.push(`MIN_COMMIT_DEPOSIT: on-chain ${onchainValues.MIN_COMMIT_DEPOSIT} !== expected --min-deposit ${expectedMinDeposit}`);
        }
      }
      if ('MAX_COMMIT_DEPOSIT' in onchainValues) {
        if (onchainValues.MAX_COMMIT_DEPOSIT > MAX_UINT96) {
          failures.push(`MAX_COMMIT_DEPOSIT (${onchainValues.MAX_COMMIT_DEPOSIT}) exceeds uint96 max`);
        }
        if ('MIN_COMMIT_DEPOSIT' in onchainValues && onchainValues.MAX_COMMIT_DEPOSIT < onchainValues.MIN_COMMIT_DEPOSIT) {
          failures.push(`MAX_COMMIT_DEPOSIT (${onchainValues.MAX_COMMIT_DEPOSIT}) < MIN_COMMIT_DEPOSIT (${onchainValues.MIN_COMMIT_DEPOSIT})`);
        }
        if (expectedMaxDeposit !== null && onchainValues.MAX_COMMIT_DEPOSIT !== expectedMaxDeposit) {
          failures.push(`MAX_COMMIT_DEPOSIT: on-chain ${onchainValues.MAX_COMMIT_DEPOSIT} !== expected --max-deposit ${expectedMaxDeposit}`);
        }
      }
    }

    addCheck(
      checks,
      'constants_and_immutables',
      'On-chain constants & immutables',
      failures.length === 0,
      failures.length === 0
        ? `all ${Object.keys(EXPECTED_CONSTANTS).length} constants + 3 immutables (FEE_SINK=${summary.immutables.FEE_SINK}, MIN=${summary.immutables.MIN_COMMIT_DEPOSIT}, MAX=${summary.immutables.MAX_COMMIT_DEPOSIT}) + bondCount=${summary.bondCount} verified`
        : failures.join('; '),
      { values: onchainValues },
    );
  }

  // =========================================================================
  // Check 7: what kind of account the immutable fee sink is
  // =========================================================================
  {
    const name = 'Fee sink account kind';
    if (!onchainImmutables) {
      addCheck(checks, 'fee_sink_code', name, false, 'not checked: FEE_SINK could not be read consistently');
    } else {
      const res = await checkFeeSink({ clients, address: onchainImmutables.FEE_SINK, tag, expectedKind: feeSinkKind });
      if (res.sink) summary.feeSink = { address: summary.immutables.FEE_SINK, ...res.sink };
      const seen = res.sink && {
        eoa: `no code at block ${commonBlock}: an EOA, or an address where nothing is deployed yet`,
        contract: `a contract (${res.sink.codeSize} bytes, codehash ${res.sink.codehash})`,
        'eip7702-delegated': `an EIP-7702 delegated account (delegate ${res.sink.delegate ?? 'unreadable'})`,
      }[res.sink.kind];
      if (res.ok && res.sink.kind === 'eip7702-delegated') {
        warnings.push(`FEE_SINK is ${seen}: its key holder can change what its code does at any time`);
      }
      addCheck(checks, 'fee_sink_code', name, res.ok, res.ok ? seen : res.reasons.join('; '));
    }
  }

  // =========================================================================
  // Check 8: the transaction that created the registry. Without --deploy-tx, finish() lists it as not checked.
  // =========================================================================
  if (deployTx !== null) {
    const name = DEPLOY_TX_NAME;
    let creation = null;
    if (allowUnpinnedArtifacts && registryArtifact) {
      try {
        const f = artifactFingerprint(registryArtifact, 'PopperRegistry');
        creation = { keccak256: f.creationKeccak256, size: f.creationSize };
      } catch (_) {
        /* reported below */
      }
    } else if (manifest) {
      creation = { keccak256: manifest.contracts[0].creationKeccak256, size: manifest.contracts[0].creationSize };
    }
    if (!creation || !onchainImmutables) {
      addCheck(checks, 'deploy_tx', name, false, `not checked: ${creation ? 'the immutables could not be read consistently' : 'no creation code to compare with'}`);
    } else {
      const res = await checkDeployTx({
        clients,
        hash: deployTx,
        registry,
        chainId,
        creation,
        expected: {
          feeSink: expectedFeeSink ?? onchainImmutables.FEE_SINK,
          minDeposit: expectedMinDeposit ?? onchainImmutables.MIN_COMMIT_DEPOSIT,
          maxDeposit: expectedMaxDeposit ?? onchainImmutables.MAX_COMMIT_DEPOSIT,
        },
        pinnedBlock: commonBlock,
      });
      // recorded only once it is confirmed: a failed check must not leave a deployer and block that look like evidence
      if (res.ok) {
        summary.deployment = res.deployment;
        summary.creationChecked = true;
      }
      addCheck(checks, 'deploy_tx', name, res.ok, res.ok
        ? `${res.deployment.mode} by ${res.deployment.deployer} in block ${res.deployment.block}; input is the ${allowUnpinnedArtifacts ? 'LOCAL, UNPINNED' : 'pinned'} creation code plus the expected constructor arguments`
        : res.reasons.join('; '));
    }
  }

  return finish();
}

/* ------------------------------------------------------------------ human report formatting */

export function formatReport(report) {
  const lines = [];
  const s = report.summary;
  lines.push(`PopperRegistry Deployment Verification`);
  lines.push(`  Registry : ${s.registry}`);
  if (s.chainId !== null) lines.push(`  Chain ID : ${s.chainId}`);
  if (s.block !== null) lines.push(`  Block    : ${s.block}${s.blockHash ? ` (${s.blockHash})` : ''}`);
  if (s.registryCodehash) lines.push(`  Codehash : ${s.registryCodehash}`);
  lines.push(`  Sources  : ${s.sources} (${s.rpcHosts.join(', ')})`);
  lines.push(`  Artifacts: ${s.artifacts.pinned ? `pinned (manifest sha256 ${s.artifacts.manifestSha256})` : 'NOT PINNED'}`);
  if (s.deployment) lines.push(`  Deployed : ${s.deployment.mode} by ${s.deployment.deployer} in block ${s.deployment.block}`);
  lines.push('');
  for (const c of report.checks) {
    lines.push(`[${c.ok === true ? 'PASS' : c.ok === null ? 'NOT CHECKED' : 'FAIL'}] ${c.name}: ${c.detail}`);
  }
  if (report.warnings.length) {
    lines.push('');
    for (const w of report.warnings) lines.push(`[WARN] ${w}`);
  }
  lines.push('');
  const verdict = report.exitCode === 0
    ? (report.warnings.length ? 'PASS (with warnings)' : 'PASS')
    : 'FAIL';
  lines.push(`Result: ${verdict} (${report.passed} passed, ${report.failed} failed, ${report.warnings.length} warning(s))`);
  const unchecked = report.checks.find((c) => c.id === 'deploy_tx' && c.ok === null);
  if (unchecked) lines.push(`CREATION NOT CHECKED: ${unchecked.detail}. This result does not cover the creation.`);
  return lines.join('\n');
}

const USAGE = [
  'usage: node tools/verify-deployment.mjs --rpc <url> --registry <0x..> [--rpc2 <url>] [--chain <id>]',
  '                                        [--fee-sink <0x..>] [--min-deposit <wei>] [--max-deposit <wei>]',
  '                                        [--verifiers name=0x...,...] [--artifact-root <dir>] [--json] [--strict]',
  '                                        [--deploy-tx <hash>] [--fee-sink-kind eoa|contract] [--allow-unpinned-artifacts]',
  '                                        --strict requires all four Phase-1 verifiers; extension verifiers are separate.',
  '                                        --strict also requires artifacts that match deploy/build-manifest.json;',
  '                                        --allow-unpinned-artifacts lifts that, and such a run is never strictOk.',
  '                                        --deploy-tx is the transaction whose receipt created the registry. forge without',
  '                                        --slow can file it under another contract in its broadcast file: check the receipt.',
  '                                        A pass without --deploy-tx, also under --strict, says nothing about storage written',
  '                                        by the constructor, and equal runtime code does not cover it. The report then has',
  '                                        summary.creationChecked false and the deploy_tx check in state "not_checked".',
].join('\n');

/** Prints an error: one JSON object on stdout under --json, and always a line on stderr. */
function reportError(e, json, exitCode) {
  const message = sanitizeStderr(e && e.message ? e.message : String(e), 300);
  if (json) console.log(JSON.stringify({ ok: false, strictOk: false, exitCode, error: message }));
  console.error('error: ' + message + (exitCode === 2 ? '\n' + USAGE : ''));
  return exitCode;
}

/** `deps.verify` replaces verifyDeployment in the tests. */
export async function main(argv, deps = {}) {
  const verify = deps.verify || verifyDeployment;
  let args;
  try {
    args = parseArgs(argv);
  } catch (e) {
    return reportError(e, argv.includes('--json'), 2);
  }
  if (args.help) {
    console.log(USAGE);
    return 0;
  }
  if (!args.rpc || !args.registry) return reportError(new UsageError('--rpc and --registry are required'), args.json, 2);
  if (args['allow-unpinned-artifacts']) {
    console.error('WARNING: --allow-unpinned-artifacts is set. The local artifacts may be any build. This run can never be strictOk.');
  }
  let report;
  try {
    report = await verify({
      rpc: args.rpc,
      rpc2: args.rpc2 ?? null,
      registry: args.registry,
      chain: args.chain ?? null,
      feeSink: args['fee-sink'] ?? null,
      minDeposit: args['min-deposit'] ?? null,
      maxDeposit: args['max-deposit'] ?? null,
      verifiers: args.verifiers,
      artifactRoot: args['artifact-root'] ? resolve(args['artifact-root']) : REPO_ROOT,
      strict: args.strict,
      deployTx: args['deploy-tx'] ?? null,
      feeSinkKind: args['fee-sink-kind'] ?? null,
      allowUnpinnedArtifacts: args['allow-unpinned-artifacts'],
    });
  } catch (e) {
    return reportError(e, args.json, e instanceof UsageError ? 2 : 1);
  }
  if (args.json) {
    console.log(serializeBigInt(report));
  } else {
    console.log(formatReport(report));
  }
  return report.exitCode;
}

if (isMain(import.meta.url)) {
  main(process.argv.slice(2)).then(
    (code) => void (process.exitCode = code),
    (e) => void (process.exitCode = reportError(e, process.argv.includes('--json'), 1)),
  );
}
