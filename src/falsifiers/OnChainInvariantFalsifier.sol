// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IFalsifier} from "../interfaces/IFalsifier.sol";
import {SafeCalls} from "../libraries/SafeCalls.sol";

/// @title OnChainInvariantFalsifier
/// @notice "`target.f(args) <op> bound` holds": falsified iff a gas-capped STATICCALL to a pinned-codehash target returns
///         a 32-byte word `v` for which `v <op> bound` is false.
/// @dev claimParams = canonical `abi.encode(address target, bytes32 targetCodehash, bytes callData, uint8 op, uint256
///      bound)` with `op` in 0..5 meaning `< <= > >= == !=`. proof is ignored (anything, including empty).
///      A reverting target, a non-32-byte return, a codehash mismatch or a call that runs out of its gas cap is "not
///      falsified" (never falsified by failure). CAVEATS (read before using): this is a *current-block spot predicate*.
///      It proves nothing about history, and it is flash-loan / donation / same-block manipulable unless the target's
///      value cannot be moved inside one transaction; the claim is therefore contestable by anyone who can move it for a
///      block. Clients flag it `flipContestable`. No state, no admin.
///      Author: Popper protocol contributors. Licence: MIT.
contract OnChainInvariantFalsifier is IFalsifier {
    uint8 public constant OP_LT = 0;
    uint8 public constant OP_LTE = 1;
    uint8 public constant OP_GT = 2;
    uint8 public constant OP_GTE = 3;
    uint8 public constant OP_EQ = 4;
    uint8 public constant OP_NEQ = 5;

    /// @dev Gas forwarded to the target. The registry grants the verifier 300k, leaving ample headroom.
    uint256 public constant TARGET_GAS = 150_000;
    uint256 public constant MAX_CALLDATA = 512;

    error BadClaimParams();

    /// @inheritdoc IFalsifier
    function isFalsified(bytes calldata claimParams, bytes calldata) external view returns (bool) {
        (address target, bytes32 codehash, bytes memory callData, uint8 op, uint256 bound) =
            _decode(claimParams);
        if (target.codehash != codehash) return false;

        (bool ok, uint256 v) = SafeCalls.staticWord(target, callData, TARGET_GAS);
        if (!ok) return false;
        return !_holds(v, op, bound);
    }

    /// @notice Client lint: true iff `claimParams` is canonical, `op` is valid and the call data is bounded.
    function validateClaim(bytes calldata claimParams) external pure returns (bool) {
        if (claimParams.length < 160) return false;
        (address target, bytes32 codehash, bytes memory callData, uint8 op,) =
            abi.decode(claimParams, (address, bytes32, bytes, uint8, uint256));
        return target != address(0) && codehash != bytes32(0) && callData.length >= 4
            && callData.length <= MAX_CALLDATA && op <= OP_NEQ;
    }

    function _decode(bytes calldata claimParams)
        private
        pure
        returns (address target, bytes32 codehash, bytes memory callData, uint8 op, uint256 bound)
    {
        if (claimParams.length < 160) revert BadClaimParams();
        (target, codehash, callData, op, bound) =
            abi.decode(claimParams, (address, bytes32, bytes, uint8, uint256));
        if (target == address(0) || codehash == bytes32(0)) revert BadClaimParams();
        if (callData.length < 4 || callData.length > MAX_CALLDATA || op > OP_NEQ) revert BadClaimParams();
        // Canonical encoding only: one byte string per claim, so clients and auditors read exactly what runs.
        if (keccak256(abi.encode(target, codehash, callData, op, bound)) != keccak256(claimParams)) {
            revert BadClaimParams();
        }
    }

    function _holds(uint256 v, uint8 op, uint256 bound) private pure returns (bool) {
        if (op == OP_LT) return v < bound;
        if (op == OP_LTE) return v <= bound;
        if (op == OP_GT) return v > bound;
        if (op == OP_GTE) return v >= bound;
        if (op == OP_EQ) return v == bound;
        return v != bound;
    }
}
