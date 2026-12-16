// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {SimpleERC20} from "../SimpleERC20.sol";
import {ReentrancyProbe} from "./ReentrancyProbe.sol";
import {Misbehave, FailMode} from "./Misbehave.sol";

interface IUnderlying {
    function balanceOf(address) external view returns (uint256);
    function transfer(address, uint256) external returns (bool);
    function transferFrom(address, address, uint256) external returns (bool);
    function mint(address, uint256) external;
}

/// @dev TEST ONLY. Configurable hostile ERC-4626 vault. Honest by default (OpenZeppelin virtual-share maths with
///      `offset_`; offset 0 reproduces the classic first-depositor inflation surface). Every knob below turns one
///      specific lie on (entry fee as bps and/or a flat wei amount, over-pulling deposit, lying deposit() return,
///      ...). The registry only ever calls: asset, balanceOf, deposit, convertToAssets, convertToShares,
///      previewWithdraw and the share token's transfer, so those are the ones that can misbehave.
contract AdvVault is SimpleERC20, ReentrancyProbe, Misbehave {
    uint8 public constant BIT_ASSET = 1;
    uint8 public constant BIT_CTA = 2; // convertToAssets
    uint8 public constant BIT_CTS = 4; // convertToShares
    uint8 public constant BIT_PW = 8; // previewWithdraw
    uint8 public constant BIT_ALL = 15;

    IUnderlying public immutable underlying;
    uint256 private immutable _virtualShares;

    // --- view knobs ---
    uint8 public failMask; // which views misbehave
    FailMode public failMode; // how they misbehave
    address public assetOverride; // asset() reports this instead of `underlying` when non-zero
    uint256 public ctaMultiplier = 1; // convertToAssets = honest * multiplier
    bool public ctaFixedOn; // convertToAssets ignores its input and returns `ctaFixed`
    uint256 public ctaFixed;
    uint256 public ctaFailBelow; // convertToAssets(x) misbehaves (per `failMode`) for x < this, regardless of mask
    bool public ctsFixedOn; // convertToShares ignores its input and returns `ctsFixed`
    uint256 public ctsFixed;

    // --- deposit knobs ---
    uint16 public entryFeeBps; // fee skimmed to `feeTreasury`; shares are minted for `assets - fee`
    uint256 public entryFeeFlat; // extra flat entry fee in asset units, added to the bps fee (exact loss control)
    uint256 public pullExtra; // deposit() pulls `assets + pullExtra` from the caller (over-pull; extra stays here)
    address public feeTreasury = address(0xFEE);
    int256 public depositReturnDelta; // deposit() returns minted shares + delta (a lie)

    // --- share-token knobs ---
    uint16 public senderExtraBps; // transfer debits the sender `amount + amount*bps` (taxed token)
    uint16 public recipientTaxBps; // recipient receives `amount - amount*bps` (fee-on-transfer share token)
    uint256 public rebaseBump; // after a transfer the sender's balance grows by this (rebasing up)
    address public blockedRecipient; // transfer to this address reverts (blocklist)

    // --- reentrancy hooks ---
    bool public hookDeposit;
    bool public hookTransfer;

    constructor(address underlying_, uint8 assetDecimals, uint8 offset_)
        SimpleERC20("Adv Vault", "aVAULT", assetDecimals + offset_)
    {
        underlying = IUnderlying(underlying_);
        _virtualShares = 10 ** uint256(offset_);
    }

    // ------------------------------------------------------------------ knob setters
    function setFail(uint8 mask, FailMode mode) external {
        failMask = mask;
        failMode = mode;
    }

    function setAssetOverride(address a) external {
        assetOverride = a;
    }

    function setCtaMultiplier(uint256 m) external {
        ctaMultiplier = m;
    }

    function setCtaFailBelow(uint256 v) external {
        ctaFailBelow = v;
    }

    function setCtaFixed(bool on, uint256 v) external {
        ctaFixedOn = on;
        ctaFixed = v;
    }

    function setCtsFixed(bool on, uint256 v) external {
        ctsFixedOn = on;
        ctsFixed = v;
    }

    function setEntryFeeBps(uint16 v) external {
        entryFeeBps = v;
    }

    function setEntryFeeFlat(uint256 v) external {
        entryFeeFlat = v;
    }

    function setPullExtra(uint256 v) external {
        pullExtra = v;
    }

    function setDepositReturnDelta(int256 d) external {
        depositReturnDelta = d;
    }

    function setShareTokenQuirks(uint16 senderExtra, uint16 recipientTax, uint256 bump, address blocked)
        external
    {
        senderExtraBps = senderExtra;
        recipientTaxBps = recipientTax;
        rebaseBump = bump;
        blockedRecipient = blocked;
    }

    function setHooks(bool onDeposit, bool onTransfer) external {
        hookDeposit = onDeposit;
        hookTransfer = onTransfer;
    }

    /// @dev Raises the share price (yield or donation).
    function simulateYield(uint256 amount) external {
        underlying.mint(address(this), amount);
    }

    /// @dev Lowers the share price.
    function simulateLoss(uint256 amount) external {
        underlying.transfer(address(0xdead), amount);
    }

    /// @dev Moves `who`'s balance (and the supply) by `delta` without a transfer: rebasing token.
    function rebase(address who, int256 delta) external {
        if (delta >= 0) {
            balanceOf[who] += uint256(delta);
            totalSupply += uint256(delta);
        } else {
            balanceOf[who] -= uint256(-delta);
            totalSupply -= uint256(-delta);
        }
    }

    // ------------------------------------------------------------------ ERC-4626 surface
    function asset() public view returns (address) {
        if (failMask & BIT_ASSET != 0) _misbehave(failMode);
        return assetOverride == address(0) ? address(underlying) : assetOverride;
    }

    function totalAssets() public view returns (uint256) {
        return underlying.balanceOf(address(this));
    }

    function convertToShares(uint256 assets) public view returns (uint256) {
        if (failMask & BIT_CTS != 0) _misbehave(failMode);
        if (ctsFixedOn) return ctsFixed;
        return Math.mulDiv(assets, totalSupply + _virtualShares, totalAssets() + 1);
    }

    function convertToAssets(uint256 shares) public view returns (uint256) {
        if (failMask & BIT_CTA != 0) _misbehave(failMode);
        if (shares < ctaFailBelow) _misbehave(failMode);
        if (ctaFixedOn) return ctaFixed;
        return Math.mulDiv(shares, totalAssets() + 1, totalSupply + _virtualShares) * ctaMultiplier;
    }

    function previewWithdraw(uint256 assets) public view returns (uint256) {
        if (failMask & BIT_PW != 0) _misbehave(failMode);
        return Math.mulDiv(assets, totalSupply + _virtualShares, totalAssets() + 1, Math.Rounding.Ceil);
    }

    function deposit(uint256 assets, address receiver) external returns (uint256 shares) {
        if (hookDeposit) _probe();
        uint256 fee = (assets * entryFeeBps) / 10_000 + entryFeeFlat;
        shares = Math.mulDiv(assets - fee, totalSupply + _virtualShares, totalAssets() + 1);
        require(underlying.transferFrom(msg.sender, address(this), assets + pullExtra), "pull");
        if (fee != 0) require(underlying.transfer(feeTreasury, fee), "fee");
        _mint(receiver, shares);
        int256 r = int256(shares) + depositReturnDelta;
        return r < 0 ? 0 : uint256(r);
    }

    /// @dev Honest redeem (no knobs) so tests can price hunter / claimant shares in assets.
    function redeem(uint256 shares, address receiver, address owner_) external returns (uint256 assets) {
        assets = Math.mulDiv(shares, totalAssets() + 1, totalSupply + _virtualShares);
        require(msg.sender == owner_, "owner");
        _burn(owner_, shares);
        require(underlying.transfer(receiver, assets), "push");
    }

    // ------------------------------------------------------------------ hostile share token
    function transfer(address to, uint256 amount) public override returns (bool) {
        if (hookTransfer) _probe();
        if (blockedRecipient != address(0) && to == blockedRecipient) revert("blocked");
        return super.transfer(to, amount);
    }

    function _transfer(address from, address to, uint256 amount) internal override {
        uint256 extra = (amount * senderExtraBps) / 10_000;
        uint256 tax = (amount * recipientTaxBps) / 10_000;
        require(balanceOf[from] >= amount + extra, "balance");
        unchecked {
            balanceOf[from] -= amount + extra;
        }
        balanceOf[to] += amount - tax;
        totalSupply -= extra + tax;
        if (rebaseBump != 0) {
            balanceOf[from] += rebaseBump;
            totalSupply += rebaseBump;
        }
        emit Transfer(from, to, amount - tax);
    }
}
