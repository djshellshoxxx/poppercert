// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {SimpleERC20} from "./SimpleERC20.sol";

/// @dev TEST ONLY. Unrestricted mint.
contract MockERC20 is SimpleERC20 {
    constructor(string memory n, string memory s, uint8 d) SimpleERC20(n, s, d) {}

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }
}
