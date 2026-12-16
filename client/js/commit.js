// commit.js - local computation of the registry's hunter commitment (design D8), mirroring
//   keccak256(abi.encode(keccak256("POPPER/Commit/v1"), chainid, registry, bondId, hunter, keccak256(proof), salt))
// exactly. Used by the "How to hunt" panel; cross-checked against registry.commitHashOf via eth_call. Licence: MIT.

import { encode } from './abi.js';
import { keccak256 } from './keccak.js';
import { bytesToHex, utf8ToBytes, isHexN } from './bytes.js';
import { isAddress } from './address.js';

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
