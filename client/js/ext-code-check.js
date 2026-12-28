// ext-code-check.js - is this runtime bytecode the build of an extension contract that this client was generated from, and which
// immutables does it carry? Pure: no network, no clock, no storage. The caller supplies the code and the kind (the names of
// tools/verify-extension.mjs --kind). The sibling of code-check.js, which does the same for the registry.
//
// What a MATCH does NOT mean. The build is unaudited. Runtime code does not show which constructor ran or what storage was written
// before the code was installed: anyone can deploy the same runtime from their own constructor, with immutables and storage of
// their choosing. Only tools/verify-extension.mjs --deploy-tx looks at that. The immutables are reported as found, not judged.
// The result is about the supplied bytes, not about any address.
// In no audit wave: needs an owner decision before real use. Licence: MIT.

import { decode } from './abi.js';
import { bytesToHex, hexToBytes, isHex } from './bytes.js';
import { EXTENSION_CODE } from './extensions-code.js';
import { keccak256Hex } from './keccak.js';

/** Why code is a mismatch. Fixed text: nothing from the input is repeated. */
export const EXT_CODE_REASONS = Object.freeze({
  KIND: 'there is no template for this kind of contract',
  HEX: 'the code is not 0x-prefixed hex of whole bytes',
  OVERSIZED: 'the code is longer than any contract can be',
  EMPTY: 'there is no contract code',
  DELEGATED: 'it is an account that delegates to other code (EIP-7702), not a contract',
  LENGTH: 'the code has another length',
  TEMPLATE: 'the code differs outside the immutables',
  IMMUTABLE_COPIES: 'two copies of one immutable differ',
  IMMUTABLE_FORMAT: 'an immutable does not fit its type',
});

/** Longer text than any deployable code is refused before it is scanned. */
const MAX_HEX_CHARS = 2 + 2 * 65536;

/**
 * Compare `codeHex` with the template of `kind`. Never throws on bad input.
 * @param {string} kind 'hunt-pool' | 'hunt-escrow' | 'co-underwriting' | 'trust-gate' | 'solvency-falsifier'
 * @param {string} codeHex 0x hex runtime bytecode
 * @param {object} [templates] the table to compare with; only tests pass their own
 * @returns {{ok: boolean, code: string|null, reason: string|null, contract: string|null, immutables: object|null, registry: string|null}}
 *          `code` is a key of EXT_CODE_REASONS, null on a match. `immutables` ({NAME: value}, integers BigInt, addresses and
 *          hashes lower case) and `registry` are only set on a match; `registry` stays null for a contract that stores none.
 */
export function verifyExtensionCode(kind, codeHex, templates = EXTENSION_CODE) {
  const template = typeof kind === 'string' && Object.hasOwn(templates, kind) ? templates[kind] : null;
  const mismatch = (code) => ({ ok: false, code, reason: EXT_CODE_REASONS[code], contract: template?.contract ?? null, immutables: null, registry: null });

  if (!template) return mismatch('KIND');
  if (typeof codeHex !== 'string') return mismatch('HEX');
  if (codeHex.length > MAX_HEX_CHARS) return mismatch('OVERSIZED');
  if (!isHex(codeHex)) return mismatch('HEX');
  const code = hexToBytes(codeHex);
  if (code.length === 0) return mismatch('EMPTY');
  // Any code that starts like this: no contract can (EIP-3541), so it is never a different length of the right thing.
  if (code[0] === 0xef && code[1] === 0x01 && code[2] === 0x00) return mismatch('DELEGATED');
  if (code.length !== template.runtimeLength) return mismatch('LENGTH');

  const masked = code.slice();
  for (const { offsets } of template.immutables) for (const o of offsets) masked.fill(0, o, o + 32);
  if (keccak256Hex(masked) !== template.maskedKeccak) return mismatch('TEMPLATE');

  const immutables = {};
  for (const { name, type, offsets } of template.immutables) {
    const copies = offsets.map((o) => bytesToHex(code.subarray(o, o + 32)));
    if (copies.some((c) => c !== copies[0])) return mismatch('IMMUTABLE_COPIES');
    try {
      [immutables[name]] = decode([{ type }], copies[0]);
    } catch (_) {
      return mismatch('IMMUTABLE_FORMAT'); // a constructor of this contract can not write such a word
    }
  }
  return { ok: true, code: null, reason: null, contract: template.contract, immutables, registry: template.registry === null ? null : immutables[template.registry] };
}
