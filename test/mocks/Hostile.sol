// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {MockVault} from "./MockVault.sol";
import {MockERC20} from "./MockERC20.sol";

/// @dev TEST ONLY. Token that skims 1% on every transfer (fee-on-transfer).
contract FeeToken is MockERC20 {
    constructor() MockERC20("Fee Token", "FEE", 6) {}

    function _transfer(address from, address to, uint256 amount) internal override {
        uint256 fee = amount / 100;
        super._transfer(from, to, amount - fee);
        super._transfer(from, address(0xfee), fee);
    }
}

/// @dev TEST ONLY. Vault whose views can be switched into hostile behaviour after bond creation.
contract HostileVault is MockVault {
    enum Mode {
        OK,
        REVERT,
        BURN_GAS,
        BOMB,
        SHORT
    }

    Mode public mode;

    constructor(MockERC20 a) MockVault(a, 3) {}

    function setMode(Mode m) external {
        mode = m;
    }

    function _hostile() private view {
        Mode m = mode;
        if (m == Mode.REVERT) revert("hostile");
        if (m == Mode.BURN_GAS) {
            while (true) {}
        }
        if (m == Mode.BOMB) {
            assembly {
                return(0, 0x100000)
            }
        }
        if (m == Mode.SHORT) {
            assembly {
                return(0, 0x10)
            }
        }
    }

    function convertToAssets(uint256 s) public view override returns (uint256) {
        _hostile();
        return super.convertToAssets(s);
    }

    function convertToShares(uint256 a) public view override returns (uint256) {
        _hostile();
        return super.convertToShares(a);
    }

    function previewWithdraw(uint256 a) public view override returns (uint256) {
        _hostile();
        return super.previewWithdraw(a);
    }
}

/// @dev TEST ONLY. Vault that re-enters `target` with `payload` during deposit and records the outcome.
contract ReentrantVault is MockVault {
    address public target;
    bytes public payload;
    bool public attempted;
    bool public reentrySucceeded;
    bytes public reentryRevertData;

    constructor(MockERC20 a) MockVault(a, 3) {}

    function arm(address t, bytes calldata p) external {
        target = t;
        payload = p;
    }

    function deposit(uint256 assets, address receiver) external override returns (uint256 shares) {
        if (target != address(0) && !attempted) {
            attempted = true;
            (bool ok, bytes memory ret) = target.call(payload);
            reentrySucceeded = ok;
            reentryRevertData = ret;
        }
        shares = previewDeposit(assets);
        require(underlying.transferFrom(msg.sender, address(this), assets), "pull");
        _mint(receiver, shares);
        emit Deposit(msg.sender, receiver, assets, shares);
    }
}

/// @dev TEST ONLY. ETH receiver that re-enters on receive.
contract ReentrantReceiver {
    address public target;
    bytes public payload;
    bool public reentrySucceeded;

    function arm(address t, bytes calldata p) external {
        target = t;
        payload = p;
    }

    function go(address t, bytes calldata p) external {
        (bool ok,) = t.call(p);
        require(ok, "go failed");
    }

    receive() external payable {
        if (target != address(0)) {
            (bool ok,) = target.call(payload);
            reentrySucceeded = ok;
        }
    }
}
