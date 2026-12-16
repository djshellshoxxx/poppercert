// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @title IFalsifier
/// @notice Stateless, deterministic verifier of a bonded claim. Pointed to immutably by every bond.
/// @dev Implementations MUST be `view`, MUST NOT have admin keys, upgradeability, or mutable state, and SHOULD
///      be cheap and bounded. The registry calls this with STATICCALL, strict-decodes a single bool, and treats
///      any revert, out-of-gas, short/long returndata, or non-0/1 word as "not falsified".
///      Author: Popper protocol contributors. Licence: MIT.
interface IFalsifier {
    /// @notice Returns true if and only if `proof` mathematically falsifies `claimParams`.
    /// @param claimParams Immutable claim parameters stored in the bond at creation.
    /// @param proof Hunter-supplied counterexample (format defined by the concrete verifier).
    function isFalsified(bytes calldata claimParams, bytes calldata proof) external view returns (bool);
}
