// claims.js - decode a bond's claimParams for display, for the four Phase-1 verifiers (design section 9). This is a
// DISPLAY aid so a person can see what is actually claimed; it proves nothing. The verifier itself is the authority:
// the client also asks it `validateClaim(claimParams)` (registry.js) and shows both. Which decoder to use is the hardcoded
// kind of the four Phase-1 codehashes (phase1.js), else the `claimKind` of the matching tiers.json entry (tiers.js
// claimKindForCodehash); tiers.json is non-authoritative, so every view shows the on-chain verifier address and codehash
// next to it. All output is plain strings that reach the page through text nodes only.
// Licence: MIT.

import { decode, encode } from './abi.js';
import { isHex, hexToBytes, bytesToHex } from './bytes.js';
import { toChecksumAddress } from './address.js';

/** `op` codes of OnChainInvariantFalsifier: `v <op> bound` must HOLD, falsified when it does not. */
export const OP_SYMBOLS = Object.freeze(['<', '<=', '>', '>=', '==', '!=']);
export const MAX_INVARIANT_CALLDATA = 512;

const T = (type) => ({ type });

function bytesOf(claimParams) {
  if (!isHex(claimParams)) throw new Error('claimParams is not hex');
  return hexToBytes(claimParams, 1 << 16);
}

/**
 * Decode `claimParams` for `kind`. Never throws.
 * @returns {{ok: true, kind: string, rows: Array<[string, string]>, selector?: string} | {ok: false, kind: string, error: string}}
 */
export function decodeClaim(kind, claimParams) {
  try {
    const b = bytesOf(claimParams);
    switch (kind) {
      case 'canary': {
        if (b.length !== 32) return fail(kind, `expected exactly 32 bytes (one bytes32), got ${b.length}`);
        const [h] = decode([T('bytes32')], b);
        return ok(kind, [['Canary hash', h]]);
      }
      case 'keyCompromise': {
        if (b.length !== 64) return fail(kind, `expected exactly 64 bytes (address key, bytes32 tag), got ${b.length}`);
        const [key, tag] = decode([T('address'), T('bytes32')], b);
        return ok(kind, [['Key', toChecksumAddress(key)], ['Tag', tag]]);
      }
      case 'signedRelease': {
        if (b.length !== 64) return fail(kind, `expected exactly 64 bytes (address releaseKey, bytes32 manifestRoot), got ${b.length}`);
        const [key, root] = decode([T('address'), T('bytes32')], b);
        return ok(kind, [['Release key', toChecksumAddress(key)], ['Manifest root', root]]);
      }
      case 'onChainInvariant':
        return decodeInvariant(b);
      default:
        return fail(String(kind), 'no decoder for this verifier kind');
    }
  } catch (e) {
    return fail(String(kind), 'could not decode (' + (e && e.code ? e.code : 'malformed') + ')');
  }
}

function decodeInvariant(b) {
  const kind = 'onChainInvariant';
  if (b.length < 160) return fail(kind, `expected at least 160 bytes, got ${b.length}`);
  const types = [T('address'), T('bytes32'), T('bytes'), T('uint8'), T('uint256')];
  const [target, codehash, callData, op, bound] = decode(types, b);
  // Canonical encoding only, exactly as the contract requires: one byte string per claim.
  const again = bytesToHex(encode(types, [target, codehash, callData, op, bound]));
  if (again !== bytesToHex(b)) return fail(kind, 'not canonical ABI encoding (the verifier would reject this claim)');
  const cd = hexToBytes(callData);
  if (cd.length < 4 || cd.length > MAX_INVARIANT_CALLDATA) return fail(kind, `call data must be 4..${MAX_INVARIANT_CALLDATA} bytes, got ${cd.length}`);
  if (op > 5n) return fail(kind, 'op must be 0..5');
  const sel = callData.slice(0, 10);
  const sym = OP_SYMBOLS[Number(op)];
  const r = ok(kind, [
    ['Target', toChecksumAddress(target)],
    ['Target codehash', codehash],
    ['Selector', sel],
    ['Call data', callData],
    ['Op', `${sym}  (${op})`],
    ['Bound', bound.toString()],
    ['Predicate', `returned word ${sym} ${bound} must hold; the bond is falsified when it does not`],
  ]);
  r.target = toChecksumAddress(target);
  r.targetCodehash = codehash;
  r.selector = sel;
  return r;
}

const ok = (kind, rows) => ({ ok: true, kind, rows });
const fail = (kind, error) => ({ ok: false, kind, error });

/** Human note per kind, shown with the decoded claim. */
export function claimCaveat(kind) {
  switch (kind) {
    case 'canary':
      return 'Anyone who learns the secret can take the bond, including the claimant through a burner address (cost: protocol fee and burned tranche). The secret must be high-entropy or the bond is brute-forceable.';
    case 'keyCompromise':
      return 'The key holder can falsify this claim (including the claimant, through a burner address). The signature is chain-independent: one signature falsifies the claim on every chain.';
    case 'signedRelease':
      return 'Whoever holds the release key can sign a deviating release and take the bond (including the claimant, through a burner address).';
    case 'onChainInvariant':
      return 'A current-block spot predicate: it says nothing about history and can be flipped for one block by anyone who can move the target value (flash loan, donation). Treat the bond as contestable.';
    default:
      return '';
  }
}
