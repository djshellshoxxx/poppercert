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
///      Author: Popper protocol contributors. Licence: MIT.
contract CanaryPreimageFalsifier is IFalsifier {
    uint256 public constant MAX_PREIMAGE = 1024;

    error BadClaimParams();
    error BadProof();

    /// @inheritdoc IFalsifier
    function isFalsified(bytes calldata claimParams, bytes calldata proof) external pure returns (bool) {
        if (claimParams.length != 32) revert BadClaimParams();
        if (proof.length == 0 || proof.length > MAX_PREIMAGE) revert BadProof();
        return keccak256(proof) == bytes32(claimParams);
    }

    /// @notice Client lint: true iff `claimParams` is well-formed for this verifier.
    function validateClaim(bytes calldata claimParams) external pure returns (bool) {
        return claimParams.length == 32 && bytes32(claimParams) != bytes32(0);
    }
}
