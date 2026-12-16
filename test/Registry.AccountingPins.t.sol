// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {AdvBase} from "./mocks/adv/AdvHelpers.sol";
import {AdvVault} from "./mocks/adv/AdvVault.sol";
import {IPopperRegistry} from "../src/interfaces/IPopperRegistry.sol";

/// @dev Accounting pins: numbers that the docs quote (threat model T7 / T8, design D21 / D22 and section 7) and that
///      a refactor could silently change. Each section states the formula it pins.
///
///      (a) ACC-1  Spike harvest. After >= 90 days idle one transient price spike just above the rate cap lets the
///          claimant's `harvestYield` pull ~17.8% of the REAL collateral out of the bond (22.2% of the mark at the
///          spiked price), the sink gets a ~1.98% fee, the bond keeps ~80.2% while `principalAssets` stays nominal.
///          The "about 2.5% of the mark per call" that earlier docs quoted is only the fee leg. Formula, with
///          `cap = base * MAX_YIELD_BPS_PER_YEAR * min(idle, MAX_SKIM_ELAPSED) / (BPS * YEAR)` and a spike to
///          `base + 1.001 * cap`: claimant leg = 0.9 * cap / (base + 1.001 * cap) of the shares, sink leg =
///          0.1 * cap / (base + 1.001 * cap), both priced at the real (post-spike) price.
///      (b) ACC-2  The 90-day clamp forgoes fee on ordinary yield: the forgone threshold is "yield accrued in one gap
///          exceeds 24.66% of the mark", not "100% per year".
///      (c) ACC-3  D22 boundary: a deposit may lose `floor(assets / 100) + 1` wei and no more; the vault is approved
///          exactly `assets` (design section 7), so an over-pulling vault cannot reach registry dust.
///
///      Mutants these tests kill (checked on a scratch copy of src/PopperRegistry.sol, nothing committed): M01 drop
///      `+ 1` in the loss check; loss divisor `/ 100` -> `/ 99` or `/ 101`; loss limit `+ 1` -> `+ 2`; N37
///      `forceApprove(vault, assets + 1)`; remove the `MAX_SKIM_ELAPSED` clamp in `_skim`; MAX_SKIM_ELAPSED 7 days;
///      MAX_YIELD_BPS_PER_YEAR 5_000; YIELD_FEE_BPS 1_100.
contract RegistryAccountingPinsTest is AdvBase {
    uint256 internal constant YEAR = 365 days;

    // ================================================================== (a) ACC-1 spike harvest

    struct Spike {
        uint256 harvestedShares;
        uint256 claimantValue; // claimant's harvest credit, valued at the REAL (post-spike) price
        uint256 sinkValue; // FEE_SINK's fee credit, valued at the real price
        uint256 leftValue; // value of the shares still inside the bond, real price
    }

    /// @dev cap the registry computes for a bond with baseline `base` that was idle for `idle` seconds.
    function _cap(uint256 base, uint256 idle) internal view returns (uint256) {
        uint256 dt = idle > reg.MAX_SKIM_ELAPSED() ? reg.MAX_SKIM_ELAPSED() : idle;
        return Math.mulDiv(base, uint256(reg.MAX_YIELD_BPS_PER_YEAR()) * dt, 10_000 * YEAR);
    }

    /// @dev Transient spike of `donate` asset units, claimant harvests, spike reverts. Then values every leg at the
    ///      real price: this is what the collateral is actually worth afterwards.
    function _spikeHarvest(uint256 id, uint256 donate) internal returns (Spike memory s) {
        vault.simulateYield(donate);
        vm.prank(claimant);
        s.harvestedShares = reg.harvestYield(id);
        vault.simulateLoss(donate);
        s.claimantValue = vault.convertToAssets(reg.shareCredits(address(vault), claimant));
        s.sinkValue = vault.convertToAssets(reg.shareCredits(address(vault), sink));
        s.leftValue = vault.convertToAssets(reg.getBond(id).shares);
    }

    /// @dev What the formula says for a bond with baseline `base`, idle `idle`, spiked to `base + spike`.
    function _expected(uint256 base, uint256 idle, uint256 spike)
        internal
        view
        returns (uint256 claimantLeg, uint256 sinkLeg, uint256 left)
    {
        uint256 cap = _cap(base, idle);
        uint256 fee = Math.mulDiv(cap, reg.YIELD_FEE_BPS(), 10_000);
        uint256 den = base + spike;
        claimantLeg = Math.mulDiv(cap - fee, base, den);
        sinkLeg = Math.mulDiv(fee, base, den);
        left = base - Math.mulDiv(cap, base, den);
    }

    function _pinConstants() internal view {
        assertEq(reg.MAX_SKIM_ELAPSED(), 90 days, "pin: the rate-cap clock clamp");
        assertEq(reg.MAX_YIELD_BPS_PER_YEAR(), 10_000, "pin: yield rate cap (100% per year)");
        assertEq(reg.YIELD_FEE_BPS(), 1000, "pin: 10% yield fee");
    }

    /// @dev ACC-1 headline. P = 1e12, idle 90 days, spike to base + 1.001 * cap (cap = 246_575_342_465 = 24.66%).
    ///      Observed on the reviewed commit: claimant credit 177_986_771_847 (17.80% of P), sink fee 19_776_307_982
    ///      (1.98%), bond left 802_236_920_170 (80.22%), principalAssets still 1e12.
    function test_acc1_harvestAfterQuiet90d_spike_claimantTakes17p8pct_sink1p98pct_bondKeeps80p2pct() public {
        _pinConstants();
        uint256 id = createBond(PRINCIPAL);
        skip(90 days);
        uint256 cap = _cap(PRINCIPAL, 90 days);
        assertEq(cap, 246_575_342_465, "cap = 1e12 * 90/365");
        uint256 donate = cap * 1001 / 1000; // just above the cap so the cap, not the spike, binds

        Spike memory s = _spikeHarvest(id, donate);

        (uint256 expClaimant, uint256 expSink, uint256 expLeft) = _expected(PRINCIPAL, 90 days, donate);
        // Stated tolerance: 1e-9 relative (formula vs integer rounding of shares/fee: a handful of wei at 1e11)
        assertApproxEqRel(s.claimantValue, expClaimant, 1e9, "claimant leg = 0.9*cap/(base+1.001cap) of P");
        assertApproxEqRel(s.sinkValue, expSink, 1e9, "sink leg = 0.1*cap/(base+1.001cap) of P");
        assertApproxEqRel(s.leftValue, expLeft, 1e9, "bond keeps the rest");

        // the documented headline, as plain bands (17.8% / 1.98% / 80.2%)
        assertGt(s.claimantValue, PRINCIPAL * 1779 / 10_000);
        assertLt(s.claimantValue, PRINCIPAL * 1780 / 10_000);
        assertGt(s.sinkValue, PRINCIPAL * 197 / 10_000);
        assertLt(s.sinkValue, PRINCIPAL * 199 / 10_000);
        assertGt(s.leftValue, PRINCIPAL * 8020 / 10_000);
        assertLt(s.leftValue, PRINCIPAL * 8023 / 10_000);
        // nothing is created or destroyed: bond + claimant + sink == the real collateral
        assertApproxEqAbs(s.claimantValue + s.sinkValue + s.leftValue, PRINCIPAL, 10, "conservation");

        // the claimant takes 9x what the fee leg alone suggests (0.9 / 0.1): the "2.5% of the mark" is the fee leg
        uint256 feeLegOfMark = Math.mulDiv(cap, reg.YIELD_FEE_BPS(), 10_000); // 24_657_534_246 = 2.47% of P
        assertEq(feeLegOfMark, 24_657_534_246);
        assertEq(
            cap - feeLegOfMark, 221_917_808_219, "harvest leg of the mark = 22.2% of P at the spiked price"
        );

        // the bond looks untouched on paper while the collateral is 20% short: this is the residual
        IPopperRegistry.Bond memory b = reg.getBond(id);
        assertEq(uint8(b.state), uint8(IPopperRegistry.BondState.ACTIVE), "no UNBONDING signal, no timelock");
        assertEq(b.principalAssets, PRINCIPAL, "principal stays nominal");
        assertGe(b.baselineAssets, PRINCIPAL, "baseline back at ~principal (spiked value harvested out)");
        assertLe(b.baselineAssets, PRINCIPAL + 2);
        assertEq(
            reg.survivalCapitalSeconds(id), PRINCIPAL * 90 days, "SCD keeps accruing on the nominal principal"
        );
        (bool ok, uint256 live) = reg.slashableAssets(id);
        assertTrue(ok);
        assertEq(live, s.leftValue, "what a hunter would actually win");
        assertLt(live, b.principalAssets * 81 / 100, "collateral is < 81% of the nominal principal");
    }

    /// @dev Idle time scales the first spike harvest linearly until MAX_SKIM_ELAPSED, then it saturates: 400 days of
    ///      idleness buys exactly what 90 days buys. Same formula at every idle length.
    function test_acc1_spikeHarvest_scalesWithIdleUntil90d_thenSaturates() public {
        uint256[6] memory idles = [uint256(1 days), 7 days, 30 days, 60 days, 90 days, 400 days];
        uint256 prevClaimant;
        for (uint256 i; i < idles.length; ++i) {
            uint256 snap = vm.snapshotState();
            uint256 id = createBond(PRINCIPAL);
            skip(idles[i]);
            uint256 cap = _cap(PRINCIPAL, idles[i]);
            uint256 donate = cap * 1001 / 1000;
            Spike memory s = _spikeHarvest(id, donate);
            (uint256 expClaimant, uint256 expSink, uint256 expLeft) = _expected(PRINCIPAL, idles[i], donate);
            assertApproxEqRel(s.claimantValue, expClaimant, 1e9, "claimant leg");
            assertApproxEqRel(s.sinkValue, expSink, 1e9, "sink leg");
            assertApproxEqRel(s.leftValue, expLeft, 1e9, "left");
            if (i == 0) {
                // control: one idle day. cap = 0.274% of P, claimant ~0.2465%, sink ~0.0274%, bond keeps ~99.73%
                assertGt(s.claimantValue, PRINCIPAL * 24 / 10_000);
                assertLt(s.claimantValue, PRINCIPAL * 25 / 10_000);
                assertGt(s.sinkValue, PRINCIPAL * 27 / 100_000);
                assertLt(s.sinkValue, PRINCIPAL * 28 / 100_000);
                assertGt(s.leftValue, PRINCIPAL * 9970 / 10_000);
            }
            if (i == 5) {
                // 400 days is clamped to 90: identical cap, hence an identical outcome to the 90-day row
                assertEq(cap, _cap(PRINCIPAL, 90 days), "clamped");
                assertGt(s.claimantValue, PRINCIPAL * 1779 / 10_000);
                assertLt(s.claimantValue, PRINCIPAL * 1780 / 10_000);
                assertGt(s.claimantValue, prevClaimant - 1, "no growth beyond the clamp");
                assertLt(s.claimantValue, prevClaimant + 1_000, "saturated");
            } else if (i > 0) {
                assertGt(s.claimantValue, prevClaimant, "monotone in idle time below the clamp");
            }
            prevClaimant = s.claimantValue;
            vm.revertToState(snap);
        }
    }

    /// @dev ACC-1 repeat: every 90 days, spike to just above the cap on the CURRENT baseline and harvest. Observed on
    ///      the reviewed commit after 4 rounds: bond keeps 623_611_678_887 (62.36%), claimant 33.9%, sink 3.8%,
    ///      principalAssets still the nominal 1e12 throughout. Later rounds need ever larger spikes (+24.7%, +55.4%,
    ///      +80.1%, +93.8% of the live value), so this is a ceiling, not a free lunch.
    function test_acc1_repeatEvery90d_optimalSpike_fourRoundsLeave62p4pct() public {
        _pinConstants();
        uint256 id = createBond(PRINCIPAL);
        uint256[4] memory spikePct; // spike size as % of live value, in bps
        for (uint256 i; i < 4; ++i) {
            skip(90 days);
            IPopperRegistry.Bond memory b0 = reg.getBond(id);
            uint256 live = vault.convertToAssets(b0.shares);
            uint256 cap = b0.baselineAssets * 90 / 365;
            uint256 target = b0.baselineAssets + cap * 1001 / 1000;
            uint256 donate = target > live ? target - live : 0;
            spikePct[i] = donate * 10_000 / live;
            vault.simulateYield(donate);
            vm.prank(claimant);
            reg.harvestYield(id);
            vault.simulateLoss(donate);
            assertEq(reg.getBond(id).principalAssets, PRINCIPAL, "principal stays nominal every round");
        }
        uint256 left = vault.convertToAssets(reg.getBond(id).shares);
        uint256 claimantValue = vault.convertToAssets(reg.shareCredits(address(vault), claimant));
        uint256 sinkValue = vault.convertToAssets(reg.shareCredits(address(vault), sink));

        assertGt(left, PRINCIPAL * 6235 / 10_000, "bond keeps ~62.4%");
        assertLt(left, PRINCIPAL * 6238 / 10_000);
        assertGt(claimantValue, PRINCIPAL * 337 / 1000, "claimant ~33.9%");
        assertLt(claimantValue, PRINCIPAL * 341 / 1000);
        assertGt(sinkValue, PRINCIPAL * 37 / 1000, "sink ~3.8%");
        assertLt(sinkValue, PRINCIPAL * 39 / 1000);
        assertApproxEqAbs(left + claimantValue + sinkValue, PRINCIPAL, 10, "conservation");
        // the cost side: each round needs a bigger transient price move than the last
        assertGt(spikePct[0], 2400);
        assertLt(spikePct[0], 2500);
        assertGt(spikePct[3], 9300);
        assertLt(spikePct[3], 9500);
        assertGt(spikePct[1], spikePct[0]);
        assertGt(spikePct[2], spikePct[1]);
        assertGt(spikePct[3], spikePct[2]);
        assertEq(reg.getBond(id).principalAssets, PRINCIPAL);
    }

    // ================================================================== (b) ACC-2 clamp forgoes fee

    /// @dev Exact numbers for T7/D21: P = 1e12, a vault that earns +69% over 730 days (30%/yr compounded), nobody
    ///      skims. `_skim` sees dt clamped to 90 days, so only cap = 246_575_342_465 of the 690_000_000_000 yield is
    ///      recognised: the fee is 24_657_534_245 (value) instead of the 69_000_000_000 owed (36%).
    function test_acc2_clampForgoesFeeOnOrdinaryYield_730dIdle_exactNumbers() public {
        uint256 id = createBond(PRINCIPAL);
        skip(730 days);
        vault.simulateYield(PRINCIPAL * 69 / 100); // +69% in one unobserved step
        vm.prank(claimant);
        reg.initiateUnbond(id);
        skip(14 days + 1);
        reg.settle(id);

        uint256 feeValue = vault.convertToAssets(reg.shareCredits(address(vault), sink));
        uint256 owed = (PRINCIPAL * 69 / 100) / 10;
        assertEq(owed, 69_000_000_000);
        assertEq(feeValue, 24_657_534_245, "fee actually charged (value of the sink's shares)");
        assertEq(
            _cap(PRINCIPAL, 730 days) / 10, 24_657_534_246, "= 10% of the 90-day cap, less 1 wei of rounding"
        );
        assertLt(feeValue, owed * 40 / 100, "only ~36% of the owed fee is collected");

        // the rest of the yield goes to the claimant at settle, uncharged
        uint256 claimantValue = vault.convertToAssets(reg.shareCredits(address(vault), claimant));
        assertApproxEqAbs(
            claimantValue + feeValue, PRINCIPAL + PRINCIPAL * 69 / 100, 2, "all value accounted for"
        );
        assertGt(
            claimantValue,
            PRINCIPAL + PRINCIPAL * 69 / 100 - owed,
            "claimant got more than 'principal + yield - fee'"
        );
    }

    /// @dev The forgone-fee threshold is the 90-day cap (24.66% of the mark accrued since the last charge), NOT
    ///      100% per year: a 10%/yr vault left alone for 3 years (+33.1%) already loses fee; +24% does not.
    function test_acc2_forgoneThresholdIsNinetyDayCap_notHundredPercentPerYear() public {
        uint256 cap = _cap(PRINCIPAL, 90 days);
        assertEq(cap, 246_575_342_465);

        // under the cap: charged in full, however long nobody looked
        uint256 snap = vm.snapshotState();
        uint256 id = createBond(PRINCIPAL);
        skip(3 * 365 days);
        uint256 under = PRINCIPAL * 24 / 100; // 24% < 24.657%
        vault.simulateYield(under);
        reg.skimYield(id);
        assertApproxEqAbs(
            vault.convertToAssets(reg.shareCredits(address(vault), sink)),
            under / 10,
            2,
            "full fee below the cap"
        );
        vm.revertToState(snap);

        // above the cap: +33.1% (10%/yr for 3 years) collects only 10% of the cap
        id = createBond(PRINCIPAL);
        skip(3 * 365 days);
        uint256 over = PRINCIPAL * 331 / 1000;
        vault.simulateYield(over);
        reg.skimYield(id);
        uint256 fee = vault.convertToAssets(reg.shareCredits(address(vault), sink));
        assertApproxEqAbs(fee, cap / 10, 2, "fee on the cap only");
        assertLt(fee, over / 10 * 75 / 100, "a quarter of the owed fee is forgone");
        // the unrecognised excess is carried (not charged yet) while the bond is still skimmed again later
        IPopperRegistry.Bond memory b = reg.getBond(id);
        assertEq(
            b.baselineAssets, PRINCIPAL + cap - cap / 10, "mark advanced by recognised yield net of fee only"
        );
    }

    /// @dev Control for ACC-2: with a skim at least every ~90 days nothing is clamped. Each step earns ~7.7% of the
    ///      mark (far below the 80-day cap of 21.9%) and the fee charged equals 10% of exactly that step's yield;
    ///      over the same 730 days the bond recognises far more than the 90-day cap that the single-gap case is
    ///      limited to (the test above collects 24_657_534_245 in total).
    function test_acc2_control_skimEvery80d_collectsFullFee() public {
        uint256 id = createBond(PRINCIPAL);
        uint256 stepYield = 76_666_666_666; // 9 steps ~ +69% in total, like the exact-number test
        uint256 recognised; // sum of every step's measured yield
        uint256 charged; // sum of every step's fee, valued when it was charged
        uint256 prevCredit;
        for (uint256 i; i < 9; ++i) {
            skip(80 days);
            vault.simulateYield(stepYield);
            IPopperRegistry.Bond memory b0 = reg.getBond(id);
            uint256 y = vault.convertToAssets(b0.shares) - b0.baselineAssets; // the bond's own yield this step
            assertLt(y, _cap(b0.baselineAssets, 80 days), "the rate cap does not bind");
            vm.prank(other); // anyone may skim; nobody needs to be the claimant
            reg.skimYield(id);
            uint256 credit = reg.shareCredits(address(vault), sink);
            uint256 fee = vault.convertToAssets(credit - prevCredit);
            assertApproxEqAbs(fee, y / 10, 2, "fee == 10% of this step's yield");
            recognised += y;
            charged += fee;
            prevCredit = credit;
        }
        assertGt(recognised, _cap(PRINCIPAL, 90 days) * 2, "far above what one clamped gap could recognise");
        assertApproxEqAbs(charged, recognised / 10, 20, "10% of every unit of yield");
        assertGt(charged, 24_657_534_245 * 2, "more than twice the single-gap fee");

        // and nothing is left unrecognised at settle
        skip(10 days);
        vm.prank(claimant);
        reg.initiateUnbond(id);
        skip(14 days + 1);
        reg.settle(id);
        assertGt(reg.shareCredits(address(vault), claimant), 0);
    }

    // ================================================================== (c) ACC-3 D22 boundary / exact approval

    /// @dev entry-fee knob: `loss` wei flat, on top of nothing else. For an empty offset-3 AdvVault the value of the
    ///      shares minted is exactly `assets - loss`.
    function _lossParams(uint256 assets, uint256 loss)
        internal
        returns (AdvVault v, IPopperRegistry.CreateParams memory p)
    {
        v = newAdv(3);
        v.setEntryFeeFlat(loss);
        p = hpParams(address(v), assets);
    }

    function _assertLossBoundary(uint256 assets) internal {
        assertEq(reg.MAX_DEPOSIT_LOSS_BPS(), 100, "pin: 1% entry-loss allowance");
        uint256 limit = assets * reg.MAX_DEPOSIT_LOSS_BPS() / 10_000 + 1; // floor(a/100) + 1: largest accepted loss
        assertEq(limit, assets / 100 + 1);

        // loss == limit: accepted; principal, baseline are booked at the realised value
        (AdvVault v, IPopperRegistry.CreateParams memory p) = _lossParams(assets, limit);
        uint256 id = createFor(address(usd), p);
        IPopperRegistry.Bond memory b = reg.getBond(id);
        assertEq(b.principalAssets, assets - limit, "booked at the realised value");
        assertEq(b.baselineAssets, assets - limit);
        assertEq(b.shares, (assets - limit) * 1000);
        assertEq(v.balanceOf(address(reg)), b.shares);

        // loss == limit + 1 (i.e. floor(a/100) + 2): rejected, selector-exact, nothing created
        uint256 count = reg.bondCount();
        (v, p) = _lossParams(assets, limit + 1);
        createExpectRevert(IPopperRegistry.DepositLossTooHigh.selector, p);
        assertEq(reg.bondCount(), count, "no bond");
        assertEq(v.balanceOf(address(reg)), 0, "no shares kept");
    }

    function test_acc3_depositLoss_floorPlusOneAccepted_floorPlusTwoRejected_assets100() public {
        _assertLossBoundary(100); // accept loss 2 (value 98), reject loss 3
    }

    function test_acc3_depositLoss_floorPlusOneAccepted_floorPlusTwoRejected_assets150() public {
        _assertLossBoundary(150); // accept loss 2 (floor(1.5)+1), reject loss 3
    }

    function test_acc3_depositLoss_floorPlusOneAccepted_floorPlusTwoRejected_assets199_and_200() public {
        _assertLossBoundary(199); // floor(1.99)+1 = 2
        _assertLossBoundary(200); // floor(2.0)+1 = 3: the +1 matters most on exact multiples
    }

    function test_acc3_depositLoss_floorPlusOneAccepted_floorPlusTwoRejected_tinyAssets() public {
        _assertLossBoundary(3); // floor(0.03)+1 = 1: even a 1-wei loss is allowed, 2 is not
        _assertLossBoundary(99); // floor(0.99)+1 = 1
    }

    /// @dev Two asset units: loss 1 is allowed (value 1, so 1000 shares), loss 2 leaves nothing to mint and is caught
    ///      by the zero-shares guard first, not by the loss check.
    function test_acc3_depositLoss_twoAssetUnits_lossOneOk_lossTwoMintsNothing() public {
        (, IPopperRegistry.CreateParams memory p) = _lossParams(2, 1);
        uint256 id = createFor(address(usd), p);
        assertEq(reg.getBond(id).principalAssets, 1);
        (, p) = _lossParams(2, 2);
        createExpectRevert(IPopperRegistry.SlippageExceeded.selector, p);
    }

    function test_acc3_depositLoss_floorPlusOneAccepted_floorPlusTwoRejected_assets1e12() public {
        _assertLossBoundary(PRINCIPAL); // loss 10_000_000_001 accepted, 10_000_000_002 rejected
        _assertLossBoundary(PRINCIPAL - 1);
        _assertLossBoundary(PRINCIPAL + 1);
    }

    function test_acc3_depositLoss_floorPlusOneAccepted_floorPlusTwoRejected_huge() public {
        _assertLossBoundary(1e24);
        _assertLossBoundary(3e30 + 7);
    }

    function testFuzz_acc3_depositLoss_acceptedIffLossAtMostFloorPlusOne(uint256 assets, uint256 loss)
        public
    {
        assets = bound(assets, 2, 1e30);
        loss = bound(loss, 0, assets / 100 + 4); // a window around the threshold
        if (loss >= assets) loss = assets - 1; // keep at least one asset unit of value (else SlippageExceeded)
        (, IPopperRegistry.CreateParams memory p) = _lossParams(assets, loss);
        if (loss <= assets / 100 + 1) {
            uint256 id = createFor(address(usd), p);
            assertEq(reg.getBond(id).principalAssets, assets - loss);
        } else {
            createExpectRevert(IPopperRegistry.DepositLossTooHigh.selector, p);
        }
    }

    /// @dev topUp goes through the same `_deposit`: the boundary holds for later deposits too.
    function test_acc3_depositLoss_boundaryAlsoHoldsForTopUp() public {
        (AdvVault v, IPopperRegistry.CreateParams memory p) = _lossParams(150, 0);
        uint256 id = createFor(address(usd), p);
        uint256 add = 250;
        uint256 limit = add / 100 + 1; // floor(2.5) + 1 = 3

        v.setEntryFeeFlat(limit + 1);
        usd.mint(other, add);
        vm.startPrank(other);
        usd.approve(address(reg), add);
        vm.expectRevert(IPopperRegistry.DepositLossTooHigh.selector);
        reg.topUp(id, add, 0);

        v.setEntryFeeFlat(limit);
        reg.topUp(id, add, 0);
        vm.stopPrank();
        assertEq(reg.getBond(id).principalAssets, 150 + add - limit, "topUp booked at the realised value");
    }

    /// @dev Design section 7 (normative): the vault is approved EXACTLY `assets`. A vault that pulls one wei more than
    ///      it was approved for must fail even when the registry holds that wei as stray dust.
    function test_acc3_vaultApprovedExactlyAssets_overPullByOneWeiAgainstDustReverts() public {
        AdvVault v = newAdv(3);
        uint256 assets = 1_000_000;
        usd.mint(address(reg), 1); // one wei of dust already sitting in the registry
        assertEq(usd.balanceOf(address(reg)), 1);

        v.setPullExtra(1);
        IPopperRegistry.CreateParams memory p = hpParams(address(v), assets);
        prep(address(usd), address(reg), p);
        vm.expectRevert("allowance"); // the asset's own allowance check: approved `assets`, vault wanted assets + 1
        vm.prank(claimant);
        reg.createBond(p);
        assertEq(reg.bondCount(), 0, "no bond");
        assertEq(usd.balanceOf(address(reg)), 1, "dust untouched (whole call reverted)");
        assertEq(usd.allowance(address(reg), address(v)), 0, "nothing left approved");

        // same for topUp on a live bond
        v.setPullExtra(0);
        uint256 id = createFor(address(usd), p);
        v.setPullExtra(1);
        usd.mint(other, assets);
        vm.startPrank(other);
        usd.approve(address(reg), assets);
        vm.expectRevert("allowance");
        reg.topUp(id, assets, 0);
        vm.stopPrank();
        assertEq(reg.getBond(id).shares, assets * 1000, "bond untouched by the failed topUp");
        assertEq(usd.allowance(address(reg), address(v)), 0);
    }

    /// @dev Control for the test above: with no over-pull the very same setup (dust present) works, the dust is
    ///      never spent and the allowance ends at zero.
    function test_acc3_control_honestPull_dustUntouched_allowanceZero() public {
        AdvVault v = newAdv(3);
        usd.mint(address(reg), 1);
        uint256 id = createFor(address(usd), hpParams(address(v), 1_000_000));
        assertEq(reg.getBond(id).shares, 1_000_000 * 1000);
        assertEq(usd.balanceOf(address(reg)), 1, "dust untouched");
        assertEq(usd.allowance(address(reg), address(v)), 0);
    }
}
