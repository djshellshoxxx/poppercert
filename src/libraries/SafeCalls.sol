// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @title SafeCalls
/// @notice Bounded, strictly-decoded STATICCALLs to attacker-chosen contracts (verifiers, vaults).
/// @dev Why not Solidity `try/catch`: we need (a) a gas cap, (b) no returndata copy beyond one word (returndata
///      bombs), (c) strict length == 32. Output is written to scratch space (0x00..0x1f) only, so this is
///      memory-safe. A STATICCALL cannot modify state anywhere in its call tree.
///      Author: Popper protocol contributors. Licence: MIT.
library SafeCalls {
    /// @notice STATICCALL `target` with `data`; succeed only if it returns exactly 32 bytes.
    /// @param gasCap Maximum gas to forward; 0 forwards all but 1/64 of remaining gas.
    /// @return ok true iff the call succeeded and returned exactly one 32-byte word.
    /// @return word The returned word (0 when `ok` is false).
    function staticWord(address target, bytes memory data, uint256 gasCap)
        internal
        view
        returns (bool ok, uint256 word)
    {
        uint256 g = gasCap == 0 ? gasleft() : gasCap;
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
