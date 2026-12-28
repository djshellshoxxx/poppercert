// code-check.js - offline check that a runtime bytecode is the frozen PopperRegistry build, and what its immutables are.
// Pure: no network, no clock, no storage. The caller supplies the code (for example from `cast code <registry> --block <n>`).
//
// What a MATCH does NOT mean. Matching code does not prove genuine storage: anyone can deploy the same runtime code from their
// own constructor, with storage and immutables of their choosing. It also does not make an address the canonical deployment.
// Only the reader's own trusted registry address does that. The immutables are reported as found, not judged.
//
// Without a proven code hash the result is about the supplied bytes only, not about any address (`codeHashChecked` is false).
// In no audit wave: needs an owner decision before real use. Licence: MIT.

import { bytesToBigint, bytesToHex, hexToBytes, isHex, isHexN } from './bytes.js';
import { keccak256Hex } from './keccak.js';
import { IMMUTABLES, RUNTIME_LENGTH, TEMPLATE_MASKED_KECCAK } from './registry-code.js';

export const CODE_STATUS = Object.freeze({ MATCH: 'MATCH', MISMATCH: 'MISMATCH' });

export const CODE_CHECK_NOTE =
  'Matching code does not prove genuine storage and does not make an address the canonical deployment. ' +
  'Only your own trusted registry address does that.';

/** Longer text than any deployable code is refused before it is scanned. */
const MAX_HEX_CHARS = 2 + 2 * 65536;

/**
 * Compare `codeHex` (0x hex runtime bytecode) with the frozen PopperRegistry build.
 *
 * `provenCodeHash` is the account code hash proven elsewhere, such as by a certificate. Leave it out (undefined or null) only
 * when there is none; anything else that is not the hash of the code is a CODE_HASH mismatch, malformed values included.
 *
 * `code` is null on a match, otherwise the first check that failed: HEX, LENGTH, CODE_HASH, TEMPLATE, IMMUTABLE_COPIES or
 * FEE_SINK_FORMAT. Never throws on bad input. `immutables` is only set on a match (lower-case address as in decoded call results, bigint wei amounts).
 */
export function verifyRegistryCode(codeHex, provenCodeHash) {
  const codeHashChecked = provenCodeHash !== undefined && provenCodeHash !== null;
  let templateKeccak = null;
  const result = (code, immutables = null) => ({
    ok: code === null,
    status: code === null ? CODE_STATUS.MATCH : CODE_STATUS.MISMATCH,
    code,
    immutables,
    templateKeccak,
    codeHashChecked,
    note: CODE_CHECK_NOTE,
  });

  if (typeof codeHex !== 'string') return result('HEX');
  if (codeHex.length > MAX_HEX_CHARS) return result('LENGTH');
  if (!isHex(codeHex)) return result('HEX');
  const code = hexToBytes(codeHex);
  if (code.length !== RUNTIME_LENGTH) return result('LENGTH');
  if (codeHashChecked && !(isHexN(provenCodeHash, 32) && provenCodeHash.toLowerCase() === keccak256Hex(code))) return result('CODE_HASH');

  const masked = code.slice();
  for (const { offsets, length } of IMMUTABLES) for (const o of offsets) masked.fill(0, o, o + length);
  templateKeccak = keccak256Hex(masked);
  if (templateKeccak !== TEMPLATE_MASKED_KECCAK) return result('TEMPLATE');

  const words = {};
  for (const { name, offsets, length } of IMMUTABLES) {
    const copies = offsets.map((o) => bytesToHex(code.subarray(o, o + length)));
    if (copies.some((c) => c !== copies[0])) return result('IMMUTABLE_COPIES');
    words[name] = hexToBytes(copies[0]);
  }
  if (words.FEE_SINK.subarray(0, 12).some((b) => b !== 0)) return result('FEE_SINK_FORMAT');
  return result(null, {
    feeSink: bytesToHex(words.FEE_SINK.subarray(12)),
    minCommitDeposit: bytesToBigint(words.MIN_COMMIT_DEPOSIT),
    maxCommitDeposit: bytesToBigint(words.MAX_COMMIT_DEPOSIT),
  });
}
