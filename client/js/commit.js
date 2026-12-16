// commit.js - local computation of the registry's hunter commitment (design D8, D23), mirroring
//   keccak256(abi.encode(keccak256("POPPER/Commit/v1"), chainid, registry, bondId, hunter, proofDigest, salt))
//   proofDigest = keccak256(salt ++ proof)           (salt: exactly 32 bytes first, then the raw proof bytes)
// exactly. Used by the "How to hunt" panel; cross-checked against registry.commitHashOf via eth_call.
//
// The digest is BLINDED by the salt: it can not be computed without the proof, so someone who only knows a public claim
// (for a canary, keccak256(proof) is the claimParams word) can not pre-commit it. Everything here runs in the page: the
// proof is never sent to an RPC. Only the already-blinded digest ever goes into an eth_call (the cross-check) and only
// the commit hash goes on chain at step 1. Licence: MIT.

import { encode } from './abi.js';
import { keccak256 } from './keccak.js';
import { bytesToHex, utf8ToBytes, isHexN, isHex, hexToBytes, concatBytes } from './bytes.js';
import { isAddress, parseAddress } from './address.js';
import { parseBondId } from './format.js';

/** keccak256 of the domain string; a constant of the protocol. */
export const COMMIT_DOMAIN_HASH = bytesToHex(keccak256(utf8ToBytes('POPPER/Commit/v1')));

/**
 * The salt-blinded proof digest the registry's commit hash binds: keccak256(salt ++ proof), i.e.
 * keccak256(abi.encodePacked(salt, proof)) with `salt` a fixed 32 bytes first, so the packing is unambiguous. Pure and
 * local: the proof never leaves this function.
 * @param {Uint8Array} proof the raw proof bytes
 * @param {string} salt 32-byte 0x hex
 * @returns {string} 0x-prefixed 32-byte digest
 */
export function proofDigestOf(proof, salt) {
  if (!(proof instanceof Uint8Array)) throw new TypeError('proof must be a Uint8Array');
  if (!isHexN(salt, 32)) throw new TypeError('salt must be 32-byte hex');
  return bytesToHex(keccak256(concatBytes(hexToBytes(salt), proof)));
}

/**
 * @param {{chainId: bigint, registry: string, bondId: bigint, hunter: string, proofDigest: string, salt: string}} p
 *        `proofDigest` = proofDigestOf(proof, salt)
 * @returns {string} 0x-prefixed 32-byte commit hash
 */
export function commitHashLocal(p) {
  if (!isAddress(p.registry) || !isAddress(p.hunter)) throw new TypeError('registry and hunter must be addresses');
  if (!isHexN(p.proofDigest, 32) || !isHexN(p.salt, 32)) throw new TypeError('proofDigest and salt must be 32-byte hex');
  const words = encode(
    ['bytes32', 'uint256', 'address', 'uint256', 'address', 'bytes32', 'bytes32'].map((type) => ({ type })),
    [COMMIT_DOMAIN_HASH, p.chainId, p.registry, p.bondId, p.hunter, p.proofDigest, p.salt],
  );
  return bytesToHex(keccak256(words));
}

/**
 * A throwaway test vector for the registry cross-check: a random salt and a random proof. The cross-check asks the registry
 * for commitHashOf(bond, hunter, digest, salt); with the REAL digest and salt that call would hand whoever reads the RPC log
 * everything needed to pre-commit under its own address (the digest is blinded only while the salt is secret) and race the
 * reveal. With a throwaway vector the same formula, registry address and chain id are checked and nothing about the real
 * proof, salt or digest leaves the page. `random(n)` returns n random bytes (injectable for tests).
 * @returns {{proof: Uint8Array, salt: string}}
 */
export function crossCheckVector(random = (n) => globalThis.crypto.getRandomValues(new Uint8Array(n))) {
  return { proof: random(32), salt: bytesToHex(random(32)) };
}

/**
 * Validate the "How to hunt" form fields (pure, no DOM). The hunter address is bound into the commit hash, so a
 * mistyped address silently produces a hash that can never be revealed: mixed-case input must carry a valid EIP-55
 * checksum, and an all-lowercase / all-uppercase address is accepted but flagged `unchecksummed` so the UI can warn and
 * echo the checksummed form before it prints any command.
 * @param {{bond: string, hunter: string, salt: string, proof: string, fmt: 'utf8'|'hex'}} f raw field values
 * @returns {{ok: true, value: {bondId: bigint, hunter: string, hunterChecksum: string, unchecksummed: boolean, salt: string, proof: Uint8Array}} | {ok: false, error: string}}
 */
export function parseHuntInput(f) {
  const bondId = parseBondId(String(f.bond ?? '').trim());
  if (bondId === null) return { ok: false, error: 'Bond id must be a positive integer' };
  const ha = parseAddress(String(f.hunter ?? ''));
  if (!ha.ok) return { ok: false, error: 'Hunter address: ' + ha.error };
  const salt = String(f.salt ?? '').trim().toLowerCase();
  if (!isHexN(salt, 32)) return { ok: false, error: 'Salt must be 32 bytes of hex (0x + 64 chars)' };
  let proof;
  if (f.fmt === 'hex') {
    const h = String(f.proof ?? '').trim();
    if (!isHex(h)) return { ok: false, error: 'Proof hex must be 0x followed by an even number of hex digits' };
    proof = hexToBytes(h);
  } else {
    proof = utf8ToBytes(String(f.proof ?? ''));
  }
  return { ok: true, value: { bondId, hunter: ha.address, hunterChecksum: ha.checksum, unchecksummed: ha.unchecksummed, salt, proof } };
}
