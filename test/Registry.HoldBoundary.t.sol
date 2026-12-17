// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {AdvBase} from "./mocks/adv/AdvHelpers.sol";
import {IPopperRegistry} from "../src/interfaces/IPopperRegistry.sol";

/// @title D16 hold-boundary suite, directed (deterministic) version
/// @notice The thesis liveness probe (TH3), the fuzz liveness test and the invariant campaigns reach the exact
///         seconds of the settle gate only by chance. Every test here pins ONE boundary at the exact second, with
///         the expected value written as a literal or as plain arithmetic on literals: nothing is read back from the
///         registry's own constants or storage to compute an expectation, so a one-second slip in the contract fails
///         a fixed, repeatable test instead of a lucky fuzz run.
/// @dev Seconds are spelled `WINDOW = MAT + WIN = 87_000` (pinned against the constants in the first test). With
///      `ready = unbondReadyAt`, a commit made at `t` has reveal deadline `D = t + 87_000`; it is valid for the
///      reveal at every second in `[t + 600, D]`. The settle gate is `max(ready, holdUntil)`: settle must revert
///      at that second and succeed one second later. A commit made while UNBONDING and strictly before `ready`
///      sets `holdUntil = D`; one made at or after `ready` sets nothing.
///
///      Mutants these tests kill (each run on a scratch copy of src, see the T1c mutant table): settle `<= ready`
///      and `<= holdUntil` to `<`, `||` to `&&`, either bound dropped; commit `t < ready` to `<=`, the ready check
///      dropped, no hold at all, `holdUntil` and `challengeDeadline` off by one, the commit deadline off by one;
///      reveal maturity and window end at exactly `matures` and `matures + REVEAL_WINDOW`; `isChallenged` `<=` to
///      `<`; resolveCommit deadline and `closedAt` comparisons.
///      NOT killable by any state-observing test (equivalent mutants, they re-assign the value already stored):
///      `deadline > holdUntil` to `>=` and `deadline > challengeDeadline` to `>=`.
contract RegistryHoldBoundaryTest is AdvBase {
    /// @dev COMMIT_MATURITY + REVEAL_WINDOW as a literal: 600 + 86_400.
    uint256 internal constant WINDOW = 87_000;
    uint256 internal constant DEP = 0.01 ether;

    // ------------------------------------------------------------------ helpers

    function _unbonding() internal returns (uint256 id, uint256 ready) {
        id = createBond(PRINCIPAL);
        vm.prank(claimant);
        reg.initiateUnbond(id);
        ready = reg.getBond(id).unbondReadyAt;
        assertEq(ready, T0 + 1_209_600, "14 days after the (fixed) start time");
    }

    function _hashOf(uint256 id, address who, bytes32 salt) internal view returns (bytes32) {
        return reg.commitHashOf(id, who, digestOf(PROOF, salt), salt);
    }

    /// @dev A commit by a throw-away account (distinct hash per `i`), made at the current second.
    function _junk(uint256 id, uint256 i) internal returns (address s, bytes32 h) {
        s = address(uint160(0xB16B00 + i));
        h = keccak256(abi.encode("hold-junk", i));
        vm.deal(s, 1 ether);
        vm.prank(s);
        reg.commitChallenge{value: DEP}(id, h);
    }

    /// @dev Warp to `at` and try `settle`. A success changes state; callers snapshot when they need to go on.
    function _settleAt(uint256 id, uint256 at) internal returns (bool ok, bytes4 sel) {
        vm.warp(at);
        bytes memory ret;
        (ok, ret) = address(reg).call(abi.encodeCall(IPopperRegistry.settle, (id)));
        if (!ok) sel = bytes4(ret);
    }

    function _assertDenied(uint256 id, uint256 at) internal {
        (bool ok, bytes4 sel) = _settleAt(id, at);
        assertFalse(ok, string.concat("settle must be denied at ", vm.toString(at)));
        assertEq(sel, IPopperRegistry.NotYetWithdrawable.selector, "denied with NotYetWithdrawable");
    }

    function _assertAllowed(uint256 id, uint256 at) internal {
        (bool ok, bytes4 sel) = _settleAt(id, at);
        assertTrue(ok, string.concat("settle must succeed at ", vm.toString(at), " sel ", vm.toString(sel)));
        assertEq(reg.getBond(id).closedAt, at, "closedAt is the settle second");
        assertState(id, IPopperRegistry.BondState.WITHDRAWN);
    }

    /// @dev The settle gate sits exactly at `gate`: denied at `gate - 1` and `gate`, allowed at `gate + 1`.
    ///      Needs `block.timestamp <= gate`; consumes the state (settles the bond at the end).
    function _assertGate(uint256 id, uint256 gate) internal {
        assertLe(block.timestamp, gate, "test bug: already past the gate");
        if (block.timestamp < gate) _assertDenied(id, gate - 1);
        _assertDenied(id, gate);
        _assertAllowed(id, gate + 1);
    }

    // ------------------------------------------------------------------ constants

    function test_constants_areTheLiteralsTheSuiteUses() public view {
        assertEq(reg.COMMIT_MATURITY(), 600);
        assertEq(reg.REVEAL_WINDOW(), 86_400);
        assertEq(reg.COMMIT_MATURITY() + reg.REVEAL_WINDOW(), WINDOW);
        assertEq(reg.MIN_UNBONDING(), 1_209_600);
    }

    // ------------------------------------------------------------------ settle gate without any hold

    /// @dev No commit at all: the timelock alone gates settle, exactly `ready` denied, `ready + 1` allowed.
    ///      Kills: settle `<= unbondReadyAt` to `<`, the timelock bound dropped.
    function test_settle_noCommits_timelockAloneGates_exactSeconds() public {
        (uint256 id, uint256 ready) = _unbonding();
        IPopperRegistry.Bond memory b = reg.getBond(id);
        assertEq(b.holdUntil, 0);
        assertEq(b.challengeDeadline, 0);
        _assertGate(id, ready);
    }

    // ------------------------------------------------------------------ commit one second before the timelock

    /// @dev The longest possible hold: a commit at `ready - 1` pins settle through its deadline second
    ///      `D = ready - 1 + 87_000`, inclusive. At `D` settle is denied while the reveal is still valid; at `D + 1`
    ///      the reveal is closed and settle allowed, and the unrevealed commit is then burned (closedAt = D + 1).
    ///      Kills: settle `<= holdUntil` to `<`, `||` to `&&`, hold bound dropped; commit hold dropped entirely;
    ///      `holdUntil` and `challengeDeadline` off by one; commit deadline off by one (event and storage).
    function test_commit_oneSecondBeforeReady_holdsThroughDeadlineInclusive() public {
        (uint256 id, uint256 ready) = _unbonding();
        uint256 t = ready - 1;
        uint256 deadline = t + WINDOW;
        vm.warp(t);
        bytes32 h = _hashOf(id, hunter, SALT);
        vm.expectEmit(true, true, false, true, address(reg));
        emit IPopperRegistry.ChallengeCommitted(id, hunter, h, uint40(deadline));
        commit(id, hunter, PROOF, SALT);

        IPopperRegistry.Bond memory b = reg.getBond(id);
        assertEq(b.holdUntil, deadline, "holdUntil = t + 87_000");
        assertEq(b.challengeDeadline, deadline, "challengeDeadline = t + 87_000");
        assertEq(reg.getCommit(hunter, h).committedAt, t);

        // every second of the hold is denied: the timelock second, the first free second, mid-hold, the last
        // two seconds of the hold. (Any one of them passing means a bound moved.)
        _assertDenied(id, ready);
        _assertDenied(id, ready + 1);
        _assertDenied(id, ready + 3_600);
        _assertDenied(id, deadline - 1);
        _assertDenied(id, deadline);

        // at D the hunter still wins the race against any settle
        uint256 snap = vm.snapshotState();
        reveal(id, hunter, PROOF, SALT);
        assertState(id, IPopperRegistry.BondState.FALSIFIED);
        assertEq(reg.getBond(id).closedAt, deadline);
        vm.revertToState(snap);

        // at D + 1 the window is over: reveal closed, settle allowed, the unrevealed deposit burned
        vm.warp(deadline + 1);
        revealExpectRevert(IPopperRegistry.RevealWindowClosed.selector, id, hunter, PROOF, SALT);
        _assertAllowed(id, deadline + 1);
        reg.resolveCommit(id, hunter, h);
        assertEq(reg.ethCredits(BURN), DEP, "closed one second after the deadline: burned");
        assertEq(reg.ethCredits(hunter), 0);
    }

    // ------------------------------------------------------------------ commit at / after the timelock

    /// @dev A commit AT `ready` (and at later seconds) is not held: settle is allowed from `ready + 1`, the
    ///      commit's deposit is refunded (the bond closed inside its window) and the stored hold stays 0.
    ///      Kills: commit `t < ready` to `<=`, the ready check dropped (post-timelock commits hold).
    function test_commit_atAndAfterReady_neverHolds_settleAtReadyPlus1() public {
        (uint256 id, uint256 ready) = _unbonding();
        uint256 snap = vm.snapshotState();
        uint256[5] memory offsets = [uint256(0), 1, 600, 3_600, 86_400];
        for (uint256 i; i < offsets.length; ++i) {
            vm.revertToState(snap);
            uint256 t = ready + offsets[i];
            vm.warp(t);
            bytes32 h = _hashOf(id, hunter, SALT);
            vm.expectEmit(true, true, false, true, address(reg));
            emit IPopperRegistry.ChallengeCommitted(id, hunter, h, uint40(t + WINDOW));
            commit(id, hunter, PROOF, SALT);

            IPopperRegistry.Bond memory b = reg.getBond(id);
            assertEq(b.holdUntil, 0, "a commit at or after unbondReadyAt never holds settlement");
            assertEq(b.challengeDeadline, t + WINDOW, "but it still extends the challenge flag");

            if (offsets[i] == 0) {
                _assertDenied(id, ready); // the timelock second itself is still denied
                _assertAllowed(id, ready + 1);
            } else {
                _assertAllowed(id, t); // already past the timelock: not held for a second
            }
            vm.expectEmit(true, true, false, true, address(reg));
            emit IPopperRegistry.CommitRefunded(id, hunter, h, uint96(DEP));
            reg.resolveCommit(id, hunter, h);
            assertEq(reg.ethCredits(hunter), DEP, "closed inside its window: refunded");
            assertEq(reg.ethCredits(BURN), 0);
        }
    }

    // ------------------------------------------------------------------ hold below the timelock

    /// @dev A commit two days before `ready` has a deadline below `ready`: the hold is real (stored) but the
    ///      timelock is the binding bound, so the gate stays exactly `ready`.
    ///      Kills: `||` to `&&`, the timelock bound dropped, the hold overriding the timelock.
    function test_commit_farBeforeReady_holdBelowTimelock_timelockStillGates() public {
        (uint256 id, uint256 ready) = _unbonding();
        uint256 t = ready - 2 days;
        vm.warp(t);
        commit(id, hunter, PROOF, SALT);
        assertEq(reg.getBond(id).holdUntil, t + WINDOW);
        assertLt(t + WINDOW, ready, "oracle sanity: the hold ends before the timelock");
        _assertGate(id, ready);
    }

    // ------------------------------------------------------------------ hold is the max of pre-timelock deadlines

    /// @dev Three commits before `ready` (each later one extends: hold = max), then commits at and after `ready`
    ///      (they never extend the hold but do extend the challenge flag). The gate is the last pre-timelock
    ///      deadline, exactly.
    function test_hold_isMaxOfPreTimelockDeadlines_laterCommitsNeverExtendIt() public {
        (uint256 id, uint256 ready) = _unbonding();

        vm.warp(ready - 3 days);
        _junk(id, 0);
        assertEq(reg.getBond(id).holdUntil, ready - 3 days + WINDOW);
        vm.warp(ready - 500);
        _junk(id, 1);
        assertEq(reg.getBond(id).holdUntil, ready - 500 + WINDOW);
        vm.warp(ready - 1);
        _junk(id, 2);
        _junk(id, 3); // same second: same deadline, nothing changes
        uint256 hold = ready - 1 + WINDOW;
        assertEq(reg.getBond(id).holdUntil, hold);
        assertEq(reg.getBond(id).challengeDeadline, hold);

        // after the timelock: the hold is frozen, the challenge flag follows the latest commit
        uint256[5] memory at = [ready, ready + 1, ready + 7_200, hold - 2, hold - 1];
        for (uint256 i; i < at.length; ++i) {
            vm.warp(at[i]);
            _junk(id, 10 + i);
            assertEq(reg.getBond(id).holdUntil, hold, "post-timelock spam never extends the hold");
            assertEq(reg.getBond(id).challengeDeadline, at[i] + WINDOW, "the flag follows the latest commit");
        }
        _assertGate(id, hold);
    }

    // ------------------------------------------------------------------ D16 sweep: every offset, exact seconds

    /// @dev For a commit made `k` seconds before the timelock, the settle gate is `max(ready, ready - k + 87_000)`.
    ///      A reveal is still valid at the gate second iff the commit's deadline reaches it (k <= 87_000), and
    ///      always closed one second later. Offsets straddle every constant: 1 (the longest hold), MAT +- 1,
    ///      WIN +- 1, WINDOW +- 1 (hold ends exactly at / just before the timelock) and two days.
    function test_sweep_commitOffsetsBeforeReady_gateIsMaxOfTimelockAndDeadline() public {
        (uint256 id, uint256 ready) = _unbonding();
        uint256 snap = vm.snapshotState();
        uint256[13] memory ks =
            [uint256(1), 2, 599, 600, 601, 3_600, 86_399, 86_400, 86_401, 86_999, 87_000, 87_001, 172_800];
        for (uint256 i; i < ks.length; ++i) {
            vm.revertToState(snap);
            uint256 t = ready - ks[i];
            vm.warp(t);
            bytes32 h = commit(id, hunter, PROOF, SALT);
            uint256 deadline = t + WINDOW;
            uint256 gate = deadline > ready ? deadline : ready;
            assertEq(reg.getBond(id).holdUntil, deadline, "a pre-timelock commit always stores its deadline");

            // at the gate second: settle denied; the reveal is valid iff the deadline reaches the gate
            _assertDenied(id, gate);
            uint256 atGate = vm.snapshotState();
            if (deadline >= gate) {
                reveal(id, hunter, PROOF, SALT);
                assertState(id, IPopperRegistry.BondState.FALSIFIED);
            } else {
                revealExpectRevert(IPopperRegistry.RevealWindowClosed.selector, id, hunter, PROOF, SALT);
            }
            vm.revertToState(atGate);

            // one second later: reveal closed, settle open, and the commit's deposit is burned iff its window
            // ended before the bond closed (always here: closedAt = gate + 1 > deadline)
            vm.warp(gate + 1);
            revealExpectRevert(IPopperRegistry.RevealWindowClosed.selector, id, hunter, PROOF, SALT);
            _assertAllowed(id, gate + 1);
            reg.resolveCommit(id, hunter, h);
            assertEq(reg.ethCredits(BURN), DEP);
            assertEq(reg.ethCredits(hunter), 0);
        }
    }

    // ------------------------------------------------------------------ reveal: maturity and window end

    /// @dev Exact seconds of one commit made at `t`: `t + 599` immature, `t + 600` valid, `t + 87_000` valid,
    ///      `t + 87_001` closed. The failing reveals leave the registry byte-identical. `isChallenged` follows the
    ///      same deadline inclusively. Kills: reveal `<` to `<=` at maturity, window `>` to `>=`, both bounds
    ///      shifted by one, `isChallenged` `<=` to `<`, commit deadline off by one.
    function test_reveal_exactSeconds_maturityAndWindowEnd() public {
        uint256 id = createBond(PRINCIPAL);
        uint256 t = block.timestamp;
        bytes32 h = _hashOf(id, hunter, SALT);
        vm.expectEmit(true, true, false, true, address(reg));
        emit IPopperRegistry.ChallengeCommitted(id, hunter, h, uint40(t + WINDOW));
        commit(id, hunter, PROOF, SALT);
        assertEq(reg.getBond(id).challengeDeadline, t + WINDOW);
        assertEq(reg.getCommit(hunter, h).committedAt, t);
        bytes32 before_ = digest(id, address(vault));
        uint256 snap = vm.snapshotState();

        vm.warp(t + 599);
        revealExpectRevert(IPopperRegistry.CommitNotMature.selector, id, hunter, PROOF, SALT);
        assertEq(digest(id, address(vault)), before_, "a refused reveal changes nothing (t + 599)");

        vm.warp(t + 600);
        reveal(id, hunter, PROOF, SALT);
        assertState(id, IPopperRegistry.BondState.FALSIFIED);
        assertEq(reg.getBond(id).closedAt, t + 600);
        vm.revertToState(snap);

        vm.warp(t + WINDOW);
        assertTrue(reg.isChallenged(id), "isChallenged is inclusive at the deadline second");
        reveal(id, hunter, PROOF, SALT);
        assertState(id, IPopperRegistry.BondState.FALSIFIED);
        assertFalse(reg.isChallenged(id), "a terminal bond is never challenged");
        vm.revertToState(snap);

        vm.warp(t + WINDOW + 1);
        assertFalse(reg.isChallenged(id), "the flag flips exactly one second after the deadline");
        revealExpectRevert(IPopperRegistry.RevealWindowClosed.selector, id, hunter, PROOF, SALT);
        assertEq(digest(id, address(vault)), before_, "a refused reveal changes nothing (t + 87_001)");
        assertState(id, IPopperRegistry.BondState.ACTIVE);
    }

    /// @dev The window is per commit: a second commit made later keeps the bond challenged after the first one's
    ///      window is over, and the flag ends exactly one second after the LATEST deadline.
    ///      Kills: `challengeDeadline` not extended, off by one either way, `isChallenged` `<=` to `<`.
    function test_challengeDeadline_followsLatestCommit_flagEndsOneSecondAfterIt() public {
        uint256 id = createBond(PRINCIPAL);
        uint256 t1 = block.timestamp;
        assertFalse(reg.isChallenged(id), "no commit yet");
        commit(id, hunter, PROOF, SALT);
        assertEq(reg.getBond(id).challengeDeadline, t1 + WINDOW);

        uint256 t2 = t1 + 7_200;
        vm.warp(t2);
        commit(id, other, PROOF, SALT);
        assertEq(reg.getBond(id).challengeDeadline, t2 + WINDOW, "the later commit extends the flag");

        vm.warp(t1 + WINDOW + 1); // the first commit's window is over, the second one's is not
        assertTrue(reg.isChallenged(id));
        vm.warp(t2 + WINDOW);
        assertTrue(reg.isChallenged(id), "inclusive at the latest deadline");
        vm.warp(t2 + WINDOW + 1);
        assertFalse(reg.isChallenged(id), "over one second later");
    }

    // ------------------------------------------------------------------ resolveCommit: deadline and closedAt

    /// @dev Open bond: the commit is live through its deadline second `D`, burned from `D + 1` (bond never closed,
    ///      so the `closedAt` branch must not fire). Kills: resolve `>` to `>=`, deadline off by one either way,
    ///      the `closedAt != 0` guard dropped (an open bond would "close inside the window" at second 0).
    function test_resolve_openBond_liveThroughDeadline_burnedFromPlusOne() public {
        uint256 id = createBond(PRINCIPAL);
        uint256 t = block.timestamp;
        bytes32 h = commit(id, hunter, PROOF, SALT);
        uint256 snap = vm.snapshotState();

        vm.warp(t + WINDOW - 1);
        vm.expectRevert(IPopperRegistry.CommitStillLive.selector);
        reg.resolveCommit(id, hunter, h);
        vm.warp(t + WINDOW);
        vm.expectRevert(IPopperRegistry.CommitStillLive.selector);
        reg.resolveCommit(id, hunter, h);

        vm.warp(t + WINDOW + 1);
        vm.expectEmit(true, true, false, true, address(reg));
        emit IPopperRegistry.CommitForfeited(id, hunter, h, uint96(DEP));
        reg.resolveCommit(id, hunter, h);
        assertEq(reg.ethCredits(BURN), DEP);
        assertEq(reg.ethCredits(hunter), 0);
        assertEq(reg.getCommit(hunter, h).committedAt, 0, "the record is deleted");
        vm.revertToState(snap);

        // the same commit, resolved by anyone far later: still burned, exactly once
        vm.warp(t + 30 days);
        reg.resolveCommit(id, hunter, h);
        assertEq(reg.ethCredits(BURN), DEP);
    }

    /// @dev Bond closed by settle: a commit whose deadline is `D` is refunded iff `closedAt <= D`. A commit made at
    ///      `ready` has `D = ready + 87_000`: closing at `D` refunds, closing at `D + 1` burns, closing at
    ///      `ready + 1` (long before) refunds. Kills: `closedAt <= deadline` to `<`, deadline off by one either way,
    ///      refund and burn credited to the wrong account.
    function test_resolve_closedAtDeadlineRefunds_oneSecondLaterBurns() public {
        (uint256 id, uint256 ready) = _unbonding();
        vm.warp(ready);
        bytes32 h = commit(id, hunter, PROOF, SALT); // not held (at ready)
        uint256 deadline = ready + WINDOW;
        uint256 snap = vm.snapshotState();

        _assertAllowed(id, ready + 1);
        reg.resolveCommit(id, hunter, h);
        assertEq(reg.ethCredits(hunter), DEP, "closed long before the deadline: refunded");
        assertEq(reg.ethCredits(BURN), 0);
        vm.revertToState(snap);

        _assertAllowed(id, deadline);
        vm.expectEmit(true, true, false, true, address(reg));
        emit IPopperRegistry.CommitRefunded(id, hunter, h, uint96(DEP));
        reg.resolveCommit(id, hunter, h);
        assertEq(reg.ethCredits(hunter), DEP, "closed AT the deadline second: refunded");
        assertEq(reg.ethCredits(BURN), 0);
        vm.revertToState(snap);

        _assertAllowed(id, deadline + 1);
        vm.expectEmit(true, true, false, true, address(reg));
        emit IPopperRegistry.CommitForfeited(id, hunter, h, uint96(DEP));
        reg.resolveCommit(id, hunter, h);
        assertEq(reg.ethCredits(hunter), 0, "closed one second after the deadline: not refunded");
        assertEq(reg.ethCredits(BURN), DEP, "burned");
    }

    /// @dev A verifier whose code changed makes every commit refundable at any time, even long after its window
    ///      (neither party's fault, D10). Kills: the `verifierBroken` refund branch dropped. Also pins that a NEW
    ///      commit on such a bond is refused (`VerifierCodeChanged`), so no deposit is taken for it.
    function test_resolve_verifierCodeChanged_refundsEvenAfterTheWindow_andBlocksNewCommits() public {
        uint256 id = createBond(PRINCIPAL);
        uint256 t = block.timestamp;
        bytes32 h = commit(id, hunter, PROOF, SALT);
        vm.etch(address(verifier), hex"6001");

        vm.warp(t + WINDOW + 1); // the window is over: with intact code this would be a forfeit
        vm.expectEmit(true, true, false, true, address(reg));
        emit IPopperRegistry.CommitRefunded(id, hunter, h, uint96(DEP));
        reg.resolveCommit(id, hunter, h);
        assertEq(reg.ethCredits(hunter), DEP, "verifier code changed: refunded, not burned");
        assertEq(reg.ethCredits(BURN), 0);

        bytes32 h2 = _hashOf(id, other, SALT); // computed first: an argument call would consume the expectRevert
        vm.expectRevert(IPopperRegistry.VerifierCodeChanged.selector);
        vm.prank(other);
        reg.commitChallenge{value: DEP}(id, h2);
    }
}
