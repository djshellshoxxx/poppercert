// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {AdvBase, IToken} from "./mocks/adv/AdvHelpers.sol";
import {AdvVault} from "./mocks/adv/AdvVault.sol";
import {AdvAsset} from "./mocks/adv/AdvAsset.sol";
import {FailMode} from "./mocks/adv/Misbehave.sol";
import {ReentrancyProbe} from "./mocks/adv/ReentrancyProbe.sol";
import {Actor, RevertingReceiver, GasBurnReceiver} from "./mocks/adv/AdvReceivers.sol";
import {PopperRegistry} from "../src/PopperRegistry.sol";
import {IPopperRegistry} from "../src/interfaces/IPopperRegistry.sol";
import {SafeCalls} from "../src/libraries/SafeCalls.sol";
import {stdError} from "forge-std/StdError.sol";

/// @dev Hostile-environment suite. Sections: (a) reentrancy, (b) spoof-then-revert vault, (c) dead / gas-burning /
///      bomb vault views, (d) rebasing and taxed share tokens, (e) donation / inflation, (f) values near 2^255,
///      (g) fee dodges, (h) pinned economics, (i) hostile ETH/share recipients, (j) every credit withdrawable once.
contract RegistryAdversarialTest is AdvBase {
    uint256 internal constant MAT = 10 minutes;
    uint256 internal constant WIN = 24 hours;
    uint256 internal constant HALF = 2 ** 127;
    uint256 internal constant MAX_AMOUNT = type(uint128).max;
    bytes4 internal constant GUARD = bytes4(keccak256("ReentrancyGuardReentrantCall()"));

    // ================================================================== (a) reentrancy

    /// @dev Every one of the 13 state-changing functions was attempted from inside the hook, `minRuns` or more
    ///      times each, and every single attempt died with the reentrancy guard error.
    function _assertAllBlocked(ReentrancyProbe p, uint256 minRuns) internal view {
        uint256 runs = p.probeRuns();
        assertGe(runs, minRuns, "the hook must actually have fired");
        for (uint256 i; i < 13; ++i) {
            (uint256 attempts, uint256 blocked, bool lastOk, bytes4 sel) = p.probeStat(i);
            assertEq(attempts, runs, p.probeName(i));
            assertEq(blocked, attempts, string.concat(p.probeName(i), ": reentry must hit the guard"));
            assertFalse(lastOk, p.probeName(i));
            assertEq(sel, GUARD, p.probeName(i));
        }
    }

    function test_reentry_duringVaultDeposit_createBond_allThirteenBlocked_stateUntouched() public {
        // pre-existing state the attacker would love to touch: a bond with a live commit, plus ledgers
        uint256 base = createBond(PRINCIPAL);
        bytes32 h = commit(base, hunter, PROOF, SALT);
        AdvVault rv = newAdv(3);
        rv.configureProbe(address(reg), base, h, address(rv), address(verifier));
        rv.setHooks(true, false);
        IPopperRegistry.CreateParams memory cp = hpParams(address(rv), PRINCIPAL);
        prep(address(usd), address(reg), cp);
        rv.armProbe(true);
        bytes32 d = digest(base, address(vault));

        vm.prank(claimant);
        uint256 id2 = reg.createBond(cp);

        assertEq(id2, 2);
        assertEq(reg.bondCount(), 2, "no nested bond got created");
        _assertAllBlocked(rv, 1);
        assertEq(digest(base, address(vault)), d, "the other bond, ledgers and ETH are untouched");
        assertEq(reg.getBond(id2).shares, SHARES);
        assertEq(rv.balanceOf(address(reg)), SHARES, "no phantom shares from the reentry");
        assertEq(address(reg).balance, 0.01 ether, "only the live commit deposit");
    }

    function test_reentry_duringVaultDeposit_topUp_targetingTheSameBond() public {
        AdvVault rv = newAdv(3);
        uint256 id = createAdvBond(rv, PRINCIPAL);
        rv.configureProbe(address(reg), id, bytes32(uint256(1)), address(rv), address(verifier));
        rv.setHooks(true, false);
        usd.mint(other, 100 * ONE);
        vm.prank(other);
        usd.approve(address(reg), 100 * ONE);
        rv.armProbe(true);
        IPopperRegistry.Bond memory b0 = reg.getBond(id);

        vm.prank(other);
        reg.topUp(id, 100 * ONE, 0);

        _assertAllBlocked(rv, 1);
        IPopperRegistry.Bond memory b1 = reg.getBond(id);
        assertEq(b1.shares, b0.shares + 100 * ONE * 1000, "exactly one top-up counted");
        assertEq(b1.principalAssets, b0.principalAssets + 100 * ONE);
        assertEq(uint8(b1.state), uint8(IPopperRegistry.BondState.ACTIVE));
        assertEq(rv.balanceOf(address(reg)), b1.shares);
    }

    function test_reentry_duringAssetTransferFromAndApprove_createBond() public {
        uint256 base = createBond(PRINCIPAL);
        bytes32 h = commit(base, hunter, PROOF, SALT);
        AdvAsset ra = new AdvAsset("Reentrant Asset", "RA", 6);
        AdvVault v = new AdvVault(address(ra), 6, 3);
        ra.configureProbe(address(reg), base, h, address(vault), address(verifier));
        ra.setHooks(true, true);
        IPopperRegistry.CreateParams memory cp = hpParams(address(v), PRINCIPAL);
        prep(address(ra), address(reg), cp);
        ra.armProbe(true);
        bytes32 d = digest(base, address(vault));

        vm.prank(claimant);
        uint256 id = reg.createBond(cp);

        // transferFrom (user -> registry), approve, transferFrom (registry -> vault), approve(0)
        _assertAllBlocked(ReentrancyProbe(address(ra)), 4);
        assertEq(digest(base, address(vault)), d);
        assertEq(reg.getBond(id).shares, SHARES);
        assertEq(reg.bondCount(), 2);
    }

    function test_reentry_duringAssetTransferFrom_topUp() public {
        AdvAsset ra = new AdvAsset("Reentrant Asset", "RA", 6);
        AdvVault v = new AdvVault(address(ra), 6, 3);
        uint256 id = createFor(address(ra), hpParams(address(v), PRINCIPAL));
        ra.configureProbe(address(reg), id, bytes32(uint256(1)), address(v), address(verifier));
        ra.setHooks(true, true);
        ra.mint(other, 100 * ONE);
        vm.prank(other);
        ra.approve(address(reg), 100 * ONE);
        ra.armProbe(true);
        vm.prank(other);
        reg.topUp(id, 100 * ONE, 0);
        _assertAllBlocked(ReentrancyProbe(address(ra)), 4);
        assertEq(reg.getBond(id).principalAssets, PRINCIPAL + 100 * ONE);
    }

    function test_reentry_duringShareTokenTransfer_withdrawSharesAndSweepFees() public {
        AdvVault rv = newAdv(3);
        uint256 id = createAdvBond(rv, PRINCIPAL);
        falsify(id, hunter, PROOF, SALT);
        uint256 fee = SHARES * 300 / 10_000;
        uint256 credit = SHARES - fee;
        rv.configureProbe(address(reg), id, bytes32(uint256(1)), address(rv), address(verifier));
        rv.setHooks(false, true);
        rv.armProbe(true);

        vm.prank(hunter);
        reg.withdrawShares(address(rv), hunter, credit);
        _assertAllBlocked(rv, 1);
        assertEq(rv.balanceOf(hunter), credit, "paid exactly once");
        assertEq(reg.shareCredits(address(rv), hunter), 0);

        reg.sweepFees(address(rv));
        _assertAllBlocked(rv, 2);
        assertEq(rv.balanceOf(sink), fee);
        assertEq(rv.balanceOf(address(reg)), 0, "registry holds nothing it does not owe");
        assertEq(reg.shareCredits(address(rv), sink), 0);
    }

    function test_reentry_duringEthSend_withdrawEth_hunterContractCannotDoubleWithdraw() public {
        Actor a = new Actor();
        vm.deal(address(a), 1 ether);
        uint256 id = createBond(PRINCIPAL);
        bytes32 h = reg.commitHashOf(id, address(a), keccak256(PROOF), SALT);
        a.exec(address(reg), 0.01 ether, abi.encodeCall(reg.commitChallenge, (id, h)));
        skip(MAT);
        a.exec(address(reg), 0, abi.encodeCall(reg.revealAndFalsify, (id, PROOF, SALT)));
        // the actor now holds REAL credits (ETH and shares): a missing guard could be exploited
        assertEq(reg.ethCredits(address(a)), 0.01 ether);
        assertGt(reg.shareCredits(address(vault), address(a)), 0);

        a.configureProbe(address(reg), id, h, address(vault), address(verifier));
        a.setHookReceive(true);
        a.armProbe(true);
        uint256 balBefore = address(a).balance;
        uint256 sharesBefore = reg.shareCredits(address(vault), address(a));

        a.exec(address(reg), 0, abi.encodeCall(reg.withdrawEth, (address(a), 0.004 ether)));

        _assertAllBlocked(ReentrancyProbe(address(a)), 1);
        assertEq(address(a).balance, balBefore + 0.004 ether, "paid exactly once");
        assertEq(reg.ethCredits(address(a)), 0.006 ether);
        assertEq(reg.shareCredits(address(vault), address(a)), sharesBefore, "share credit untouched too");
    }

    function test_reentry_duringSweepEth_feeSinkContract() public {
        Actor sinkA = new Actor();
        vm.deal(address(sinkA), 1 ether);
        PopperRegistry reg2 = newRegistry(address(sinkA));
        IPopperRegistry.CreateParams memory cp = hpParams(address(vault), PRINCIPAL);
        usd.mint(claimant, PRINCIPAL);
        vm.prank(claimant);
        usd.approve(address(reg2), PRINCIPAL);
        vm.prank(claimant);
        reg2.createBond(cp);
        // the sink contract acts as a hunter so that it accrues an ETH credit on reg2
        bytes32 h = reg2.commitHashOf(1, address(sinkA), keccak256(PROOF), SALT);
        sinkA.exec(address(reg2), 0.01 ether, abi.encodeCall(reg2.commitChallenge, (1, h)));
        skip(MAT);
        sinkA.exec(address(reg2), 0, abi.encodeCall(reg2.revealAndFalsify, (1, PROOF, SALT)));
        assertEq(reg2.ethCredits(address(sinkA)), 0.01 ether);

        sinkA.configureProbe(address(reg2), 1, h, address(vault), address(verifier));
        sinkA.setHookReceive(true);
        sinkA.armProbe(true);
        uint256 before_ = address(sinkA).balance;
        reg2.sweepEth();
        _assertAllBlocked(ReentrancyProbe(address(sinkA)), 1);
        assertEq(address(sinkA).balance, before_ + 0.01 ether);
        assertEq(reg2.ethCredits(address(sinkA)), 0);
    }

    // ================================================================== (b) spoof-then-revert vault

    function test_spoof_inflatedAtCreation_inflatesPrincipalAndScd_butNeverShares_documentedTrustLimit()
        public
    {
        // The vault is the claimant's trust decision (design 11c): a vault that lies about convertToAssets during
        // creation gets principal/SCD booked at the lie. What the registry DOES guarantee is that shares are the
        // measured balance delta, so no unbacked credit can ever exist.
        AdvVault adv = newAdv(3);
        adv.setCtaMultiplier(10);
        uint256 id = createAdvBond(adv, PRINCIPAL);
        IPopperRegistry.Bond memory b = reg.getBond(id);
        assertEq(b.shares, SHARES, "shares are measured, not claimed");
        assertEq(b.principalAssets, 10 * PRINCIPAL, "principal is booked at the vault's (spoofed) value");
        assertEq(adv.balanceOf(address(reg)), SHARES);
        skip(1 days);
        assertEq(
            reg.survivalCapitalSeconds(id), 10 * PRINCIPAL * 1 days, "SCD inherits the lie: unpriced metric"
        );

        // once the spoof stops, the honest value is below the (inflated) mark: no fee, no harvest, nothing breaks
        adv.setCtaMultiplier(1);
        skip(365 days);
        bytes32 d = digest(id, address(adv));
        reg.skimYield(id);
        assertEq(digest(id, address(adv)), d, "honest value below the inflated mark pays no fee");
        vm.expectRevert(IPopperRegistry.NothingToHarvest.selector);
        vm.prank(claimant);
        reg.harvestYield(id);
        // the claimant can only ever withdraw measured shares
        vm.prank(claimant);
        reg.initiateUnbond(id);
        skip(14 days + 1);
        reg.settle(id);
        assertEq(reg.shareCredits(address(adv), claimant), SHARES);
        assertLe(reg.shareCredits(address(adv), claimant), adv.balanceOf(address(reg)));
    }

    function test_spoof_transientSpike_feeTakenIsRateCapped_notProportionalToTheLie() public {
        AdvVault adv = newAdv(3);
        uint256 id = createAdvBond(adv, PRINCIPAL);
        adv.setCtaMultiplier(5); // vault claims +400% for the whole period
        for (uint256 d; d < 10; ++d) {
            skip(1 days);
            reg.skimYield(id);
            bytes32 snap = digest(id, address(adv));
            reg.skimYield(id); // same second: elapsed == 0 => nothing more
            assertEq(digest(id, address(adv)), snap, "no second charge in the same second");
        }
        adv.setCtaMultiplier(1);
        uint256 feeShares = reg.shareCredits(address(adv), sink);
        uint256 feeValue = adv.convertToAssets(feeShares);
        assertGt(feeValue, 0, "the cap lets a small amount through");
        // 10 days x 100%/yr x 10% fee on a ~1e12 mark ~= 0.274% of principal, not 40%
        assertLe(
            feeValue, PRINCIPAL * 3 / 1000, "extraction bounded by the rate cap, whatever the vault claims"
        );
        // principal is still covered by what is left
        assertGe(adv.convertToAssets(reg.getBond(id).shares), PRINCIPAL - feeValue - 1);
    }

    function test_spoofThenRevert_laterAllViewsDie_falsifyAndSettleStillWork() public {
        AdvVault adv = newAdv(3);
        adv.setCtaMultiplier(10);
        uint256 idSettle = createAdvBond(adv, PRINCIPAL);
        uint256 idSlash = createAdvBond(adv, PRINCIPAL);
        commit(idSlash, hunter, PROOF, SALT);
        // the vault now stops lying and starts reverting on everything
        adv.setCtaMultiplier(1);
        adv.setFail(adv.BIT_ALL(), FailMode.REVERT);

        // explicit vault-dependent entry points fail loudly...
        vm.expectRevert(IPopperRegistry.VaultCallFailed.selector);
        reg.skimYield(idSettle);
        vm.expectRevert(IPopperRegistry.VaultCallFailed.selector);
        vm.prank(claimant);
        reg.harvestYield(idSettle);

        // ...but the two ways OUT of a bond are untouched
        skip(MAT);
        reveal(idSlash, hunter, PROOF, SALT);
        uint256 fee = SHARES * 300 / 10_000;
        assertEq(
            reg.shareCredits(address(adv), hunter), SHARES - fee, "hunter paid in full: no vault call needed"
        );

        vm.prank(claimant);
        reg.initiateUnbond(idSettle);
        skip(14 days + 1);
        reg.settle(idSettle);
        assertEq(reg.shareCredits(address(adv), claimant), SHARES, "claimant gets every share");
    }

    // ================================================================== (c) dead / gas-burning / bomb views

    function _hostileModes() internal pure returns (FailMode[6] memory m) {
        m = [
            FailMode.REVERT,
            FailMode.BURN_GAS,
            FailMode.BOMB,
            FailMode.SHORT_31,
            FailMode.LONG_64,
            FailMode.EMPTY
        ];
    }

    function test_deadViews_createTopUpSkimHarvestRevert_settleAndFalsifyAlwaysSucceed() public {
        FailMode[6] memory modes = _hostileModes();
        for (uint256 i; i < modes.length; ++i) {
            AdvVault adv = newAdv(3);
            uint256 idSettle = createAdvBond(adv, PRINCIPAL);
            uint256 idSlash = createAdvBond(adv, PRINCIPAL);
            commit(idSlash, hunter, PROOF, SALT);
            skip(MAT);
            vm.prank(claimant);
            reg.initiateUnbond(idSettle);
            uint256 sharesSettle = reg.getBond(idSettle).shares;

            adv.setFail(adv.BIT_ALL(), modes[i]); // every view, in the chosen hostile way

            // anything that needs the vault's word fails (never silently succeeds with a made-up number)
            IPopperRegistry.CreateParams memory cp = hpParams(address(adv), PRINCIPAL);
            prep(address(usd), address(reg), cp);
            vm.expectRevert(IPopperRegistry.VaultCallFailed.selector);
            vm.prank(claimant);
            reg.createBond(cp);
            usd.mint(other, ONE);
            vm.prank(other);
            usd.approve(address(reg), ONE);
            vm.expectRevert(IPopperRegistry.VaultCallFailed.selector);
            vm.prank(other);
            reg.topUp(idSlash, ONE, 0);
            vm.expectRevert(IPopperRegistry.VaultCallFailed.selector);
            reg.skimYield(idSlash);
            vm.expectRevert(IPopperRegistry.VaultCallFailed.selector);
            vm.prank(claimant);
            reg.harvestYield(idSlash);
            (bool ok,) = reg.slashableAssets(idSlash);
            assertFalse(ok, "view reports the failure instead of inventing a value");

            // liveness: falsification needs no vault call
            uint256 g = gasleft();
            reveal(idSlash, hunter, PROOF, SALT);
            assertLt(g - gasleft(), 500_000, "falsify does not pay for hostile views");
            assertEq(reg.shareCredits(address(adv), hunter) + reg.shareCredits(address(adv), sink), SHARES);

            // liveness: settle ALWAYS succeeds, with realistic gas, and credits every share to the claimant
            skip(14 days + 1);
            g = gasleft();
            reg.settle{gas: 1_000_000}(idSettle);
            assertLt(g - gasleft(), 800_000, "one capped view call, not unbounded");
            assertEq(uint8(reg.getBond(idSettle).state), uint8(IPopperRegistry.BondState.WITHDRAWN));
            assertEq(reg.shareCredits(address(adv), claimant), sharesSettle, "all shares to the claimant");
            assertEq(reg.getBond(idSettle).shares, 0);

            // and the shares are really withdrawable: a hostile VIEW does not touch the share token's transfer
            vm.prank(claimant);
            reg.withdrawShares(address(adv), claimant, sharesSettle);
            assertEq(adv.balanceOf(claimant), sharesSettle);
        }
    }

    function test_deadViews_settleWithTooLittleGas_revertsInsufficientGas_notTolerantFalseSuccess() public {
        AdvVault adv = newAdv(3);
        uint256 id = createAdvBond(adv, PRINCIPAL);
        vm.prank(claimant);
        reg.initiateUnbond(id);
        skip(14 days + 1);
        adv.setFail(adv.BIT_ALL(), FailMode.BURN_GAS);
        // below 500_000 * 64/63 + 10_000 the vault cap cannot be fully forwarded: caller must retry with more gas
        (bool ok, bytes memory ret) = address(reg).call{gas: 450_000}(abi.encodeCall(reg.settle, (id)));
        assertFalse(ok);
        assertEq(bytes4(ret), SafeCalls.InsufficientGas.selector);
        assertEq(uint8(reg.getBond(id).state), uint8(IPopperRegistry.BondState.UNBONDING), "nothing changed");
        reg.settle{gas: 1_000_000}(id);
        assertEq(reg.shareCredits(address(adv), claimant), SHARES);
    }

    function test_deadViews_createTopUpSkim_underSuppliedGas_revertInsufficientGas() public {
        AdvVault adv = newAdv(3);
        uint256 id = createAdvBond(adv, PRINCIPAL);
        // createBond
        IPopperRegistry.CreateParams memory cp = hpParams(address(adv), PRINCIPAL);
        prep(address(usd), address(reg), cp);
        vm.prank(claimant);
        (bool ok, bytes memory ret) = address(reg).call{gas: 400_000}(abi.encodeCall(reg.createBond, (cp)));
        assertFalse(ok);
        assertEq(bytes4(ret), SafeCalls.InsufficientGas.selector);
        // skim
        (ok, ret) = address(reg).call{gas: 400_000}(abi.encodeCall(reg.skimYield, (id)));
        assertFalse(ok);
        assertEq(bytes4(ret), SafeCalls.InsufficientGas.selector);
        // topUp
        usd.mint(other, ONE);
        vm.prank(other);
        usd.approve(address(reg), ONE);
        vm.prank(other);
        (ok, ret) = address(reg).call{gas: 400_000}(abi.encodeCall(reg.topUp, (id, ONE, 0)));
        assertFalse(ok);
        assertEq(bytes4(ret), SafeCalls.InsufficientGas.selector);
        // harvest
        vm.prank(claimant);
        (ok, ret) = address(reg).call{gas: 400_000}(abi.encodeCall(reg.harvestYield, (id)));
        assertFalse(ok);
        assertEq(bytes4(ret), SafeCalls.InsufficientGas.selector);
        // slashableAssets view
        (ok, ret) = address(reg).staticcall{gas: 400_000}(abi.encodeCall(reg.slashableAssets, (id)));
        assertFalse(ok);
        assertEq(bytes4(ret), SafeCalls.InsufficientGas.selector);
    }

    function test_deadViews_burnGasVault_createBondRevertsVaultCallFailed_withFullGas() public {
        AdvVault adv = newAdv(3);
        adv.setFail(adv.BIT_CTA(), FailMode.BURN_GAS); // asset() fine, price view burns its whole cap
        IPopperRegistry.CreateParams memory cp = hpParams(address(adv), PRINCIPAL);
        prep(address(usd), address(reg), cp);
        vm.expectRevert(IPopperRegistry.VaultCallFailed.selector);
        vm.prank(claimant);
        reg.createBond{gas: 2_000_000}(cp);
    }

    // ================================================================== (d) rebasing / taxed share token

    function _falsifiedOnAdv()
        internal
        returns (AdvVault adv, uint256 id, uint256 hunterCredit, uint256 fee)
    {
        adv = newAdv(3);
        id = createAdvBond(adv, PRINCIPAL);
        falsify(id, hunter, PROOF, SALT);
        fee = SHARES * 300 / 10_000;
        hunterCredit = SHARES - fee;
    }

    function test_shareToken_takesExtraFromSender_withdrawSharesRevertsShareAccountingMismatch() public {
        (AdvVault adv,, uint256 credit, uint256 fee) = _falsifiedOnAdv();
        adv.setShareTokenQuirks(100, 0, 0, address(0)); // every transfer debits the sender 1% extra
        uint256 balBefore = adv.balanceOf(address(reg));
        vm.expectRevert(IPopperRegistry.ShareAccountingMismatch.selector);
        vm.prank(hunter);
        reg.withdrawShares(address(adv), hunter, credit / 2);
        assertEq(reg.shareCredits(address(adv), hunter), credit, "credit untouched");
        assertEq(adv.balanceOf(address(reg)), balBefore, "balance untouched");
        assertEq(adv.balanceOf(hunter), 0);

        vm.expectRevert(IPopperRegistry.ShareAccountingMismatch.selector);
        reg.sweepFees(address(adv));
        assertEq(reg.shareCredits(address(adv), sink), fee, "sink credit untouched");

        // the token turning honest again releases everything
        adv.setShareTokenQuirks(0, 0, 0, address(0));
        vm.prank(hunter);
        reg.withdrawShares(address(adv), hunter, credit);
        assertEq(adv.balanceOf(hunter), credit);
    }

    function test_shareToken_rebasesUpOnTransfer_mismatch_orPanicWhenBalanceGrows_creditIntact() public {
        (AdvVault adv,, uint256 credit,) = _falsifiedOnAdv();
        adv.setShareTokenQuirks(0, 0, 5, address(0)); // sender's balance grows by 5 after each transfer
        vm.expectRevert(IPopperRegistry.ShareAccountingMismatch.selector); // fell by amount - 5
        vm.prank(hunter);
        reg.withdrawShares(address(adv), hunter, credit / 2);
        // LOW-SEVERITY OBSERVATION: if the balance ends HIGHER than before, `before_ - after` underflows and the
        // revert is Panic(0x11) rather than ShareAccountingMismatch. Still a full revert with the credit intact.
        vm.expectRevert(stdError.arithmeticError);
        vm.prank(hunter);
        reg.withdrawShares(address(adv), hunter, 1);
        assertEq(reg.shareCredits(address(adv), hunter), credit);
    }

    function test_shareToken_externalNegativeRebase_cannotCreateCreditsOutOfThinAir() public {
        (AdvVault adv,, uint256 credit,) = _falsifiedOnAdv();
        // token shrinks the registry's balance behind its back (a vault-level fault the core cannot fix)
        adv.rebase(address(reg), -int256(SHARES / 2));
        // the ledger is not inflated: withdrawals above the real balance revert atomically
        vm.expectRevert(bytes("balance"));
        vm.prank(hunter);
        reg.withdrawShares(address(adv), hunter, credit);
        assertEq(reg.shareCredits(address(adv), hunter), credit);
        // what the balance does cover can still be pulled
        uint256 covered = adv.balanceOf(address(reg));
        vm.prank(hunter);
        reg.withdrawShares(address(adv), hunter, covered);
        assertEq(reg.shareCredits(address(adv), hunter), credit - covered);
    }

    function test_shareToken_taxOnRecipient_registryAccountingStaysExact() public {
        (AdvVault adv,, uint256 credit,) = _falsifiedOnAdv();
        adv.setShareTokenQuirks(0, 100, 0, address(0)); // recipient receives 1% less; registry sends exactly `amount`
        uint256 bal0 = adv.balanceOf(address(reg));
        vm.prank(hunter);
        reg.withdrawShares(address(adv), hunter, credit);
        assertEq(
            bal0 - adv.balanceOf(address(reg)), credit, "registry balance fell by exactly the credit debited"
        );
        assertEq(reg.shareCredits(address(adv), hunter), 0);
        assertEq(adv.balanceOf(hunter), credit - credit / 100, "the recipient bears their own token's tax");
    }

    function test_shareToken_toTheRegistryItself_isRefused() public {
        (AdvVault adv,, uint256 credit,) = _falsifiedOnAdv();
        vm.expectRevert(IPopperRegistry.ShareAccountingMismatch.selector);
        vm.prank(hunter);
        reg.withdrawShares(address(adv), address(reg), credit); // balance would not fall
        assertEq(reg.shareCredits(address(adv), hunter), credit);
    }

    // ================================================================== (e) donation / inflation

    function test_inflation_firstDepositorAttack_victimDepositRevertsInsteadOfBookingPhantomPrincipal()
        public
    {
        AdvVault v0 = newAdv(0); // classic empty-vault surface
        // attacker: 1 wei deposit, then a donation that makes one share worth ~1e12 assets
        usd.mint(address(this), 1);
        usd.approve(address(v0), 1);
        v0.deposit(1, address(this));
        v0.simulateYield(1_000_000 * ONE);
        // victim deposits 1.5x the donation: rounds down to 2 shares worth ~0.83x of what was paid in
        IPopperRegistry.CreateParams memory cp = hpParams(address(v0), 1_500_000 * ONE);
        createExpectRevert(IPopperRegistry.DepositLossTooHigh.selector, cp);
        assertEq(reg.bondCount(), 0);
        // victim deposits less than the donation: zero shares -> refused outright
        cp = hpParams(address(v0), 500_000 * ONE);
        createExpectRevert(IPopperRegistry.SlippageExceeded.selector, cp);
        assertEq(reg.bondCount(), 0);
    }

    function test_inflation_topUpByThirdParty_cannotBookMoreThanRealisedValue() public {
        AdvVault v0 = newAdv(0);
        uint256 id = createFor(address(usd), hpParams(address(v0), 10 * ONE));
        // attacker (anyone) inflates the share price, then a victim top-up is the same shape as a first deposit
        v0.simulateYield(100_000_000 * ONE);
        usd.mint(other, 50_000_000 * ONE);
        vm.prank(other);
        usd.approve(address(reg), 50_000_000 * ONE);
        IPopperRegistry.Bond memory b0 = reg.getBond(id);
        vm.prank(other);
        try reg.topUp(id, 50_000_000 * ONE, 0) {
            IPopperRegistry.Bond memory b1 = reg.getBond(id);
            assertLe(b1.principalAssets - b0.principalAssets, 50_000_000 * ONE);
            assertLe(b1.principalAssets, v0.convertToAssets(b1.shares) + 1);
        } catch (bytes memory err) {
            bytes4 sel = bytes4(err);
            assertTrue(
                sel == IPopperRegistry.DepositLossTooHigh.selector
                    || sel == IPopperRegistry.SlippageExceeded.selector,
                "only the entry guards may fire"
            );
        }
    }

    function testFuzz_inflation_principalNeverExceedsRealisedValueOrDeposited(
        uint8 offsetSeed,
        uint64 seedDeposit,
        uint64 donation,
        uint64 assets1,
        uint64 donation2,
        uint64 assets2
    ) public {
        AdvVault v = newAdv(uint8(bound(offsetSeed, 0, 3)));
        uint256 s = bound(seedDeposit, 1, 1e9);
        usd.mint(address(this), s);
        usd.approve(address(v), s);
        v.deposit(s, address(this)); // attacker as first depositor
        v.simulateYield(bound(donation, 0, 1e13)); // donation

        uint256 a1 = bound(assets1, 1, 1e13);
        IPopperRegistry.CreateParams memory cp = hpParams(address(v), a1);
        prep(address(usd), address(reg), cp);
        vm.prank(claimant);
        uint256 id;
        try reg.createBond(cp) returns (uint256 newId) {
            id = newId;
        } catch (bytes memory err) {
            _onlyEntryGuards(err);
            return;
        }
        _principalSound(id, v, a1);

        v.simulateYield(bound(donation2, 0, 1e13));
        uint256 a2 = bound(assets2, 1, 1e13);
        usd.mint(other, a2);
        vm.prank(other);
        usd.approve(address(reg), a2);
        vm.prank(other);
        try reg.topUp(id, a2, 0) {
            _principalSound(id, v, a1 + a2);
        } catch (bytes memory err) {
            _onlyEntryGuards(err);
        }
    }

    function _onlyEntryGuards(bytes memory err) internal pure {
        bytes4 sel = bytes4(err);
        require(
            sel == IPopperRegistry.DepositLossTooHigh.selector
                || sel == IPopperRegistry.SlippageExceeded.selector,
            "unexpected revert reason"
        );
    }

    function _principalSound(uint256 id, AdvVault v, uint256 totalDeposited) internal view {
        IPopperRegistry.Bond memory b = reg.getBond(id);
        assertLe(b.principalAssets, v.convertToAssets(b.shares), "principal never exceeds realised value");
        assertLe(b.principalAssets, totalDeposited, "principal never exceeds what was paid in");
        assertEq(b.baselineAssets, b.principalAssets, "fresh deposits mark the baseline at principal");
        assertEq(v.balanceOf(address(reg)), b.shares, "registry shares == measured shares");
    }

    function test_inflation_postDepositDonation_cannotRaisePrincipal_feeBoundedByRateCap() public {
        AdvVault v0 = newAdv(0);
        uint256 id = createFor(address(usd), hpParams(address(v0), PRINCIPAL));
        IPopperRegistry.Bond memory b0 = reg.getBond(id);
        v0.simulateYield(PRINCIPAL); // donation doubles the share price
        IPopperRegistry.Bond memory b1 = reg.getBond(id);
        assertEq(b1.principalAssets, b0.principalAssets, "donation changes no stored amount");
        assertEq(b1.baselineAssets, b0.baselineAssets);
        skip(1 days);
        reg.skimYield(id);
        IPopperRegistry.Bond memory b2 = reg.getBond(id);
        assertEq(b2.principalAssets, PRINCIPAL);
        // mark moved by one day of allowance (minus the fee), nowhere near the donation
        assertApproxEqAbs(b2.baselineAssets - PRINCIPAL, 2_465_753_425, 2);
    }

    function test_inflation_directShareDonationToRegistry_isIgnored() public {
        AdvVault v = newAdv(3);
        // a third party holds shares and sends some straight to the registry
        usd.mint(address(this), 1_000 * ONE);
        usd.approve(address(v), 1_000 * ONE);
        v.deposit(1_000 * ONE, address(this));
        v.transfer(address(reg), 1_000 * ONE * 1000);
        uint256 id = createAdvBond(v, PRINCIPAL);
        IPopperRegistry.Bond memory b = reg.getBond(id);
        assertEq(b.shares, PRINCIPAL * 1000, "bond holds exactly what its own deposit minted");
        assertEq(v.balanceOf(address(reg)), b.shares + 1_000 * ONE * 1000, "the donation just sits there");
        // solvency uses >=: donations only add slack
        assertGe(v.balanceOf(address(reg)), b.shares);
    }

    // ================================================================== (f) values near 2^255 / 2^128

    function test_huge_createBond_vaultValueAbove128Bits_AmountTooLarge() public {
        AdvVault adv = newAdv(3);
        adv.setCtaFixed(true, 2 ** 255);
        createExpectRevert(IPopperRegistry.AmountTooLarge.selector, hpParams(address(adv), PRINCIPAL));
        adv.setCtaFixed(true, MAX_AMOUNT + 1);
        createExpectRevert(IPopperRegistry.AmountTooLarge.selector, hpParams(address(adv), PRINCIPAL));
        adv.setCtaFixed(true, MAX_AMOUNT); // exactly the cap: accepted, principal booked at the cap
        uint256 id = createAdvBond(adv, PRINCIPAL);
        assertEq(reg.getBond(id).principalAssets, MAX_AMOUNT);
    }

    function test_huge_createBond_vaultValueUint256Max_revertsWithPanic_notSilentlyAccepted() public {
        // LOW-SEVERITY OBSERVATION: `value + assets / 100 + 1` overflows for value == type(uint256).max, so the
        // revert is Panic(0x11) instead of AmountTooLarge. Safe (full revert), only the error type is imprecise.
        AdvVault adv = newAdv(3);
        adv.setCtaFixed(true, type(uint256).max);
        IPopperRegistry.CreateParams memory cp = hpParams(address(adv), PRINCIPAL);
        prep(address(usd), address(reg), cp);
        vm.expectRevert(stdError.arithmeticError);
        vm.prank(claimant);
        reg.createBond(cp);
        assertEq(reg.bondCount(), 0);
    }

    function test_huge_afterCreation_settleStillSucceeds_feeStaysRateCapped_storedStateWithinMax() public {
        AdvVault adv = newAdv(3);
        uint256 id = createAdvBond(adv, PRINCIPAL);
        vm.prank(claimant);
        reg.initiateUnbond(id);
        skip(400 days);
        adv.setCtaFixed(true, 2 ** 255); // the vault now claims an absurd value
        skip(14 days + 1);

        reg.settle(id); // must not overflow-brick
        IPopperRegistry.Bond memory b = reg.getBond(id);
        assertEq(uint8(b.state), uint8(IPopperRegistry.BondState.WITHDRAWN));
        assertLe(b.shares, MAX_AMOUNT);
        assertLe(b.principalAssets, MAX_AMOUNT);
        assertLe(b.baselineAssets, MAX_AMOUNT);
        uint256 fee = reg.shareCredits(address(adv), sink);
        uint256 claim = reg.shareCredits(address(adv), claimant);
        assertEq(fee + claim, SHARES, "every share accounted for");
        // the lie moved the fee by at most (10% of allowance accrued over 414 days at 100%/yr), in shares:
        uint256 cap = PRINCIPAL * (414 days + 1) / 365 days;
        assertLe(fee, adv.convertToShares(cap / 10) + 1, "fee bounded by the rate cap");
        assertGt(claim, SHARES * 85 / 100, "claimant keeps the bulk of the bond");
    }

    function test_huge_baseNearTheCap_skimReturnsFalse_explicitSkimReverts_settleTolerant() public {
        AdvVault v0 = newAdv(0);
        uint256 id = createFor(address(usd), hpParams(address(v0), HALF));
        assertEq(reg.getBond(id).baselineAssets, HALF);
        vm.prank(claimant);
        reg.initiateUnbond(id);
        skip(3 * 365 days);
        v0.setCtaFixed(true, 2 ** 255);
        // mark would become > 2^128-1: _skim refuses to write it
        vm.expectRevert(IPopperRegistry.VaultCallFailed.selector);
        reg.skimYield(id);
        assertEq(reg.getBond(id).baselineAssets, HALF, "stored baseline unchanged");
        skip(14 days + 1);
        reg.settle(id);
        assertEq(uint8(reg.getBond(id).state), uint8(IPopperRegistry.BondState.WITHDRAWN));
        assertEq(reg.shareCredits(address(v0), claimant), HALF, "no fee, every share to the claimant");
        assertEq(reg.shareCredits(address(v0), sink), 0);
        assertLe(reg.getBond(id).baselineAssets, MAX_AMOUNT);
    }

    function test_huge_topUpBoundaryAtMaxAmount_exactFitOkOneMoreRejected() public {
        AdvVault v0 = newAdv(0);
        uint256 id = createFor(address(usd), hpParams(address(v0), HALF));
        usd.mint(other, HALF);
        vm.prank(other);
        usd.approve(address(reg), HALF);
        // HALF + HALF == 2^128 > MAX_AMOUNT: rejected
        vm.expectRevert(IPopperRegistry.AmountTooLarge.selector);
        vm.prank(other);
        reg.topUp(id, HALF, 0);
        // HALF + (HALF - 1) == 2^128 - 1 == MAX_AMOUNT: accepted
        vm.prank(other);
        reg.topUp(id, HALF - 1, 0);
        IPopperRegistry.Bond memory b = reg.getBond(id);
        assertEq(b.shares, MAX_AMOUNT);
        assertEq(b.principalAssets, MAX_AMOUNT);
        // and not one wei more
        usd.mint(other, 1);
        vm.prank(other);
        usd.approve(address(reg), 1);
        vm.expectRevert(IPopperRegistry.AmountTooLarge.selector);
        vm.prank(other);
        reg.topUp(id, 1, 0);
        assertEq(reg.getBond(id).shares, MAX_AMOUNT);
    }

    function test_huge_harvestUnderAbsurdValue_cannotHollowTheBond() public {
        AdvVault adv = newAdv(3);
        uint256 id = createAdvBond(adv, PRINCIPAL);
        skip(365 days);
        adv.setCtaFixed(true, 2 ** 255);
        // the skim inside harvest recognises at most one year of allowance; the real shares left cannot cover the
        // reserve for the principal, so nothing is harvestable
        vm.expectRevert(IPopperRegistry.NothingToHarvest.selector);
        vm.prank(claimant);
        reg.harvestYield(id);
        IPopperRegistry.Bond memory b = reg.getBond(id);
        assertEq(reg.shareCredits(address(adv), claimant), 0);
        assertLe(b.baselineAssets, MAX_AMOUNT);
    }

    // ================================================================== (g) fee dodges

    function test_feeDodge_harvestRightAfterSpike_takesOnlyRecognisedYield_feeStillPaid() public {
        uint256 id = createBond(PRINCIPAL);
        skip(1 days);
        vault.simulateYield(PRINCIPAL); // +100% spike
        uint256 cap = 2_739_726_027; // one day of allowance on 1e12
        uint256 fee = 273_972_602;
        uint256 recognised = cap - fee; // 2_465_753_425

        vm.prank(claimant);
        uint256 h = reg.harvestYield(id);

        assertEq(
            reg.shareCredits(address(vault), sink), vault.convertToShares(fee), "fee charged before harvest"
        );
        assertEq(h, vault.convertToShares(recognised));
        assertLe(vault.convertToAssets(h), recognised, "never more than the recognised yield");
        assertApproxEqAbs(vault.convertToAssets(h), recognised, 1);
        IPopperRegistry.Bond memory b = reg.getBond(id);
        // the other ~99.7% of the spike is still inside the bond (slashable), not in the claimant's hands
        assertGt(vault.convertToAssets(b.shares), PRINCIPAL + PRINCIPAL * 99 / 100);
        assertEq(reg.shareCredits(address(vault), claimant), h);
        // a second harvest in the same second has (almost) nothing recognised left: at most rounding dust, worth
        // no more than a couple of asset units, never another slice of the spike
        vm.prank(claimant);
        try reg.harvestYield(id) returns (uint256 h2) {
            assertLe(vault.convertToAssets(h2), 2, "only rounding dust can remain recognised");
        } catch (bytes memory err) {
            assertEq(bytes4(err), IPopperRegistry.NothingToHarvest.selector);
        }
        assertGt(vault.convertToAssets(reg.getBond(id).shares), PRINCIPAL + PRINCIPAL * 99 / 100);
        assertLe(vault.convertToAssets(reg.shareCredits(address(vault), claimant)), recognised);
    }

    function test_feeDodge_repeatedSkimNeverDoubleCharges() public {
        uint256 id = createBond(PRINCIPAL);
        skip(365 days);
        vault.simulateYield(100_000 * ONE);
        reg.skimYield(id);
        uint256 feeAfterFirst = reg.shareCredits(address(vault), sink);
        assertGt(feeAfterFirst, 0);
        uint256[4] memory gaps = [uint256(0), 1 hours, 1 days, 30 days];
        for (uint256 i; i < 40; ++i) {
            skip(gaps[i % 4]);
            reg.skimYield(id);
            assertEq(
                reg.shareCredits(address(vault), sink), feeAfterFirst, "no further charge without new yield"
            );
        }
        // fee value is 10% of the yield, once
        assertApproxEqAbs(vault.convertToAssets(feeAfterFirst), 10_000 * ONE, 3);
    }

    function test_feeDodge_gradualYield_eachStepChargesTenPercentOfThatStepOnly() public {
        uint256 id = createBond(PRINCIPAL);
        for (uint256 m; m < 12; ++m) {
            skip(30 days);
            vault.simulateYield(vault.totalAssets() / 100); // +1% per month
            IPopperRegistry.Bond memory b = reg.getBond(id);
            uint256 y = vault.convertToAssets(b.shares) - b.baselineAssets; // yield since the mark
            uint256 feeBefore = reg.shareCredits(address(vault), sink);
            reg.skimYield(id);
            uint256 feeValue = vault.convertToAssets(reg.shareCredits(address(vault), sink) - feeBefore);
            assertApproxEqAbs(feeValue, y / 10, 3, "10% of this step's yield");
            // immediately again: nothing
            uint256 feeNow = reg.shareCredits(address(vault), sink);
            reg.skimYield(id);
            assertEq(reg.shareCredits(address(vault), sink), feeNow);
        }
    }

    function test_feeDodge_topUpCannotResetBaseline_pendingFeeStillOwedAtScale() public {
        uint256 a = createBond(PRINCIPAL);
        uint256 c = createBond(PRINCIPAL); // control: identical, never topped up
        skip(365 days);
        vault.simulateYield(200_000 * ONE); // +10% across both bonds
        uint256 extra = PRINCIPAL / 2;
        usd.mint(claimant, extra);
        vm.startPrank(claimant);
        usd.approve(address(reg), extra);
        reg.topUp(a, extra, 0); // top-up first charges the pending fee, then adds principal
        vm.stopPrank();
        uint256 feeA1 = reg.shareCredits(address(vault), sink);
        reg.skimYield(c);
        uint256 feeC1 = reg.shareCredits(address(vault), sink) - feeA1;
        assertGt(feeA1, 0);
        assertEq(feeA1, feeC1, "same pending yield => same fee, top-up did not dodge it");

        // top-up adds equal value to shares and mark: the unrecognised excess is untouched
        IPopperRegistry.Bond memory ba = reg.getBond(a);
        uint256 curA = vault.convertToAssets(ba.shares);
        assertLe(curA > ba.baselineAssets ? curA - ba.baselineAssets : 0, 3, "no stale yield left unpriced");

        // another +10% year later: each bond owes 10% of ITS OWN yield, so the fee ratio equals the value ratio
        // (the topped-up bond holds the control's value plus the 0.5e12 it added)
        skip(365 days);
        vault.simulateYield(vault.totalAssets() / 10);
        uint256 ratio = vault.convertToAssets(reg.getBond(a).shares) * 1e18
            / vault.convertToAssets(reg.getBond(c).shares);
        assertGt(ratio, 1.4e18);
        assertLt(ratio, 1.5e18);
        uint256 s0 = reg.shareCredits(address(vault), sink);
        reg.skimYield(a);
        uint256 feeA2 = reg.shareCredits(address(vault), sink) - s0;
        uint256 s1 = reg.shareCredits(address(vault), sink);
        reg.skimYield(c);
        uint256 feeC2 = reg.shareCredits(address(vault), sink) - s1;
        assertApproxEqRel(feeA2, feeC2 * ratio / 1e18, 1e13, "fee scales with the bond's value, no reset");
    }

    function test_feeDodge_unrecognisedExcessStillOwesFeeAtSettle() public {
        uint256 id = createBond(PRINCIPAL);
        skip(1 days);
        vault.simulateYield(PRINCIPAL); // big spike, only a day's allowance is recognised now
        vm.prank(claimant);
        reg.harvestYield(id);
        uint256 feeAfterHarvest = reg.shareCredits(address(vault), sink);
        vm.prank(claimant);
        reg.initiateUnbond(id);
        skip(14 days + 1);
        reg.settle(id); // tolerant final skim recognises 14 more days of allowance: fee on the carried-over excess
        assertGt(
            reg.shareCredits(address(vault), sink), feeAfterHarvest, "excess still owes its fee at settle"
        );
        // allowance beyond the cap at settle is forgone (documented D21): claimant keeps the rest of the spike
        assertGt(
            vault.convertToAssets(reg.shareCredits(address(vault), claimant)), PRINCIPAL + PRINCIPAL * 9 / 10
        );
    }

    function test_feeDodge_highWaterMark_drawdownAndRecoveryPayNothing() public {
        uint256 id = createBond(PRINCIPAL);
        skip(365 days);
        vault.simulateYield(100_000 * ONE);
        reg.skimYield(id);
        uint256 feeFirst = reg.shareCredits(address(vault), sink);
        uint256 mark = reg.getBond(id).baselineAssets;
        // drawdown below the mark, then recovery back to it: no fee on the recovery
        vault.simulateLoss(150_000 * ONE);
        skip(365 days);
        reg.skimYield(id);
        assertEq(reg.shareCredits(address(vault), sink), feeFirst);
        vault.simulateYield(150_000 * ONE);
        skip(365 days);
        uint256 cur = vault.convertToAssets(reg.getBond(id).shares);
        assertLe(cur, mark + 3, "recovered to (not above) the old mark");
        reg.skimYield(id);
        assertEq(
            reg.shareCredits(address(vault), sink),
            feeFirst,
            "recovery to the old high-water mark pays no fee"
        );
        assertEq(reg.getBond(id).baselineAssets, mark, "mark never moves down");
    }

    // ================================================================== (h) pinned economics (design section 9)

    function test_economics_insiderSelfSlash_costIsExactlySinkFeePlusTrancheBurn() public {
        IPopperRegistry.CreateParams memory cp = hpParams(address(vault), PRINCIPAL);
        cp.trancheBps = 1500;
        uint256 id = createFor(address(usd), cp);
        address burner = makeAddr("burner");
        vm.deal(burner, 1 ether);
        uint256 ethBefore = burner.balance;

        bytes32 h = commit(id, burner, PROOF, SALT);
        skip(MAT);
        reveal(id, burner, PROOF, SALT);
        assertEq(reg.getCommit(burner, h).committedAt, 0);

        // 3% to the sink, 15% burned, 82% back to the burner: literal share counts for 1e15 shares
        assertEq(reg.shareCredits(address(vault), sink), 30_000_000_000_000);
        assertEq(reg.shareCredits(address(vault), BURN), 150_000_000_000_000);
        assertEq(reg.shareCredits(address(vault), burner), 820_000_000_000_000);

        // burner sweeps the loot back to the claimant
        vm.startPrank(burner);
        reg.withdrawShares(address(vault), claimant, 820_000_000_000_000);
        reg.withdrawEth(burner, 0.01 ether);
        vm.stopPrank();
        assertEq(burner.balance, ethBefore, "commit deposit is a pure round trip");
        assertApproxEqAbs(vault.convertToAssets(vault.balanceOf(claimant)), 820_000 * ONE, 1);
        // net cost to the claimant: 180_000 of 1_000_000 units = 18% (3% sink fee + 15% burn)
        assertApproxEqAbs(PRINCIPAL - vault.convertToAssets(vault.balanceOf(claimant)), 180_000 * ONE, 1);

        // the burn is real: nobody can withdraw the burned credit
        vm.expectRevert(IPopperRegistry.InsufficientCredit.selector);
        vm.prank(other);
        reg.withdrawShares(address(vault), other, 1);
        assertEq(reg.shareCredits(address(vault), BURN), 150_000_000_000_000);
    }

    function test_economics_insiderSelfSlash_noTranche_costIsThreePercent() public {
        uint256 id = createBond(PRINCIPAL); // trancheBps == 0
        address burner = makeAddr("burner");
        vm.deal(burner, 1 ether);
        commit(id, burner, PROOF, SALT);
        skip(MAT);
        reveal(id, burner, PROOF, SALT);
        assertEq(reg.shareCredits(address(vault), sink), 30_000_000_000_000);
        assertEq(reg.shareCredits(address(vault), BURN), 0);
        assertEq(reg.shareCredits(address(vault), burner), 970_000_000_000_000);
    }

    function test_economics_standingCommit_insiderFrontRunsHonestHunter_costStillExactlyFeePlusTranche()
        public
    {
        IPopperRegistry.CreateParams memory cp = hpParams(address(vault), PRINCIPAL);
        cp.trancheBps = 1500;
        uint256 id = createFor(address(usd), cp);
        address burner = makeAddr("burner");
        vm.deal(burner, 1 ether);
        uint256 burnerEth = burner.balance;
        uint256 hunterEth = hunter.balance;

        // the claimant parks a standing commit through a burner right after creation...
        bytes32 hB = commit(id, burner, PROOF, SALT);
        skip(1 hours);
        // ...an honest hunter later finds the proof and commits
        bytes32 hH = commit(id, hunter, PROOF, bytes32(uint256(99)));
        skip(MAT);
        // both are mature; the burner's reveal lands first in the block (insider reacts to the mempool)
        reveal(id, burner, PROOF, SALT);
        revealExpectRevert(IPopperRegistry.NotSlashable.selector, id, hunter, PROOF, bytes32(uint256(99)));

        // the honest hunter lost the bounty but not their deposit: refunded because the bond closed in their window
        reg.resolveCommit(id, hunter, hH);
        assertEq(reg.ethCredits(hunter), 0.01 ether);
        assertEq(reg.shareCredits(address(vault), hunter), 0);
        vm.prank(hunter);
        reg.withdrawEth(hunter, 0.01 ether);
        assertEq(hunter.balance, hunterEth, "no net ETH loss for the beaten hunter");

        // the claimant's cost is the same exact 18% as an uncontested self-slash
        assertEq(reg.shareCredits(address(vault), sink), 30_000_000_000_000);
        assertEq(reg.shareCredits(address(vault), BURN), 150_000_000_000_000);
        assertEq(reg.shareCredits(address(vault), burner), 820_000_000_000_000);
        vm.startPrank(burner);
        reg.withdrawEth(burner, 0.01 ether);
        vm.stopPrank();
        assertEq(burner.balance, burnerEth, "standing-commit deposit round-trips");
        assertEq(reg.getCommit(burner, hB).committedAt, 0);
    }

    function test_economics_standingCommit_hunterRevealsFirst_claimantLosesEverything() public {
        uint256 id = createBond(PRINCIPAL);
        address burner = makeAddr("burner");
        vm.deal(burner, 1 ether);
        bytes32 hB = commit(id, burner, PROOF, SALT);
        skip(1 hours);
        commit(id, hunter, PROOF, bytes32(uint256(99)));
        skip(MAT);
        reveal(id, hunter, PROOF, bytes32(uint256(99))); // the real hunter wins the race this time
        assertEq(reg.shareCredits(address(vault), hunter), 970_000_000_000_000);
        assertEq(
            reg.shareCredits(address(vault), burner),
            0,
            "the standing commit gives no right without winning the race"
        );
        reg.resolveCommit(id, burner, hB);
        assertEq(reg.ethCredits(burner), 0.01 ether, "and its deposit is refunded, not forfeited");
    }

    // ================================================================== (i) hostile ETH / share recipients

    function test_sweepEth_feeSinkRevertsOnReceive_EthTransferFailed_creditIntact_thenPulledElsewhere()
        public
    {
        RevertingReceiver rr = new RevertingReceiver();
        PopperRegistry reg2 = newRegistry(address(rr));
        IPopperRegistry.CreateParams memory cp = hpParams(address(vault), PRINCIPAL);
        usd.mint(claimant, PRINCIPAL);
        vm.prank(claimant);
        usd.approve(address(reg2), PRINCIPAL);
        vm.prank(claimant);
        reg2.createBond(cp);
        // sink address acts as hunter to accrue an ETH credit
        vm.deal(address(rr), 1 ether);
        bytes32 h = reg2.commitHashOf(1, address(rr), keccak256(PROOF), SALT);
        vm.prank(address(rr));
        reg2.commitChallenge{value: 0.01 ether}(1, h);
        skip(MAT);
        vm.prank(address(rr));
        reg2.revealAndFalsify(1, PROOF, SALT);
        assertEq(reg2.ethCredits(address(rr)), 0.01 ether);

        vm.expectRevert(IPopperRegistry.EthTransferFailed.selector);
        reg2.sweepEth();
        assertEq(reg2.ethCredits(address(rr)), 0.01 ether, "credit intact");
        assertEq(address(reg2).balance, 0.01 ether, "ETH intact");
        // the sink can still pull to another address
        vm.prank(address(rr));
        reg2.withdrawEth(other, 0.01 ether);
        assertEq(reg2.ethCredits(address(rr)), 0);
    }

    function test_sweepFees_shareTokenBlocksTheSink_reverts_creditIntact_sinkPullsElsewhere() public {
        AdvVault adv = newAdv(3);
        uint256 id = createAdvBond(adv, PRINCIPAL);
        falsify(id, hunter, PROOF, SALT);
        uint256 fee = SHARES * 300 / 10_000;
        adv.setShareTokenQuirks(0, 0, 0, sink); // token refuses to send to the fee sink
        vm.expectRevert(bytes("blocked"));
        reg.sweepFees(address(adv));
        assertEq(reg.shareCredits(address(adv), sink), fee, "credit intact after the failed push");
        vm.prank(sink);
        reg.withdrawShares(address(adv), other, fee); // the sink picks a different destination
        assertEq(adv.balanceOf(other), fee);
        assertEq(reg.shareCredits(address(adv), sink), 0);
    }

    function test_withdrawEth_gasBurningReceiver_revertsEthTransferFailed_creditIntact() public {
        uint256 id = createBond(PRINCIPAL);
        falsify(id, hunter, PROOF, SALT);
        GasBurnReceiver gb = new GasBurnReceiver();
        vm.prank(hunter);
        (bool ok, bytes memory ret) =
            address(reg).call{gas: 600_000}(abi.encodeCall(reg.withdrawEth, (address(gb), 0.01 ether)));
        assertFalse(ok);
        assertEq(
            bytes4(ret), IPopperRegistry.EthTransferFailed.selector, "63/64 leaves enough to revert cleanly"
        );
        assertEq(reg.ethCredits(hunter), 0.01 ether);
    }

    // ================================================================== (j) every credit is withdrawable exactly once

    function test_ledger_everyCreditWithdrawableOnce_registryEndsHoldingOnlyBurn() public {
        // bond 1: settled with yield (claimant + sink credits); bond 2: falsified w/ tranche (hunter, sink, burn);
        // bond 3: harvested; commits refunded and forfeited on the side.
        AdvVault adv = newAdv(3);
        uint256 b1 = createAdvBond(adv, PRINCIPAL);
        IPopperRegistry.CreateParams memory cp = hpParams(address(adv), PRINCIPAL);
        cp.trancheBps = 700;
        uint256 b2 = createFor(address(usd), cp);
        uint256 b3 = createAdvBond(adv, PRINCIPAL);

        skip(365 days);
        adv.simulateYield(300_000 * ONE);
        vm.prank(claimant);
        reg.harvestYield(b3);
        bytes32 hLose = commit(b2, other, "junk", SALT);
        falsify(b2, hunter, PROOF, SALT);
        bytes32 hForfeit = commit(b1, other, "junk2", SALT);
        vm.prank(claimant);
        reg.initiateUnbond(b1);
        skip(14 days + WIN + MAT + 1);
        reg.settle(b1);
        reg.resolveCommit(b2, other, hLose); // refund
        reg.resolveCommit(b1, other, hForfeit); // closed after its window: burn

        address[5] memory who = [claimant, hunter, sink, other, BURN];
        // pull every share credit
        for (uint256 i; i < 4; ++i) {
            uint256 c = reg.shareCredits(address(adv), who[i]);
            if (c == 0) continue;
            vm.prank(who[i]);
            reg.withdrawShares(address(adv), who[i], c);
            assertEq(adv.balanceOf(who[i]), c);
            vm.expectRevert(IPopperRegistry.InsufficientCredit.selector);
            vm.prank(who[i]);
            reg.withdrawShares(address(adv), who[i], 1);
        }
        // pull every ETH credit
        for (uint256 i; i < 4; ++i) {
            uint256 c = reg.ethCredits(who[i]);
            if (c == 0) continue;
            vm.prank(who[i]);
            reg.withdrawEth(who[i], c);
            vm.expectRevert(IPopperRegistry.InsufficientCredit.selector);
            vm.prank(who[i]);
            reg.withdrawEth(who[i], 1);
        }
        vm.expectRevert(IPopperRegistry.ZeroAmount.selector);
        reg.sweepFees(address(adv));
        vm.expectRevert(IPopperRegistry.ZeroAmount.selector);
        reg.sweepEth();

        // conservation: the registry holds exactly the burned credit plus the still-live bond's shares
        assertGt(reg.shareCredits(address(adv), BURN), 0);
        assertEq(
            adv.balanceOf(address(reg)),
            reg.shareCredits(address(adv), BURN) + reg.getBond(b3).shares,
            "shares: burn + live bond only"
        );
        assertEq(reg.getBond(b1).shares + reg.getBond(b2).shares, 0);
        assertEq(address(reg).balance, reg.ethCredits(BURN), "ETH: only the forfeited deposit remains");
        assertEq(reg.ethCredits(BURN), 0.01 ether);
    }

    function test_ledger_creditsArePerAccountPerVault_noCrossTalk() public {
        AdvVault v2 = newAdv(3);
        uint256 id1 = createBond(PRINCIPAL);
        uint256 id2 = createAdvBond(v2, PRINCIPAL);
        falsify(id1, hunter, PROOF, SALT);
        falsify(id2, other, PROOF, bytes32(uint256(5)));
        assertGt(reg.shareCredits(address(vault), hunter), 0);
        assertEq(reg.shareCredits(address(v2), hunter), 0);
        vm.expectRevert(IPopperRegistry.InsufficientCredit.selector);
        vm.prank(hunter);
        reg.withdrawShares(address(v2), hunter, 1);
        vm.expectRevert(IPopperRegistry.InsufficientCredit.selector);
        vm.prank(other);
        reg.withdrawShares(address(vault), other, 1);
    }
}
