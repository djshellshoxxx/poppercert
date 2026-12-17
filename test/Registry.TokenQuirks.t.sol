// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {AdvBase} from "./mocks/adv/AdvHelpers.sol";
import {
    INoRetToken,
    UsdtLike,
    FalseReturnToken,
    PartialPullVault,
    NoReturnShareVault,
    FalseShareVault
} from "./mocks/adv/TokenQuirks.sol";
import {IPopperRegistry} from "../src/interfaces/IPopperRegistry.sol";

/// @dev I-1: real-world token quirks. Until now every mock token returned `true`, so the registry's use of OpenZeppelin
///      `SafeERC20` and its allowance hygiene were untested: replacing `safeTransfer` / `safeTransferFrom` /
///      `forceApprove` by raw calls, or deleting the `forceApprove(vault, 0)` after the deposit, kept the suite green.
///
///      Source lines these tests protect (src/PopperRegistry.sol, `_deposit` and `_sendShares`):
///        S1  `asset.safeTransferFrom(msg.sender, address(this), assets)`   pull from the payer
///        S2  `asset.forceApprove(address(vault), assets)`                  approve exactly `assets`
///        S3  `asset.forceApprove(address(vault), 0)`                       never leave an allowance behind
///        S4  `IERC20(vault).safeTransfer(to, amount)`                      push shares (`_sendShares`)
///
///      Mutants (scratch copy of the source, none committed) and the tests that kill them:
///        M-A   S1, S2, S3, S4 each replaced by a raw `require(token.transfer...)`  killed by the no-return asset
///              (USDT) tests (S1-S3: any bond creation) and the no-return share token tests (S4).
///        M-B   S4 only raw: killed by `test_noReturnShareToken_*` (and `test_falseShare*` for the failure path).
///        M-C   S3 deleted: killed by the `allowanceZero` tests (the only observable is the leftover allowance, since
///              `forceApprove` papers over a non-zero one).
///        and ignoring the returned `bool` altogether is killed by the `falseReturning*` tests (exact selector).
contract RegistryTokenQuirksTest is AdvBase {
    uint256 internal constant ASSETS = 1_000_000; // 1 unit of a 6-decimal asset

    UsdtLike internal usdt;
    FalseReturnToken internal falseTok;

    function setUp() public override {
        super.setUp();
        usdt = new UsdtLike();
        falseTok = new FalseReturnToken();
    }

    // ------------------------------------------------------------------ helpers (no-return safe)
    /// @dev Mint to `who` and approve the registry. `AdvBase.prep` cannot be used here: its `IToken.approve` decodes a
    ///      `bool`, which reverts on a token that returns nothing.
    function _fund(address token, address who, uint256 amount) internal {
        INoRetToken(token).mint(who, amount);
        vm.prank(who);
        INoRetToken(token).approve(address(reg), amount);
    }

    function _create(address vault_, address token, uint256 assets) internal returns (uint256 id) {
        _fund(token, claimant, assets);
        vm.prank(claimant);
        id = reg.createBond(hpParams(vault_, assets));
    }

    function _topUp(uint256 id, address token, uint256 assets) internal {
        _fund(token, other, assets);
        vm.prank(other);
        reg.topUp(id, assets, 0);
    }

    function _allowance(address token, address vault_) internal view returns (uint256) {
        return INoRetToken(token).allowance(address(reg), vault_);
    }

    /// @dev `hunter` falsifies `id` (hash-preimage claim) and gets the slash credit.
    function _falsify(uint256 id) internal {
        commit(id, hunter, PROOF, SALT);
        skip(reg.COMMIT_MATURITY());
        reveal(id, hunter, PROOF, SALT);
        assertState(id, IPopperRegistry.BondState.FALSIFIED);
    }

    // ================================================================== the mocks are what they claim to be

    function test_mock_usdtLike_returnsNothing_andRejectsNonzeroToNonzeroApprove() public {
        // no return data on any of the three calls
        usdt.mint(address(this), 10);
        (bool ok, bytes memory ret) =
            address(usdt).call(abi.encodeWithSignature("approve(address,uint256)", other, 5));
        assertTrue(ok);
        assertEq(ret.length, 0, "approve returns nothing");
        // a typed bool call decodes the empty returndata and reverts INSIDE the caller: this is what a raw ERC-20 call
        // (no SafeERC20) does to USDT. The decode happens in the caller's frame, hence the helper contract.
        RawCaller raw = new RawCaller();
        usdt.mint(address(raw), 1);
        vm.expectRevert();
        raw.rawTransfer(address(usdt), other, 1);
        (ok, ret) = address(usdt).call(abi.encodeWithSignature("transfer(address,uint256)", other, 1));
        assertTrue(ok);
        assertEq(ret.length, 0, "transfer returns nothing");

        // 5 -> 6 reverts, 5 -> 0 -> 6 works
        vm.expectRevert("usdt: nonzero->nonzero approve");
        usdt.approve(other, 6);
        usdt.approve(other, 0);
        usdt.approve(other, 6);
        assertEq(usdt.allowance(address(this), other), 6);
    }

    // ================================================================== no-return asset (USDT) + partial pull

    /// @dev The finder's PoC. A USDT-like asset (no return values, strict approve) and a vault that pulls one unit
    ///      LESS than approved. Registry must (1) not choke on the missing return data (S1, S2, S3), (2) end with a
    ///      ZERO allowance for the vault (S3), so (3) the vault cannot spend the leftover later. The unit it did not
    ///      pull stays in the registry as dust: known, harmless, never counted as principal.
    function test_noReturnAsset_partialPull_allowanceZero_andNoLaterPull() public {
        PartialPullVault v = new PartialPullVault(address(usdt), 1);
        uint256 id = _create(address(v), address(usdt), ASSETS);

        assertEq(usdt.allowance(address(reg), address(v)), 0, "allowance reset after the deposit");
        assertEq(
            usdt.balanceOf(address(reg)), 1, "the 1 wei the vault did not pull is stranded in the registry"
        );
        assertEq(usdt.balanceOf(address(v)), ASSETS - 1);
        IPopperRegistry.Bond memory b = reg.getBond(id);
        assertEq(b.shares, ASSETS - 1);
        assertEq(
            b.principalAssets, ASSETS - 1, "principal is booked at what the vault credited, not at the claim"
        );
        assertEq(usdt.balanceOf(claimant), 0, "payer paid the full claimed amount");

        // the leftover cannot be spent later: pullLater is exactly `asset.transferFrom(registry, ...)`
        vm.expectRevert("allowance");
        v.pullLater(address(reg), address(this), 1);

        // topUp takes the same path; a second deposit must not trip the nonzero -> nonzero approve rule
        _topUp(id, address(usdt), ASSETS);
        assertEq(usdt.allowance(address(reg), address(v)), 0, "still zero after topUp");
        assertEq(usdt.balanceOf(address(reg)), 2, "another wei of dust");
        assertEq(reg.getBond(id).shares, 2 * (ASSETS - 1));
        vm.expectRevert("allowance");
        v.pullLater(address(reg), address(this), 1);

        // and a brand-new bond on the same vault and asset still works
        uint256 id2 = _create(address(v), address(usdt), ASSETS);
        assertEq(reg.getBond(id2).principalAssets, ASSETS - 1);
        assertEq(usdt.allowance(address(reg), address(v)), 0);
    }

    /// @dev M-C needs no exotic token: with a perfectly standard asset a vault that under-pulls still must not be left
    ///      with an allowance. (`forceApprove` hides a leftover, so the allowance itself is the only observable.)
    function test_partialPull_standardAsset_allowanceZero_andNoLaterPull() public {
        PartialPullVault v = new PartialPullVault(address(usd), 1);
        uint256 id = _create(address(v), address(usd), ASSETS);
        assertEq(usd.allowance(address(reg), address(v)), 0, "allowance reset after the deposit");
        vm.expectRevert("allowance");
        v.pullLater(address(reg), address(this), 1);

        _topUp(id, address(usd), ASSETS);
        assertEq(usd.allowance(address(reg), address(v)), 0, "still zero after topUp");
        vm.expectRevert("allowance");
        v.pullLater(address(reg), address(this), 1);
        // the dust is the registry's, untouched
        assertEq(usd.balanceOf(address(reg)), 2);
    }

    /// @dev A larger shortfall leaves a larger allowance behind unless reset: pin that nothing at all is approved.
    function test_partialPull_largeShortfall_allowanceZero() public {
        PartialPullVault v = new PartialPullVault(address(usdt), 7_000); // 0.7%: inside the 1% deposit-loss limit
        _create(address(v), address(usdt), ASSETS);
        assertEq(usdt.allowance(address(reg), address(v)), 0);
        assertEq(usdt.balanceOf(address(reg)), 7_000);
        vm.expectRevert("allowance");
        v.pullLater(address(reg), address(this), 1);
    }

    /// @dev Full life cycle on a no-return asset with an honest full-pull vault: create, top up, get slashed, and the
    ///      hunter and the sink pull their shares.
    function test_noReturnAsset_honestVault_fullLifecycle() public {
        PartialPullVault v = new PartialPullVault(address(usdt), 0);
        uint256 id = _create(address(v), address(usdt), ASSETS);
        _topUp(id, address(usdt), ASSETS);
        assertEq(usdt.balanceOf(address(reg)), 0, "no dust with a full pull");
        assertEq(usdt.allowance(address(reg), address(v)), 0);
        assertEq(reg.getBond(id).principalAssets, 2 * ASSETS);

        _falsify(id);
        uint256 total = 2 * ASSETS;
        uint256 fee = total * 300 / 10_000;
        assertEq(reg.shareCredits(address(v), hunter), total - fee);
        assertEq(reg.shareCredits(address(v), sink), fee);
        vm.prank(hunter);
        reg.withdrawShares(address(v), hunter, total - fee);
        reg.sweepFees(address(v));
        assertEq(v.balanceOf(hunter), total - fee);
        assertEq(v.balanceOf(sink), fee);
        assertEq(v.balanceOf(address(reg)), 0);
    }

    // ================================================================== share token returning no data

    /// @dev M-B / S4: the vault's SHARE token returns nothing on `transfer`. A raw `IERC20(vault).transfer` reverts
    ///      decoding empty returndata, which would brick every payout from such a vault; `safeTransfer` does not.
    function test_noReturnShareToken_withdrawSharesAndSweepFeesWork() public {
        NoReturnShareVault v = new NoReturnShareVault(address(usd));
        uint256 id = _create(address(v), address(usd), ASSETS);
        _falsify(id);
        uint256 fee = ASSETS * 300 / 10_000;
        uint256 prize = ASSETS - fee;
        assertEq(reg.shareCredits(address(v), hunter), prize);

        vm.prank(hunter);
        reg.withdrawShares(address(v), other, prize); // also to a third party
        assertEq(v.balanceOf(other), prize);
        assertEq(reg.shareCredits(address(v), hunter), 0, "credit consumed");

        reg.sweepFees(address(v));
        assertEq(v.balanceOf(sink), fee);
        assertEq(reg.shareCredits(address(v), sink), 0);
        assertEq(v.balanceOf(address(reg)), 0, "the registry holds nothing after both pulls");
    }

    /// @dev The same through a SECOND payout kind: the claimant's own shares after settle.
    function test_noReturnShareToken_claimantSettleAndWithdraw() public {
        NoReturnShareVault v = new NoReturnShareVault(address(usd));
        uint256 id = _create(address(v), address(usd), ASSETS);
        vm.prank(claimant);
        reg.initiateUnbond(id);
        skip(14 days + 1);
        reg.settle(id);
        assertEq(reg.shareCredits(address(v), claimant), ASSETS);
        vm.prank(claimant);
        reg.withdrawShares(address(v), claimant, ASSETS);
        assertEq(v.balanceOf(claimant), ASSETS);
    }

    // ================================================================== false-returning tokens: exact failure

    /// @dev A share token that returns `false` (and moves nothing): `SafeERC20` turns it into
    ///      `SafeERC20FailedOperation(vault)`. Raw calls either revert with empty data (`require`) or are caught only
    ///      later by the balance check with a DIFFERENT error (`ShareAccountingMismatch`): both fail this test. The
    ///      whole call reverts, so the credit is still there afterwards.
    function test_falseReturningShareToken_withdrawRevertsSafeERC20FailedOperation_creditKept() public {
        FalseShareVault v = new FalseShareVault(address(usd));
        uint256 id = _create(address(v), address(usd), ASSETS);
        _falsify(id);
        uint256 prize = ASSETS - ASSETS * 300 / 10_000;

        vm.prank(hunter);
        vm.expectRevert(abi.encodeWithSelector(SafeERC20.SafeERC20FailedOperation.selector, address(v)));
        reg.withdrawShares(address(v), hunter, prize);
        assertEq(reg.shareCredits(address(v), hunter), prize, "credit not burned by the failed push");

        vm.expectRevert(abi.encodeWithSelector(SafeERC20.SafeERC20FailedOperation.selector, address(v)));
        reg.sweepFees(address(v));
        assertEq(reg.shareCredits(address(v), sink), ASSETS * 300 / 10_000);
    }

    /// @dev An asset whose `transferFrom` returns `false`: the pull from the payer fails with the library's error.
    function test_falseReturningAsset_transferFromFalse_createBondRevertsSafeERC20FailedOperation() public {
        PartialPullVault v = new PartialPullVault(address(falseTok), 0);
        _fund(address(falseTok), claimant, ASSETS);
        falseTok.setRefuse(true, false);
        vm.expectRevert(
            abi.encodeWithSelector(SafeERC20.SafeERC20FailedOperation.selector, address(falseTok))
        );
        vm.prank(claimant);
        reg.createBond(hpParams(address(v), ASSETS));
        assertEq(reg.bondCount(), 0);
        assertEq(falseTok.balanceOf(claimant), ASSETS, "payer keeps the funds");

        // topUp too
        falseTok.setRefuse(false, false);
        uint256 id = _create(address(v), address(falseTok), ASSETS);
        _fund(address(falseTok), other, ASSETS);
        falseTok.setRefuse(true, false);
        vm.expectRevert(
            abi.encodeWithSelector(SafeERC20.SafeERC20FailedOperation.selector, address(falseTok))
        );
        vm.prank(other);
        reg.topUp(id, ASSETS, 0);
    }

    /// @dev An asset whose `approve` returns `false`: `forceApprove` tries a reset and a second approve, then gives up
    ///      with `SafeERC20FailedOperation(asset)`. A raw `require(approve(...))` would revert with no data.
    function test_falseReturningAsset_approveFalse_createBondRevertsSafeERC20FailedOperation() public {
        PartialPullVault v = new PartialPullVault(address(falseTok), 0);
        _fund(address(falseTok), claimant, ASSETS);
        falseTok.setRefuse(false, true);
        vm.expectRevert(
            abi.encodeWithSelector(SafeERC20.SafeERC20FailedOperation.selector, address(falseTok))
        );
        vm.prank(claimant);
        reg.createBond(hpParams(address(v), ASSETS));
        assertEq(reg.bondCount(), 0);
        assertEq(falseTok.allowance(address(reg), address(v)), 0);
    }
}

/// @dev A typed `bool`-returning ERC-20 call, as a raw (non-Safe) integration would make it.
interface IBoolToken {
    function transfer(address, uint256) external returns (bool);
}

contract RawCaller {
    function rawTransfer(address token, address to, uint256 amount) external {
        // forge-lint: disable-next-line(erc20-unchecked-transfer)
        require(IBoolToken(token).transfer(to, amount), "false");
    }
}
