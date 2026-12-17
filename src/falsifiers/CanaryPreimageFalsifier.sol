// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IFalsifier} from "../interfaces/IFalsifier.sol";

/// @title CanaryPreimageFalsifier
/// @notice Warrant canary / dead-man claim: the claimant commits to `canaryHash = keccak256(secret)` and promises the
///         secret is never revealed. Anyone who learns the secret (breach, coercion, leak) can take the bond.
/// @dev claimParams = `abi.encode(bytes32 canaryHash)` (exactly 32 bytes). proof = the raw preimage, 1..1024 bytes.
///      INSIDER-PROVABLE: the claimant can reveal the secret themselves via a burner (cost: protocol fees + burn);
///      the secret MUST be high-entropy (>= 128 bits) or the bond is brute-forceable by anyone. No state, no admin,
///      no external call. Malformed inputs revert, which the registry reads as "not falsified".
///      LINT vs VERIFIER: `validateClaim` accepts exactly the claims for which SOME proof can falsify, as far as a pure
///      check can tell: it rejects a non-32-byte claim, `bytes32(0)` and `keccak256("")` (the empty preimage is not an
///      admissible proof). It CANNOT see how long the secret behind a hash is, so a hash of a secret longer than
///      {MAX_PREIMAGE} bytes (a PEM / PGP key, a seed file) lints true yet can never be falsified (proof reverts
///      {BadProof}): hash such a secret down to a digest first and bond that digest.
///      Author: Popper protocol contributors. Licence: MIT.
contract CanaryPreimageFalsifier is IFalsifier {
    uint256 public constant MAX_PREIMAGE = 1024;

    /// @dev `keccak256("")`: the hash of the empty preimage, which {isFalsified} never accepts as a proof.
    bytes32 private constant EMPTY_HASH = keccak256("");

    error BadClaimParams();
    error BadProof();

    /// @inheritdoc IFalsifier
    function isFalsified(bytes calldata claimParams, bytes calldata proof) external pure returns (bool) {
        if (claimParams.length != 32) revert BadClaimParams();
        if (proof.length == 0 || proof.length > MAX_PREIMAGE) revert BadProof();
        return keccak256(proof) == bytes32(claimParams);
    }

    /// @notice Client lint: true iff `claimParams` is exactly 32 bytes and not `bytes32(0)` / `keccak256("")` (hashes
    ///         no admissible proof can match). Same claim-length gate as {isFalsified}; never reverts. Cannot detect a
    ///         secret longer than {MAX_PREIMAGE} bytes (see the contract NatSpec).
    function validateClaim(bytes calldata claimParams) external pure returns (bool) {
        if (claimParams.length != 32) return false;
        bytes32 h = bytes32(claimParams);
        return h != bytes32(0) && h != EMPTY_HASH;
    }
}
