// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {AdvBase} from "./mocks/adv/AdvHelpers.sol";
import {CapBurnVerifier} from "./mocks/adv/CapBurnVerifier.sol";
import {PopperRegistry} from "../src/PopperRegistry.sol";
import {IPopperRegistry} from "../src/interfaces/IPopperRegistry.sol";
import {SafeCalls} from "../src/libraries/SafeCalls.sol";

/// @dev C2 gas-floor pin. `SafeCalls` only guarantees that a verifier RECEIVES its 300_000 gas cap
///      (`gasleft() >= 300_000 * 64 / 63 + 10_000 = 314_761` at the call). It does not reserve gas for what the
///      registry does AFTER the verifier returns (`_slash`: fresh credit slots, state writes, an event). A verifier
///      that spends its whole cap therefore makes a reveal with a limit between "passes the floor" and "enough for
///      the ledger writes" die out of gas with EMPTY revert data. That is fail-closed (no state change, no false
///      negative, deposit untouched, retry inside the 24 h window) but it is a different error from the
///      `InsufficientGas` the floor reports, and the number a hunter needs is well above the "about 400k" figure of
///      earlier docs (design D13/T9, client text). This suite pins the real numbers so the documented minimum
///      (a 500_000 gas limit) cannot silently drift.
///
///      Measured on this commit with `vm.cool(registry)` + `vm.cool(verifier)` before every attempt (cold account and
///      cold storage, as in a real transaction), `CapBurnVerifier` (burns down to 12_000 gas left), `call{gas: g}`
///      where `g` is the gas the registry itself receives:
///
///                                       trancheBps 0         trancheBps 1500 (one more credit slot: burn address)
///        InsufficientGas for g <=        335_322              335_322
///        empty-data OOG window           335_323 .. 413_905   335_323 .. 436_254   (78_583 / 100_932 limits)
///        minimum successful g            413_906              436_255              (+22_349: a cold 0 -> nonzero SSTORE)
///        intrinsic gas of the reveal tx  21_932 (21_000 + 164 bytes of calldata, proof of 14 bytes)
///        minimum tx gas limit            435_838              458_187              (so a 500_000 limit has ~42k to spare)
///        same, WARM state (no cool)      383_906              not measured         (a warm test under-reports by 30_000)
///        warm: InsufficientGas for g <=  321_322              (the floor itself is 314_761; the rest is pre-check reads)
///
///      The minimum is deterministic for a given source; the assertions below use windows a few thousand gas wide so a
///      harmless codegen change does not trip them, while a real change of the reveal path (or of the floor) does.
///      NOTE: in Foundry the cold/warm marks survive `vm.revertToState`, so a warm measurement is only valid before
///      anything in the same test was cooled; the warm test below measures first for that reason.
contract RegistryGasFloorTest is AdvBase {
    uint256 internal constant MAT = 10 minutes;
    /// @dev SafeCalls floor for VERIFIER_GAS = 300_000: 300_000 * 64 / 63 + GAS_MARGIN (10_000).
    uint256 internal constant FLOOR = 314_761;
    /// @dev The figure earlier docs gave a hunter ("supply >= 400k gas"); too low for a verifier that uses its cap.
    uint256 internal constant DOCUMENTED_OLD = 400_000;
    /// @dev What the docs and the client command now say.
    uint256 internal constant DOCUMENTED = 500_000;

    CapBurnVerifier internal capBurn;

    // ------------------------------------------------------------------ fixture
    function _bond(uint16 tranche, bool verdict) internal returns (uint256 id, bytes32 h) {
        capBurn = new CapBurnVerifier(verdict);
        IPopperRegistry.CreateParams memory p = paramsFor(address(vault), address(capBurn), PRINCIPAL);
        p.trancheBps = tranche;
        id = createFor(address(usd), p);
        h = commit(id, hunter, PROOF, SALT);
        skip(MAT);
    }

    /// @dev Everything a failed reveal must leave alone: the bond, every credit, the registry's ETH, the commit.
    function _fingerprint(uint256 id, bytes32 h) internal view returns (bytes32) {
        return keccak256(abi.encode(digest(id, address(vault)), reg.getCommit(hunter, h)));
    }

    struct Attempt {
        bool ok;
        bytes ret;
        bool unchanged; // registry state identical after the call as before it
    }

    /// @dev One reveal with exactly `g` gas forwarded to the registry, on a snapshot that is rolled back afterwards.
    ///      `cold` empties the access set of the registry (account + every storage slot) and of the verifier right
    ///      before the call, which is what the first touch of each of them costs in a real transaction.
    function _try(uint256 id, bytes32 h, uint256 g, bool cold) internal returns (Attempt memory a) {
        uint256 snap = vm.snapshotState();
        bytes32 before = _fingerprint(id, h);
        if (cold) {
            vm.cool(address(reg));
            vm.cool(address(capBurn));
        }
        vm.prank(hunter);
        (a.ok, a.ret) = address(reg).call{gas: g}(abi.encodeCall(reg.revealAndFalsify, (id, PROOF, SALT)));
        a.unchanged = _fingerprint(id, h) == before;
        vm.revertToState(snap);
    }

    function _isInsufficientGas(Attempt memory a) internal pure returns (bool) {
        return !a.ok && a.ret.length == 4 && bytes4(a.ret) == SafeCalls.InsufficientGas.selector;
    }

    /// @dev Smallest `g` in (lo, hi] with success; `lo` must fail and `hi` must succeed.
    function _minSuccess(uint256 id, bytes32 h, bool cold, uint256 lo, uint256 hi)
        internal
        returns (uint256)
    {
        assertFalse(_try(id, h, lo, cold).ok, "bisect: lo must fail");
        assertTrue(_try(id, h, hi, cold).ok, "bisect: hi must succeed");
        while (hi - lo > 1) {
            uint256 mid = (lo + hi) / 2;
            if (_try(id, h, mid, cold).ok) hi = mid;
            else lo = mid;
        }
        return hi;
    }

    /// @dev Smallest `g` in (lo, hi] that is NOT rejected by the floor; `lo` must be rejected, `hi` must not be.
    function _floorEdge(uint256 id, bytes32 h, bool cold, uint256 lo, uint256 hi) internal returns (uint256) {
        assertTrue(_isInsufficientGas(_try(id, h, lo, cold)), "bisect: lo is below the floor");
        assertFalse(_isInsufficientGas(_try(id, h, hi, cold)), "bisect: hi is past the floor");
        while (hi - lo > 1) {
            uint256 mid = (lo + hi) / 2;
            if (_isInsufficientGas(_try(id, h, mid, cold))) lo = mid;
            else hi = mid;
        }
        return hi;
    }

    /// @dev Intrinsic gas of a transaction carrying `data` to an existing account (no access list, Shanghai).
    function _intrinsic(bytes memory data) internal pure returns (uint256 gas) {
        gas = 21_000;
        for (uint256 i; i < data.length; ++i) {
            gas += data[i] == 0 ? 4 : 16;
        }
    }

    function _revealCalldata(uint256 id) internal pure returns (bytes memory) {
        return abi.encodeCall(PopperRegistry.revealAndFalsify, (id, PROOF, SALT));
    }

    // ================================================================== the documented limit works

    function _assertDocumentedLimitReveals(uint16 tranche) internal {
        (uint256 id,) = _bond(tranche, true);
        // as a plain call limit ...
        uint256 snap = vm.snapshotState();
        vm.cool(address(reg));
        vm.cool(address(capBurn));
        vm.prank(hunter);
        (bool ok, bytes memory ret) =
            address(reg).call{gas: DOCUMENTED}(abi.encodeCall(reg.revealAndFalsify, (id, PROOF, SALT)));
        assertTrue(ok, "a 500_000 call limit reveals against a cap-burning verifier (cold state)");
        assertEq(ret.length, 0);
        assertState(id, IPopperRegistry.BondState.FALSIFIED);
        uint256 hunterShares = reg.shareCredits(address(vault), hunter);
        assertGt(hunterShares, 0, "hunter credited");
        vm.revertToState(snap);

        // ... and as a TRANSACTION gas limit of 500_000 (intrinsic cost comes off the top)
        uint256 g = DOCUMENTED - _intrinsic(_revealCalldata(id));
        vm.cool(address(reg));
        vm.cool(address(capBurn));
        vm.prank(hunter);
        (ok,) = address(reg).call{gas: g}(_revealCalldata(id));
        assertTrue(ok, "a 500_000 TRANSACTION gas limit reveals too");
        assertState(id, IPopperRegistry.BondState.FALSIFIED);
        assertEq(reg.shareCredits(address(vault), hunter), hunterShares, "same payout both ways");
    }

    function test_floor_capBurningVerifier_revealSucceedsAt500k_trancheZero() public {
        _assertDocumentedLimitReveals(0);
    }

    function test_floor_capBurningVerifier_revealSucceedsAt500k_trancheMax() public {
        _assertDocumentedLimitReveals(1500);
    }

    /// @dev The old "about 400k" is NOT enough for a verifier that uses its cap: a reveal at exactly 400_000 dies
    ///      out of gas with empty data, with or without a burn tranche. Fail-closed: nothing changes.
    function test_floor_oldDocumentedFigure400k_isNotEnough_emptyRevert_stateUnchanged() public {
        uint16[2] memory tranches = [uint16(0), 1500];
        for (uint256 i; i < tranches.length; ++i) {
            uint256 snap = vm.snapshotState();
            (uint256 id, bytes32 h) = _bond(tranches[i], true);
            Attempt memory a = _try(id, h, DOCUMENTED_OLD, true);
            assertFalse(a.ok, "400_000 is not enough");
            assertEq(a.ret.length, 0, "bare out-of-gas revert: no InsufficientGas, no custom error");
            assertTrue(a.unchanged, "no state change");
            // and, being fail-closed, the very same commit still reveals with a sufficient limit
            assertTrue(_try(id, h, DOCUMENTED, true).ok);
            assertEq(reg.getCommit(hunter, h).deposit, 0.01 ether, "deposit untouched");
            vm.revertToState(snap);
        }
    }

    // ================================================================== measured minimum and the empty-data window

    /// @dev Bisects the minimum successful call gas and the floor edge for one tranche, then checks every sampled
    ///      limit in between: all fail with EMPTY data and leave the registry untouched.
    function _measure(uint16 tranche, bool cold)
        internal
        returns (uint256 floorEdge, uint256 minSuccess, uint256 sampled)
    {
        (uint256 id, bytes32 h) = _bond(tranche, true);
        minSuccess = _minSuccess(id, h, cold, 340_000, 600_000);
        floorEdge = _floorEdge(id, h, cold, 300_000, minSuccess);

        // below the floor edge: InsufficientGas, selector-exact, nothing changes
        uint256[4] memory low = [floorEdge - 1, floorEdge - 500, FLOOR, 300_000];
        for (uint256 i; i < low.length; ++i) {
            Attempt memory a = _try(id, h, low[i], cold);
            assertTrue(_isInsufficientGas(a), "below the floor edge: InsufficientGas");
            assertTrue(a.unchanged);
        }
        // the empty-data OOG window: [floorEdge, minSuccess)
        for (uint256 g = floorEdge; g < minSuccess; g += 3_000) {
            Attempt memory a = _try(id, h, g, cold);
            assertFalse(a.ok);
            assertEq(a.ret.length, 0, "inside the window the revert carries NO data (out of gas)");
            assertTrue(a.unchanged, "failed attempt changed state");
            ++sampled;
        }
        Attempt memory last = _try(id, h, minSuccess - 1, cold);
        assertFalse(last.ok);
        assertEq(last.ret.length, 0);
        assertTrue(last.unchanged);
        Attempt memory first = _try(id, h, minSuccess, cold);
        assertTrue(first.ok, "minSuccess is a real minimum");
        assertFalse(first.unchanged, "the successful attempt does change state");
    }

    function test_floor_capBurning_measuredMinimumAndEmptyDataWindow_trancheZero() public {
        (uint256 edge, uint256 minOk, uint256 sampled) = _measure(0, true);
        // floor edge 335_323: the library floor (314_761) plus ~20.5k of cold reads before the check is reached
        assertGt(edge, FLOOR);
        assertGt(edge, 330_000);
        assertLt(edge, 340_000);
        // measured 413_906 on this commit (floor edge 335_323)
        assertGt(minOk, DOCUMENTED_OLD, "more than the old documented figure");
        assertGt(minOk, 405_000);
        assertLt(minOk, 425_000);
        assertLt(
            minOk + _intrinsic(_revealCalldata(1)),
            DOCUMENTED - 40_000,
            "tx limit < 460k: 500k leaves headroom"
        );
        // the window is wide (about 78k of gas limits), not a corner case
        assertGt(minOk - edge, 60_000);
        assertGt(sampled, 20);
    }

    function test_floor_capBurning_measuredMinimumAndEmptyDataWindow_trancheMax() public {
        (uint256 edge, uint256 minOk, uint256 sampled) = _measure(1500, true);
        assertGt(edge, 330_000);
        assertLt(edge, 340_000);
        // measured 436_255 on this commit: the burn-tranche credit is one more cold zero->nonzero SSTORE (22_349)
        assertGt(minOk, 428_000);
        assertLt(minOk, 448_000);
        assertLt(
            minOk + _intrinsic(_revealCalldata(1)),
            DOCUMENTED - 30_000,
            "tx limit < 470k: 500k leaves headroom"
        );
        assertGt(minOk - edge, 85_000);
        assertGt(sampled, 28);
    }

    function test_floor_burnTrancheCostsOneMoreColdSstore() public {
        (, uint256 plain,) = _measure(0, true);
        (, uint256 tranche,) = _measure(1500, true);
        assertGt(tranche, plain);
        assertGt(tranche - plain, 20_000, "one cold zero->nonzero SSTORE is 22_100");
        assertLt(tranche - plain, 25_000);
    }

    /// @dev A test that does not cool the registry under-reports the needed limit by 30_000 (warm SLOADs and a warm
    ///      verifier address), which is why the pin above is measured cold. The warm number MUST be measured first:
    ///      cool marks leak across snapshot reverts.
    function test_floor_warmMeasurementUnderReports_coldIsTheRealBar() public {
        (uint256 warmEdge, uint256 warm,) = _measure(0, false); // measured 383_906, floor edge 321_323
        (uint256 coldEdge, uint256 cold,) = _measure(0, true); // measured 413_906, floor edge 335_323
        assertGt(cold, warm);
        assertGt(cold - warm, 25_000, "cold access costs ~30k more over the whole reveal");
        assertLt(cold - warm, 35_000);
        assertGt(warm, 375_000);
        assertLt(warm, 392_000);
        assertGt(coldEdge, warmEdge);
        assertGt(warmEdge, FLOOR);
    }

    // ================================================================== control: a "false" verdict

    /// @dev Same cap-burning verifier answering `false`: with ample gas the reveal reverts NotFalsified (selector
    ///      exact), the commit and deposit survive, and nothing else changes; starved limits behave as above.
    function test_floor_capBurningFalseVerdict_notFalsified_commitSurvives() public {
        (uint256 id, bytes32 h) = _bond(0, false);
        Attempt memory a = _try(id, h, DOCUMENTED, true);
        assertFalse(a.ok);
        assertEq(
            bytes4(a.ret),
            IPopperRegistry.NotFalsified.selector,
            "the verifier's `false` is honoured, not starved"
        );
        assertTrue(a.unchanged);
        assertEq(reg.getCommit(hunter, h).deposit, 0.01 ether);
        // a limit that is below the floor is still InsufficientGas, never NotFalsified (no starvation false negative)
        a = _try(id, h, 330_000, true);
        assertTrue(_isInsufficientGas(a));
        assertTrue(a.unchanged);
        assertState(id, IPopperRegistry.BondState.ACTIVE);
    }
}
