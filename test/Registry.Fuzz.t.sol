// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {IERC4626} from "@openzeppelin/contracts/interfaces/IERC4626.sol";
import {PopperRegistry} from "../src/PopperRegistry.sol";
import {IPopperRegistry} from "../src/interfaces/IPopperRegistry.sol";
import {Base} from "./Base.t.sol";
import {MockVault} from "./mocks/MockVault.sol";

/// @dev Property tests for the accounting math (design sections 7 and 8). Every test drives the real registry against
///      an honest `MockVault` and compares each observable effect with an independent re-statement of the spec
///      formulas (D4, D11, D17, D21, D22), written from the design document and not from the implementation.
///      Sequences are generated from a fuzzed `seed` so one run exercises many interleavings of yield, loss, time,
///      top-up, skim, harvest and withdrawal.
contract RegistryFuzzTest is Base {
    uint256 internal constant YEAR = 365 days;
    uint256 internal constant MAX_AMOUNT = type(uint128).max;
    uint256 internal constant MAX_PRINCIPAL = 1e30;
    uint256 internal constant STEPS = 12;

    MockVault internal v; // vault under test (fresh per test, share-price offset chosen by the fuzzer)
    uint256 internal bid; // bond under test
    bool internal lossHappened; // set once the vault has ever lost value

    /*//////////////////////////////////////////////////////////////
                                 HELPERS
    //////////////////////////////////////////////////////////////*/

    /// @dev Log-uniform value in [1, 10^(maxExp+1)): small, medium and huge magnitudes are all hit.
    function _logUniform(uint256 raw, uint256 maxExp) internal pure returns (uint256) {
        uint256 e = (raw & 0xff) % (maxExp + 1);
        uint256 lo = 10 ** e;
        uint256 hi = lo * 10 - 1;
        return lo + ((raw >> 8) % (hi - lo + 1));
    }

    function _principal(uint256 raw) internal pure returns (uint256) {
        return Math.min(_logUniform(raw, 30), MAX_PRINCIPAL);
    }

    function _newVault(uint256 raw) internal returns (MockVault) {
        return new MockVault(usd, uint8(bound(raw, 0, 6)));
    }

    function _bondOn(MockVault vv, uint256 assets, uint16 tranche) internal returns (bool ok, uint256 id) {
        IPopperRegistry.CreateParams memory p = params(assets);
        p.vault = IERC4626(address(vv));
        p.trancheBps = tranche;
        usd.mint(claimant, assets);
        vm.startPrank(claimant);
        usd.approve(address(reg), assets);
        try reg.createBond(p) returns (uint256 newId) {
            id = newId;
            ok = true;
        } catch {}
        vm.stopPrank();
    }

    function _gap(uint256 r) internal pure returns (uint256) {
        uint256 kind = r % 4;
        r >>= 2;
        if (kind == 0) return 0; // same block
        if (kind == 1) return bound(r, 1, 1 days);
        return bound(r, 0, 2 * YEAR); // 0..2 years
    }

    function _credits(address who) internal view returns (uint256) {
        return reg.shareCredits(address(v), who);
    }

    /// @dev Spec 7 "Skim", restated: y = min(cur - base, base * 10000 * dt / (10000 * YEAR)); feeAssets = y * 10%;
    ///      feeShares = convertToShares(feeAssets); charged iff 0 < feeShares < shares.
    function _modelSkim(IPopperRegistry.Bond memory b, uint256 cur)
        internal
        view
        returns (bool charged, uint256 y, uint256 feeAssets, uint256 feeShares)
    {
        uint256 base = b.baselineAssets;
        if (cur <= base) return (false, 0, 0, 0);
        uint256 dt = Math.min(block.timestamp - b.lastSkimAt, 90 days); // MAX_SKIM_ELAPSED
        uint256 cap = Math.mulDiv(base, 10_000 * dt, 10_000 * YEAR);
        y = Math.min(cur - base, cap);
        feeAssets = Math.mulDiv(y, 1000, 10_000);
        if (feeAssets == 0) return (false, y, 0, 0);
        feeShares = v.convertToShares(feeAssets);
        charged = feeShares != 0 && feeShares < b.shares;
    }

    /*//////////////////////////////////////////////////////////////
                  (a) DEPOSIT / SKIM / HARVEST ACCOUNTING
    //////////////////////////////////////////////////////////////*/

    /// @dev Exact share solvency (no donations are made, so `==`), mark >= principal, and while the vault has never
    ///      lost value the bond's shares always cover `previewWithdraw(principal)`.
    function _checkLedger() internal view {
        IPopperRegistry.Bond memory b = reg.getBond(bid);
        uint256 credits = _credits(claimant) + _credits(sink) + _credits(reg.BURN_ADDRESS())
            + _credits(hunter) + _credits(other);
        assertEq(v.balanceOf(address(reg)), b.shares + credits, "share ledger != registry share balance");
        assertGe(b.baselineAssets, b.principalAssets, "fee mark fell below principal");
        assertLe(b.shares, MAX_AMOUNT, "shares > 2^128-1");
        assertLe(b.principalAssets, MAX_AMOUNT, "principal > 2^128-1");
        assertLe(b.baselineAssets, MAX_AMOUNT, "baseline > 2^128-1");
        if (!lossHappened) {
            assertGe(
                b.shares, v.previewWithdraw(b.principalAssets), "principal reserve broken without any loss"
            );
        }
    }

    function _skimChecked() internal {
        IPopperRegistry.Bond memory b0 = reg.getBond(bid);
        uint256 sink0 = _credits(sink);
        uint256 cur = v.convertToAssets(b0.shares);
        reg.skimYield(bid);
        IPopperRegistry.Bond memory b1 = reg.getBond(bid);
        uint256 fee = _credits(sink) - sink0;

        assertEq(b1.shares, b0.shares - fee, "skim must move exactly the fee shares out of the bond");
        assertEq(b1.principalAssets, b0.principalAssets, "skim touched principal");
        assertGe(b1.baselineAssets, b0.baselineAssets, "skim lowered the mark");

        (bool charged, uint256 y, uint256 feeAssets, uint256 feeShares) = _modelSkim(b0, cur);
        if (!charged) {
            assertEq(fee, 0, "fee charged where the spec charges none");
            assertEq(b1.baselineAssets, b0.baselineAssets);
            assertEq(b1.lastSkimAt, b0.lastSkimAt, "lastSkimAt moved without a fee");
        } else {
            assertEq(fee, feeShares, "fee shares != spec");
            assertEq(b1.baselineAssets, b0.baselineAssets + y - feeAssets, "mark != base + y - fee");
            assertEq(b1.lastSkimAt, block.timestamp, "lastSkimAt not moved on a charge");
            // restated explicit bounds, independent of the model above
            uint256 cap = Math.mulDiv(b0.baselineAssets, block.timestamp - b0.lastSkimAt, YEAR);
            assertLe(
                b1.baselineAssets - b0.baselineAssets, cap, "recognised yield above the 100%/yr rate cap"
            );
            assertLe(v.convertToAssets(fee), (cur - b0.baselineAssets) / 10, "fee above 10% of (cur - base)");
            assertGe(v.convertToAssets(b1.shares), b0.baselineAssets, "fee dug into the high-water mark");
        }

        // a second skim in the same block changes nothing at all
        bytes32 snap = keccak256(abi.encode(reg.getBond(bid), _credits(sink), _credits(claimant)));
        reg.skimYield(bid);
        reg.skimYield(bid);
        assertEq(
            keccak256(abi.encode(reg.getBond(bid), _credits(sink), _credits(claimant))),
            snap,
            "second skim in the same block changed state"
        );
    }

    function _harvestChecked() internal {
        reg.skimYield(bid); // make harvest's internal skim a no-op so `recognised` is exactly baseline - principal
        IPopperRegistry.Bond memory b0 = reg.getBond(bid);
        uint256 claimant0 = _credits(claimant);
        uint256 sink0 = _credits(sink);

        uint256 reserved = v.previewWithdraw(b0.principalAssets);
        uint256 want;
        if (b0.baselineAssets > b0.principalAssets && b0.shares > reserved) {
            want = Math.min(v.convertToShares(b0.baselineAssets - b0.principalAssets), b0.shares - reserved);
        }

        vm.prank(claimant);
        try reg.harvestYield(bid) returns (uint256 h) {
            assertGt(want, 0, "harvest succeeded with nothing harvestable");
            assertEq(h, want, "harvested shares != min(shares(recognised), shares - reserve)");
            IPopperRegistry.Bond memory b1 = reg.getBond(bid);
            assertEq(b1.shares, b0.shares - h);
            assertEq(_credits(claimant), claimant0 + h, "claimant not credited exactly h");
            assertEq(_credits(sink), sink0, "harvest charged a second fee");
            assertEq(b1.principalAssets, b0.principalAssets);
            uint256 hv = v.convertToAssets(h);
            assertLe(hv, b0.baselineAssets - b0.principalAssets, "harvested more than recognised yield");
            assertEq(b1.baselineAssets, hv >= b0.baselineAssets ? 0 : b0.baselineAssets - hv);
            assertGe(b1.baselineAssets, b1.principalAssets, "harvest pushed the mark below principal");
            // regardless of any earlier loss: what is left covers principal at the current price
            assertGe(
                b1.shares, v.previewWithdraw(b1.principalAssets), "harvest left shares < previewWithdraw(P)"
            );
            assertGe(v.convertToAssets(b1.shares), b1.principalAssets, "harvest ate principal");
        } catch (bytes memory err) {
            assertEq(bytes4(err), IPopperRegistry.NothingToHarvest.selector, "unexpected harvest revert");
            assertEq(want, 0, "harvest reverted although yield was harvestable");
        }
    }

    function _topUpChecked(uint256 amount) internal {
        IPopperRegistry.Bond memory b0 = reg.getBond(bid);
        uint256 sink0 = _credits(sink);
        usd.mint(claimant, amount);
        vm.startPrank(claimant);
        usd.approve(address(reg), amount);
        try reg.topUp(bid, amount, 0) returns (uint256 received) {
            vm.stopPrank();
            IPopperRegistry.Bond memory b1 = reg.getBond(bid);
            uint256 fee = _credits(sink) - sink0;
            uint256 booked = v.convertToAssets(received);
            assertEq(b1.shares, b0.shares - fee + received, "top-up share bookkeeping");
            assertEq(
                b1.principalAssets - b0.principalAssets,
                booked,
                "principal not booked at realised value (D22)"
            );
            assertGe(booked + amount / 100 + 1, amount, "deposit worth < assets - 1% - 1");
            // yield recognised during the embedded skim: capped, and the new principal is not charged
            assertGe(b1.baselineAssets, b0.baselineAssets + booked, "top-up lowered the mark");
            uint256 net = (b1.baselineAssets - b0.baselineAssets) - booked;
            uint256 cap = Math.mulDiv(b0.baselineAssets, block.timestamp - b0.lastSkimAt, YEAR);
            assertLe(net, cap, "top-up skim recognised more than the rate cap");
            if (fee == 0) assertEq(net, 0);
        } catch (bytes memory err) {
            vm.stopPrank();
            bytes4 sel = bytes4(err);
            assertTrue(
                sel == IPopperRegistry.SlippageExceeded.selector
                    || sel == IPopperRegistry.DepositLossTooHigh.selector,
                "unexpected top-up revert"
            );
        }
    }

    function _withdrawStep(uint256 r) internal {
        uint256 c = _credits(claimant);
        uint256 amt = r % (c + 1);
        if (amt != 0) {
            vm.prank(claimant);
            reg.withdrawShares(address(v), claimant, amt);
            assertEq(v.balanceOf(claimant), _walletSum + amt, "claimant did not receive shares");
            _walletSum += amt;
        }
        if (_credits(sink) != 0 && (r >> 100) % 2 == 0) reg.sweepFees(address(v));
    }

    uint256 internal _walletSum;

    function _step(uint256 act, uint256 r) internal {
        if (act == 0) {
            skip(_gap(r));
        } else if (act == 1) {
            v.simulateYield(r % (v.totalAssets() * 3 + 1));
        } else if (act == 2) {
            // spike + immediate skim: the rate cap must bind
            v.simulateYield(r % (v.totalAssets() * 8 + 1));
            _skimChecked();
        } else if (act == 3) {
            uint256 loss = r % (v.totalAssets() * 7 / 10 + 1);
            if (loss != 0) lossHappened = true;
            v.simulateLoss(loss);
        } else if (act == 4) {
            _skimChecked();
        } else if (act == 5) {
            _harvestChecked();
        } else if (act == 6) {
            _topUpChecked(Math.min(_logUniform(r, 30), MAX_PRINCIPAL));
        } else {
            _withdrawStep(r);
        }
    }

    /// @dev Random interleavings of yield, loss, time (0..2y), top-up, skim, harvest and withdrawals on vaults with
    ///      share prices from 1 to 1e6 (decimals offset) and, sometimes, a pre-existing depositor and yield.
    function testFuzz_accountingSequence(uint256 principalRaw, uint256 vaultRaw, uint256 seed) public {
        v = _newVault(vaultRaw);
        if ((vaultRaw >> 8) % 3 == 0) {
            uint256 tp = _principal(vaultRaw >> 16);
            usd.mint(other, tp);
            vm.startPrank(other);
            usd.approve(address(v), tp);
            v.deposit(tp, other);
            vm.stopPrank();
            v.simulateYield(tp * ((vaultRaw >> 90) % 6));
        }
        (bool ok, uint256 id) = _bondOn(v, _principal(principalRaw), 0);
        vm.assume(ok);
        bid = id;
        _checkLedger();

        for (uint256 i; i < STEPS; ++i) {
            uint256 r = uint256(keccak256(abi.encode(seed, i)));
            _step(r % 8, r >> 8);
            _checkLedger();
        }
    }

    /// @dev Without any yield injected the fee engine must never fire: a skim can never take principal (G4).
    function testFuzz_noYieldNoFee(uint256 principalRaw, uint256 vaultRaw, uint256 seed) public {
        v = _newVault(vaultRaw);
        (bool ok, uint256 id) = _bondOn(v, _principal(principalRaw), 0);
        vm.assume(ok);
        bid = id;
        for (uint256 i; i < 6; ++i) {
            uint256 r = uint256(keccak256(abi.encode(seed, i)));
            skip(_gap(r));
            if (r % 3 == 0) _topUpChecked(_logUniform(r >> 4, 24));
            reg.skimYield(bid);
            IPopperRegistry.Bond memory b = reg.getBond(bid);
            assertEq(_credits(sink), 0, "fee charged on a vault that never earned");
            assertEq(b.baselineAssets, b.principalAssets, "mark moved without yield");
            assertEq(b.shares, v.balanceOf(address(reg)), "shares left the bond");
        }
    }

    /// @dev Same yield, different skim cadence: the cumulative fee is independent of how often skim is called as long
    ///      as the cap does not bind (each unit of yield is charged exactly once, G4 / D4).
    function testFuzz_skimCadenceDoesNotChangeFee(uint256 principalRaw, uint8 callsRaw) public {
        uint256 principal = bound(principalRaw, 1_000_000, MAX_PRINCIPAL);
        v = _newVault(0);
        (bool ok, uint256 id) = _bondOn(v, principal, 0);
        assertTrue(ok);
        bid = id;
        skip(2 * YEAR); // cap far above any yield below
        v.simulateYield(principal / 5); // +20%
        uint256 calls = bound(callsRaw, 1, 40);
        for (uint256 i; i < calls; ++i) {
            reg.skimYield(bid);
        }
        uint256 feeValue = v.convertToAssets(_credits(sink));
        // 10% of the 20% gain, within rounding
        assertApproxEqAbs(feeValue, principal / 50, principal / 1e12 + 3);
        // and the mark has moved to (principal + 90% of the gain)
        assertApproxEqAbs(
            reg.getBond(bid).baselineAssets, principal + (principal / 5) * 9 / 10, principal / 1e12 + 3
        );
    }

    /// @dev A fee that is non-zero in assets but rounds to zero *shares* (very high share price) must not recognise
    ///      yield for free: the skim changes nothing and the allowance keeps accruing (spec 7, `0 < feeShares`).
    function testFuzz_skim_feeRoundingToZeroSharesChargesNothing(
        uint256 priceRaw,
        uint256 principalRaw,
        uint256 yieldRaw
    ) public {
        v = new MockVault(usd, 0);
        // a third party makes one share worth ~price assets
        uint256 price = bound(priceRaw, 20, 1e9);
        usd.mint(other, 1000);
        vm.startPrank(other);
        usd.approve(address(v), 1000);
        v.deposit(1000, other);
        vm.stopPrank();
        v.simulateYield(1000 * price);
        uint256 realPrice = v.convertToAssets(1);

        (bool ok, uint256 id) = _bondOn(v, bound(principalRaw, 1000 * realPrice, 1e24), 0);
        vm.assume(ok);
        bid = id;
        skip(YEAR);
        // yield between 10 assets (fee >= 1) and 10 * price (fee < one share)
        v.simulateYield(bound(yieldRaw, 10, 9 * realPrice));
        IPopperRegistry.Bond memory b0 = reg.getBond(id);
        assertEq(
            v.convertToShares(Math.mulDiv(v.convertToAssets(b0.shares) - b0.baselineAssets, 1000, 10_000)), 0
        );
        _skimChecked(); // model + "second skim changes nothing"
        IPopperRegistry.Bond memory b1 = reg.getBond(id);
        assertEq(b1.baselineAssets, b0.baselineAssets, "yield recognised without charging a fee");
        assertEq(b1.lastSkimAt, b0.lastSkimAt);
        assertEq(_credits(sink), 0);
    }

    /*//////////////////////////////////////////////////////////////
                         (b) SLASH PAYOUT MATH
    //////////////////////////////////////////////////////////////*/

    function testFuzz_slashPayout_partitionsSharesExactly(
        uint256 principalRaw,
        uint256 vaultRaw,
        uint16 trancheRaw,
        uint256 knob
    ) public {
        v = _newVault(vaultRaw);
        uint16 tranche = uint16(bound(trancheRaw, 0, 1500));
        uint256 principal = _principal(principalRaw);
        (bool ok, uint256 id) = _bondOn(v, principal, tranche);
        vm.assume(ok);
        bid = id;

        skip(_gap(knob));
        v.simulateYield((knob >> 8) % (principal * 2 + 1));
        if ((knob >> 4) & 1 == 1) reg.skimYield(id);
        if ((knob >> 5) & 1 == 1) {
            vm.prank(claimant);
            reg.initiateUnbond(id);
            skip(bound(knob >> 200, 0, 13 days)); // still unbonding: slashable
        }
        _slashAndCheck(id, tranche, bytes32(knob));
    }

    function _slashAndCheck(uint256 id, uint16 tranche, bytes32 salt) internal {
        uint256 s = reg.getBond(id).shares;
        uint256 sink0 = _credits(sink);
        uint256 burn0 = _credits(reg.BURN_ADDRESS());
        uint256 claimant0 = _credits(claimant);
        uint256 fee = s * 300 / 10_000;
        uint256 tr = s * tranche / 10_000;

        uint96 dep = reg.getBond(id).commitDepositWei;
        {
            bytes32 h = reg.commitHashOf(id, hunter, digestOf(PROOF, salt), salt);
            vm.prank(hunter);
            reg.commitChallenge{value: dep}(id, h);
        }
        skip(reg.COMMIT_MATURITY());
        vm.expectEmit(true, true, false, true, address(reg));
        emit IPopperRegistry.BondFalsified(id, hunter, s - fee - tr, fee, tr);
        vm.prank(hunter);
        reg.revealAndFalsify(id, PROOF, salt);

        // partition is exact and follows D11 (no 10% yield fee on a slash)
        uint256 dSink = _credits(sink) - sink0;
        uint256 dBurn = _credits(reg.BURN_ADDRESS()) - burn0;
        uint256 dHunter = _credits(hunter);
        assertEq(dSink, fee, "fee != floor(s*300/1e4)");
        assertEq(dBurn, tr, "tranche != floor(s*bps/1e4)");
        assertEq(dHunter, s - fee - tr, "hunter != remainder");
        assertEq(dSink + dBurn + dHunter, s, "payout does not partition the shares");
        assertGe(dHunter, s - Math.mulDiv(s, 300 + tranche, 10_000), "hunter below 100% - fee - tranche");
        assertEq(_credits(claimant), claimant0, "claimant credited by a slash");
        assertEq(_credits(other), 0);
        assertEq(reg.getBond(id).shares, 0);
        assertEq(reg.ethCredits(hunter), dep, "deposit refund");
        // registry still holds exactly the shares it owes
        assertEq(v.balanceOf(address(reg)), _credits(sink) + dBurn + dHunter + _credits(claimant));
    }

    /*//////////////////////////////////////////////////////////////
                         (c) COMMIT HASH BINDING
    //////////////////////////////////////////////////////////////*/

    function testFuzz_commitHash_bindsEveryField(
        uint256 bondId,
        address who,
        bytes32 proofDigest,
        bytes32 salt,
        uint256 delta,
        uint256 otherChain
    ) public {
        bytes32 hh = reg.commitHashOf(bondId, who, proofDigest, salt);
        assertEq(
            hh,
            keccak256(
                abi.encode(
                    keccak256("POPPER/Commit/v1"), block.chainid, address(reg), bondId, who, proofDigest, salt
                )
            ),
            "hash is not the documented domain-separated commitment"
        );

        uint256 d = bound(delta, 1, type(uint160).max);
        assertTrue(reg.commitHashOf(bondId ^ d, who, proofDigest, salt) != hh, "bondId not bound");
        assertTrue(
            reg.commitHashOf(bondId, address(uint160(who) ^ uint160(d)), proofDigest, salt) != hh,
            "hunter not bound"
        );
        assertTrue(
            reg.commitHashOf(bondId, who, proofDigest ^ bytes32(d), salt) != hh, "proof digest not bound"
        );
        assertTrue(reg.commitHashOf(bondId, who, proofDigest, salt ^ bytes32(d)) != hh, "salt not bound");
        if (proofDigest != salt) {
            assertTrue(reg.commitHashOf(bondId, who, salt, proofDigest) != hh, "digest/salt interchangeable");
        }

        // chain id and deployment address are bound too
        uint256 oc = bound(otherChain, 1, type(uint64).max - 1);
        if (oc != block.chainid) {
            uint256 saved = block.chainid;
            vm.chainId(oc);
            assertTrue(reg.commitHashOf(bondId, who, proofDigest, salt) != hh, "chain id not bound");
            vm.chainId(saved);
        }
        PopperRegistry twin = new PopperRegistry(sink, MIN_DEP, MAX_DEP);
        assertTrue(twin.commitHashOf(bondId, who, proofDigest, salt) != hh, "deployment address not bound");

        // independent of the caller, of time and of unrelated registry activity
        vm.prank(other);
        assertEq(reg.commitHashOf(bondId, who, proofDigest, salt), hh);
        skip(delta % 400 days);
        assertEq(reg.commitHashOf(bondId, who, proofDigest, salt), hh);
    }

    /// @dev Commit hashes of hunter A do not depend on what other hunters commit, and nobody can squat or steal them.
    function testFuzz_commit_otherHuntersCannotSquatOrStealHash(
        bytes32 salt,
        address squatterRaw,
        uint256 extra
    ) public {
        address squatter = address(uint160(bound(uint160(squatterRaw), 1000, type(uint160).max)));
        vm.assume(squatter != hunter && squatter != claimant && squatter != other && squatter != sink);
        vm.assume(squatter != reg.BURN_ADDRESS() && squatter != address(this) && squatter.code.length == 0);
        vm.assume(squatter != address(reg) && squatter != address(vault) && squatter != address(usd));
        vm.deal(squatter, 10 ether);
        uint256 id = createBond(1_000_000 * ONE);
        uint96 dep = reg.getBond(id).commitDepositWei;

        bytes32 hh = reg.commitHashOf(id, hunter, digestOf(PROOF, salt), salt);
        // the squatter commits the hunter's exact hash first, plus unrelated noise
        vm.prank(squatter);
        reg.commitChallenge{value: dep}(id, hh);
        for (uint256 i; i < 3; ++i) {
            vm.prank(squatter);
            reg.commitChallenge{value: dep}(id, keccak256(abi.encode(extra, i)));
        }
        assertEq(
            reg.commitHashOf(id, hunter, digestOf(PROOF, salt), salt),
            hh,
            "hash depends on other hunters' commits"
        );

        // the real hunter is not blocked by the squat
        vm.prank(hunter);
        reg.commitChallenge{value: dep}(id, hh);
        skip(reg.COMMIT_MATURITY());

        // the squatter cannot reveal with the hunter's proof+salt (bound to a different hunter)
        vm.prank(squatter);
        vm.expectRevert(IPopperRegistry.NoSuchCommit.selector);
        reg.revealAndFalsify(id, PROOF, salt);

        vm.prank(hunter);
        reg.revealAndFalsify(id, PROOF, salt);
        assertEq(reg.getBond(id).shares, 0);
        assertGt(reg.shareCredits(address(vault), hunter), 0, "hunter was not paid");
        assertEq(reg.shareCredits(address(vault), squatter), 0, "squatter paid");

        // the squatter's deposit is refunded: the bond closed inside the squatter's window
        reg.resolveCommit(id, squatter, hh);
        assertEq(reg.ethCredits(squatter), dep);
    }

    /// @dev A commit made against bond A cannot be replayed against bond B (hash binds the bond id and the stored
    ///      commit remembers its bond).
    function testFuzz_commit_isBoundToItsBond(bytes32 salt) public {
        uint256 a = createBond(1_000_000 * ONE);
        uint256 b = createBond(2_000_000 * ONE);
        bytes32 hashA = reg.commitHashOf(a, hunter, digestOf(PROOF, salt), salt);
        vm.prank(hunter);
        reg.commitChallenge{value: 0.01 ether}(b, hashA); // commit hash for A filed against B
        skip(reg.COMMIT_MATURITY());
        vm.startPrank(hunter);
        vm.expectRevert(IPopperRegistry.NoSuchCommit.selector);
        reg.revealAndFalsify(a, PROOF, salt); // key exists but was filed for B
        vm.expectRevert(IPopperRegistry.NoSuchCommit.selector);
        reg.revealAndFalsify(b, PROOF, salt); // hash recomputed for B differs
        vm.stopPrank();
        assertEq(uint8(reg.getBond(a).state), uint8(IPopperRegistry.BondState.ACTIVE));
        assertEq(uint8(reg.getBond(b).state), uint8(IPopperRegistry.BondState.ACTIVE));
    }

    /*//////////////////////////////////////////////////////////////
                        (d) SURVIVAL CAPITAL SECONDS
    //////////////////////////////////////////////////////////////*/

    struct Ghost {
        uint256 acc; // integral of principal over ACTIVE time up to `at`
        uint256 principal; // principal in effect since `at`
        uint256 at;
        bool active;
        bool done; // terminal
        uint256 last; // last observed SCD (monotonicity)
    }

    function _ghostNow(Ghost memory g) internal view returns (uint256) {
        return g.active ? g.acc + g.principal * (block.timestamp - g.at) : g.acc;
    }

    function _ghostAccrue(Ghost memory g) internal view {
        if (g.active) {
            g.acc += g.principal * (block.timestamp - g.at);
            g.at = block.timestamp;
        }
    }

    function _checkScd(Ghost memory g) internal view {
        uint256 scd = reg.survivalCapitalSeconds(bid);
        assertEq(scd, _ghostNow(g), "SCD != integral of principal over ACTIVE time");
        assertGe(scd, g.last, "SCD decreased");
        g.last = scd;
        assertEq(uint8(reg.getBond(bid).state) == uint8(IPopperRegistry.BondState.ACTIVE), g.active);
    }

    function testFuzz_scd_isIntegralOfPrincipalOverActiveTime(
        uint256 principalRaw,
        uint256 vaultRaw,
        uint256 seed
    ) public {
        v = _newVault(vaultRaw);
        (bool ok, uint256 id) = _bondOn(v, _principal(principalRaw), 0);
        vm.assume(ok);
        bid = id;
        Ghost memory g;
        g.principal = reg.getBond(id).principalAssets;
        g.at = block.timestamp;
        g.active = true;
        _checkScd(g);

        for (uint256 i; i < 14; ++i) {
            uint256 r = uint256(keccak256(abi.encode(seed, i)));
            uint256 x = r >> 8;
            // once terminal only time passes (the SCD must stay frozen)
            _scdAction(g, g.done ? 0 : r % 10, x);
            _checkScd(g);
        }
    }

    function _scdAction(Ghost memory g, uint256 act, uint256 x) internal {
        uint256 id = bid;
        if (act <= 1) {
            skip(_gap(x));
        } else if (act == 2) {
            _scdTopUp(g, x);
        } else if (act == 3) {
            if (!g.done) reg.skimYield(id);
        } else if (act == 4) {
            v.simulateYield(x % (v.totalAssets() * 2 + 1));
        } else if (act == 5) {
            v.simulateLoss(x % (v.totalAssets() / 2 + 1));
        } else if (act == 6) {
            if (g.active) {
                uint256 p0 = reg.getBond(id).principalAssets;
                vm.prank(claimant);
                try reg.harvestYield(id) {} catch {}
                assertEq(reg.getBond(id).principalAssets, p0, "harvest changed principal");
            }
        } else if (act == 7) {
            if (g.active) {
                _ghostAccrue(g); // unbonding freezes the integral at this instant
                vm.prank(claimant);
                reg.initiateUnbond(id);
                g.active = false;
                assertEq(reg.getBond(id).unbondReadyAt, block.timestamp + 14 days);
            }
        } else if (act == 8) {
            if (!g.done && x % 3 == 0) {
                falsify(id, hunter, PROOF, bytes32(x)); // commit, 10 min maturity, reveal
                _ghostAccrue(g); // an ACTIVE bond accrued up to the reveal instant; no-op if UNBONDING
                g.active = false;
                g.done = true;
                assertEq(uint8(reg.getBond(id).state), uint8(IPopperRegistry.BondState.FALSIFIED));
            }
        } else if (!g.done && !g.active) {
            // settle once unbonding is over (no commits were made while UNBONDING, so holdUntil == 0)
            uint256 ready = reg.getBond(id).unbondReadyAt;
            if (block.timestamp <= ready) vm.warp(ready + 1);
            reg.settle(id);
            g.done = true;
        }
    }

    function _scdTopUp(Ghost memory g, uint256 x) internal {
        uint256 amt = _logUniform(x, 24);
        address payer = (x >> 60) % 2 == 0 ? claimant : other;
        usd.mint(payer, amt);
        uint256 p0 = reg.getBond(bid).principalAssets;
        _ghostAccrue(g); // linear in time, so accruing on a failed top-up is harmless
        vm.startPrank(payer);
        usd.approve(address(reg), amt);
        try reg.topUp(bid, amt, 0) {
            assertTrue(g.active, "top-up accepted on a non-ACTIVE bond");
            uint256 p1 = reg.getBond(bid).principalAssets;
            assertGe(p1, p0, "top-up lowered principal"); // dust deposits can book 0 (value rounds to 0)
            g.principal = p1; // new principal counts from this instant only
        } catch (bytes memory err) {
            bytes4 sel = bytes4(err);
            if (g.active) {
                assertTrue(
                    sel == IPopperRegistry.SlippageExceeded.selector
                        || sel == IPopperRegistry.DepositLossTooHigh.selector,
                    "unexpected top-up revert"
                );
            } else {
                assertEq(sel, IPopperRegistry.WrongState.selector);
            }
        }
        vm.stopPrank();
    }

    function testFuzz_scd_freezesAtFalsification(
        uint256 principalRaw,
        uint256 vaultRaw,
        uint256 gap,
        bool unbond
    ) public {
        v = _newVault(vaultRaw);
        uint256 principal = _principal(principalRaw);
        (bool ok, uint256 id) = _bondOn(v, principal, 0);
        vm.assume(ok);
        bid = id;
        uint256 p = reg.getBond(id).principalAssets;
        uint256 t0 = block.timestamp;
        skip(bound(gap, 0, 2 * YEAR));
        uint256 expected = p * (block.timestamp - t0);
        if (unbond) {
            vm.prank(claimant);
            reg.initiateUnbond(id);
        }
        // falsify: commit, wait for maturity, reveal. ACTIVE bonds keep accruing during the maturity wait.
        bytes32 salt = bytes32(gap);
        bytes32 hh = reg.commitHashOf(id, hunter, digestOf(PROOF, salt), salt);
        vm.prank(hunter);
        reg.commitChallenge{value: 0.01 ether}(id, hh);
        skip(reg.COMMIT_MATURITY());
        if (!unbond) expected = p * (block.timestamp - t0);
        vm.prank(hunter);
        reg.revealAndFalsify(id, PROOF, salt);

        assertEq(
            reg.survivalCapitalSeconds(id), expected, "SCD at falsification != integral up to the reveal"
        );
        uint256 frozen = reg.survivalCapitalSeconds(id);
        skip(400 days);
        assertEq(reg.survivalCapitalSeconds(id), frozen, "SCD moved after falsification");
        assertEq(reg.getBond(id).scdAccum, frozen);
    }

    /*//////////////////////////////////////////////////////////////
                      (e) AMOUNTS AROUND 2^128 NEVER WRAP
    //////////////////////////////////////////////////////////////*/

    function testFuzz_createBond_amountsAbove2p128Revert(uint256 hi, uint256 lo, uint8 shape) public {
        uint256 assets;
        if (shape % 3 == 0) {
            assets = MAX_AMOUNT + 1 + (lo % 1_000_000); // just above the ceiling
        } else if (shape % 3 == 1) {
            // low 128 bits look harmless: a truncating implementation would accept these
            assets = (bound(hi, 1, type(uint128).max) << 128) | (lo & type(uint128).max);
        } else {
            assets = type(uint256).max - (lo % 1_000_000); // top of the range
        }
        assertGt(assets, MAX_AMOUNT);
        IPopperRegistry.CreateParams memory p = params(assets);
        vm.prank(claimant);
        vm.expectRevert(IPopperRegistry.AmountTooLarge.selector);
        reg.createBond(p);

        // same for a top-up of an existing bond
        uint256 id = createBond(1_000_000 * ONE);
        vm.prank(claimant);
        vm.expectRevert(IPopperRegistry.AmountTooLarge.selector);
        reg.topUp(id, assets, 0);
    }

    function testFuzz_createBond_boundaryIsExactly2p128minus1(uint256 off) public {
        MockVault one = new MockVault(usd, 0); // 1:1 shares, so only the assets ceiling is in play
        uint256 assets = MAX_AMOUNT - 1_000_000 + bound(off, 0, 2_000_000);
        v = one;
        (bool ok, uint256 id) = _bondOn(one, assets, 0);
        if (assets > MAX_AMOUNT) {
            assertFalse(ok, "accepted > 2^128-1");
        } else {
            assertTrue(ok, "rejected an amount <= 2^128-1");
            IPopperRegistry.Bond memory b = reg.getBond(id);
            assertEq(b.principalAssets, assets, "principal wrapped or rounded");
            assertEq(b.baselineAssets, assets);
            assertEq(b.shares, assets);
            assertEq(one.balanceOf(address(reg)), assets);
        }
    }

    function testFuzz_topUp_sumNeverWraps(uint256 firstRaw, uint256 secondRaw) public {
        MockVault one = new MockVault(usd, 0);
        v = one;
        uint256 first = bound(firstRaw, MAX_AMOUNT / 2 - 5, MAX_AMOUNT - 5);
        (bool ok, uint256 id) = _bondOn(one, first, 0);
        assertTrue(ok);
        bid = id;
        uint256 room = MAX_AMOUNT - first;
        uint256 second = bound(secondRaw, room > 3 ? room - 3 : 1, room + 3);

        usd.mint(claimant, second);
        vm.startPrank(claimant);
        usd.approve(address(reg), second);
        if (second > room) {
            vm.expectRevert(IPopperRegistry.AmountTooLarge.selector);
            reg.topUp(id, second, 0);
        } else {
            reg.topUp(id, second, 0);
            IPopperRegistry.Bond memory b = reg.getBond(id);
            assertEq(b.principalAssets, first + second, "principal sum wrapped");
            assertEq(b.shares, first + second);
            assertLe(b.principalAssets, MAX_AMOUNT);
        }
        vm.stopPrank();
    }

    /// @dev A bond already at the ceiling cannot be pushed over it by yield: the skim refuses (reverts) rather than
    ///      wrapping or truncating the mark, and the claimant can still unbond and settle.
    function testFuzz_nearCeiling_yieldNeverWrapsAndSettleStillWorks(uint256 yieldRaw) public {
        MockVault one = new MockVault(usd, 0);
        v = one;
        (bool ok, uint256 id) = _bondOn(one, MAX_AMOUNT - 7, 0);
        assertTrue(ok);
        bid = id;
        skip(2 * YEAR);
        one.simulateYield(bound(yieldRaw, 10, MAX_AMOUNT));
        IPopperRegistry.Bond memory b0 = reg.getBond(id);

        try reg.skimYield(id) {
            IPopperRegistry.Bond memory b1 = reg.getBond(id);
            assertLe(b1.baselineAssets, MAX_AMOUNT, "baseline above ceiling");
            assertGe(b1.baselineAssets, b0.baselineAssets, "baseline wrapped down");
            assertLe(b1.shares, b0.shares);
        } catch (bytes memory err) {
            assertEq(bytes4(err), IPopperRegistry.VaultCallFailed.selector);
            assertEq(
                keccak256(abi.encode(reg.getBond(id))), keccak256(abi.encode(b0)), "failed skim changed state"
            );
        }
        vm.prank(claimant);
        reg.initiateUnbond(id);
        skip(14 days + 1);
        reg.settle(id); // never blocked by the ceiling
        assertEq(uint8(reg.getBond(id).state), uint8(IPopperRegistry.BondState.WITHDRAWN));
        assertEq(reg.shareCredits(address(one), claimant) + reg.shareCredits(address(one), sink), b0.shares);
    }

    /// @dev On a 1000x-offset vault shares are 1000 x assets, so the *share* ceiling binds first: the deposit is
    ///      rejected exactly when `assets * 1000 > 2^128-1`.
    function testFuzz_createBond_shareCeilingBindsBeforeAssetCeiling(uint256 off) public {
        uint256 edge = MAX_AMOUNT / 1000;
        uint256 assets = edge - 1000 + bound(off, 0, 2000);
        v = new MockVault(usd, 3);
        (bool ok,) = _bondOn(v, assets, 0);
        assertEq(ok, assets * 1000 <= MAX_AMOUNT, "share ceiling mis-enforced");
    }

    /// @dev Top-ups obey the same ceiling on the running *share* total: two deposits that are each below 2^128 shares
    ///      (and whose asset sum is far below 2^128) must still be refused once their share sum would pass it.
    function testFuzz_topUp_shareSumCeilingBindsBeforeAssetCeiling(uint256 firstRaw, uint256 secondRaw)
        public
    {
        uint256 unit = MAX_AMOUNT / 1000; // 1000 shares per asset unit with offset 3
        v = new MockVault(usd, 3);
        uint256 first = bound(firstRaw, unit / 2, unit - 10);
        (bool ok, uint256 id) = _bondOn(v, first, 0);
        assertTrue(ok);
        bid = id;
        uint256 sharesBefore = reg.getBond(id).shares;
        assertLe(sharesBefore, MAX_AMOUNT);

        // the second deposit straddles the exact point where the share total reaches 2^128 - 1
        uint256 roomAssets = (MAX_AMOUNT - sharesBefore) / 1000;
        uint256 second = bound(secondRaw, roomAssets > 40 ? roomAssets - 40 : 1, roomAssets + 40);
        usd.mint(claimant, second);
        vm.startPrank(claimant);
        usd.approve(address(reg), second);
        uint256 balBefore = v.balanceOf(address(reg));
        try reg.topUp(id, second, 0) {
            vm.stopPrank();
            IPopperRegistry.Bond memory b = reg.getBond(id);
            assertLe(b.shares, MAX_AMOUNT, "share total above 2^128-1 accepted");
            assertEq(b.shares, v.balanceOf(address(reg)), "bond shares != vault balance");
            assertEq(v.balanceOf(address(reg)) - balBefore, b.shares - sharesBefore);
        } catch (bytes memory err) {
            vm.stopPrank();
            assertEq(bytes4(err), IPopperRegistry.AmountTooLarge.selector, "unexpected revert");
            // the refusal must be justified: the share total really would have passed the ceiling
            assertGt(sharesBefore + second * 1000, MAX_AMOUNT, "refused below the ceiling");
        }
    }
}
