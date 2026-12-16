// commit.js - local computation of the registry's hunter commitment (design D8), mirroring
//   keccak256(abi.encode(keccak256("POPPER/Commit/v1"), chainid, registry, bondId, hunter, keccak256(proof), salt))
// exactly. Used by the "How to hunt" panel; cross-checked against registry.commitHashOf via eth_call. Licence: MIT.

import { encode } from './abi.js';
import { keccak256 } from './keccak.js';
import { bytesToHex, utf8ToBytes, isHexN, isHex, hexToBytes } from './bytes.js';
import { isAddress, parseAddress } from './address.js';
import { parseBondId } from './format.js';

/** keccak256 of the domain string; a constant of the protocol. */
export const COMMIT_DOMAIN_HASH = bytesToHex(keccak256(utf8ToBytes('POPPER/Commit/v1')));

/** keccak256(proof) as 0x hex. `proof` is a Uint8Array. */
export function proofHashOf(proof) {
  return bytesToHex(keccak256(proof));
}

/**
 * @param {{chainId: bigint, registry: string, bondId: bigint, hunter: string, proofHash: string, salt: string}} p
 * @returns {string} 0x-prefixed 32-byte commit hash
 */
export function commitHashLocal(p) {
  if (!isAddress(p.registry) || !isAddress(p.hunter)) throw new TypeError('registry and hunter must be addresses');
  if (!isHexN(p.proofHash, 32) || !isHexN(p.salt, 32)) throw new TypeError('proofHash and salt must be 32-byte hex');
  const words = encode(
    ['bytes32', 'uint256', 'address', 'uint256', 'address', 'bytes32', 'bytes32'].map((type) => ({ type })),
    [COMMIT_DOMAIN_HASH, p.chainId, p.registry, p.bondId, p.hunter, p.proofHash, p.salt],
  );
  return bytesToHex(keccak256(words));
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
