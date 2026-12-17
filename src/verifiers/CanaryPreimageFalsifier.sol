// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IFalsifier} from "../interfaces/IFalsifier.sol";

/// @title CanaryPreimageFalsifier
/// @notice Canary bond: the claimant publishes `keccak256(secret)` and promises the secret never leaks.
///         Anyone who presents a preimage falsifies the claim.
/// @dev claimParams = abi.encode(bytes32 canaryHash); proof = abi.encode(bytes preimage).
///      Stateless, no admin, no external calls. Malformed input reverts (the registry treats revert as failure).
///      The claimant MUST use a high-entropy secret: a guessable preimage is a self-slash.
///      Author: Popper protocol contributors. Licence: MIT.
contract CanaryPreimageFalsifier is IFalsifier {
    /// @inheritdoc IFalsifier
    function isFalsified(bytes calldata claimParams, bytes calldata proof) external pure returns (bool) {
        bytes32 canaryHash = abi.decode(claimParams, (bytes32));
        bytes memory preimage = abi.decode(proof, (bytes));
        return keccak256(preimage) == canaryHash;
    }
}
