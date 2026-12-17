// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {IFalsifier} from "../interfaces/IFalsifier.sol";

/// @title KeyCompromiseFalsifier
/// @notice Key-hygiene bond: the claimant promises `key` (air-gapped or destroyed) never signs `tag`.
///         Any valid signature by `key` over the canonical digest falsifies the claim.
/// @dev claimParams = abi.encode(address key, bytes32 tag); proof = abi.encode(bytes sig) (65 bytes r,s,v).
///      digest = keccak256(abi.encode(DOMAIN, key, tag)). The digest is NOT chain- or registry-bound on purpose:
///      the key's signature is evidence of compromise anywhere. OZ ECDSA rejects malleable (high-s) signatures
///      and the zero-address recovery. Stateless, no admin. Author: Popper protocol contributors. Licence: MIT.
contract KeyCompromiseFalsifier is IFalsifier {
    bytes32 public constant DOMAIN = keccak256("POPPER/KeyCompromise/v1");

    /// @notice The digest the bonded key must never sign.
    function digestOf(address key, bytes32 tag) public pure returns (bytes32) {
        return keccak256(abi.encode(DOMAIN, key, tag));
    }

    /// @inheritdoc IFalsifier
    function isFalsified(bytes calldata claimParams, bytes calldata proof) external pure returns (bool) {
        (address key, bytes32 tag) = abi.decode(claimParams, (address, bytes32));
        if (key == address(0)) return false;
        bytes memory sig = abi.decode(proof, (bytes));
        (address signer, ECDSA.RecoverError err,) = ECDSA.tryRecover(digestOf(key, tag), sig);
        return err == ECDSA.RecoverError.NoError && signer == key;
    }
}
