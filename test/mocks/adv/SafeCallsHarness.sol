// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {SafeCalls} from "../../../src/libraries/SafeCalls.sol";

/// @dev TEST ONLY. External wrapper so the library's internal functions and reverts can be driven directly.
contract SafeCallsHarness {
    function word(address target, bytes memory data, uint256 cap) external view returns (bool ok, uint256 w) {
        return SafeCalls.staticWord(target, data, cap);
    }

    function boolean(address target, bytes memory data, uint256 cap) external view returns (bool ok, bool v) {
        return SafeCalls.staticBool(target, data, cap);
    }
}
