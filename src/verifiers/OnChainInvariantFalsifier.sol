// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IFalsifier} from "../interfaces/IFalsifier.sol";

/// @title OnChainInvariantFalsifier
/// @notice Invariant bond: "the view call `callData` on `target` always returns a uint256 `v` with `v op bound`".
///         Anyone who calls this when the invariant is broken at the current block falsifies the claim.
/// @dev claimParams = abi.encode(address target, bytes callData, uint8 op, uint256 bound); proof is ignored.
///      The call is a gas-capped STATICCALL. A revert, out-of-gas, short/long returndata, or a target with no code
///      counts as NOT falsified (a broken or missing target must never be a free win for a hunter).
///      An unknown `op` reverts, which makes the bond unfalsifiable: claimants must test their params.
///      Ops (the invariant that must HOLD): 0 v<=bound, 1 v>=bound, 2 v==bound, 3 v!=bound, 4 v<bound, 5 v>bound.
///      Stateless, no admin. Author: Popper protocol contributors. Licence: MIT.
contract OnChainInvariantFalsifier is IFalsifier {
    uint256 public constant CALL_GAS = 300_000;

    error UnknownOp();

    /// @inheritdoc IFalsifier
    function isFalsified(bytes calldata claimParams, bytes calldata) external view returns (bool) {
        (address target, bytes memory callData, uint8 op, uint256 bound) =
            abi.decode(claimParams, (address, bytes, uint8, uint256));
        if (op > 5) revert UnknownOp();

        bool ok;
        uint256 v;
        uint256 g = CALL_GAS;
        assembly ("memory-safe") {
            ok := staticcall(g, target, add(callData, 0x20), mload(callData), 0x00, 0x20)
            if iszero(eq(returndatasize(), 0x20)) { ok := 0 }
            if ok { v := mload(0x00) }
        }
        if (!ok) return false;

        bool holds;
        if (op == 0) holds = v <= bound;
        else if (op == 1) holds = v >= bound;
        else if (op == 2) holds = v == bound;
        else if (op == 3) holds = v != bound;
        else if (op == 4) holds = v < bound;
        else holds = v > bound;
        return !holds;
    }
}
