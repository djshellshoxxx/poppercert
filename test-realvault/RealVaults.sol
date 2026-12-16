// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {ERC4626} from "@openzeppelin/contracts/token/ERC20/extensions/ERC4626.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

/// @dev TEST ONLY (realvault profile, Cancun). Fixtures for running PopperRegistry against real OpenZeppelin 5.6.1
///      ERC-4626 code and a real-world quirky asset. Nothing here ships.

/// @dev USDT-shaped asset: `transfer`, `transferFrom` and `approve` return NOTHING (so a bare `IERC20` call decodes
///      garbage or reverts), `approve` refuses non-zero -> non-zero changes, 6 decimals, max allowance is infinite.
contract UsdtLike {
    string public constant name = "Tether-like USD";
    string public constant symbol = "USDTL";
    uint8 public constant decimals = 6;
    uint256 public totalSupply;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    event Transfer(address indexed from, address indexed to, uint256 value);
    event Approval(address indexed owner, address indexed spender, uint256 value);

    function mint(address to, uint256 amount) external {
        totalSupply += amount;
        balanceOf[to] += amount;
        emit Transfer(address(0), to, amount);
    }

    function transfer(address to, uint256 amount) external {
        _move(msg.sender, to, amount);
    }

    function transferFrom(address from, address to, uint256 amount) external {
        uint256 allowed = allowance[from][msg.sender];
        if (allowed != type(uint256).max) allowance[from][msg.sender] = allowed - amount;
        _move(from, to, amount);
    }

    function approve(address spender, uint256 amount) external {
        require(!(amount != 0 && allowance[msg.sender][spender] != 0), "USDTL: reset allowance first");
        allowance[msg.sender][spender] = amount;
        emit Approval(msg.sender, spender, amount);
    }

    function _move(address from, address to, uint256 amount) private {
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
        emit Transfer(from, to, amount);
    }
}

/// @dev Plain OZ ERC4626, decimals offset 0 (the default).
contract OzVault0 is ERC4626 {
    constructor(IERC20 asset_) ERC20("OZ vault, offset 0", "ozV0") ERC4626(asset_) {}
}

/// @dev Plain OZ ERC4626, decimals offset 6 (the documented inflation-attack hardening).
contract OzVault6 is ERC4626 {
    constructor(IERC20 asset_) ERC20("OZ vault, offset 6", "ozV6") ERC4626(asset_) {}

    function _decimalsOffset() internal pure override returns (uint8) {
        return 6;
    }
}

/// @dev Small OZ-derived vault with the knobs real vaults have: an entry fee (charged on the gross deposit, sent to a
///      recipient), a deposit capacity / pause switch (`maxDeposit`) and a redemption limit (`maxRedeem`, e.g. assets
///      lent out). Everything else is untouched OZ. Setters are unprotected on purpose (test fixture).
contract QuirkVault is ERC4626 {
    using Math for uint256;

    uint256 private constant BPS = 10_000;

    address public immutable FEE_RECIPIENT;
    uint256 public entryFeeBps;
    uint256 public depositRoom = type(uint256).max;
    bool public paused;
    uint256 public redeemLimit = type(uint256).max;

    constructor(IERC20 asset_, address feeRecipient_) ERC20("OZ quirk vault", "ozQ") ERC4626(asset_) {
        FEE_RECIPIENT = feeRecipient_;
    }

    function setEntryFeeBps(uint256 bps) external {
        entryFeeBps = bps;
    }

    function setDepositRoom(uint256 room) external {
        depositRoom = room;
    }

    function setPaused(bool p) external {
        paused = p;
    }

    function setRedeemLimit(uint256 limit) external {
        redeemLimit = limit;
    }

    function maxDeposit(address) public view override returns (uint256) {
        return paused ? 0 : depositRoom;
    }

    function maxMint(address receiver) public view override returns (uint256) {
        return paused ? 0 : super.maxMint(receiver);
    }

    function maxRedeem(address owner) public view override returns (uint256) {
        return Math.min(balanceOf(owner), redeemLimit);
    }

    function previewDeposit(uint256 assets) public view override returns (uint256) {
        return super.previewDeposit(assets - _entryFee(assets));
    }

    function _deposit(address caller, address receiver, uint256 assets, uint256 shares) internal override {
        uint256 fee = _entryFee(assets);
        super._deposit(caller, receiver, assets, shares);
        if (fee != 0) SafeERC20.safeTransfer(IERC20(asset()), FEE_RECIPIENT, fee);
        if (depositRoom != type(uint256).max) depositRoom -= assets;
    }

    function _entryFee(uint256 assets) private view returns (uint256) {
        return assets.mulDiv(entryFeeBps, BPS, Math.Rounding.Floor);
    }
}
