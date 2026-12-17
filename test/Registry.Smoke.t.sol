// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Base} from "./Base.t.sol";
import {IPopperRegistry} from "../src/interfaces/IPopperRegistry.sol";

/// @dev Happy-path and headline-regression tests. Exhaustive suites live in sibling files.
contract RegistrySmokeTest is Base {
    uint256 internal constant PRINCIPAL = 1_000_000 * ONE;

    function test_create_recordsBond() public {
        uint256 id = createBond(PRINCIPAL);
        IPopperRegistry.Bond memory b = reg.getBond(id);
        assertEq(b.claimant, claimant);
        assertEq(uint8(b.state), uint8(IPopperRegistry.BondState.ACTIVE));
        assertEq(b.principalAssets, PRINCIPAL);
        assertGt(b.shares, 0);
        assertEq(b.verifierCodehash, address(verifier).codehash);
        assertEq(reg.bondCount(), 1);
        assertEq(vault.balanceOf(address(reg)), b.shares);
    }

    function test_survival_accruesOnlyWhileActive() public {
        uint256 id = createBond(PRINCIPAL);
        skip(10 days);
        assertEq(reg.survivalCapitalSeconds(id), PRINCIPAL * 10 days);
        vm.prank(claimant);
        reg.initiateUnbond(id);
        uint256 frozen = reg.survivalCapitalSeconds(id);
        skip(5 days);
        assertEq(reg.survivalCapitalSeconds(id), frozen);
    }

    /// @dev Regression for the SPEC 4.4 flaw: repeated permissionless skim must charge each unit of yield once.
    function test_skim_isIdempotentAndChargesTenPercentOnce() public {
        uint256 id = createBond(PRINCIPAL);
        skip(365 days); // rate cap (100%/yr) is not binding after a year
        vault.simulateYield(100_000 * ONE); // +10%
        reg.skimYield(id);
        uint256 afterFirst = reg.shareCredits(address(vault), sink);
        assertGt(afterFirst, 0);
        for (uint256 i; i < 25; i++) {
            reg.skimYield(id);
        }
        assertEq(reg.shareCredits(address(vault), sink), afterFirst, "re-skim must not re-charge");
        // fee value ~= 10% of the 100k yield
        uint256 feeValue = vault.convertToAssets(afterFirst);
        assertApproxEqAbs(feeValue, 10_000 * ONE, 2 * ONE);
    }

    function test_harvest_paysClaimantAndKeepsPrincipalCovered() public {
        uint256 id = createBond(PRINCIPAL);
        skip(365 days);
        vault.simulateYield(50_000 * ONE);
        vm.prank(claimant);
        uint256 h = reg.harvestYield(id);
        assertGt(h, 0);
        IPopperRegistry.Bond memory b = reg.getBond(id);
        assertGe(vault.convertToAssets(b.shares), PRINCIPAL, "principal still covered");
        assertEq(reg.shareCredits(address(vault), claimant), h);
    }

    function test_falsify_paysHunterLessFeeAndRefundsDeposit() public {
        uint256 id = createBond(PRINCIPAL);
        uint256 shares = reg.getBond(id).shares;
        falsify(id, hunter, PROOF, bytes32(uint256(1)));

        IPopperRegistry.Bond memory b = reg.getBond(id);
        assertEq(uint8(b.state), uint8(IPopperRegistry.BondState.FALSIFIED));
        assertEq(b.shares, 0);
        uint256 fee = shares * 300 / 10_000;
        assertEq(reg.shareCredits(address(vault), sink), fee);
        assertEq(reg.shareCredits(address(vault), hunter), shares - fee);
        assertEq(reg.ethCredits(hunter), b.commitDepositWei);

        vm.prank(hunter);
        reg.withdrawShares(address(vault), hunter, shares - fee);
        assertEq(vault.balanceOf(hunter), shares - fee);
    }

    function test_falsify_copiedProofByOtherAddressFails() public {
        uint256 id = createBond(PRINCIPAL);
        bytes32 salt = bytes32(uint256(7));
        bytes32 h = reg.commitHashOf(id, hunter, digestOf(PROOF, salt), salt);
        vm.prank(hunter);
        reg.commitChallenge{value: 0.01 ether}(id, h);
        skip(reg.COMMIT_MATURITY());
        // thief saw proof+salt in the mempool but has no matching commit
        vm.prank(other);
        vm.expectRevert(IPopperRegistry.NoSuchCommit.selector);
        reg.revealAndFalsify(id, PROOF, salt);
    }

    function test_reveal_beforeMaturityReverts() public {
        uint256 id = createBond(PRINCIPAL);
        bytes32 salt = bytes32(uint256(7));
        bytes32 h = reg.commitHashOf(id, hunter, digestOf(PROOF, salt), salt);
        vm.prank(hunter);
        reg.commitChallenge{value: 0.01 ether}(id, h);
        vm.prank(hunter);
        vm.expectRevert(IPopperRegistry.CommitNotMature.selector);
        reg.revealAndFalsify(id, PROOF, salt);
    }

    function test_unbond_thenSettle_paysClaimantAllMinusYieldFee() public {
        uint256 id = createBond(PRINCIPAL);
        skip(365 days);
        vault.simulateYield(100_000 * ONE);
        vm.prank(claimant);
        reg.initiateUnbond(id);

        vm.expectRevert(IPopperRegistry.NotYetWithdrawable.selector);
        reg.settle(id);

        skip(14 days); // exactly unbondReadyAt: still a reveal-valid instant, settle must wait one more second
        vm.expectRevert(IPopperRegistry.NotYetWithdrawable.selector);
        reg.settle(id);
        skip(1);
        reg.settle(id);
        IPopperRegistry.Bond memory b = reg.getBond(id);
        assertEq(uint8(b.state), uint8(IPopperRegistry.BondState.WITHDRAWN));
        uint256 claimantShares = reg.shareCredits(address(vault), claimant);
        uint256 feeShares = reg.shareCredits(address(vault), sink);
        assertApproxEqAbs(vault.convertToAssets(claimantShares), PRINCIPAL + 90_000 * ONE, 3 * ONE);
        assertApproxEqAbs(vault.convertToAssets(feeShares), 10_000 * ONE, 3 * ONE);
    }

    function test_unbonding_stillSlashable() public {
        uint256 id = createBond(PRINCIPAL);
        vm.prank(claimant);
        reg.initiateUnbond(id);
        skip(13 days);
        falsify(id, hunter, PROOF, bytes32(uint256(9)));
        assertEq(uint8(reg.getBond(id).state), uint8(IPopperRegistry.BondState.FALSIFIED));
    }

    function test_unrevealedCommit_isBurned() public {
        uint256 id = createBond(PRINCIPAL);
        bytes32 h = bytes32(uint256(0xdead));
        vm.prank(other);
        reg.commitChallenge{value: 0.01 ether}(id, h);
        vm.expectRevert(IPopperRegistry.CommitStillLive.selector);
        reg.resolveCommit(id, other, h);
        skip(reg.COMMIT_MATURITY() + reg.REVEAL_WINDOW() + 1);
        reg.resolveCommit(id, other, h);
        assertEq(reg.ethCredits(reg.BURN_ADDRESS()), 0.01 ether);
        assertEq(reg.ethCredits(claimant), 0);
        assertEq(reg.ethCredits(sink), 0);
    }
}
