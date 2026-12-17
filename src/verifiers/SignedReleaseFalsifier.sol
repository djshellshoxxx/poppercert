// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {MerkleProof} from "@openzeppelin/contracts/utils/cryptography/MerkleProof.sol";
import {IFalsifier} from "../interfaces/IFalsifier.sol";

/// @title SignedReleaseFalsifier
/// @notice Binary-integrity bond. The vendor commits to a Merkle `manifestRoot` of (name, version, expectedHash)
///         leaves and a `releaseKey`. A hunter falsifies it by showing the vendor key signed a release whose hash
///         contradicts the committed manifest.
/// @dev claimParams = abi.encode(address releaseKey, bytes32 manifestRoot)
///      proof = abi.encode(string name, string version, bytes32 signedHash, bytes sig, bytes32 expectedHash,
///                         bytes32[] merkleProof)
///      signed digest = keccak256(abi.encode(SIGN_DOMAIN, keccak256(name), keccak256(version), signedHash))
///      leaf          = keccak256(bytes.concat(keccak256(abi.encode(keccak256(name), keccak256(version),
///                      expectedHash))))   (double hash: an inner node can never be passed off as a leaf)
///      Falsified iff sig is by releaseKey, leaf is in manifestRoot, and signedHash != expectedHash.
///      Stateless, no admin. Author: Popper protocol contributors. Licence: MIT.
contract SignedReleaseFalsifier is IFalsifier {
    bytes32 public constant SIGN_DOMAIN = keccak256("POPPER/SignedRelease/v1");

    /// @notice Digest the release key signs when publishing a build.
    function signDigest(string memory name, string memory version, bytes32 signedHash)
        public
        pure
        returns (bytes32)
    {
        return
            keccak256(abi.encode(SIGN_DOMAIN, keccak256(bytes(name)), keccak256(bytes(version)), signedHash));
    }

    /// @notice Merkle leaf for a manifest entry.
    function leafOf(string memory name, string memory version, bytes32 expectedHash)
        public
        pure
        returns (bytes32)
    {
        return keccak256(
            bytes.concat(
                keccak256(abi.encode(keccak256(bytes(name)), keccak256(bytes(version)), expectedHash))
            )
        );
    }

    /// @inheritdoc IFalsifier
    function isFalsified(bytes calldata claimParams, bytes calldata proof) external pure returns (bool) {
        (address releaseKey, bytes32 root) = abi.decode(claimParams, (address, bytes32));
        if (releaseKey == address(0)) return false;
        (
            string memory name,
            string memory version,
            bytes32 signedHash,
            bytes memory sig,
            bytes32 expectedHash,
            bytes32[] memory merkleProof
        ) = abi.decode(proof, (string, string, bytes32, bytes, bytes32, bytes32[]));
        if (signedHash == expectedHash) return false;

        (address signer, ECDSA.RecoverError err,) =
            ECDSA.tryRecover(signDigest(name, version, signedHash), sig);
        if (err != ECDSA.RecoverError.NoError || signer != releaseKey) return false;

        return MerkleProof.verify(merkleProof, root, leafOf(name, version, expectedHash));
    }
}
