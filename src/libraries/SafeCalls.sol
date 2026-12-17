// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @title SafeCalls
/// @notice Bounded, strictly-decoded STATICCALLs to attacker-chosen contracts (verifiers, vaults).
/// @dev Why not Solidity `try/catch`: we need (a) a gas cap, (b) no returndata copy beyond one word (returndata
///      bombs), (c) strict length == 32. Output is written to scratch space (0x00..0x1f) only, so this is
///      memory-safe. A STATICCALL cannot modify state anywhere in its call tree.
///      Author: Popper protocol contributors. Licence: MIT.
library SafeCalls {
    /// @dev Thrown when the caller did not supply enough gas to give the callee its full cap. Guarantees that a
    ///      callee failure is attributable to the callee (it had the whole cap) and never to a starved caller.
    error InsufficientGas();

    /// @dev Headroom for the surrounding bookkeeping after the call returns.
    uint256 internal constant GAS_MARGIN = 10_000;

    /// @notice STATICCALL `target` with `data`; succeed only if it returns exactly 32 bytes.
    /// @dev Reverts with {InsufficientGas} unless `gasleft()` covers `gasCap` under the EIP-150 63/64 rule, so the
    ///      callee always receives exactly `gasCap` (no hunter-controlled starvation false positives).
    /// @param gasCap Gas forwarded to the callee. Must be non-zero.
    /// @return ok true iff the call succeeded and returned exactly one 32-byte word.
    /// @return word The returned word (0 when `ok` is false).
    function staticWord(address target, bytes memory data, uint256 gasCap)
        internal
        view
        returns (bool ok, uint256 word)
    {
        uint256 g = gasCap;
        if (g == 0 || gasleft() < (g * 64) / 63 + GAS_MARGIN) revert InsufficientGas();
        assembly ("memory-safe") {
            ok := staticcall(g, target, add(data, 0x20), mload(data), 0x00, 0x20)
            if iszero(eq(returndatasize(), 0x20)) { ok := 0 }
            switch ok
            case 0 { word := 0 }
            default { word := mload(0x00) }
        }
    }

    /// @notice Like {staticWord} but additionally requires the word to be a canonical bool (0 or 1).
    function staticBool(address target, bytes memory data, uint256 gasCap)
        internal
        view
        returns (bool ok, bool value)
    {
        uint256 w;
        (ok, w) = staticWord(target, data, gasCap);
        if (ok && w > 1) ok = false;
        value = ok && w == 1;
    }
}
