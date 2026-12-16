// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {AdvBase} from "./mocks/adv/AdvHelpers.sol";
import {AdvVault} from "./mocks/adv/AdvVault.sol";
import {IPopperRegistry} from "../src/interfaces/IPopperRegistry.sol";

/// @dev Exact-second boundary suite. Every comparison in the registry's time logic is hit one second either side:
///      reveal maturity / window, settle vs unbondReadyAt / holdUntil, resolveCommit vs deadline / closedAt,
///      verifier-codehash refunds, the rate cap's elapsed time and the SCD freeze points.
contract RegistryBoundaryTest is AdvBase {
    uint256 internal constant MAT = 10 minutes;
    uint256 internal constant WIN = 24 hours;

    // ================================================================== reveal: maturity and window

    function test_reveal_oneSecondBeforeMaturity_reverts_atMaturity_ok() public {
        uint256 id = createBond(PRINCIPAL);
        commit(id, hunter, PROOF, SALT);
        uint256 t = block.timestamp;
        vm.warp(t + MAT - 1);
        revealExpectRevert(IPopperRegistry.CommitNotMature.selector, id, hunter, PROOF, SALT);
        assertState(id, IPopperRegistry.BondState.ACTIVE);
        vm.warp(t + MAT);
        reveal(id, hunter, PROOF, SALT);
        assertState(id, IPopperRegistry.BondState.FALSIFIED);
    }

    function test_reveal_atLastValidSecond_ok() public {
        uint256 id = createBond(PRINCIPAL);
        commit(id, hunter, PROOF, SALT);
        vm.warp(block.timestamp + MAT + WIN); // committedAt + MATURITY + REVEAL_WINDOW: inclusive
        reveal(id, hunter, PROOF, SALT);
        assertState(id, IPopperRegistry.BondState.FALSIFIED);
        assertGt(reg.shareCredits(address(vault), hunter), 0);
    }

    function test_reveal_oneSecondPastWindow_reverts_RevealWindowClosed() public {
        uint256 id = createBond(PRINCIPAL);
        commit(id, hunter, PROOF, SALT);
        vm.warp(block.timestamp + MAT + WIN + 1);
        revealExpectRevert(IPopperRegistry.RevealWindowClosed.selector, id, hunter, PROOF, SALT);
        assertState(id, IPopperRegistry.BondState.ACTIVE);
    }

    function test_reveal_windowIsPerCommit_notPerBond() public {
        uint256 id = createBond(PRINCIPAL);
        commit(id, other, "late committer", SALT); // t0
        skip(1 hours);
        bytes32 h = commit(id, hunter, PROOF, SALT); // t0 + 1h
        // other's window closes one hour before the hunter's
        vm.warp(block.timestamp + MAT + WIN); // hunter's last valid second
        assertEq(reg.getCommit(hunter, h).committedAt + MAT + WIN, block.timestamp);
        revealExpectRevert(IPopperRegistry.RevealWindowClosed.selector, id, other, "late committer", SALT);
        reveal(id, hunter, PROOF, SALT);
    }

    // ================================================================== settle vs unbondReadyAt

    function test_settle_unbondReadyAt_minus1_exact_plus1() public {
        uint256 id = createBond(PRINCIPAL);
        vm.prank(claimant);
        reg.initiateUnbond(id);
        uint256 ready = reg.getBond(id).unbondReadyAt;
        assertEq(ready, block.timestamp + 14 days);

        vm.warp(ready - 1);
        vm.expectRevert(IPopperRegistry.NotYetWithdrawable.selector);
        reg.settle(id);
        vm.warp(ready);
        vm.expectRevert(IPopperRegistry.NotYetWithdrawable.selector);
        reg.settle(id);
        vm.warp(ready + 1);
        reg.settle(id);
        assertState(id, IPopperRegistry.BondState.WITHDRAWN);
        assertEq(reg.getBond(id).closedAt, ready + 1);
    }

    function test_reveal_validAtUnbondReadyAt_andStillBeforeSettle() public {
        uint256 id = createBond(PRINCIPAL);
        vm.prank(claimant);
        reg.initiateUnbond(id);
        uint256 ready = reg.getBond(id).unbondReadyAt;
        vm.warp(ready - 2 * MAT);
        commit(id, hunter, PROOF, SALT);
        vm.warp(ready); // exact timelock second: still slashable, settle is not yet allowed
        vm.expectRevert(IPopperRegistry.NotYetWithdrawable.selector);
        reg.settle(id);
        reveal(id, hunter, PROOF, SALT);
        assertState(id, IPopperRegistry.BondState.FALSIFIED);
    }

    function test_reveal_afterTimelock_untilSomeoneSettles_stillSlashes() public {
        // A commit made after the timelock (no holdback) matures only if nobody settles first. If nobody does,
        // the bond is still slashable: settlement is a separate, voluntary transaction.
        uint256 id = createBond(PRINCIPAL);
        vm.prank(claimant);
        reg.initiateUnbond(id);
        uint256 ready = reg.getBond(id).unbondReadyAt;
        vm.warp(ready);
        commit(id, hunter, PROOF, SALT);
        assertEq(reg.getBond(id).holdUntil, 0, "commit at/after the timelock never holds settlement");
        vm.warp(ready + MAT);
        reveal(id, hunter, PROOF, SALT); // nobody settled in the meantime
        assertState(id, IPopperRegistry.BondState.FALSIFIED);
    }

    // ================================================================== settle vs holdUntil

    function test_hold_commitAtReadyAtMinus1_holdsUntilDeadlineInclusive() public {
        uint256 id = createBond(PRINCIPAL);
        vm.prank(claimant);
        reg.initiateUnbond(id);
        uint256 ready = reg.getBond(id).unbondReadyAt;
        vm.warp(ready - 1);
        bytes32 h = commit(id, hunter, PROOF, SALT);
        uint256 deadline = ready - 1 + MAT + WIN;
        assertEq(reg.getBond(id).holdUntil, deadline);
        assertEq(reg.getCommit(hunter, h).committedAt, ready - 1);

        uint256 snap = vm.snapshotState();

        // path A: the hunter reveals at the very last valid second -> falsified, not settled
        vm.warp(deadline);
        reveal(id, hunter, PROOF, SALT);
        assertState(id, IPopperRegistry.BondState.FALSIFIED);

        vm.revertToState(snap);

        // path B: nobody reveals; settle is blocked through `deadline` and allowed one second later
        vm.warp(ready + 1); // past the timelock but inside the hold
        vm.expectRevert(IPopperRegistry.NotYetWithdrawable.selector);
        reg.settle(id);
        vm.warp(deadline);
        vm.expectRevert(IPopperRegistry.NotYetWithdrawable.selector);
        reg.settle(id);
        vm.warp(deadline + 1);
        reg.settle(id);
        assertState(id, IPopperRegistry.BondState.WITHDRAWN);
        // the unrevealed commit's window ended before the bond closed: closedAt = deadline + 1 > deadline -> burn
        reg.resolveCommit(id, hunter, h);
        assertEq(reg.ethCredits(BURN), 0.01 ether);
        assertEq(reg.ethCredits(hunter), 0);
    }

    function test_hold_commitAtReadyAt_doesNotExtend_depositRefundedOnClose() public {
        uint256 id = createBond(PRINCIPAL);
        vm.prank(claimant);
        reg.initiateUnbond(id);
        uint256 ready = reg.getBond(id).unbondReadyAt;
        vm.warp(ready);
        bytes32 h = commit(id, hunter, PROOF, SALT); // exactly at the timelock second
        assertEq(reg.getBond(id).holdUntil, 0);

        vm.warp(ready + 1);
        reg.settle(id); // not held
        assertState(id, IPopperRegistry.BondState.WITHDRAWN);
        // the hunter's window is still open (deadline = ready + 87000) but the bond is gone: refund, not burn
        uint256 deadline = ready + MAT + WIN;
        assertLt(block.timestamp, deadline);
        vm.expectEmit(true, true, false, true, address(reg));
        emit IPopperRegistry.CommitRefunded(id, hunter, h, uint96(0.01 ether));
        reg.resolveCommit(id, hunter, h);
        assertEq(reg.ethCredits(hunter), 0.01 ether);
        assertEq(reg.ethCredits(BURN), 0);
    }

    function test_hold_commitWellAfterReadyAt_doesNotExtend() public {
        uint256 id = createBond(PRINCIPAL);
        vm.prank(claimant);
        reg.initiateUnbond(id);
        uint256 ready = reg.getBond(id).unbondReadyAt;
        vm.warp(ready + 3 hours);
        commit(id, hunter, PROOF, SALT); // bond still UNBONDING (nobody settled), commit accepted
        assertEq(reg.getBond(id).holdUntil, 0);
        reg.settle(id);
        assertState(id, IPopperRegistry.BondState.WITHDRAWN);
    }

    function test_hold_commitMadeWhileActive_neverHolds() public {
        uint256 id = createBond(PRINCIPAL);
        commit(id, hunter, PROOF, SALT);
        assertEq(reg.getBond(id).holdUntil, 0);
        vm.prank(claimant);
        reg.initiateUnbond(id);
        assertEq(reg.getBond(id).holdUntil, 0, "an ACTIVE-era commit cannot outlive the 14d minimum timelock");
    }

    function test_hold_sameSecondCommitsKeepSameHold() public {
        uint256 id = createBond(PRINCIPAL);
        vm.prank(claimant);
        reg.initiateUnbond(id);
        uint256 ready = reg.getBond(id).unbondReadyAt;
        vm.warp(ready - 100);
        commit(id, hunter, "a", SALT);
        uint40 hold = reg.getBond(id).holdUntil;
        commit(id, other, "b", SALT); // same second: deadline == holdUntil, not greater
        assertEq(reg.getBond(id).holdUntil, hold);
        assertEq(reg.getBond(id).challengeDeadline, hold);
    }

    /// @dev D16: hostile spam can pin settlement by at most one reveal window (minus a second) past the timelock.
    function test_hold_spamPinsAtMostOneWindowPastTimelock() public {
        uint256 id = createBond(PRINCIPAL);
        vm.prank(claimant);
        reg.initiateUnbond(id);
        uint256 ready = reg.getBond(id).unbondReadyAt;

        // 20 spammers before the timelock, spread over the unbonding period; the last one at ready - 1
        for (uint256 i; i < 20; ++i) {
            address spammer = address(uint160(0x5000 + i));
            vm.deal(spammer, 1 ether);
            vm.warp(i == 19 ? ready - 1 : block.timestamp + 17 hours);
            vm.prank(spammer);
            reg.commitChallenge{value: 0.01 ether}(id, bytes32(uint256(1000 + i)));
        }
        uint256 maxHold = ready - 1 + MAT + WIN;
        assertEq(reg.getBond(id).holdUntil, maxHold);
        assertEq(maxHold - ready, MAT + WIN - 1, "pinned for at most one window beyond the timelock");

        // 30 more spammers AT and AFTER the timelock: they cannot move the hold
        for (uint256 i; i < 30; ++i) {
            address spammer = address(uint160(0x6000 + i));
            vm.deal(spammer, 1 ether);
            vm.warp(ready + (i * 600)); // into the next window and beyond; bond is still UNBONDING
            vm.prank(spammer);
            reg.commitChallenge{value: 0.01 ether}(id, bytes32(uint256(2000 + i)));
        }
        assertEq(reg.getBond(id).holdUntil, maxHold, "post-timelock spam never extends the hold");

        // all that spam ran to ready + 29*600; settle is still gated exactly by maxHold, no later
        vm.warp(maxHold);
        vm.expectRevert(IPopperRegistry.NotYetWithdrawable.selector);
        reg.settle(id);
        vm.warp(maxHold + 1);
        reg.settle(id);
        assertState(id, IPopperRegistry.BondState.WITHDRAWN);
    }

    /// @dev Model: holdUntil = max over commits made strictly before readyAt of (t + MAT + WIN). settle is allowed
    ///      from max(readyAt, holdUntil) + 1 and not a second earlier.
    function testFuzz_hold_settleGatedByExactModel(uint32[8] memory deltas) public {
        uint256 id = createBond(PRINCIPAL);
        vm.prank(claimant);
        reg.initiateUnbond(id);
        uint256 ready = reg.getBond(id).unbondReadyAt;
        uint256 t = block.timestamp;
        uint256 model;
        for (uint256 i; i < 8; ++i) {
            t += bound(deltas[i], 0, 2 days);
            if (t > ready + 5 days) break;
            vm.warp(t);
            address who = address(uint160(0x7000 + i));
            vm.deal(who, 1 ether);
            vm.prank(who);
            reg.commitChallenge{value: 0.01 ether}(id, bytes32(uint256(i + 1)));
            if (t < ready) {
                uint256 d = t + MAT + WIN;
                if (d > model) model = d;
            }
        }
        assertEq(reg.getBond(id).holdUntil, model, "holdUntil == max pre-timelock deadline");
        uint256 gate = model > ready ? model : ready;
        if (block.timestamp > gate) return; // fuzzed commits already ran past the gate: nothing to bracket
        vm.warp(gate);
        vm.expectRevert(IPopperRegistry.NotYetWithdrawable.selector);
        reg.settle(id);
        vm.warp(gate + 1);
        reg.settle(id);
        assertState(id, IPopperRegistry.BondState.WITHDRAWN);
    }

    // ================================================================== resolveCommit: deadline and closedAt

    function test_resolve_atDeadline_stillLive_deadlinePlusOne_burns() public {
        uint256 id = createBond(PRINCIPAL);
        bytes32 h = commit(id, other, "x", SALT);
        uint256 deadline = block.timestamp + MAT + WIN;
        vm.warp(deadline - 1);
        vm.expectRevert(IPopperRegistry.CommitStillLive.selector);
        reg.resolveCommit(id, other, h);
        vm.warp(deadline);
        vm.expectRevert(IPopperRegistry.CommitStillLive.selector);
        reg.resolveCommit(id, other, h);
        vm.warp(deadline + 1);
        reg.resolveCommit(id, other, h);
        assertEq(reg.ethCredits(BURN), 0.01 ether);
    }

    function test_resolve_bondClosedExactlyAtDeadline_refunds() public {
        uint256 id = createBond(PRINCIPAL);
        // loser commits at t, winner at t too (same deadline); winner reveals at exactly that deadline second
        bytes32 hl = commit(id, other, "will never reveal", SALT);
        commit(id, hunter, PROOF, SALT);
        uint256 deadline = block.timestamp + MAT + WIN;
        vm.warp(deadline);
        reveal(id, hunter, PROOF, SALT); // closedAt == deadline of both commits
        assertEq(reg.getBond(id).closedAt, deadline);
        reg.resolveCommit(id, other, hl); // closedAt <= deadline: refund (and we are AT the deadline, not past it)
        assertEq(reg.ethCredits(other), 0.01 ether);
        assertEq(reg.ethCredits(BURN), 0);
    }

    function test_resolve_bondClosedOneSecondAfterDeadline_burns() public {
        uint256 id = createBond(PRINCIPAL);
        bytes32 hl = commit(id, other, "will never reveal", SALT);
        skip(1);
        commit(id, hunter, PROOF, SALT); // deadline one second later than other's
        uint256 loserDeadline = block.timestamp - 1 + MAT + WIN;
        vm.warp(loserDeadline + 1);
        reveal(id, hunter, PROOF, SALT); // closedAt == loserDeadline + 1
        assertEq(reg.getBond(id).closedAt, loserDeadline + 1);
        reg.resolveCommit(id, other, hl); // alive through the whole window: forfeited
        assertEq(reg.ethCredits(BURN), 0.01 ether);
        assertEq(reg.ethCredits(other), 0);
    }

    function test_resolve_bondClosedWellBeforeDeadline_refundsImmediately() public {
        uint256 id = createBond(PRINCIPAL);
        bytes32 hl = commit(id, other, "x", SALT);
        falsify(id, hunter, PROOF, bytes32(uint256(5))); // closes 10 minutes in
        assertLt(block.timestamp, reg.getCommit(other, hl).committedAt + MAT + WIN);
        reg.resolveCommit(id, other, hl);
        assertEq(reg.ethCredits(other), 0.01 ether);
    }

    function test_resolve_verifierCodehashChanged_refundsInsideAndAfterWindow() public {
        uint256 id = createBond(PRINCIPAL);
        bytes32 h1 = commit(id, hunter, PROOF, SALT);
        bytes32 h2 = commit(id, other, PROOF, SALT);
        bytes memory original = address(verifier).code;
        vm.etch(address(verifier), hex"60006000fd"); // different runtime code at the same address

        // inside the window the verifier breaking is not the hunter's fault: refund immediately
        reg.resolveCommit(id, hunter, h1);
        assertEq(reg.ethCredits(hunter), 0.01 ether);
        assertEq(reg.ethCredits(BURN), 0);

        // restoring the exact code makes the pin match again: other's commit is live again
        vm.etch(address(verifier), original);
        vm.expectRevert(IPopperRegistry.CommitStillLive.selector);
        reg.resolveCommit(id, other, h2);

        // after the window, with the code broken again, a refund (not a burn) still wins
        vm.warp(block.timestamp + MAT + WIN + 1);
        vm.etch(address(verifier), hex"60006000fd");
        reg.resolveCommit(id, other, h2);
        assertEq(reg.ethCredits(other), 0.01 ether);
        assertEq(reg.ethCredits(BURN), 0);
    }

    function test_resolve_verifierEtchedToEmpty_refunds() public {
        uint256 id = createBond(PRINCIPAL);
        bytes32 h = commit(id, hunter, PROOF, SALT);
        vm.etch(address(verifier), "");
        reg.resolveCommit(id, hunter, h);
        assertEq(reg.ethCredits(hunter), 0.01 ether);
        // and reveals/commits against a verifier with no code are refused by the codehash pin
        vm.expectRevert(IPopperRegistry.VerifierCodeChanged.selector);
        vm.prank(other);
        reg.commitChallenge{value: 0.01 ether}(id, bytes32(uint256(77)));
    }

    // ================================================================== SCD freeze points (exact)

    function test_scd_exactAtEverySecond_unbondFreezeAndFalsifyFreeze() public {
        uint256 id = createBond(PRINCIPAL);
        skip(12_345);
        assertEq(reg.survivalCapitalSeconds(id), PRINCIPAL * 12_345);
        vm.prank(claimant);
        reg.initiateUnbond(id);
        assertEq(reg.survivalCapitalSeconds(id), PRINCIPAL * 12_345);
        skip(1);
        assertEq(reg.survivalCapitalSeconds(id), PRINCIPAL * 12_345, "no accrual while unbonding");
        // falsify while UNBONDING: nothing more accrues
        falsify(id, hunter, PROOF, SALT);
        assertEq(reg.survivalCapitalSeconds(id), PRINCIPAL * 12_345);
        assertEq(reg.getBond(id).scdAccum, PRINCIPAL * 12_345);
    }

    function test_scd_falsifyWhileActive_accruesUpToTheRevealSecond() public {
        uint256 id = createBond(PRINCIPAL);
        commit(id, hunter, PROOF, SALT);
        vm.warp(block.timestamp + MAT);
        reveal(id, hunter, PROOF, SALT);
        assertEq(reg.getBond(id).scdAccum, PRINCIPAL * MAT);
        assertEq(reg.survivalCapitalSeconds(id), PRINCIPAL * MAT);
    }

    // ================================================================== rate cap: elapsed-time boundaries

    function test_rateCap_oneSecondAllowance_literal() public {
        uint256 id = createBond(PRINCIPAL);
        skip(1);
        vault.simulateYield(PRINCIPAL); // +100%
        // cap = floor(1e12 * 10000 * 1 / (10000 * 31_536_000)) = 31709
        uint256 cap = 31_709;
        uint256 fee = 3_170; // floor(10% of cap)
        uint256 feeShares = vault.convertToShares(fee);
        vm.expectEmit(true, false, false, true, address(reg));
        emit IPopperRegistry.YieldSkimmed(id, feeShares, PRINCIPAL + cap - fee);
        reg.skimYield(id);
        assertEq(reg.getBond(id).baselineAssets, PRINCIPAL + cap - fee);
        assertEq(reg.getBond(id).lastSkimAt, block.timestamp);
    }

    function test_rateCap_zeroElapsed_chargesNothingEvenWithHugeYield() public {
        uint256 id = createBond(PRINCIPAL);
        vault.simulateYield(10 * PRINCIPAL); // same second as creation
        bytes32 d = digest(id, address(vault));
        reg.skimYield(id);
        assertEq(digest(id, address(vault)), d, "cap == 0 when no time has passed");
    }

    function test_rateCap_idleAllowanceIsClampedAtMaxSkimElapsed() public {
        uint256 id = createBond(PRINCIPAL);
        skip(180 days);
        reg.skimYield(id); // nothing to charge: lastSkimAt must NOT move
        assertEq(reg.getBond(id).lastSkimAt, T0);
        vault.simulateYield(PRINCIPAL); // +100% spike after 180 idle days
        // 180 idle days are clamped to MAX_SKIM_ELAPSED: allowance = 90/365 of base (floor)
        assertEq(reg.MAX_SKIM_ELAPSED(), 90 days);
        uint256 cap = PRINCIPAL * 90 days / 365 days;
        assertEq(cap, 246_575_342_465);
        reg.skimYield(id);
        IPopperRegistry.Bond memory b = reg.getBond(id);
        uint256 fee = cap * 1000 / 10_000;
        assertEq(b.baselineAssets, PRINCIPAL + cap - fee);
        assertEq(b.lastSkimAt, block.timestamp);
    }

    function test_rateCap_clampBoundary_belowGrows_atAndBeyondAreEqual() public {
        uint256 id = createBond(PRINCIPAL);
        vault.simulateYield(PRINCIPAL);
        uint256 t = block.timestamp;
        uint256 snap = vm.snapshotState();
        uint256[4] memory idle = [uint256(89 days), 90 days, 90 days + 1, 11 * 365 days];
        uint256[4] memory mark;
        for (uint256 i; i < 4; ++i) {
            vm.warp(t + idle[i]);
            reg.skimYield(id);
            mark[i] = reg.getBond(id).baselineAssets;
            vm.revertToState(snap);
        }
        assertLt(mark[0], mark[1], "below the clamp the allowance still grows with idle time");
        assertEq(mark[1], mark[2], "at the clamp");
        assertEq(mark[1], mark[3], "11 idle years bank no more than 90 days");
    }

    function test_rateCap_excessCarriesOver_acrossSuccessiveDays() public {
        uint256 id = createBond(PRINCIPAL);
        vault.simulateYield(PRINCIPAL); // huge gain, spread over time by the cap
        uint256 prevBase = PRINCIPAL;
        for (uint256 i; i < 3; ++i) {
            skip(1 days);
            reg.skimYield(id);
            uint256 base = reg.getBond(id).baselineAssets;
            assertGt(base, prevBase, "each day the mark advances by that day's allowance");
            // day-i allowance on the then-current mark, minus its 10% fee
            uint256 cap = prevBase * 1 days / 365 days;
            assertApproxEqAbs(base - prevBase, cap - cap / 10, 2);
            prevBase = base;
        }
        // the gain is still mostly unrecognised: the bond holds far more value than its mark
        uint256 cur = vault.convertToAssets(reg.getBond(id).shares);
        assertGt(cur, prevBase + PRINCIPAL / 2, "excess carried over, not lost");
    }

    // ================================================================== principal bound after skim/harvest

    function test_harvest_remainingSharesAlwaysCoverPrincipal_atEveryStep() public {
        uint256 id = createBond(PRINCIPAL);
        for (uint256 i; i < 6; ++i) {
            skip(90 days);
            vault.simulateYield(30_000 * ONE);
            vm.prank(claimant);
            try reg.harvestYield(id) returns (uint256) {} catch {}
            IPopperRegistry.Bond memory b = reg.getBond(id);
            assertGe(vault.convertToAssets(b.shares), b.principalAssets, "principal covered");
            assertGe(b.baselineAssets + 3, b.principalAssets, "mark never below principal (dust aside)");
        }
        assertGt(reg.shareCredits(address(vault), claimant), 0);
    }
}
