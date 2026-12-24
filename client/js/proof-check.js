// proof-check.js - will this proof falsify this claim? A pure, local pre-check for hunters, shared by tools/popper-cli.mjs and the
// hunt panel, so a proof that can only revert is caught BEFORE a deposit is committed against it (a failed reveal publishes the
// proof and forfeits the deposit). It mirrors the acceptance rules of src/falsifiers/*.sol as far as they can be mirrored without
// secp256k1 recovery or chain state. No I/O of any kind: the proof never leaves this module.
//
//   'ok'      passes every check this tool can do locally. NOT a promise that the reveal succeeds: the reason says what was skipped.
//   'bad'     the verifier cannot return true for this (claimParams, proof) pair.
//   'unknown' this tool cannot decide.
// Licence: MIT.

import { decode, encode } from './abi.js';
import { keccak256 } from './keccak.js';
import { isHex, hexToBytes, bytesToHex, concatBytes } from './bytes.js';
import { decodeClaim } from './claims.js';

export const MAX_PREIMAGE_BYTES = 1024;
export const MAX_MERKLE_DEPTH = 32;

const SECP256K1_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const HALF_N = SECP256K1_N >> 1n;
const RELEASE_TYPES = ['bytes32', 'bytes32', 'bytes32', 'bytes32', 'bytes', 'bytes32[]'].map((type) => ({ type }));

const ok = (reason) => ({ status: 'ok', reason });
const bad = (reason) => ({ status: 'bad', reason });
const unknown = (reason) => ({ status: 'unknown', reason });
const badClaim = (why) => bad(`claimParams ${why}: no proof can falsify this claim`);

const bytesIn = (v, label) => {
  if (v instanceof Uint8Array) return v;
  if (isHex(v)) return hexToBytes(v, 1 << 21);
  throw new TypeError(`${label} must be bytes or 0x hex`);
};
const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
const word = (b, i) => BigInt(bytesToHex(b.subarray(32 * i, 32 * i + 32)));
const isAddressWord = (w) => w >> 160n === 0n;

/** Why `sig` is not a canonical signature (StrictSig), or null. Says nothing about WHO signed. */
function signatureProblem(sig) {
  if (sig.length !== 65) return `the signature must be exactly 65 bytes (r, s, v), got ${sig.length}`;
  const v = sig[64];
  if (v !== 27 && v !== 28) return `the signature v byte must be 27 or 28, got ${v}`;
  const r = word(sig, 0);
  const s = word(sig, 1);
  if (r === 0n || r >= SECP256K1_N) return 'the signature r value is out of range';
  if (s === 0n || s > HALF_N) return 'the signature s value must be non-zero and in the lower half of the curve order (low-s)';
  return null;
}

function checkCanary(claim, proof) {
  if (claim.length !== 32) return badClaim('must be exactly 32 bytes');
  if (proof.length === 0 || proof.length > MAX_PREIMAGE_BYTES) return bad(`the preimage must be 1..${MAX_PREIMAGE_BYTES} bytes, got ${proof.length}`);
  return same(keccak256(proof), claim) ? ok('keccak256(proof) equals the canary hash') : bad('keccak256(proof) does not equal the canary hash');
}

function checkKeyCompromise(claim, proof) {
  if (claim.length !== 64 || !isAddressWord(word(claim, 0)) || word(claim, 0) === 0n) return badClaim('must be 64 bytes with a non-zero address');
  const why = signatureProblem(proof);
  return why ? bad(why) : ok('the signature is canonical; WHO signed was not checked (it must be the claimed key over digestOf(key, tag))');
}

function checkSignedRelease(claim, proof) {
  if (claim.length !== 64 || !isAddressWord(word(claim, 0)) || word(claim, 0) === 0n || word(claim, 1) === 0n) {
    return badClaim('must be 64 bytes with a non-zero address and a non-zero manifest root');
  }
  let fields;
  try {
    fields = decode(RELEASE_TYPES, proof);
    if (!same(encode(RELEASE_TYPES, fields), proof)) return bad('the proof is not the canonical ABI encoding (trailing or unordered bytes)');
  } catch (_) {
    return bad('the proof does not decode as (nameHash, versionHash, signedHash, expectedHash, bytes sig, bytes32[] merkleProof)');
  }
  const [nameHash, versionHash, signedHash, expectedHash, sig, path] = fields;
  if (path.length > MAX_MERKLE_DEPTH) return bad(`the Merkle path is longer than ${MAX_MERKLE_DEPTH}`);
  if (signedHash === expectedHash) return bad('signedHash equals expectedHash: the release matches the manifest');
  let h = keccak256(concatBytes(Uint8Array.of(0), hexToBytes(nameHash), hexToBytes(versionHash), hexToBytes(expectedHash)));
  for (const sibling of path) {
    const s = hexToBytes(sibling);
    const [a, b] = bytesToHex(h) < bytesToHex(s) ? [h, s] : [s, h];
    h = keccak256(concatBytes(Uint8Array.of(1), a, b));
  }
  if (!same(h, claim.subarray(32))) return bad('the Merkle path does not lead from (nameHash, versionHash, expectedHash) to the manifest root');
  const why = signatureProblem(hexToBytes(sig));
  return why ? bad(why) : ok('encoding, manifest mismatch and Merkle path hold; WHO signed was not checked (it must be the release key)');
}

function checkInvariant(claim) {
  const d = decodeClaim('onChainInvariant', bytesToHex(claim));
  if (!d.ok) return badClaim('is not a canonical invariant claim');
  return ok('this verifier ignores the proof; whether the predicate is false on chain was not checked');
}

function checkSolvency(claim, proof) {
  if (claim.length !== 64 || !isAddressWord(word(claim, 0)) || word(claim, 0) === 0n || !isAddressWord(word(claim, 1))) {
    return badClaim('must be 64 bytes (non-zero registry, vault)');
  }
  if (proof.length < 160) return bad('the witness is shorter than 160 bytes');
  const kind = word(proof, 0);
  if (kind !== 1n && kind !== 2n) return bad('the witness kind must be 1 (share insolvency) or 2 (ETH insolvency)');
  if (kind === 1n && word(claim, 1) === 0n) return bad('this claim pins no vault, so a share-insolvency witness is always rejected');
  return unknown('only the outer shape was checked: the witness is judged against live chain state');
}

const CHECKS = {
  canary: checkCanary,
  keyCompromise: checkKeyCompromise,
  signedRelease: checkSignedRelease,
  onChainInvariant: checkInvariant,
  registrySolvency: checkSolvency,
};

/**
 * @param {{kind: string|null, claimParams: string|Uint8Array, proof: Uint8Array|string, chainId?: bigint}} p `kind` is the claim
 *        kind of the bond's pinned verifier codehash (tiers.js claimKindForCodehash). `chainId` is accepted for callers that have
 *        it and unused: no Phase-1 digest binds the chain.
 * @returns {{status: 'ok'|'bad'|'unknown', reason: string}} never throws and never quotes the proof
 */
export function checkProofLocally({ kind, claimParams, proof }) {
  if (!Object.prototype.hasOwnProperty.call(CHECKS, kind)) return unknown('unknown verifier kind: the proof was not checked');
  try {
    return CHECKS[kind](bytesIn(claimParams, 'claimParams'), bytesIn(proof, 'proof'));
  } catch (_) {
    return unknown('the claim or proof could not be read: the proof was not checked');
  }
}

/** The longest raw proof that is looked at as 0x hex text: the hex form of a 1 MiB proof, the most any caller reads. */
const MAX_HEX_TEXT = 2 + (1 << 21);

/**
 * Likely mistakes in a proof read from a file as raw bytes. Returns [{code, problem, fix, fixedProof}]: 0x hex TEXT whose decoded bytes were
 * probably meant, and a trailing CR / LF. Each is reported on its own: who keeps the text on purpose still commits the line break. `code` ('HEX_TEXT' | 'LINE_BREAK') is for callers with their own wording (`fix` names
 * popper-cli flags). `fixedProof` is what the file would have meant, for a second local check.
 */
export function rawProofMistakes(proof) {
  const out = [];
  let end = proof.length;
  while (end > 0 && (proof[end - 1] === 10 || proof[end - 1] === 13)) end--;
  const text = end >= 4 && end <= MAX_HEX_TEXT ? new TextDecoder().decode(proof.subarray(0, end)).trim() : '';
  if (/^0x(?:[0-9a-fA-F]{2})+$/.test(text)) {
    out.push({ code: 'HEX_TEXT', problem: 'the proof file holds 0x hex text, which the raw format takes literally', fix: 'use --proof-format hex', fixedProof: hexToBytes(text) });
  }
  if (end < proof.length) {
    out.push({ code: 'LINE_BREAK', problem: 'the proof ends in a newline / CR, which is part of the proof', fix: "write the file without it (printf '%s'), or give 0x hex with --proof-format hex", fixedProof: proof.subarray(0, end) });
  }
  return out;
}
