// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {SimpleERC20} from "../SimpleERC20.sol";
import {ReentrancyProbe} from "./ReentrancyProbe.sol";

/// @dev TEST ONLY. Asset token with hostile knobs: fee-on-transfer (`taxBps` of every transfer is burned out of
///      the amount the recipient receives) and reentrancy hooks on `transferFrom` / `approve`. Unrestricted mint.
contract AdvAsset is SimpleERC20, ReentrancyProbe {
    uint16 public taxBps;
    bool public hookTransferFrom;
    bool public hookApprove;

    constructor(string memory n, string memory s, uint8 d) SimpleERC20(n, s, d) {}

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    function setTaxBps(uint16 v) external {
        taxBps = v;
    }

    function setHooks(bool onTransferFrom, bool onApprove) external {
        hookTransferFrom = onTransferFrom;
        hookApprove = onApprove;
    }

    function transferFrom(address from, address to, uint256 amount) public override returns (bool) {
        if (hookTransferFrom) _probe();
        return super.transferFrom(from, to, amount);
    }

    function approve(address spender, uint256 amount) public override returns (bool) {
        if (hookApprove) _probe();
        return super.approve(spender, amount);
    }

    function _transfer(address from, address to, uint256 amount) internal override {
        uint256 tax = (amount * taxBps) / 10_000;
        require(balanceOf[from] >= amount, "balance");
        unchecked {
            balanceOf[from] -= amount;
        }
        balanceOf[to] += amount - tax;
        totalSupply -= tax;
        emit Transfer(from, to, amount - tax);
    }
}
