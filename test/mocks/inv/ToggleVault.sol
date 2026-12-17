// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {SimpleERC20} from "../SimpleERC20.sol";
import {MockERC20} from "../MockERC20.sol";

/// @dev TEST ONLY. Same honest ERC-4626 arithmetic as `MockVault`, plus a switch that turns its *view* functions
///      hostile. Share-token functions (balanceOf/transfer) and `deposit` stay honest, so the registry can always move
///      shares out: only valuation is attackable, which is exactly what a hostile vault can do to the core.
///      modes: 0 honest, 1 views revert, 2 views burn gas, 3 views return 64 bytes, 4 views return a 100 KB blob.
contract ToggleVault is SimpleERC20 {
    uint8 public constant HONEST = 0;
    uint8 public constant REVERT = 1;
    uint8 public constant BURN = 2;
    uint8 public constant BAD_LENGTH = 3;
    uint8 public constant BOMB = 4;

    uint8 public mode;
    MockERC20 public immutable underlying;
    uint256 private immutable _virtualShares;

    constructor(MockERC20 asset_, uint8 offset_)
        SimpleERC20("Toggle Vault", "tVAULT", asset_.decimals() + offset_)
    {
        underlying = asset_;
        _virtualShares = 10 ** uint256(offset_);
    }

    function setMode(uint8 m) external {
        mode = m;
    }

    /// @dev Called first by every gated view. Never loops unboundedly: the burn is capped at 700k gas, so an
    ///      accidental high-gas call from test code cannot hang (the registry forwards only 500k).
    function _gate() internal view {
        uint8 m = mode;
        if (m == HONEST) return;
        if (m == REVERT) revert("hostile view");
        if (m == BURN) {
            uint256 t = gasleft();
            while (t - gasleft() < 700_000) {}
            return;
        }
        if (m == BAD_LENGTH) {
            assembly {
                mstore(0x00, 1)
                mstore(0x20, 2)
                return(0x00, 0x40)
            }
        }
        assembly {
            return(0x00, 100000)
        }
    }

    // --- ERC-4626 (subset the registry and tests use) ---
    function asset() external view returns (address) {
        _gate();
        return address(underlying);
    }

    function totalAssets() public view returns (uint256) {
        return underlying.balanceOf(address(this));
    }

    function _toShares(uint256 assets, Math.Rounding r) private view returns (uint256) {
        return Math.mulDiv(assets, totalSupply + _virtualShares, totalAssets() + 1, r);
    }

    function _toAssets(uint256 shares) private view returns (uint256) {
        return Math.mulDiv(shares, totalAssets() + 1, totalSupply + _virtualShares, Math.Rounding.Floor);
    }

    function convertToShares(uint256 assets) external view returns (uint256) {
        _gate();
        return _toShares(assets, Math.Rounding.Floor);
    }

    function convertToAssets(uint256 shares) external view returns (uint256) {
        _gate();
        return _toAssets(shares);
    }

    function previewWithdraw(uint256 assets) external view returns (uint256) {
        _gate();
        return _toShares(assets, Math.Rounding.Ceil);
    }

    function deposit(uint256 assets, address receiver) external returns (uint256 shares) {
        shares = _toShares(assets, Math.Rounding.Floor);
        require(underlying.transferFrom(msg.sender, address(this), assets), "pull");
        _mint(receiver, shares);
    }

    // --- test knobs ---
    function simulateYield(uint256 amount) external {
        underlying.mint(address(this), amount);
    }

    function simulateLoss(uint256 amount) external {
        require(underlying.transfer(address(0xdead), amount), "loss");
    }
}
