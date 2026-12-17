// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {SimpleERC20} from "./SimpleERC20.sol";
import {MockERC20} from "./MockERC20.sol";

/// @dev TEST ONLY. Honest ERC-4626 using OpenZeppelin's virtual-share formulas (floor/ceil per EIP-4626).
///      `offset` = decimals offset (0 reproduces the classic empty-vault inflation-attack surface).
///      Share price moves by minting/burning underlying held by the vault.
contract MockVault is SimpleERC20 {
    event Deposit(address indexed sender, address indexed owner, uint256 assets, uint256 shares);
    event Withdraw(
        address indexed sender,
        address indexed receiver,
        address indexed owner,
        uint256 assets,
        uint256 shares
    );

    MockERC20 public immutable underlying;
    uint256 private immutable _virtualShares;

    constructor(MockERC20 asset_, uint8 offset_)
        SimpleERC20("Mock Vault", "mVAULT", asset_.decimals() + offset_)
    {
        underlying = asset_;
        _virtualShares = 10 ** uint256(offset_);
    }

    // --- ERC-4626 ---
    function asset() public view returns (address) {
        return address(underlying);
    }

    function totalAssets() public view returns (uint256) {
        return underlying.balanceOf(address(this));
    }

    function convertToShares(uint256 assets) public view virtual returns (uint256) {
        return Math.mulDiv(assets, totalSupply + _virtualShares, totalAssets() + 1, Math.Rounding.Floor);
    }

    function convertToAssets(uint256 shares) public view virtual returns (uint256) {
        return Math.mulDiv(shares, totalAssets() + 1, totalSupply + _virtualShares, Math.Rounding.Floor);
    }

    function maxDeposit(address) external pure returns (uint256) {
        return type(uint256).max;
    }

    function maxMint(address) external pure returns (uint256) {
        return type(uint256).max;
    }

    function maxWithdraw(address o) external view returns (uint256) {
        return convertToAssets(balanceOf[o]);
    }

    function maxRedeem(address o) external view returns (uint256) {
        return balanceOf[o];
    }

    function previewDeposit(uint256 assets) public view returns (uint256) {
        return convertToShares(assets);
    }

    function previewMint(uint256 shares) public view returns (uint256) {
        return Math.mulDiv(shares, totalAssets() + 1, totalSupply + _virtualShares, Math.Rounding.Ceil);
    }

    function previewWithdraw(uint256 assets) public view virtual returns (uint256) {
        return Math.mulDiv(assets, totalSupply + _virtualShares, totalAssets() + 1, Math.Rounding.Ceil);
    }

    function previewRedeem(uint256 shares) public view returns (uint256) {
        return convertToAssets(shares);
    }

    function deposit(uint256 assets, address receiver) external virtual returns (uint256 shares) {
        shares = previewDeposit(assets);
        require(underlying.transferFrom(msg.sender, address(this), assets), "pull");
        _mint(receiver, shares);
        emit Deposit(msg.sender, receiver, assets, shares);
    }

    function mint(uint256 shares, address receiver) external returns (uint256 assets) {
        assets = previewMint(shares);
        require(underlying.transferFrom(msg.sender, address(this), assets), "pull");
        _mint(receiver, shares);
        emit Deposit(msg.sender, receiver, assets, shares);
    }

    function withdraw(uint256 assets, address receiver, address owner_) external returns (uint256 shares) {
        shares = previewWithdraw(assets);
        _spend(owner_, shares);
        _burn(owner_, shares);
        require(underlying.transfer(receiver, assets), "push");
        emit Withdraw(msg.sender, receiver, owner_, assets, shares);
    }

    function redeem(uint256 shares, address receiver, address owner_) external returns (uint256 assets) {
        assets = previewRedeem(shares);
        _spend(owner_, shares);
        _burn(owner_, shares);
        require(underlying.transfer(receiver, assets), "push");
        emit Withdraw(msg.sender, receiver, owner_, assets, shares);
    }

    function _spend(address owner_, uint256 shares) private {
        if (msg.sender != owner_) {
            uint256 a = allowance[owner_][msg.sender];
            if (a != type(uint256).max) {
                require(a >= shares, "allowance");
                allowance[owner_][msg.sender] = a - shares;
            }
        }
    }

    // --- test knobs ---
    /// @dev Raises share price (yield / donation).
    function simulateYield(uint256 amount) external {
        underlying.mint(address(this), amount);
    }

    /// @dev Lowers share price (loss / drawdown).
    function simulateLoss(uint256 amount) external {
        underlying.transfer(address(0xdead), amount);
    }
}
