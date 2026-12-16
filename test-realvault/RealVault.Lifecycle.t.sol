// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IPopperRegistry} from "../src/interfaces/IPopperRegistry.sol";
import {RealVaultBase, StdAsset, UsdtAsset, Offset0, Offset6} from "./RealVaultBase.sol";

/// @dev TEST ONLY (realvault profile, Cancun). The whole bond lifecycle against a real OpenZeppelin 5.6.1 ERC-4626
///      vault. Written once, run four times (see the concrete contracts at the bottom): standard ERC-20 or the
///      USDT-shaped no-return token as the asset, decimals offset 0 or 6 on the vault.
abstract contract RealVaultLifecycle is RealVaultBase {
    bytes32 internal constant SALT = bytes32(uint256(0xC0FFEE));
    uint256 internal constant COMMIT_DEPOSIT = 0.01 ether; // Base.params()

    function _readyBond() internal returns (uint256 id) {
        _seed(rv, POOL);
        id = _create(rv, STAKE);
    }

    /*//////////////////////////////////////////////////////////////
                         CREATE / TOP UP: SHARE ROUNDING
    //////////////////////////////////////////////////////////////*/

    function test_createBond_creditsMeasuredShares_booksRealisedValue() public {
        _seed(rv, POOL);
        uint256 expectedShares = rv.previewDeposit(STAKE);
        uint256 id = _create(rv, STAKE);
        IPopperRegistry.Bond memory b = reg.getBond(id);

        assertEq(b.shares, expectedShares, "shares = previewDeposit");
        assertEq(b.shares, rv.balanceOf(address(reg)), "shares = registry balance");
        assertEq(b.principalAssets, rv.convertToAssets(b.shares), "principal = realised value");
        assertEq(b.principalAssets, STAKE, "share price is exactly 1 at both offsets");
        assertEq(b.baselineAssets, b.principalAssets);
        assertEq(b.asset, address(asset));
        assertEq(asset.balanceOf(address(reg)), 0, "no assets stranded in the registry");
        assertEq(asset.allowance(address(reg), address(rv)), 0, "no allowance left behind");
        assertEq(asset.balanceOf(address(rv)), POOL + STAKE);
        _assertShareLedger(id, address(rv));
    }

    /// @dev After some yield the price is not an integer, so the deposit rounds. The bond books what the vault says the
    ///      shares are worth, never the claimed `assets`, and the loss stays inside the 1% + 1 wei tolerance (D22).
    function test_createBond_afterYield_booksRealisedValueNotClaimed() public {
        _seed(rv, POOL);
        _donate(address(rv), 12_345_678_901); // price per share is now a non-integer ratio
        uint256 assets = 999_999_999_999;
        uint256 id = _create(rv, assets);
        IPopperRegistry.Bond memory b = reg.getBond(id);

        assertEq(b.principalAssets, rv.convertToAssets(b.shares));
        assertLe(b.principalAssets, assets, "never books more than was paid");
        assertLe(assets - b.principalAssets, 3, "rounding loss is a few wei at most");
        assertEq(b.baselineAssets, b.principalAssets);
        emit log_named_uint("claimed assets", assets);
        emit log_named_uint("booked principal", b.principalAssets);
        emit log_named_uint("rounding loss (wei)", assets - b.principalAssets);
        _assertShareLedger(id, address(rv));
    }

    function test_topUp_thirdPartyPayer_stakeBelongsToClaimant() public {
        uint256 id = _readyBond();
        skip(30 days);
        _donate(address(rv), 25_000 * ONE);
        IPopperRegistry.Bond memory b0 = reg.getBond(id);

        uint256 add = 250_000 * ONE + 7;
        uint256 expected = rv.previewDeposit(add);
        uint256 received = _topUp(id, other, add, expected);
        IPopperRegistry.Bond memory b1 = reg.getBond(id);

        assertEq(received, expected, "topUp returns measured shares");
        uint256 skimmed = reg.shareCredits(address(rv), sink);
        assertGt(skimmed, 0, "topUp charged the pending yield fee first");
        assertEq(b1.shares, b0.shares - skimmed + received);
        assertEq(b1.principalAssets, b0.principalAssets + rv.convertToAssets(received));
        assertEq(b1.claimant, claimant, "payer gains no rights");
        assertEq(reg.shareCredits(address(rv), other), 0);
        assertEq(asset.balanceOf(other), 0);
        assertEq(asset.allowance(address(reg), address(rv)), 0);
        _assertShareLedger(id, address(rv));
    }

    function test_topUp_minShares_enforcedAgainstRealPreview() public {
        uint256 id = _readyBond();
        uint256 add = 100_000 * ONE;
        uint256 expected = rv.previewDeposit(add);
        _fundAndApprove(other, address(reg), add);
        vm.prank(other);
        vm.expectRevert(IPopperRegistry.SlippageExceeded.selector);
        reg.topUp(id, add, expected + 1);
    }

    /*//////////////////////////////////////////////////////////////
                          SKIM / HARVEST (VAULT YIELD)
    //////////////////////////////////////////////////////////////*/

    function test_skimYield_afterDonation_chargesTenPercentOnce() public {
        uint256 id = _readyBond();
        skip(30 days);
        uint256 donated = 20_000 * ONE;
        _donate(address(rv), donated); // vault yield: shared pro rata by the pool and the bond

        IPopperRegistry.Bond memory b0 = reg.getBond(id);
        uint256 recognised = rv.convertToAssets(b0.shares) - b0.baselineAssets;
        uint256 feeAssets = recognised / 10; // YIELD_FEE_BPS 1000, floor
        uint256 feeShares = rv.convertToShares(feeAssets);
        // The bond holds STAKE of the POOL + STAKE shares, so it earned that fraction of the donation.
        assertApproxEqAbs(recognised, (donated * STAKE) / (POOL + STAKE), 2);

        reg.skimYield(id); // permissionless
        IPopperRegistry.Bond memory b1 = reg.getBond(id);
        assertEq(b1.shares, b0.shares - feeShares, "fee paid in shares");
        assertEq(b1.baselineAssets, b0.baselineAssets + recognised - feeAssets, "high-water mark advanced");
        assertEq(b1.principalAssets, b0.principalAssets, "principal untouched");
        assertEq(reg.shareCredits(address(rv), sink), feeShares);

        reg.skimYield(id); // the same yield is never charged twice
        IPopperRegistry.Bond memory b2 = reg.getBond(id);
        assertEq(b2.shares, b1.shares);
        assertEq(b2.baselineAssets, b1.baselineAssets);
        assertEq(reg.shareCredits(address(rv), sink), feeShares);

        // The sink can pull the fee out as real vault shares and redeem them for about `feeAssets`.
        reg.sweepFees(address(rv));
        assertEq(rv.balanceOf(sink), feeShares);
        vm.prank(sink);
        uint256 out = rv.redeem(feeShares, sink, sink);
        assertApproxEqAbs(out, feeAssets, 3);
        assertEq(asset.balanceOf(sink), out);
        _assertShareLedger(id, address(rv));
    }

    function test_harvestYield_paysRecognisedYield_reserveStillCoversPrincipal() public {
        uint256 id = _readyBond();
        skip(60 days);
        _donate(address(rv), 50_000 * ONE);

        vm.prank(claimant);
        uint256 harvested = reg.harvestYield(id);
        IPopperRegistry.Bond memory b = reg.getBond(id);

        assertGt(harvested, 0);
        assertEq(reg.shareCredits(address(rv), claimant), harvested);
        // The reserve is previewWithdraw (rounds up), so what stays always covers the booked principal.
        assertGe(rv.convertToAssets(b.shares), b.principalAssets, "remaining shares cover principal");
        assertGe(b.baselineAssets, b.principalAssets);
        assertLe(b.baselineAssets - b.principalAssets, 3, "recognised yield fully paid out");

        vm.startPrank(claimant);
        reg.withdrawShares(address(rv), claimant, harvested);
        uint256 got = rv.redeem(harvested, claimant, claimant);
        vm.stopPrank();
        assertGt(got, 0);
        assertEq(asset.balanceOf(claimant), got);
        // Everything beyond the recognised yield stays in the bond and keeps owing its fee. At offset 6 a share is
        // worth far less than a wei, so a second harvest may still move a dust amount; it must never move more.
        vm.prank(claimant);
        try reg.harvestYield(id) returns (uint256 dust) {
            assertLe(rv.convertToAssets(dust), 3, "second harvest is dust");
        } catch (bytes memory err) {
            assertEq(bytes4(err), IPopperRegistry.NothingToHarvest.selector);
        }
        _assertShareLedger(id, address(rv));
    }

    /// @dev Yield is recognised, then the vault loses assets (bad debt). Live value falls between principal and the
    ///      baseline, so the harvest is capped by the reserve, not by the recognised yield. The reserve rounds UP
    ///      (previewWithdraw): what stays still covers the booked principal on the real vault's exact arithmetic.
    function test_harvestYield_afterVaultLoss_reserveRoundsUp_principalStaysCovered() public {
        uint256 id = _readyBond();
        skip(60 days);
        _donate(address(rv), 60_000 * ONE);
        reg.skimYield(id); // recognise it: baseline > principal
        IPopperRegistry.Bond memory b0 = reg.getBond(id);
        assertGt(b0.baselineAssets, b0.principalAssets);

        _lose(address(rv), (asset.balanceOf(address(rv)) * 40) / 10_000 + 7); // ~0.4% of the vault, odd wei
        uint256 live = rv.convertToAssets(b0.shares);
        assertGt(live, b0.principalAssets, "still above principal");
        assertLt(live, b0.baselineAssets, "below the recognised baseline");

        vm.prank(claimant);
        uint256 harvested = reg.harvestYield(id);
        IPopperRegistry.Bond memory b1 = reg.getBond(id);
        uint256 left = rv.convertToAssets(b1.shares);
        assertGe(left, b1.principalAssets, "reserve covers principal");
        assertLe(left - b1.principalAssets, 3, "harvest took everything above the reserve");
        assertApproxEqAbs(rv.convertToAssets(harvested), live - left, 3);

        // The claimant still exits with at least the booked principal.
        vm.prank(claimant);
        reg.initiateUnbond(id);
        skip(14 days + 1);
        reg.settle(id);
        uint256 cs = reg.shareCredits(address(rv), claimant) - harvested;
        assertEq(cs, b1.shares);
        assertGe(rv.convertToAssets(cs), b1.principalAssets);
        _assertShareLedger(id, address(rv));
    }

    /*//////////////////////////////////////////////////////////////
                              UNBOND -> SETTLE
    //////////////////////////////////////////////////////////////*/

    function test_unbond_settle_claimantExitsThroughTheVault() public {
        uint256 id = _readyBond();
        skip(40 days);
        _donate(address(rv), 30_000 * ONE);

        vm.prank(claimant);
        reg.initiateUnbond(id);
        uint256 readyAt = reg.getBond(id).unbondReadyAt;
        vm.warp(readyAt); // strict `>`: exactly at the timelock is still too early
        vm.expectRevert(IPopperRegistry.NotYetWithdrawable.selector);
        reg.settle(id);

        vm.warp(readyAt + 1);
        _donate(address(rv), 5_000 * ONE); // yield during the unbond window is skimmed by settle
        reg.settle(id);

        IPopperRegistry.Bond memory b = reg.getBond(id);
        assertEq(uint8(b.state), uint8(IPopperRegistry.BondState.WITHDRAWN));
        assertEq(b.shares, 0);
        uint256 credit = reg.shareCredits(address(rv), claimant);
        assertGt(credit, 0);

        vm.startPrank(claimant);
        reg.withdrawShares(address(rv), claimant, credit);
        uint256 out = rv.redeem(credit, claimant, claimant);
        vm.stopPrank();
        assertGe(out, b.principalAssets, "principal plus yield comes back");
        assertGt(out, STAKE, "yield was earned");
        assertEq(asset.balanceOf(claimant), out);

        reg.sweepFees(address(rv));
        assertEq(rv.balanceOf(address(reg)), 0, "registry holds no shares once every credit is pulled");
        assertEq(asset.balanceOf(address(reg)), 0);
        _assertShareLedger(id, address(rv));
    }

    /*//////////////////////////////////////////////////////////////
                            SLASH (FULL FALSIFY)
    //////////////////////////////////////////////////////////////*/

    function test_slash_creditsHunterAndSink_thenPayoutsRedeemOnTheVault() public {
        uint256 id = _readyBond();
        skip(20 days);
        _donate(address(rv), 15_000 * ONE);
        uint256 shares = reg.getBond(id).shares;
        (bool ok, uint256 live) = reg.slashableAssets(id);
        assertTrue(ok);

        uint256 hunterEth = hunter.balance;
        falsify(id, hunter, PROOF, SALT);

        IPopperRegistry.Bond memory b = reg.getBond(id);
        assertEq(uint8(b.state), uint8(IPopperRegistry.BondState.FALSIFIED));
        assertEq(b.shares, 0);
        uint256 feeShares = (shares * 300) / 10_000; // SLASH_FEE_BPS, floor
        assertEq(reg.shareCredits(address(rv), sink), feeShares, "3% to FEE_SINK");
        assertEq(reg.shareCredits(address(rv), hunter), shares - feeShares, "rest to the hunter");
        assertEq(reg.shareCredits(address(rv), claimant), 0);
        assertEq(reg.ethCredits(hunter), COMMIT_DEPOSIT, "deposit refunded as a credit");
        assertEq(hunter.balance, hunterEth - COMMIT_DEPOSIT, "deposit sits in the registry until pulled");
        _assertShareLedger(id, address(rv));

        // Pull payments: the share transfer passes the registry's exact-delta check (H8) on real OZ shares.
        address payout = makeAddr("hunterPayout");
        vm.startPrank(hunter);
        reg.withdrawShares(address(rv), payout, shares - feeShares);
        reg.withdrawEth(hunter, COMMIT_DEPOSIT);
        vm.stopPrank();
        assertEq(hunter.balance, hunterEth, "deposit back");
        assertEq(rv.balanceOf(payout), shares - feeShares);

        vm.prank(payout);
        uint256 got = rv.redeem(shares - feeShares, payout, payout);
        assertGe(got + 3, (live * 97) / 100, "hunter realises at least 97% of the live value");
        assertLe(got, live);

        reg.sweepFees(address(rv));
        assertEq(rv.balanceOf(sink), feeShares);
        assertEq(rv.balanceOf(address(reg)), 0);
        assertEq(asset.balanceOf(address(reg)), 0);
    }

    function test_slash_unbondingBondWithTranche_burnCreditAndNoSettle() public {
        _seed(rv, POOL);
        IPopperRegistry.CreateParams memory p = _bondParams(rv, STAKE);
        p.trancheBps = 1500; // MAX_TRANCHE_BPS
        uint256 id = _create(p);
        vm.prank(claimant);
        reg.initiateUnbond(id);
        skip(3 days); // still inside the timelock: fully slashable
        uint256 shares = reg.getBond(id).shares;

        falsify(id, hunter, PROOF, SALT);

        uint256 feeShares = (shares * 300) / 10_000;
        uint256 trancheShares = (shares * 1500) / 10_000;
        assertEq(reg.shareCredits(address(rv), sink), feeShares);
        assertEq(reg.shareCredits(address(rv), reg.BURN_ADDRESS()), trancheShares);
        assertEq(reg.shareCredits(address(rv), hunter), shares - feeShares - trancheShares);
        vm.expectRevert(IPopperRegistry.WrongState.selector);
        reg.settle(id);
        _assertShareLedger(id, address(rv));
    }

    /*//////////////////////////////////////////////////////////////
                              PULL-PAYMENT EDGES
    //////////////////////////////////////////////////////////////*/

    function test_pullPayments_edgesOnRealShares() public {
        uint256 id = _readyBond();
        skip(20 days);
        _donate(address(rv), 15_000 * ONE);
        falsify(id, hunter, PROOF, SALT);
        uint256 credit = reg.shareCredits(address(rv), hunter);

        vm.startPrank(hunter);
        vm.expectRevert(IPopperRegistry.InsufficientCredit.selector);
        reg.withdrawShares(address(rv), hunter, credit + 1);
        vm.expectRevert(IPopperRegistry.ZeroAddress.selector);
        reg.withdrawShares(address(rv), address(0), credit);
        reg.withdrawShares(address(rv), hunter, credit / 2); // partial pulls are fine
        reg.withdrawShares(address(rv), hunter, credit - credit / 2);
        vm.stopPrank();
        assertEq(rv.balanceOf(hunter), credit);
        assertEq(reg.shareCredits(address(rv), hunter), 0);

        reg.sweepFees(address(rv));
        vm.expectRevert(IPopperRegistry.ZeroAmount.selector);
        reg.sweepFees(address(rv)); // nothing left to sweep
        _assertShareLedger(id, address(rv));
    }

    /*//////////////////////////////////////////////////////////////
                              FUZZ: FULL LIFECYCLE
    //////////////////////////////////////////////////////////////*/

    /// @dev Random pool size, pre-existing yield, mid-life yield, optional top-up, then either a slash or an
    ///      unbond/settle exit, against the real vault. The ledger must always balance and the exits must pay.
    function testFuzz_lifecycle_ledgerBalancesAndExitsPay(
        uint96 pool,
        uint96 yield0,
        uint96 yield1,
        uint96 topAmt,
        uint32 dt,
        bool slash
    ) public {
        pool = uint96(bound(pool, 1e9, 1e15));
        yield0 = uint96(bound(yield0, 0, 1e13));
        yield1 = uint96(bound(yield1, 0, 1e13));
        topAmt = uint96(bound(topAmt, 0, 1e12));
        dt = uint32(bound(dt, 1 days, 400 days));

        _seed(rv, pool);
        _donate(address(rv), yield0);
        uint256 id = _create(rv, STAKE);

        skip(dt);
        _donate(address(rv), yield1);
        reg.skimYield(id);
        vm.prank(claimant);
        try reg.harvestYield(id) {} catch {} // may honestly have nothing to harvest

        if (topAmt != 0) {
            _fundAndApprove(other, address(reg), topAmt);
            vm.prank(other);
            // Dust that rounds to ~0 shares reverts honestly; nothing else may.
            try reg.topUp(id, topAmt, 0) {}
            catch (bytes memory err) {
                bytes4 sel = bytes4(err);
                assertTrue(
                    sel == IPopperRegistry.SlippageExceeded.selector
                        || sel == IPopperRegistry.DepositLossTooHigh.selector,
                    "topUp may only fail on dust"
                );
            }
        }

        IPopperRegistry.Bond memory b = reg.getBond(id);
        assertGe(b.baselineAssets, b.principalAssets, "baseline >= principal");
        _assertShareLedger(id, address(rv));

        if (slash) {
            (bool ok, uint256 live) = reg.slashableAssets(id);
            assertTrue(ok);
            falsify(id, hunter, PROOF, SALT);
            uint256 hs = reg.shareCredits(address(rv), hunter);
            vm.startPrank(hunter);
            reg.withdrawShares(address(rv), hunter, hs);
            uint256 got = rv.redeem(hs, hunter, hunter);
            vm.stopPrank();
            assertGe(got + 10, (live * 97) / 100, "hunter realises >= 97% of live value");
        } else {
            vm.prank(claimant);
            reg.initiateUnbond(id);
            skip(14 days + 1);
            _donate(address(rv), yield1 / 2);
            reg.settle(id);
            uint256 cs = reg.shareCredits(address(rv), claimant);
            IPopperRegistry.Bond memory s = reg.getBond(id);
            vm.startPrank(claimant);
            reg.withdrawShares(address(rv), claimant, cs);
            uint256 out = rv.redeem(cs, claimant, claimant);
            vm.stopPrank();
            assertGe(out + 10, s.principalAssets, "claimant recovers the booked principal");
        }
        _assertShareLedger(id, address(rv));
    }
}

/*//////////////////////////////////////////////////////////////
        CONCRETE SUITES: {standard, no-return asset} x {offset 0, 6}
//////////////////////////////////////////////////////////////*/

contract RealVaultLifecycle_StdAsset_Offset0 is RealVaultLifecycle, StdAsset, Offset0 {}

contract RealVaultLifecycle_StdAsset_Offset6 is RealVaultLifecycle, StdAsset, Offset6 {}

contract RealVaultLifecycle_UsdtAsset_Offset0 is RealVaultLifecycle, UsdtAsset, Offset0 {}

contract RealVaultLifecycle_UsdtAsset_Offset6 is RealVaultLifecycle, UsdtAsset, Offset6 {}
