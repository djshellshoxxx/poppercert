// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IFalsifier} from "../interfaces/IFalsifier.sol";
import {StrictSig} from "../libraries/StrictSig.sol";
import {MerkleLib} from "../libraries/MerkleLib.sol";

/// @title SignedReleaseFalsifier
/// @notice "Every release signed by `releaseKey` matches the published manifest." The claimant publishes a Merkle root of
///         expected `(name, version, expectedHash)` leaves. A hunter who holds a `releaseKey` signature over
///         `(name, version, signedHash)` where `signedHash` differs from the manifest's `expectedHash` for that release
///         takes the bond (a backdoored or substituted build was signed).
/// @dev claimParams = `abi.encode(address releaseKey, bytes32 manifestRoot)` (exactly 64 bytes, key and root non-zero).
///      proof = canonical `abi.encode(bytes32 nameHash, bytes32 versionHash, bytes32 signedHash, bytes32 expectedHash,
///      bytes sig, bytes32[] merkleProof)` (re-encoding must reproduce the input byte for byte; `merkleProof.length <= 32`).
///      Leaf = `keccak256(0x00 ++ abi.encode(nameHash, versionHash, expectedHash))`; inner node =
///      `keccak256(0x01 ++ min(a,b) ++ max(a,b))`. Signature digest = `keccak256(abi.encode(DOMAIN, nameHash,
///      versionHash, signedHash))`, 65-byte canonical low-s. INSIDER-PROVABLE (whoever holds the key can sign a
///      deviating release). No state, no admin, no external call beyond ecrecover.
///      LINT vs VERIFIER: `validateClaim` accepts exactly the claims `isFalsified` does not reject with
///      {BadClaimParams} (64 bytes, clean non-zero key word, non-zero root); both read the claim through the same
///      rule. A pure check cannot see the manifest behind `manifestRoot`: a root that commits to no usable leaf lints
///      true yet can never be falsified. CLAIM DESIGN: the signed digest does not bind the leaf, only
///      `(nameHash, versionHash, signedHash)`, so give every artifact its own `nameHash` and keep `(name, version)`
///      unique across leaves; if two leaves share a pair, the key's own legitimate signature over one of them
///      falsifies the other. Publish the manifest: a hunter needs the sibling hashes to build a Merkle path.
///      Author: Popper protocol contributors. Licence: MIT.
contract SignedReleaseFalsifier is IFalsifier {
    bytes32 public constant DOMAIN = keccak256("POPPER/Release/v1");

    error BadClaimParams();
    error BadProof();

    /// @inheritdoc IFalsifier
    function isFalsified(bytes calldata claimParams, bytes calldata proof) external pure returns (bool) {
        if (claimParams.length != 64) revert BadClaimParams();
        (address releaseKey, bytes32 root) = abi.decode(claimParams, (address, bytes32));
        if (releaseKey == address(0) || root == bytes32(0)) revert BadClaimParams();

        (
            bytes32 nameHash,
            bytes32 versionHash,
            bytes32 signedHash,
            bytes32 expectedHash,
            bytes memory sig,
            bytes32[] memory merkleProof
        ) = abi.decode(proof, (bytes32, bytes32, bytes32, bytes32, bytes, bytes32[]));
        // Canonical encoding only: rejects trailing bytes, overlapping/aliased offsets and non-minimal padding.
        if (
            keccak256(abi.encode(nameHash, versionHash, signedHash, expectedHash, sig, merkleProof))
                != keccak256(proof)
        ) revert BadProof();
        if (merkleProof.length > MerkleLib.MAX_DEPTH) revert BadProof();

        if (signedHash == expectedHash) return false; // release matches the manifest: nothing to falsify
        if (!MerkleLib.verify(
                merkleProof, root, MerkleLib.leafHash(abi.encode(nameHash, versionHash, expectedHash))
            )) {
            return false;
        }
        return StrictSig.recover(digestOf(nameHash, versionHash, signedHash), sig) == releaseKey;
    }

    /// @notice The digest `releaseKey` signs when it attests `(name, version) -> signedHash`.
    function digestOf(bytes32 nameHash, bytes32 versionHash, bytes32 signedHash)
        public
        pure
        returns (bytes32)
    {
        return keccak256(abi.encode(DOMAIN, nameHash, versionHash, signedHash));
    }

    /// @notice Client lint: true iff `claimParams` is exactly 64 bytes with a clean, non-zero `releaseKey` word and a
    ///         non-zero root (the same claim gate {isFalsified} applies, so it never disagrees with it); never reverts.
    function validateClaim(bytes calldata claimParams) external pure returns (bool) {
        if (claimParams.length != 64) return false;
        uint256 k = uint256(bytes32(claimParams[0:32]));
        return k != 0 && k <= type(uint160).max && bytes32(claimParams[32:64]) != bytes32(0);
    }
}
