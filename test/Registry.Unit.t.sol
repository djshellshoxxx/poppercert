// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {AdvBase, IToken} from "./mocks/adv/AdvHelpers.sol";
import {AdvVault} from "./mocks/adv/AdvVault.sol";
import {AdvAsset} from "./mocks/adv/AdvAsset.sol";
import {FailMode} from "./mocks/adv/Misbehave.sol";
import {MisbehavingVerifier} from "./mocks/adv/AdvVerifiers.sol";
import {RevertingReceiver} from "./mocks/adv/AdvReceivers.sol";
import {SafeCallsHarness} from "./mocks/adv/SafeCallsHarness.sol";
import {PopperRegistry} from "../src/PopperRegistry.sol";
import {IPopperRegistry} from "../src/interfaces/IPopperRegistry.sol";
import {SafeCalls} from "../src/libraries/SafeCalls.sol";
import {IERC4626} from "@openzeppelin/contracts/interfaces/IERC4626.sol";

/// @dev Unit suite: every constant, every custom error of IPopperRegistry (exact selector), every external function's
///      success path and every event. Error -> test map (grep the selector to find it):
///        ZeroAmount, ZeroAddress, NotAContract, ClaimParamsTooLarge, UnbondingPeriodOutOfRange, TrancheOutOfRange,
///        CommitDepositOutOfRange, AssetIsVault, AssetMismatch, AssetTransferMismatch, ShareAccountingMismatch,
///        AmountTooLarge, DepositLossTooHigh, DelegatedVerifier, SlippageExceeded, VaultCallFailed, WrongState,
///        NotClaimant, NothingToHarvest, NotYetWithdrawable, NotSlashable, WrongDeposit, CommitExists, NoSuchCommit,
///        CommitNotMature, RevealWindowClosed, CommitStillLive, VerifierCodeChanged, VerifierCallFailed,
///        NotFalsified, InsufficientCredit, EthTransferFailed, SafeCalls.InsufficientGas.
///      There is deliberately no NoSuchBond error: a never-created bond id has state NONE, so operations revert with
///      WrongState / NotSlashable / NoSuchCommit (see test_nonexistentBond_revertsWithStateErrors).
contract RegistryUnitTest is AdvBase {
    uint256 internal constant MAX_AMOUNT = type(uint128).max;

    // ================================================================== constants and constructor

    function test_constants_pinned() public view {
        assertEq(reg.YIELD_FEE_BPS(), 1000);
        assertEq(reg.SLASH_FEE_BPS(), 300);
        assertEq(reg.MAX_TRANCHE_BPS(), 1500);
        assertEq(reg.MAX_YIELD_BPS_PER_YEAR(), 10_000);
        assertEq(reg.MAX_DEPOSIT_LOSS_BPS(), 100);
        assertEq(reg.MIN_UNBONDING(), 14 days);
        assertEq(reg.MAX_UNBONDING(), 365 days);
        assertEq(reg.COMMIT_MATURITY(), 10 minutes);
        assertEq(reg.REVEAL_WINDOW(), 24 hours);
        assertEq(reg.MAX_CLAIM_PARAMS(), 2048);
        assertEq(reg.VAULT_VIEW_GAS(), 500_000);
        assertEq(reg.VERIFIER_GAS(), 300_000);
        assertEq(reg.MAX_AMOUNT(), type(uint128).max);
        assertEq(reg.BURN_ADDRESS(), 0x000000000000000000000000000000000000dEaD);
    }

    function test_constructor_setsImmutables() public view {
        assertEq(reg.FEE_SINK(), sink);
        assertEq(reg.MIN_COMMIT_DEPOSIT(), MIN_DEP);
        assertEq(reg.MAX_COMMIT_DEPOSIT(), MAX_DEP);
        assertEq(reg.bondCount(), 0);
    }

    function test_constructor_revertsZeroFeeSink() public {
        vm.expectRevert(IPopperRegistry.ZeroAddress.selector);
        new PopperRegistry(address(0), MIN_DEP, MAX_DEP);
    }

    function test_constructor_revertsBadDepositBounds() public {
        vm.expectRevert(IPopperRegistry.CommitDepositOutOfRange.selector);
        new PopperRegistry(sink, 0, MAX_DEP); // min == 0
        vm.expectRevert(IPopperRegistry.CommitDepositOutOfRange.selector);
        new PopperRegistry(sink, 2, 1); // max < min
        vm.expectRevert(IPopperRegistry.CommitDepositOutOfRange.selector);
        new PopperRegistry(sink, 1, uint256(type(uint96).max) + 1); // max > uint96
    }

    function test_constructor_acceptsEdgeBounds() public {
        PopperRegistry a = new PopperRegistry(sink, 1, 1);
        assertEq(a.MIN_COMMIT_DEPOSIT(), 1);
        assertEq(a.MAX_COMMIT_DEPOSIT(), 1);
        PopperRegistry b = new PopperRegistry(sink, 1, type(uint96).max);
        assertEq(b.MAX_COMMIT_DEPOSIT(), type(uint96).max);
    }

    function test_noReceiveOrFallback_directEthReverts() public {
        (bool ok,) = address(reg).call{value: 1 wei}("");
        assertFalse(ok);
        (ok,) = address(reg).call{value: 0}(hex"deadbeef");
        assertFalse(ok);
        assertEq(address(reg).balance, 0);
    }

    // ================================================================== createBond: success

    function test_createBond_success_storesAllFieldsAndEmits() public {
        IPopperRegistry.CreateParams memory cp = hpParams(address(vault), PRINCIPAL);
        cp.trancheBps = 1500;
        cp.unbondingPeriod = 30 days;
        cp.commitDepositWei = uint96(0.05 ether);
        cp.minShares = SHARES; // exactly the shares minted: `received >= minShares` must pass
        prep(address(usd), address(reg), cp);

        vm.expectEmit(true, true, true, true, address(reg));
        emit IPopperRegistry.BondCreated(
            1,
            claimant,
            address(vault),
            address(verifier),
            address(verifier).codehash,
            keccak256("spec"),
            30 days,
            1500,
            uint96(0.05 ether),
            address(usd),
            PRINCIPAL,
            SHARES
        );
        vm.expectEmit(true, false, false, true, address(reg));
        emit IPopperRegistry.BondMetadata(1, cp.claimParams, "ipfs://spec");
        vm.prank(claimant);
        uint256 id = reg.createBond(cp);

        assertEq(id, 1);
        assertEq(reg.bondCount(), 1);
        IPopperRegistry.Bond memory b = reg.getBond(id);
        assertEq(b.claimant, claimant);
        assertEq(uint8(b.state), uint8(IPopperRegistry.BondState.ACTIVE));
        assertEq(b.createdAt, T0);
        assertEq(b.unbondReadyAt, 0);
        assertEq(b.unbondingPeriod, 30 days);
        assertEq(b.holdUntil, 0);
        assertEq(b.challengeDeadline, 0);
        assertEq(b.scdCheckpoint, T0);
        assertEq(b.closedAt, 0);
        assertEq(b.lastSkimAt, T0);
        assertEq(b.trancheBps, 1500);
        assertEq(address(b.vault), address(vault));
        assertEq(address(b.verifier), address(verifier));
        assertEq(b.asset, address(usd));
        assertEq(b.commitDepositWei, 0.05 ether);
        assertEq(b.verifierCodehash, address(verifier).codehash);
        assertEq(b.specHash, keccak256("spec"));
        assertEq(b.shares, SHARES);
        assertEq(b.principalAssets, PRINCIPAL);
        assertEq(b.baselineAssets, PRINCIPAL);
        assertEq(b.scdAccum, 0);
        assertEq(b.claimParams, cp.claimParams);

        assertEq(usd.balanceOf(claimant), 0, "claimant paid in full");
        assertEq(usd.balanceOf(address(vault)), PRINCIPAL, "assets went into the vault");
        assertEq(usd.balanceOf(address(reg)), 0, "registry never keeps the underlying");
        assertEq(usd.allowance(address(reg), address(vault)), 0, "no allowance left behind");
        assertEq(vault.balanceOf(address(reg)), SHARES);
    }

    function test_createBond_idsAreSequentialAndIndependent() public {
        uint256 a = createBond(PRINCIPAL);
        uint256 b = createBond(PRINCIPAL / 2);
        assertEq(a, 1);
        assertEq(b, 2);
        assertEq(reg.getBond(a).shares, SHARES);
        assertEq(reg.getBond(b).shares, SHARES / 2);
        assertEq(reg.bondCount(), 2);
    }

    // ================================================================== createBond: every revert

    function test_createBond_revertsZeroAmount() public {
        createExpectRevert(IPopperRegistry.ZeroAmount.selector, hpParams(address(vault), 0));
    }

    function test_createBond_amountTooLarge_boundaryAtMaxAmount() public {
        // one past 2^128-1 is rejected before anything else is looked at
        createExpectRevert(IPopperRegistry.AmountTooLarge.selector, hpParams(address(vault), MAX_AMOUNT + 1));
        // the extreme value is rejected before any token is touched (so no mint/approve is needed)
        vm.expectRevert(IPopperRegistry.AmountTooLarge.selector);
        vm.prank(claimant);
        reg.createBond(hpParams(address(vault), type(uint256).max));
    }

    function test_createBond_amountTooLarge_whenVaultValueOrSharesExceedMax() public {
        // exactly 2^128-1 assets on an offset-0 vault is representable and must be accepted
        AdvVault v0 = newAdv(0);
        uint256 id = createFor(address(usd), hpParams(address(v0), MAX_AMOUNT));
        IPopperRegistry.Bond memory b = reg.getBond(id);
        assertEq(b.shares, MAX_AMOUNT);
        assertEq(b.principalAssets, MAX_AMOUNT);
        assertEq(b.baselineAssets, MAX_AMOUNT);
        // an offset-3 vault mints 1000 shares per asset, so the same deposit overflows the share cap
        createExpectRevert(IPopperRegistry.AmountTooLarge.selector, hpParams(address(vault), MAX_AMOUNT));
    }

    function test_createBond_revertsNotAContract_vaultOrVerifier() public {
        address eoa = makeAddr("eoa");
        createExpectRevert(
            IPopperRegistry.NotAContract.selector, paramsFor(eoa, address(verifier), PRINCIPAL)
        );
        createExpectRevert(
            IPopperRegistry.NotAContract.selector, paramsFor(address(0), address(verifier), PRINCIPAL)
        );
        createExpectRevert(IPopperRegistry.NotAContract.selector, paramsFor(address(vault), eoa, PRINCIPAL));
        createExpectRevert(
            IPopperRegistry.NotAContract.selector, paramsFor(address(vault), address(0), PRINCIPAL)
        );
    }

    function test_createBond_claimParamsLength_2048Ok_2049Rejected() public {
        IPopperRegistry.CreateParams memory cp = hpParams(address(vault), PRINCIPAL);
        cp.claimParams = new bytes(2049);
        createExpectRevert(IPopperRegistry.ClaimParamsTooLarge.selector, cp);

        cp.claimParams = new bytes(2048);
        uint256 id = createFor(address(usd), cp);
        assertEq(reg.getBond(id).claimParams.length, 2048);

        cp.claimParams = ""; // empty claim params are the core's business only in so far as they fit
        id = createFor(address(usd), cp);
        assertEq(reg.getBond(id).claimParams.length, 0);
    }

    function test_createBond_unbondingBounds_exactAndOnePast() public {
        IPopperRegistry.CreateParams memory cp = hpParams(address(vault), PRINCIPAL);
        cp.unbondingPeriod = uint40(14 days - 1);
        createExpectRevert(IPopperRegistry.UnbondingPeriodOutOfRange.selector, cp);
        cp.unbondingPeriod = 0;
        createExpectRevert(IPopperRegistry.UnbondingPeriodOutOfRange.selector, cp);
        cp.unbondingPeriod = uint40(365 days + 1);
        createExpectRevert(IPopperRegistry.UnbondingPeriodOutOfRange.selector, cp);
        cp.unbondingPeriod = type(uint40).max;
        createExpectRevert(IPopperRegistry.UnbondingPeriodOutOfRange.selector, cp);

        cp.unbondingPeriod = uint40(14 days);
        assertEq(reg.getBond(createFor(address(usd), cp)).unbondingPeriod, 14 days);
        cp.unbondingPeriod = uint40(365 days);
        assertEq(reg.getBond(createFor(address(usd), cp)).unbondingPeriod, 365 days);
    }

    function test_createBond_trancheBounds_0_1500_1501() public {
        IPopperRegistry.CreateParams memory cp = hpParams(address(vault), PRINCIPAL);
        cp.trancheBps = 1501;
        createExpectRevert(IPopperRegistry.TrancheOutOfRange.selector, cp);
        cp.trancheBps = type(uint16).max;
        createExpectRevert(IPopperRegistry.TrancheOutOfRange.selector, cp);

        cp.trancheBps = 0;
        assertEq(reg.getBond(createFor(address(usd), cp)).trancheBps, 0);
        cp.trancheBps = 1500;
        assertEq(reg.getBond(createFor(address(usd), cp)).trancheBps, 1500);
    }

    function test_createBond_commitDepositBounds_underAtOver() public {
        IPopperRegistry.CreateParams memory cp = hpParams(address(vault), PRINCIPAL);
        cp.commitDepositWei = uint96(MIN_DEP - 1);
        createExpectRevert(IPopperRegistry.CommitDepositOutOfRange.selector, cp);
        cp.commitDepositWei = 0;
        createExpectRevert(IPopperRegistry.CommitDepositOutOfRange.selector, cp);
        cp.commitDepositWei = uint96(MAX_DEP + 1);
        createExpectRevert(IPopperRegistry.CommitDepositOutOfRange.selector, cp);
        cp.commitDepositWei = type(uint96).max;
        createExpectRevert(IPopperRegistry.CommitDepositOutOfRange.selector, cp);

        cp.commitDepositWei = uint96(MIN_DEP);
        assertEq(reg.getBond(createFor(address(usd), cp)).commitDepositWei, MIN_DEP);
        cp.commitDepositWei = uint96(MAX_DEP);
        assertEq(reg.getBond(createFor(address(usd), cp)).commitDepositWei, MAX_DEP);
    }

    function test_createBond_revertsDelegatedVerifier_eip7702Designator() public {
        address del = makeAddr("delegated");
        vm.etch(del, abi.encodePacked(hex"ef0100", address(0x1234))); // 23 bytes
        assertEq(del.code.length, 23);
        createExpectRevert(
            IPopperRegistry.DelegatedVerifier.selector, paramsFor(address(vault), del, PRINCIPAL)
        );
    }

    function test_createBond_notDelegated_nearMissesAreAccepted() public {
        // Foundry refuses to etch an ef0100-prefixed blob that is not exactly 23 bytes, so the near misses are:
        // a 24-byte code with the designator NOT at the start, and a 23-byte code that does not start with it.
        address a = makeAddr("notDelegatedA");
        vm.etch(a, abi.encodePacked(hex"60", address(0x1234), hex"ef0100"));
        address d = makeAddr("notDelegatedD");
        vm.etch(d, abi.encodePacked(hex"60", address(0x1234), bytes2(0)));
        assertEq(a.code.length, 24);
        assertEq(d.code.length, 23);
        address[2] memory vs = [a, d];
        for (uint256 i; i < vs.length; ++i) {
            uint256 id = createFor(address(usd), paramsFor(address(vault), vs[i], 1 * ONE));
            assertEq(address(reg.getBond(id).verifier), vs[i]);
        }
    }

    function test_createBond_revertsAssetIsVault() public {
        AdvVault adv = newAdv(3);
        adv.setAssetOverride(address(adv));
        createExpectRevert(IPopperRegistry.AssetIsVault.selector, hpParams(address(adv), PRINCIPAL));
    }

    function test_createBond_revertsVaultCallFailed_assetView() public {
        AdvVault adv = newAdv(3);
        FailMode[7] memory modes = [
            FailMode.REVERT,
            FailMode.SHORT_31,
            FailMode.LONG_64,
            FailMode.EMPTY,
            FailMode.WORD_ZERO, // asset() == address(0)
            FailMode.WORD_MAX, // not a canonical address word
            FailMode.BOMB
        ];
        for (uint256 i; i < modes.length; ++i) {
            adv.setFail(adv.BIT_ASSET(), modes[i]);
            createExpectRevert(IPopperRegistry.VaultCallFailed.selector, hpParams(address(adv), PRINCIPAL));
        }
    }

    function test_createBond_revertsVaultCallFailed_valueView() public {
        AdvVault adv = newAdv(3);
        adv.setFail(adv.BIT_CTA(), FailMode.REVERT); // convertToAssets(received) after the deposit
        createExpectRevert(IPopperRegistry.VaultCallFailed.selector, hpParams(address(adv), PRINCIPAL));
        assertEq(reg.bondCount(), 0, "revert rolled the whole creation back");
        assertEq(usd.balanceOf(address(adv)), 0, "deposit rolled back too");
    }

    function test_createBond_revertsSlippageExceeded() public {
        IPopperRegistry.CreateParams memory cp = hpParams(address(vault), PRINCIPAL);
        cp.minShares = SHARES + 1;
        createExpectRevert(IPopperRegistry.SlippageExceeded.selector, cp);
        cp.minShares = SHARES;
        assertEq(reg.getBond(createFor(address(usd), cp)).shares, SHARES);
    }

    function test_createBond_revertsSlippageExceeded_whenZeroSharesMinted() public {
        AdvVault adv = newAdv(3);
        adv.setEntryFeeBps(10_000); // vault keeps 100%: mints nothing
        createExpectRevert(IPopperRegistry.SlippageExceeded.selector, hpParams(address(adv), PRINCIPAL));
    }

    function test_createBond_revertsShareAccountingMismatch_whenDepositLiesAboutReturn() public {
        AdvVault adv = newAdv(3);
        adv.setDepositReturnDelta(1); // claims one more share than it minted
        createExpectRevert(
            IPopperRegistry.ShareAccountingMismatch.selector, hpParams(address(adv), PRINCIPAL)
        );
        adv.setDepositReturnDelta(-1); // claims one fewer
        createExpectRevert(
            IPopperRegistry.ShareAccountingMismatch.selector, hpParams(address(adv), PRINCIPAL)
        );
        adv.setDepositReturnDelta(0);
        assertEq(reg.getBond(createFor(address(usd), hpParams(address(adv), PRINCIPAL))).shares, SHARES);
    }

    function test_createBond_depositLoss_exactlyOnePercentOk_beyondRejected() public {
        AdvVault adv = newAdv(3);
        adv.setEntryFeeBps(101); // 1.01% entry fee: more than MAX_DEPOSIT_LOSS_BPS
        createExpectRevert(IPopperRegistry.DepositLossTooHigh.selector, hpParams(address(adv), PRINCIPAL));
        adv.setEntryFeeBps(200);
        createExpectRevert(IPopperRegistry.DepositLossTooHigh.selector, hpParams(address(adv), PRINCIPAL));

        adv.setEntryFeeBps(100); // exactly 1%: allowed, and principal is booked at the REALISED value
        uint256 id = createFor(address(usd), hpParams(address(adv), PRINCIPAL));
        IPopperRegistry.Bond memory b = reg.getBond(id);
        assertEq(b.principalAssets, PRINCIPAL * 99 / 100, "principal booked at what the vault credited");
        assertEq(b.baselineAssets, PRINCIPAL * 99 / 100);
        assertEq(b.shares, PRINCIPAL * 99 / 100 * 1000);
    }

    function test_createBond_revertsAssetTransferMismatch_feeOnTransferAsset() public {
        AdvAsset fot = new AdvAsset("Taxed", "TAX", 6);
        fot.setTaxBps(100);
        AdvVault adv = new AdvVault(address(fot), 6, 3);
        IPopperRegistry.CreateParams memory cp = hpParams(address(adv), PRINCIPAL);
        prep(address(fot), address(reg), cp);
        vm.expectRevert(IPopperRegistry.AssetTransferMismatch.selector);
        vm.prank(claimant);
        reg.createBond(cp);
        // and with no tax the same setup works
        fot.setTaxBps(0);
        vm.prank(claimant);
        assertEq(reg.getBond(reg.createBond(cp)).shares, SHARES);
    }

    // ================================================================== topUp

    function test_topUp_anyonePays_creditsBond_emits_accruesScdFirst() public {
        uint256 id = createBond(PRINCIPAL);
        skip(10 days);
        uint256 add = 500_000 * ONE;
        usd.mint(other, add);
        vm.prank(other);
        usd.approve(address(reg), add);

        vm.expectEmit(true, true, false, true, address(reg));
        emit IPopperRegistry.ToppedUp(id, other, add, add * 1000);
        vm.prank(other);
        uint256 got = reg.topUp(id, add, add * 1000);

        assertEq(got, add * 1000);
        IPopperRegistry.Bond memory b = reg.getBond(id);
        assertEq(b.claimant, claimant, "stake belongs to the claimant");
        assertEq(b.shares, SHARES + add * 1000);
        assertEq(b.principalAssets, PRINCIPAL + add);
        assertEq(b.baselineAssets, PRINCIPAL + add);
        assertEq(b.scdAccum, PRINCIPAL * 10 days, "old principal accrued up to the top-up");
        assertEq(b.scdCheckpoint, T0 + 10 days);
        assertEq(usd.balanceOf(other), 0, "payer, not claimant, was charged");
        skip(10 days);
        assertEq(reg.survivalCapitalSeconds(id), PRINCIPAL * 10 days + (PRINCIPAL + add) * 10 days);
    }

    function test_topUp_revertsWrongState_everyNonActiveState() public {
        // NONE (id 0 and an id that was never created)
        vm.expectRevert(IPopperRegistry.WrongState.selector);
        reg.topUp(0, 1, 0);
        vm.expectRevert(IPopperRegistry.WrongState.selector);
        reg.topUp(777, 1, 0);

        uint256 unbonding = createBond(PRINCIPAL);
        vm.prank(claimant);
        reg.initiateUnbond(unbonding);
        vm.expectRevert(IPopperRegistry.WrongState.selector);
        reg.topUp(unbonding, 1, 0);

        uint256 falsified = createBond(PRINCIPAL);
        falsify(falsified, hunter, PROOF, SALT);
        vm.expectRevert(IPopperRegistry.WrongState.selector);
        reg.topUp(falsified, 1, 0);

        skip(14 days + 1);
        reg.settle(unbonding);
        vm.expectRevert(IPopperRegistry.WrongState.selector);
        reg.topUp(unbonding, 1, 0);
    }

    function test_topUp_revertsZeroAndTooLarge() public {
        uint256 id = createBond(PRINCIPAL);
        vm.expectRevert(IPopperRegistry.ZeroAmount.selector);
        reg.topUp(id, 0, 0);
        vm.expectRevert(IPopperRegistry.AmountTooLarge.selector);
        reg.topUp(id, MAX_AMOUNT + 1, 0);
        vm.expectRevert(IPopperRegistry.AmountTooLarge.selector);
        reg.topUp(id, type(uint256).max, 0);
    }

    function test_topUp_revertsSlippageExceeded() public {
        uint256 id = createBond(PRINCIPAL);
        usd.mint(other, 10 * ONE);
        vm.prank(other);
        usd.approve(address(reg), 10 * ONE);
        vm.expectRevert(IPopperRegistry.SlippageExceeded.selector);
        vm.prank(other);
        reg.topUp(id, 10 * ONE, 10 * ONE * 1000 + 1);
        vm.prank(other);
        assertEq(reg.topUp(id, 10 * ONE, 10 * ONE * 1000), 10 * ONE * 1000);
    }

    function test_topUp_revertsVaultCallFailed_whenSkimViewFails() public {
        AdvVault adv = newAdv(3);
        uint256 id = createAdvBond(adv, PRINCIPAL);
        adv.setFail(adv.BIT_CTA(), FailMode.REVERT);
        usd.mint(other, ONE);
        vm.prank(other);
        usd.approve(address(reg), ONE);
        vm.expectRevert(IPopperRegistry.VaultCallFailed.selector);
        vm.prank(other);
        reg.topUp(id, ONE, 0);
    }

    function test_topUp_revertsAssetMismatch_whenVaultAssetChanges() public {
        AdvVault adv = newAdv(3);
        uint256 id = createAdvBond(adv, PRINCIPAL);
        adv.setAssetOverride(address(0xA55E7));
        usd.mint(other, ONE);
        vm.prank(other);
        usd.approve(address(reg), ONE);
        vm.expectRevert(IPopperRegistry.AssetMismatch.selector);
        vm.prank(other);
        reg.topUp(id, ONE, 0);
    }

    function test_topUp_assetBecomesVaultItself_surfacesAsAssetMismatch() public {
        // creation succeeds, then the vault claims to be its own asset: the pinned-asset check runs first, so this
        // surfaces as AssetMismatch; AssetIsVault is reachable only at creation (asset pinned == vault).
        AdvVault adv = newAdv(3);
        uint256 id = createAdvBond(adv, PRINCIPAL);
        adv.setAssetOverride(address(adv));
        usd.mint(other, ONE);
        vm.prank(other);
        usd.approve(address(reg), ONE);
        vm.expectRevert(IPopperRegistry.AssetMismatch.selector);
        vm.prank(other);
        reg.topUp(id, ONE, 0);
    }

    function test_topUp_revertsAssetTransferMismatch_andDepositLossAndShareLie() public {
        AdvVault adv = newAdv(3);
        uint256 id = createAdvBond(adv, PRINCIPAL);
        usd.mint(other, 100 * ONE);
        vm.prank(other);
        usd.approve(address(reg), 100 * ONE);

        adv.setEntryFeeBps(500);
        vm.expectRevert(IPopperRegistry.DepositLossTooHigh.selector);
        vm.prank(other);
        reg.topUp(id, 10 * ONE, 0);

        adv.setEntryFeeBps(0);
        adv.setDepositReturnDelta(5);
        vm.expectRevert(IPopperRegistry.ShareAccountingMismatch.selector);
        vm.prank(other);
        reg.topUp(id, 10 * ONE, 0);
    }

    // ================================================================== skimYield

    function test_skimYield_chargesTenPercent_emits_permissionless() public {
        uint256 id = createBond(PRINCIPAL);
        skip(365 days); // rate cap (100%/yr) not binding for a 10% gain
        vault.simulateYield(100_000 * ONE);

        uint256 cur = vault.convertToAssets(SHARES);
        uint256 y = cur - PRINCIPAL;
        assertApproxEqAbs(y, 100_000 * ONE, 2, "yield is the 10% we donated");
        uint256 fee = y * 1000 / 10_000;
        uint256 feeShares = vault.convertToShares(fee);
        uint256 newBase = PRINCIPAL + y - fee;

        vm.expectEmit(true, false, false, true, address(reg));
        emit IPopperRegistry.YieldSkimmed(id, feeShares, newBase);
        vm.prank(other); // anyone
        reg.skimYield(id);

        IPopperRegistry.Bond memory b = reg.getBond(id);
        assertEq(b.shares, SHARES - feeShares);
        assertEq(b.baselineAssets, newBase);
        assertEq(b.lastSkimAt, block.timestamp);
        assertEq(b.principalAssets, PRINCIPAL, "principal untouched");
        assertEq(reg.shareCredits(address(vault), sink), feeShares);
        assertApproxEqAbs(vault.convertToAssets(feeShares), 10_000 * ONE, 3);
        assertGe(vault.convertToAssets(b.shares), PRINCIPAL, "fee never reaches principal");
    }

    function test_skimYield_rateCap_literalNumbers() public {
        uint256 id = createBond(PRINCIPAL);
        skip(1 days);
        vault.simulateYield(PRINCIPAL); // +100% spike one day in
        // cap = base * 10000bps * 86400s / (10000bps * 365d) = floor(1e12 * 86400 / 31_536_000)
        uint256 cap = 2_739_726_027;
        uint256 fee = 273_972_602; // floor(10% of cap)
        uint256 newBase = PRINCIPAL + cap - fee; // 1_002_465_753_425
        assertEq(newBase, 1_002_465_753_425);
        uint256 feeShares = vault.convertToShares(fee);

        vm.expectEmit(true, false, false, true, address(reg));
        emit IPopperRegistry.YieldSkimmed(id, feeShares, newBase);
        reg.skimYield(id);
        assertEq(reg.getBond(id).baselineAssets, newBase);
        assertEq(reg.shareCredits(address(vault), sink), feeShares);

        // the excess carries over: skimming again at the same instant charges nothing (elapsed == 0 => cap 0)
        bytes32 d = digest(id, address(vault));
        reg.skimYield(id);
        assertEq(digest(id, address(vault)), d, "no second charge in the same second");
    }

    function test_skimYield_noYieldAndDrawdown_changeNothing() public {
        uint256 id = createBond(PRINCIPAL);
        skip(100 days);
        bytes32 d = digest(id, address(vault));
        reg.skimYield(id); // cur == base
        assertEq(digest(id, address(vault)), d, "no yield: no state change");
        assertEq(reg.getBond(id).lastSkimAt, T0, "lastSkimAt only moves when a fee is charged");

        vault.simulateLoss(PRINCIPAL / 10);
        d = digest(id, address(vault));
        reg.skimYield(id); // cur < base
        assertEq(digest(id, address(vault)), d, "drawdown pays no fee");
    }

    function test_skimYield_dustYield_belowOneFeeUnitChargesNothing() public {
        uint256 id = createBond(PRINCIPAL);
        skip(365 days);
        vault.simulateYield(5); // 5 asset units of yield: 10% rounds to 0
        uint256 cur = vault.convertToAssets(SHARES);
        assertLt(cur - PRINCIPAL, 10, "setup: yield below 10 units");
        assertGt(cur, PRINCIPAL, "setup: still a gain");
        bytes32 d = digest(id, address(vault));
        reg.skimYield(id);
        assertEq(digest(id, address(vault)), d, "feeAssets == 0 is a no-op (allowance keeps accruing)");
    }

    function test_skimYield_works_whileUnbonding() public {
        uint256 id = createBond(PRINCIPAL);
        vm.prank(claimant);
        reg.initiateUnbond(id);
        skip(200 days);
        vault.simulateYield(10_000 * ONE);
        reg.skimYield(id);
        assertGt(reg.shareCredits(address(vault), sink), 0);
    }

    function test_skimYield_revertsWrongState() public {
        vm.expectRevert(IPopperRegistry.WrongState.selector);
        reg.skimYield(0);
        vm.expectRevert(IPopperRegistry.WrongState.selector);
        reg.skimYield(99);

        uint256 id = createBond(PRINCIPAL);
        falsify(id, hunter, PROOF, SALT);
        vm.expectRevert(IPopperRegistry.WrongState.selector);
        reg.skimYield(id);

        uint256 id2 = createBond(PRINCIPAL);
        vm.prank(claimant);
        reg.initiateUnbond(id2);
        skip(14 days + 1);
        reg.settle(id2);
        vm.expectRevert(IPopperRegistry.WrongState.selector);
        reg.skimYield(id2);
    }

    function test_skimYield_revertsVaultCallFailed_onAnyFailingView() public {
        AdvVault adv = newAdv(3);
        uint256 id = createAdvBond(adv, PRINCIPAL);
        skip(365 days);
        adv.simulateYield(100_000 * ONE);
        // convertToAssets failing
        adv.setFail(adv.BIT_CTA(), FailMode.REVERT);
        vm.expectRevert(IPopperRegistry.VaultCallFailed.selector);
        reg.skimYield(id);
        // convertToShares failing (after a good convertToAssets)
        adv.setFail(adv.BIT_CTS(), FailMode.EMPTY);
        vm.expectRevert(IPopperRegistry.VaultCallFailed.selector);
        reg.skimYield(id);
        // healthy again
        adv.setFail(0, FailMode.NONE);
        reg.skimYield(id);
        assertGt(reg.shareCredits(address(adv), sink), 0);
    }

    // ================================================================== harvestYield

    function test_harvestYield_paysClaimantRecognisedYield_emits() public {
        uint256 id = createBond(PRINCIPAL);
        skip(365 days);
        vault.simulateYield(50_000 * ONE); // +5%
        reg.skimYield(id); // charge the fee first so harvest sees only recognised yield
        IPopperRegistry.Bond memory pre = reg.getBond(id);
        uint256 recognised = pre.baselineAssets - pre.principalAssets;
        assertApproxEqAbs(recognised, 45_000 * ONE, 3, "5% yield less the 10% fee");

        uint256 want = vault.convertToShares(recognised);
        vm.expectEmit(true, false, false, true, address(reg));
        emit IPopperRegistry.YieldHarvested(id, want);
        vm.prank(claimant);
        uint256 h = reg.harvestYield(id);

        assertEq(h, want);
        IPopperRegistry.Bond memory b = reg.getBond(id);
        assertEq(b.shares, pre.shares - h);
        assertEq(reg.shareCredits(address(vault), claimant), h);
        assertEq(b.baselineAssets, pre.baselineAssets - vault.convertToAssets(h));
        assertLe(b.baselineAssets - PRINCIPAL, 3, "baseline back at principal (rounding dust)");
        assertGe(vault.convertToAssets(b.shares), PRINCIPAL, "principal still fully covered");
        assertEq(b.principalAssets, PRINCIPAL);
        assertApproxEqAbs(vault.convertToAssets(h), 45_000 * ONE, 3);
    }

    function test_harvestYield_revertsNotClaimant_wrongState_nothingToHarvest() public {
        uint256 id = createBond(PRINCIPAL);
        vm.expectRevert(IPopperRegistry.NotClaimant.selector);
        vm.prank(other);
        reg.harvestYield(id);

        vm.expectRevert(IPopperRegistry.NothingToHarvest.selector); // no yield at all
        vm.prank(claimant);
        reg.harvestYield(id);

        vm.expectRevert(IPopperRegistry.WrongState.selector); // nonexistent
        vm.prank(claimant);
        reg.harvestYield(55);

        vm.prank(claimant);
        reg.initiateUnbond(id);
        vm.expectRevert(IPopperRegistry.WrongState.selector); // UNBONDING cannot harvest
        vm.prank(claimant);
        reg.harvestYield(id);
    }

    function test_harvestYield_NothingToHarvest_whenSharesDoNotCoverPrincipalAfterLoss() public {
        uint256 id = createBond(PRINCIPAL);
        skip(365 days);
        vault.simulateYield(100_000 * ONE);
        reg.skimYield(id); // yield recognised: baseline > principal
        assertGt(reg.getBond(id).baselineAssets, PRINCIPAL);
        vault.simulateLoss(500_000 * ONE); // vault now worth far less than principal
        assertLt(vault.convertToAssets(reg.getBond(id).shares), PRINCIPAL);
        vm.expectRevert(IPopperRegistry.NothingToHarvest.selector); // shares <= previewWithdraw(principal)
        vm.prank(claimant);
        reg.harvestYield(id);
    }

    function test_harvestYield_NothingToHarvest_whenLeftoverDustIsWorthZeroShares() public {
        // offset-0 vault at 2.5 assets per share. A first harvest leaves recognised dust (baseline - principal)
        // below one share's price; the next harvest has `base > principal` but `convertToShares(dust) == 0`.
        AdvVault v0 = newAdv(0);
        usd.mint(address(this), 1_000_000 * ONE);
        usd.approve(address(v0), type(uint256).max);
        v0.deposit(1_000_000 * ONE, address(this));
        v0.simulateYield(1_500_000 * ONE);
        uint256 id = createFor(address(usd), hpParams(address(v0), 10_000 * ONE));
        skip(365 days);
        bool found;
        for (uint256 k; k < 60 && !found; ++k) {
            uint256 snap = vm.snapshotState();
            v0.simulateYield(1_000 * ONE + k * 7);
            reg.skimYield(id);
            vm.prank(claimant);
            reg.harvestYield(id);
            IPopperRegistry.Bond memory b = reg.getBond(id);
            uint256 dust = b.baselineAssets - b.principalAssets;
            if (dust > 0 && v0.convertToShares(dust) == 0) {
                found = true;
            } else {
                vm.revertToState(snap);
            }
        }
        assertTrue(found, "setup: found a yield amount that leaves sub-share dust");
        vm.expectRevert(IPopperRegistry.NothingToHarvest.selector); // reached through `harvested == 0`
        vm.prank(claimant);
        reg.harvestYield(id);
    }

    function test_harvestYield_revertsVaultCallFailed_onEachView() public {
        AdvVault adv = newAdv(3);
        uint256 id = createAdvBond(adv, PRINCIPAL);
        skip(365 days);
        adv.simulateYield(100_000 * ONE);
        reg.skimYield(id); // recognise yield so harvest reaches every view

        adv.setFail(adv.BIT_PW(), FailMode.REVERT); // previewWithdraw
        vm.expectRevert(IPopperRegistry.VaultCallFailed.selector);
        vm.prank(claimant);
        reg.harvestYield(id);

        adv.setFail(adv.BIT_CTS(), FailMode.SHORT_31); // convertToShares (after previewWithdraw is fine again)
        vm.expectRevert(IPopperRegistry.VaultCallFailed.selector);
        vm.prank(claimant);
        reg.harvestYield(id);

        adv.setFail(adv.BIT_CTA(), FailMode.EMPTY); // fails already inside the internal skim
        vm.expectRevert(IPopperRegistry.VaultCallFailed.selector);
        vm.prank(claimant);
        reg.harvestYield(id);
    }

    function test_harvestYield_revertsVaultCallFailed_whenPricingTheHarvestedSharesFails() public {
        // the skim (large input) and previewWithdraw / convertToShares all answer; convertToAssets(harvested) does not
        AdvVault adv = newAdv(3);
        uint256 id = createAdvBond(adv, PRINCIPAL);
        skip(365 days);
        adv.simulateYield(100_000 * ONE);
        reg.skimYield(id);
        adv.setCtaFailBelow(SHARES / 2); // harvested (~9e13) is far below; the whole position (~1e15) is not
        adv.setFail(0, FailMode.REVERT);
        vm.expectRevert(IPopperRegistry.VaultCallFailed.selector);
        vm.prank(claimant);
        reg.harvestYield(id);
        assertEq(reg.shareCredits(address(adv), claimant), 0, "nothing moved");
        adv.setCtaFailBelow(0);
        vm.prank(claimant);
        assertGt(reg.harvestYield(id), 0);
    }

    function test_skimYield_feeRoundsToZeroShares_chargesNothing_andKeepsAllowance() public {
        // offset-0 vault at ~20 assets per share: a 1-asset fee converts to 0 shares, so nothing may be charged
        AdvVault v0 = newAdv(0);
        usd.mint(address(this), 1_000_000 * ONE);
        usd.approve(address(v0), type(uint256).max);
        v0.deposit(1_000_000 * ONE, address(this));
        v0.simulateYield(19_000_000 * ONE);
        uint256 id = createFor(address(usd), hpParams(address(v0), 200_000 * ONE));
        skip(365 days);
        IPopperRegistry.Bond memory b = reg.getBond(id);
        uint256 gain;
        for (uint256 i; i < 400 && (gain < 10 || gain > 19); ++i) {
            v0.simulateYield(i == 0 ? 1_000 : 10);
            uint256 cur = v0.convertToAssets(b.shares);
            gain = cur > b.baselineAssets ? cur - b.baselineAssets : 0;
        }
        assertGe(gain, 10);
        assertLe(gain, 19);
        assertGt(gain / 10, 0, "setup: feeAssets > 0");
        assertEq(v0.convertToShares(gain / 10), 0, "setup: ...but worth zero shares");
        bytes32 d = digest(id, address(v0));
        reg.skimYield(id);
        assertEq(digest(id, address(v0)), d, "no charge, no state change");
        assertEq(reg.getBond(id).lastSkimAt, T0, "lastSkimAt untouched");
    }

    function test_skimYield_feeSharesNotBelowHoldings_neverTakesTheWholeBond() public {
        // a vault whose backing has collapsed while it still reports a spiked value converts the 10% fee into more
        // shares than the bond holds: the skim must refuse to charge at all rather than drain the bond
        AdvVault adv = newAdv(3);
        uint256 id = createAdvBond(adv, PRINCIPAL);
        skip(reg.MAX_SKIM_ELAPSED());
        adv.simulateLoss(PRINCIPAL * 99 / 100); // honest backing is now 1% of the mark
        adv.setCtaFixed(true, 2 ** 200);
        bytes32 d = digest(id, address(adv));
        reg.skimYield(id);
        assertEq(digest(id, address(adv)), d, "feeShares >= shares: nothing charged");
        assertEq(reg.getBond(id).shares, SHARES);
        // the same lie over intact backing does charge (fee strictly below the holdings)
        AdvVault adv2 = newAdv(3);
        uint256 id2 = createAdvBond(adv2, PRINCIPAL);
        skip(reg.MAX_SKIM_ELAPSED());
        adv2.setCtaFixed(true, 2 ** 200);
        reg.skimYield(id2);
        assertGt(reg.shareCredits(address(adv2), sink), 0);
        assertLt(reg.shareCredits(address(adv2), sink), SHARES);
    }

    // ================================================================== yield engine: tightened edges
    // (each of these pins a behaviour that a single-token mutation of the registry would otherwise leave
    // unobserved; see the mutation notes in the README block of test/mocks/adv/Misbehave.sol)

    function test_topUp_revertsVaultCallFailed_whenOnlyConvertToSharesFails_afterRecognisableYield() public {
        // convertToAssets answers (the deposit itself could proceed); only the fee conversion inside the skim
        // fails. topUp must refuse rather than book new principal against an uncharged fee.
        AdvVault adv = newAdv(3);
        uint256 id = createAdvBond(adv, PRINCIPAL);
        skip(365 days);
        adv.simulateYield(100_000 * ONE);
        adv.setFail(adv.BIT_CTS(), FailMode.REVERT);
        usd.mint(other, ONE);
        vm.prank(other);
        usd.approve(address(reg), ONE);
        bytes32 d = digest(id, address(adv));
        vm.expectRevert(IPopperRegistry.VaultCallFailed.selector);
        vm.prank(other);
        reg.topUp(id, ONE, 0);
        assertEq(digest(id, address(adv)), d, "failed topUp changes nothing");
        assertEq(usd.balanceOf(other), ONE, "caller keeps the assets");

        adv.setFail(0, FailMode.NONE);
        vm.prank(other);
        reg.topUp(id, ONE, 0);
        assertGt(reg.shareCredits(address(adv), sink), 0, "fee charged before the new principal went in");
    }

    function test_topUp_vaultValueNearUint256Max_revertsAmountTooLarge_notAnOverflowPanic() public {
        // value + assets/100 + 1 still fits in 256 bits (so the loss check passes) but principal + value does not:
        // only the explicit MAX_AMOUNT guard turns this into the documented error
        AdvVault adv = newAdv(3);
        uint256 id = createAdvBond(adv, PRINCIPAL);
        adv.setCtaFixed(true, type(uint256).max - 1e9);
        usd.mint(other, ONE);
        vm.prank(other);
        usd.approve(address(reg), ONE);
        vm.expectRevert(IPopperRegistry.AmountTooLarge.selector);
        vm.prank(other);
        reg.topUp(id, ONE, 0);
    }

    function test_skimYield_zeroFeeAssets_neverAsksTheVaultToConvertZero() public {
        // same second as creation: the allowance is 0, so the fee is 0 however big the spike. A vault whose
        // convertToShares is broken must not turn that no-op into a revert.
        AdvVault adv = newAdv(3);
        uint256 id = createAdvBond(adv, PRINCIPAL);
        adv.simulateYield(100_000 * ONE);
        adv.setFail(adv.BIT_CTS(), FailMode.REVERT);
        bytes32 d = digest(id, address(adv));
        reg.skimYield(id);
        assertEq(digest(id, address(adv)), d, "no allowance, no fee, no state change");
    }

    function test_harvestYield_baselineEqualsPrincipal_revertsNothingToHarvest_beforeAnyVaultPricing()
        public
    {
        // a vault whose previewWithdraw is broken must not change the error for a bond with nothing recognised
        AdvVault adv = newAdv(3);
        uint256 id = createAdvBond(adv, PRINCIPAL);
        IPopperRegistry.Bond memory b = reg.getBond(id);
        assertEq(b.baselineAssets, b.principalAssets, "setup: nothing recognised");
        adv.setFail(adv.BIT_PW(), FailMode.REVERT);
        vm.expectRevert(IPopperRegistry.NothingToHarvest.selector);
        vm.prank(claimant);
        reg.harvestYield(id);
    }

    function test_harvestYield_capsAtSurplusOverReserve_whenRecognisedYieldOutgrowsHoldings() public {
        AdvVault adv = newAdv(3);
        uint256 id = createAdvBond(adv, PRINCIPAL);
        skip(365 days);
        adv.simulateYield(100_000 * ONE);
        reg.skimYield(id);
        IPopperRegistry.Bond memory pre = reg.getBond(id);
        uint256 recognised = pre.baselineAssets - PRINCIPAL;
        assertGt(recognised, 80_000 * ONE, "setup: yield recognised");

        // the vault then loses value until the bond is worth principal + half of the recognised yield
        uint256 target = ((PRINCIPAL + recognised / 2) * adv.totalSupply()) / pre.shares;
        adv.simulateLoss(adv.totalAssets() - target);
        uint256 reserved = adv.previewWithdraw(PRINCIPAL);
        uint256 want = adv.convertToShares(pre.baselineAssets - PRINCIPAL);
        assertGt(pre.shares, reserved, "setup: holdings still above the principal reserve");
        assertGt(want, pre.shares - reserved, "setup: recognised yield is worth more than the surplus");

        vm.expectEmit(true, false, false, true, address(reg));
        emit IPopperRegistry.YieldHarvested(id, pre.shares - reserved);
        vm.prank(claimant);
        uint256 h = reg.harvestYield(id);
        assertEq(h, pre.shares - reserved, "harvest is bounded by the surplus over the reserve");
        IPopperRegistry.Bond memory post = reg.getBond(id);
        assertEq(post.shares, reserved, "exactly the principal reserve stays in the bond");
        assertGe(adv.convertToAssets(post.shares) + 1, PRINCIPAL, "principal still covered");
        assertEq(reg.shareCredits(address(adv), claimant), h);
        assertEq(post.baselineAssets, pre.baselineAssets - adv.convertToAssets(h));
    }

    function test_harvestYield_creditsAccumulateAcrossHarvests_untilWithdrawn() public {
        AdvVault adv = newAdv(3);
        uint256 id = createAdvBond(adv, PRINCIPAL);
        skip(365 days);
        adv.simulateYield(100_000 * ONE);
        reg.skimYield(id);
        vm.prank(claimant);
        uint256 h1 = reg.harvestYield(id);
        assertGt(h1, 0);

        skip(365 days);
        adv.simulateYield(100_000 * ONE);
        reg.skimYield(id);
        vm.prank(claimant);
        uint256 h2 = reg.harvestYield(id);
        assertGt(h2, 0);

        assertEq(
            reg.shareCredits(address(adv), claimant), h1 + h2, "second harvest adds to the unwithdrawn first"
        );
        vm.prank(claimant);
        reg.withdrawShares(address(adv), claimant, h1 + h2);
        assertEq(adv.balanceOf(claimant), h1 + h2);
    }

    function test_skimYield_feeSharesAtTheHoldingsBoundary_equalChargesNothing_oneBelowCharges() public {
        // the vault reports a spiked value and converts the fee to exactly the bond's whole position: taking it would
        // zero the bond, so the skim must refuse (feeShares >= shares). One share fewer is charged, leaving 1 share.
        AdvVault adv = newAdv(3);
        uint256 id = createAdvBond(adv, PRINCIPAL);
        skip(reg.MAX_SKIM_ELAPSED());
        adv.setCtaFixed(true, 2 * PRINCIPAL);
        adv.setCtsFixed(true, SHARES);
        uint256 snap = vm.snapshotState();
        uint256 t = block.timestamp;
        bytes32 d = digest(id, address(adv));
        reg.skimYield(id);
        assertEq(digest(id, address(adv)), d, "nothing charged, bond intact");
        assertEq(reg.getBond(id).shares, SHARES);
        assertEq(reg.shareCredits(address(adv), sink), 0);

        vm.revertToState(snap);
        vm.warp(t);
        adv.setCtsFixed(true, SHARES - 1);
        reg.skimYield(id);
        assertEq(reg.getBond(id).shares, 1, "charged: exactly one share left");
        assertEq(reg.shareCredits(address(adv), sink), SHARES - 1);
    }

    function test_skimYield_newBaseExactlyAtMaxAmount_isCharged_oneMoreIsRefused() public {
        // offset-0 vault: shares == assets, so the bond's mark is exactly MAX_AMOUNT - 9. A 10-unit spike gives a
        // fee of 1 and a new mark of base + 10 - 1 == MAX_AMOUNT (allowed); an 11-unit spike would write
        // MAX_AMOUNT + 1 (refused: _skim returns false and skimYield reverts VaultCallFailed).
        AdvVault v0 = newAdv(0);
        uint256 id = createFor(address(usd), hpParams(address(v0), MAX_AMOUNT - 9));
        assertEq(reg.getBond(id).baselineAssets, MAX_AMOUNT - 9);
        skip(1 days); // allowance (~base/365) dwarfs the spike
        uint256 snap = vm.snapshotState();

        v0.setCtaFixed(true, MAX_AMOUNT + 1); // cur - base == 10
        reg.skimYield(id);
        IPopperRegistry.Bond memory b = reg.getBond(id);
        assertEq(b.baselineAssets, MAX_AMOUNT, "mark lands exactly on the ceiling");
        assertEq(reg.shareCredits(address(v0), sink), 1, "fee of 10% of 10 == 1 share");
        assertEq(b.shares, MAX_AMOUNT - 9 - 1);

        vm.revertToState(snap);
        v0.setCtaFixed(true, MAX_AMOUNT + 2); // cur - base == 11 -> mark would be MAX_AMOUNT + 1
        vm.expectRevert(IPopperRegistry.VaultCallFailed.selector);
        reg.skimYield(id);
        assertEq(reg.getBond(id).baselineAssets, MAX_AMOUNT - 9, "nothing written");
    }

    function test_survivalCapitalSeconds_accumulatesAcrossEveryAccrual_notOverwritten() public {
        uint256 id = createBond(PRINCIPAL);
        skip(1 days);
        usd.mint(other, 10 * ONE);
        vm.prank(other);
        usd.approve(address(reg), 10 * ONE);
        vm.prank(other);
        reg.topUp(id, 10 * ONE, 0); // first accrual: PRINCIPAL for one day
        uint256 p2 = reg.getBond(id).principalAssets;
        assertGt(p2, PRINCIPAL);
        assertEq(reg.survivalCapitalSeconds(id), PRINCIPAL * 1 days);

        skip(2 days);
        vm.prank(claimant);
        reg.initiateUnbond(id); // second accrual: the topped-up principal for two days, added to the first
        uint256 expected = PRINCIPAL * 1 days + p2 * 2 days;
        assertEq(reg.survivalCapitalSeconds(id), expected);
        assertEq(reg.getBond(id).scdAccum, expected, "stored accumulator, not just the view");
        skip(5 days);
        assertEq(reg.survivalCapitalSeconds(id), expected, "frozen while unbonding");
    }

    function test_isChallenged_trueWhileUnbondingWithLiveCommit_falseAfterDeadline() public {
        uint256 id = createBond(PRINCIPAL);
        vm.prank(claimant);
        reg.initiateUnbond(id);
        assertFalse(reg.isChallenged(id));
        commit(id, hunter, PROOF, SALT);
        assertTrue(reg.isChallenged(id), "UNBONDING bonds are challengeable too");
        skip(10 minutes + 24 hours - 1);
        assertTrue(reg.isChallenged(id));
        skip(1);
        assertTrue(reg.isChallenged(id), "a reveal is still valid at the deadline itself");
        skip(1);
        assertFalse(reg.isChallenged(id));
    }

    function test_reveal_slashSplitRoundsDown_dustGoesToTheHunter() public {
        // 1_000_003 shares: 3% = 30_000.09 -> 30_000, 15% = 150_000.45 -> 150_000; the hunter takes the remainder
        AdvVault v0 = newAdv(0);
        IPopperRegistry.CreateParams memory cp = hpParams(address(v0), 1_000_003);
        cp.trancheBps = 1500;
        uint256 id = createFor(address(usd), cp);
        assertEq(reg.getBond(id).shares, 1_000_003);
        commit(id, hunter, PROOF, SALT);
        skip(10 minutes);
        vm.expectEmit(true, true, false, true, address(reg));
        emit IPopperRegistry.BondFalsified(id, hunter, 820_003, 30_000, 150_000);
        reveal(id, hunter, PROOF, SALT);
        assertEq(reg.shareCredits(address(v0), sink), 30_000);
        assertEq(reg.shareCredits(address(v0), BURN), 150_000);
        assertEq(reg.shareCredits(address(v0), hunter), 820_003);
        assertEq(
            reg.shareCredits(address(v0), sink) + reg.shareCredits(address(v0), BURN)
                + reg.shareCredits(address(v0), hunter),
            1_000_003,
            "every share is accounted for"
        );
    }

    // ================================================================== initiateUnbond

    function test_initiateUnbond_setsTimelock_emits_freezesScd() public {
        IPopperRegistry.CreateParams memory cp = hpParams(address(vault), PRINCIPAL);
        cp.unbondingPeriod = 30 days;
        uint256 id = createFor(address(usd), cp);
        skip(3 days);
        vm.expectEmit(true, false, false, true, address(reg));
        emit IPopperRegistry.UnbondingStarted(id, uint40(block.timestamp + 30 days));
        vm.prank(claimant);
        reg.initiateUnbond(id);

        IPopperRegistry.Bond memory b = reg.getBond(id);
        assertEq(uint8(b.state), uint8(IPopperRegistry.BondState.UNBONDING));
        assertEq(b.unbondReadyAt, block.timestamp + 30 days);
        assertEq(b.scdAccum, PRINCIPAL * 3 days);
        assertEq(b.holdUntil, 0);
        skip(100 days);
        assertEq(reg.survivalCapitalSeconds(id), PRINCIPAL * 3 days, "frozen");
    }

    function test_initiateUnbond_revertsNotClaimant_wrongState() public {
        uint256 id = createBond(PRINCIPAL);
        vm.expectRevert(IPopperRegistry.NotClaimant.selector);
        vm.prank(other);
        reg.initiateUnbond(id);
        vm.expectRevert(IPopperRegistry.WrongState.selector);
        vm.prank(claimant);
        reg.initiateUnbond(404);

        vm.prank(claimant);
        reg.initiateUnbond(id);
        vm.expectRevert(IPopperRegistry.WrongState.selector); // irreversible, and not repeatable
        vm.prank(claimant);
        reg.initiateUnbond(id);
        // state check precedes the claimant check
        vm.expectRevert(IPopperRegistry.WrongState.selector);
        vm.prank(other);
        reg.initiateUnbond(id);

        uint256 f = createBond(PRINCIPAL);
        falsify(f, hunter, PROOF, SALT);
        vm.expectRevert(IPopperRegistry.WrongState.selector);
        vm.prank(claimant);
        reg.initiateUnbond(f);
    }

    // ================================================================== settle

    function test_settle_creditsClaimantAllShares_emits_anyoneCanCall() public {
        uint256 id = createBond(PRINCIPAL);
        vm.prank(claimant);
        reg.initiateUnbond(id);
        skip(14 days + 1);

        vm.expectEmit(true, false, false, true, address(reg));
        emit IPopperRegistry.BondWithdrawn(id, SHARES);
        vm.prank(other);
        reg.settle(id);

        IPopperRegistry.Bond memory b = reg.getBond(id);
        assertEq(uint8(b.state), uint8(IPopperRegistry.BondState.WITHDRAWN));
        assertEq(b.shares, 0);
        assertEq(b.closedAt, block.timestamp);
        assertEq(reg.shareCredits(address(vault), claimant), SHARES);
        assertEq(vault.balanceOf(address(reg)), SHARES, "pull model: no transfer at settle");
        assertEq(vault.balanceOf(claimant), 0);
    }

    function test_settle_tolerantFinalSkim_chargesPendingFee() public {
        uint256 id = createBond(PRINCIPAL);
        vm.prank(claimant);
        reg.initiateUnbond(id);
        skip(365 days);
        vault.simulateYield(100_000 * ONE);
        reg.settle(id);
        uint256 fee = reg.shareCredits(address(vault), sink);
        uint256 claim = reg.shareCredits(address(vault), claimant);
        assertEq(fee + claim, SHARES, "every share accounted for");
        assertApproxEqAbs(vault.convertToAssets(fee), 10_000 * ONE, 3);
    }

    function test_settle_revertsWrongState_notYetWithdrawable() public {
        uint256 id = createBond(PRINCIPAL);
        vm.expectRevert(IPopperRegistry.WrongState.selector); // still ACTIVE
        reg.settle(id);
        vm.expectRevert(IPopperRegistry.WrongState.selector);
        reg.settle(0);
        vm.prank(claimant);
        reg.initiateUnbond(id);
        vm.expectRevert(IPopperRegistry.NotYetWithdrawable.selector);
        reg.settle(id);
        skip(14 days + 1);
        reg.settle(id);
        vm.expectRevert(IPopperRegistry.WrongState.selector); // WITHDRAWN is terminal
        reg.settle(id);

        uint256 f = createBond(PRINCIPAL);
        falsify(f, hunter, PROOF, SALT);
        vm.expectRevert(IPopperRegistry.WrongState.selector);
        reg.settle(f);
    }

    // ================================================================== commitChallenge

    function test_commitChallenge_storesCommit_emits_holdsDeposit() public {
        uint256 id = createBond(PRINCIPAL);
        bytes32 h = reg.commitHashOf(id, hunter, digestOf(PROOF, SALT), SALT);
        uint40 deadline = uint40(block.timestamp + 10 minutes + 24 hours);

        vm.expectEmit(true, true, false, true, address(reg));
        emit IPopperRegistry.ChallengeCommitted(id, hunter, h, deadline);
        vm.prank(hunter);
        reg.commitChallenge{value: 0.01 ether}(id, h);

        IPopperRegistry.Commit memory c = reg.getCommit(hunter, h);
        assertEq(c.bondId, id);
        assertEq(c.deposit, 0.01 ether);
        assertEq(c.committedAt, block.timestamp);
        assertEq(address(reg).balance, 0.01 ether);
        assertEq(reg.getBond(id).challengeDeadline, deadline);
        assertTrue(reg.isChallenged(id));
        assertEq(reg.getBond(id).holdUntil, 0, "ACTIVE bonds never get a holdback");
    }

    function test_commitChallenge_revertsNotSlashable_everyClosedOrMissingState() public {
        bytes32 h = bytes32(uint256(1));
        vm.expectRevert(IPopperRegistry.NotSlashable.selector);
        vm.prank(hunter);
        reg.commitChallenge{value: 0.01 ether}(0, h);
        vm.expectRevert(IPopperRegistry.NotSlashable.selector);
        vm.prank(hunter);
        reg.commitChallenge{value: 0.01 ether}(5, h);

        uint256 f = createBond(PRINCIPAL);
        falsify(f, hunter, PROOF, SALT);
        vm.expectRevert(IPopperRegistry.NotSlashable.selector);
        vm.prank(other);
        reg.commitChallenge{value: 0.01 ether}(f, h);

        uint256 w = createBond(PRINCIPAL);
        vm.prank(claimant);
        reg.initiateUnbond(w);
        skip(14 days + 1);
        reg.settle(w);
        vm.expectRevert(IPopperRegistry.NotSlashable.selector);
        vm.prank(other);
        reg.commitChallenge{value: 0.01 ether}(w, h);
    }

    function test_commitChallenge_revertsWrongDeposit_exactAmountOnly() public {
        uint256 id = createBond(PRINCIPAL);
        bytes32 h = bytes32(uint256(2));
        uint256[4] memory bad = [uint256(0), 0.01 ether - 1, 0.01 ether + 1, 1 ether];
        for (uint256 i; i < bad.length; ++i) {
            vm.expectRevert(IPopperRegistry.WrongDeposit.selector);
            vm.prank(hunter);
            reg.commitChallenge{value: bad[i]}(id, h);
        }
        assertEq(address(reg).balance, 0);
    }

    function test_commitChallenge_revertsVerifierCodeChanged() public {
        uint256 id = createBond(PRINCIPAL);
        vm.etch(address(verifier), hex"6000600060006000fd");
        vm.expectRevert(IPopperRegistry.VerifierCodeChanged.selector);
        vm.prank(hunter);
        reg.commitChallenge{value: 0.01 ether}(id, bytes32(uint256(3)));
        assertEq(address(reg).balance, 0, "no deposit taken for an unusable verifier");
    }

    function test_commitChallenge_revertsCommitExists_perHunterKey() public {
        uint256 id = createBond(PRINCIPAL);
        bytes32 h = bytes32(uint256(4));
        vm.prank(hunter);
        reg.commitChallenge{value: 0.01 ether}(id, h);
        vm.expectRevert(IPopperRegistry.CommitExists.selector);
        vm.prank(hunter);
        reg.commitChallenge{value: 0.01 ether}(id, h);
        // the same hash from another account is a different key
        vm.prank(other);
        reg.commitChallenge{value: 0.01 ether}(id, h);
        assertEq(address(reg).balance, 0.02 ether);
    }

    function test_commitChallenge_challengeDeadlineIsMaxOfDeadlines() public {
        uint256 id = createBond(PRINCIPAL);
        vm.prank(hunter);
        reg.commitChallenge{value: 0.01 ether}(id, bytes32(uint256(10)));
        uint40 first = reg.getBond(id).challengeDeadline;
        skip(100);
        vm.prank(other);
        reg.commitChallenge{value: 0.01 ether}(id, bytes32(uint256(11)));
        assertEq(reg.getBond(id).challengeDeadline, first + 100);
    }

    // ================================================================== revealAndFalsify

    function test_reveal_paysHunter_emits_exactSplit() public {
        IPopperRegistry.CreateParams memory cp = hpParams(address(vault), PRINCIPAL);
        cp.trancheBps = 500;
        uint256 id = createFor(address(usd), cp);
        bytes32 h = commit(id, hunter, PROOF, SALT);
        skip(10 minutes);

        uint256 fee = SHARES * 300 / 10_000; // 3e13
        uint256 tranche = SHARES * 500 / 10_000; // 5e13
        uint256 hs = SHARES - fee - tranche; // 9.2e14
        assertEq(fee, 30_000_000_000_000);
        assertEq(tranche, 50_000_000_000_000);
        assertEq(hs, 920_000_000_000_000);

        vm.expectEmit(true, true, false, true, address(reg));
        emit IPopperRegistry.BondFalsified(id, hunter, hs, fee, tranche);
        reveal(id, hunter, PROOF, SALT);

        IPopperRegistry.Bond memory b = reg.getBond(id);
        assertEq(uint8(b.state), uint8(IPopperRegistry.BondState.FALSIFIED));
        assertEq(b.shares, 0);
        assertEq(b.closedAt, block.timestamp);
        assertEq(reg.shareCredits(address(vault), sink), fee);
        assertEq(reg.shareCredits(address(vault), BURN), tranche);
        assertEq(reg.shareCredits(address(vault), hunter), hs);
        assertEq(reg.ethCredits(hunter), 0.01 ether, "commit deposit refunded to the hunter's ledger");
        assertEq(reg.getCommit(hunter, h).committedAt, 0, "commit consumed");
        vm.expectRevert(IPopperRegistry.NoSuchCommit.selector);
        reg.resolveCommit(id, hunter, h);
        assertEq(reg.ethCredits(hunter), 0.01 ether, "winning commit cannot be double-credited");
        assertEq(vault.balanceOf(address(reg)), SHARES, "no transfers at falsification: pull model");
        assertFalse(reg.isChallenged(id));
    }

    function test_reveal_zeroTranche_noBurnCredit() public {
        uint256 id = createBond(PRINCIPAL);
        falsify(id, hunter, PROOF, SALT);
        assertEq(reg.shareCredits(address(vault), BURN), 0);
        assertEq(reg.shareCredits(address(vault), hunter) + reg.shareCredits(address(vault), sink), SHARES);
    }

    function test_reveal_revertsNotSlashable_closedOrMissing() public {
        vm.expectRevert(IPopperRegistry.NotSlashable.selector);
        vm.prank(hunter);
        reg.revealAndFalsify(0, PROOF, SALT);
        vm.expectRevert(IPopperRegistry.NotSlashable.selector);
        vm.prank(hunter);
        reg.revealAndFalsify(9, PROOF, SALT);

        uint256 id = createBond(PRINCIPAL);
        falsify(id, hunter, PROOF, SALT);
        vm.expectRevert(IPopperRegistry.NotSlashable.selector);
        vm.prank(hunter);
        reg.revealAndFalsify(id, PROOF, SALT);
    }

    function test_reveal_revertsNoSuchCommit_notMature_windowClosed() public {
        uint256 id = createBond(PRINCIPAL);
        revealExpectRevert(IPopperRegistry.NoSuchCommit.selector, id, hunter, PROOF, SALT);
        commit(id, hunter, PROOF, SALT);
        revealExpectRevert(IPopperRegistry.CommitNotMature.selector, id, hunter, PROOF, SALT);
        skip(10 minutes + 24 hours + 1);
        revealExpectRevert(IPopperRegistry.RevealWindowClosed.selector, id, hunter, PROOF, SALT);
    }

    function test_reveal_revertsVerifierCodeChanged() public {
        uint256 id = createBond(PRINCIPAL);
        commit(id, hunter, PROOF, SALT);
        skip(10 minutes);
        vm.etch(address(verifier), hex"6000600060006000fd");
        revealExpectRevert(IPopperRegistry.VerifierCodeChanged.selector, id, hunter, PROOF, SALT);
    }

    function test_reveal_revertsNotFalsified_wrongProofCommitted() public {
        uint256 id = createBond(PRINCIPAL);
        bytes memory bad = "not the preimage";
        commit(id, hunter, bad, SALT);
        skip(10 minutes);
        revealExpectRevert(IPopperRegistry.NotFalsified.selector, id, hunter, bad, SALT);
        assertState(id, IPopperRegistry.BondState.ACTIVE);
    }

    function test_reveal_revertsVerifierCallFailed_whenVerifierReverts() public {
        MisbehavingVerifier mv = new MisbehavingVerifier(FailMode.REVERT);
        uint256 id = createFor(address(usd), paramsFor(address(vault), address(mv), PRINCIPAL));
        commit(id, hunter, PROOF, SALT);
        skip(10 minutes);
        revealExpectRevert(IPopperRegistry.VerifierCallFailed.selector, id, hunter, PROOF, SALT);
        mv.setMode(FailMode.NONE); // verifier now cleanly says true: same commit succeeds
        reveal(id, hunter, PROOF, SALT);
        assertState(id, IPopperRegistry.BondState.FALSIFIED);
    }

    // ================================================================== resolveCommit

    function test_resolveCommit_refund_emits_afterBondClosed() public {
        uint256 id = createBond(PRINCIPAL);
        bytes32 h = commit(id, other, "irrelevant", SALT);
        falsify(id, hunter, PROOF, bytes32(uint256(2)));

        vm.expectEmit(true, true, false, true, address(reg));
        emit IPopperRegistry.CommitRefunded(id, other, h, uint96(0.01 ether));
        reg.resolveCommit(id, other, h);
        assertEq(reg.ethCredits(other), 0.01 ether);
        assertEq(reg.getCommit(other, h).committedAt, 0, "record deleted");
    }

    function test_resolveCommit_forfeit_emits_burnsDeposit() public {
        uint256 id = createBond(PRINCIPAL);
        bytes32 h = commit(id, other, "irrelevant", SALT);
        skip(10 minutes + 24 hours + 1);
        vm.expectEmit(true, true, false, true, address(reg));
        emit IPopperRegistry.CommitForfeited(id, other, h, uint96(0.01 ether));
        reg.resolveCommit(id, other, h);
        assertEq(reg.ethCredits(BURN), 0.01 ether);
        assertEq(reg.ethCredits(other), 0);
        assertEq(reg.ethCredits(claimant), 0);
        assertEq(reg.ethCredits(sink), 0);
    }

    function test_resolveCommit_revertsNoSuchCommit_andStillLive_andWrongBond() public {
        uint256 id = createBond(PRINCIPAL);
        uint256 id2 = createBond(PRINCIPAL);
        vm.expectRevert(IPopperRegistry.NoSuchCommit.selector);
        reg.resolveCommit(id, other, bytes32(uint256(9)));
        bytes32 h = commit(id, other, "x", SALT);
        vm.expectRevert(IPopperRegistry.CommitStillLive.selector);
        reg.resolveCommit(id, other, h);
        vm.expectRevert(IPopperRegistry.NoSuchCommit.selector); // right key, wrong bond id
        reg.resolveCommit(id2, other, h);
        vm.expectRevert(IPopperRegistry.NoSuchCommit.selector); // right hash, wrong hunter
        reg.resolveCommit(id, hunter, h);
        skip(10 minutes + 24 hours + 1);
        reg.resolveCommit(id, other, h);
        vm.expectRevert(IPopperRegistry.NoSuchCommit.selector); // resolved exactly once
        reg.resolveCommit(id, other, h);
    }

    // ================================================================== pull payments

    function test_withdrawShares_partialThenRest_emits() public {
        uint256 id = createBond(PRINCIPAL);
        falsify(id, hunter, PROOF, SALT);
        uint256 credit = reg.shareCredits(address(vault), hunter);
        address dest = makeAddr("dest");

        vm.expectEmit(true, true, false, true, address(reg));
        emit IPopperRegistry.SharesWithdrawn(address(vault), hunter, dest, credit / 4);
        vm.prank(hunter);
        reg.withdrawShares(address(vault), dest, credit / 4);
        assertEq(vault.balanceOf(dest), credit / 4);
        assertEq(reg.shareCredits(address(vault), hunter), credit - credit / 4);

        vm.prank(hunter);
        reg.withdrawShares(address(vault), dest, credit - credit / 4);
        assertEq(vault.balanceOf(dest), credit);
        assertEq(reg.shareCredits(address(vault), hunter), 0);
    }

    function test_withdrawShares_revertsZeroAddress_insufficientCredit() public {
        uint256 id = createBond(PRINCIPAL);
        falsify(id, hunter, PROOF, SALT);
        uint256 credit = reg.shareCredits(address(vault), hunter);
        vm.expectRevert(IPopperRegistry.ZeroAddress.selector);
        vm.prank(hunter);
        reg.withdrawShares(address(vault), address(0), 1);
        vm.expectRevert(IPopperRegistry.InsufficientCredit.selector);
        vm.prank(hunter);
        reg.withdrawShares(address(vault), hunter, credit + 1);
        vm.expectRevert(IPopperRegistry.InsufficientCredit.selector); // someone else's credit is not yours
        vm.prank(other);
        reg.withdrawShares(address(vault), other, 1);
        vm.expectRevert(IPopperRegistry.InsufficientCredit.selector); // credits are per vault
        vm.prank(hunter);
        reg.withdrawShares(address(usd), hunter, 1);
    }

    function test_withdrawEth_partialThenRest_emits() public {
        uint256 id = createBond(PRINCIPAL);
        falsify(id, hunter, PROOF, SALT);
        address payable dest = payable(makeAddr("ethDest"));
        vm.expectEmit(true, false, false, true, address(reg));
        emit IPopperRegistry.EthWithdrawn(hunter, dest, 0.004 ether);
        vm.prank(hunter);
        reg.withdrawEth(dest, 0.004 ether);
        assertEq(dest.balance, 0.004 ether);
        assertEq(reg.ethCredits(hunter), 0.006 ether);
        vm.prank(hunter);
        reg.withdrawEth(dest, 0.006 ether);
        assertEq(dest.balance, 0.01 ether);
        assertEq(reg.ethCredits(hunter), 0);
        assertEq(address(reg).balance, 0);
    }

    function test_withdrawEth_reverts_zeroAddress_insufficient_transferFailed() public {
        uint256 id = createBond(PRINCIPAL);
        falsify(id, hunter, PROOF, SALT);
        vm.expectRevert(IPopperRegistry.ZeroAddress.selector);
        vm.prank(hunter);
        reg.withdrawEth(address(0), 1);
        vm.expectRevert(IPopperRegistry.InsufficientCredit.selector);
        vm.prank(hunter);
        reg.withdrawEth(hunter, 0.01 ether + 1);
        vm.expectRevert(IPopperRegistry.InsufficientCredit.selector);
        vm.prank(other);
        reg.withdrawEth(other, 1);

        RevertingReceiver bad = new RevertingReceiver();
        vm.expectRevert(IPopperRegistry.EthTransferFailed.selector);
        vm.prank(hunter);
        reg.withdrawEth(address(bad), 0.01 ether);
        assertEq(reg.ethCredits(hunter), 0.01 ether, "credit intact after failed push");
        vm.prank(hunter);
        reg.withdrawEth(hunter, 0.01 ether); // pull to a good address still works
    }

    function test_sweepFees_pushesWholeCreditToSink_emits_permissionless() public {
        uint256 id = createBond(PRINCIPAL);
        falsify(id, hunter, PROOF, SALT);
        uint256 fee = SHARES * 300 / 10_000;
        assertEq(reg.shareCredits(address(vault), sink), fee);
        vm.expectEmit(true, true, false, true, address(reg));
        emit IPopperRegistry.SharesWithdrawn(address(vault), sink, sink, fee);
        vm.prank(other);
        reg.sweepFees(address(vault));
        assertEq(vault.balanceOf(sink), fee);
        assertEq(reg.shareCredits(address(vault), sink), 0);
        vm.expectRevert(IPopperRegistry.ZeroAmount.selector);
        reg.sweepFees(address(vault));
        vm.expectRevert(IPopperRegistry.ZeroAmount.selector);
        reg.sweepFees(address(usd)); // unknown vault: nothing to sweep
    }

    function test_feeSinkAsHunter_pullsItsOwnEthCredit_noSweepFunctionExists() public {
        // FEE_SINK only ever accrues an ETH credit by acting as a hunter itself; it pulls like anyone else.
        vm.deal(sink, 1 ether);
        uint256 id = createBond(PRINCIPAL);
        falsify(id, sink, PROOF, SALT);
        assertEq(reg.ethCredits(sink), 0.01 ether);
        uint256 before = sink.balance;
        vm.prank(sink);
        reg.withdrawEth(sink, 0.01 ether);
        assertEq(sink.balance, before + 0.01 ether);
        assertEq(reg.ethCredits(sink), 0);
    }

    // ================================================================== views

    function test_commitHashOf_matchesDomainSeparatedEncoding() public {
        uint256 id = createBond(PRINCIPAL);
        bytes32 expect = keccak256(
            abi.encode(
                keccak256("POPPER/Commit/v1"),
                block.chainid,
                address(reg),
                id,
                hunter,
                digestOf(PROOF, SALT),
                SALT
            )
        );
        assertEq(reg.commitHashOf(id, hunter, digestOf(PROOF, SALT), SALT), expect);
    }

    function test_getCommit_unknownIsZero() public view {
        IPopperRegistry.Commit memory c = reg.getCommit(hunter, bytes32(uint256(1)));
        assertEq(c.bondId, 0);
        assertEq(c.deposit, 0);
        assertEq(c.committedAt, 0);
    }

    function test_getBond_unknownIsZeroStruct() public view {
        IPopperRegistry.Bond memory b = reg.getBond(12345);
        assertEq(b.claimant, address(0));
        assertEq(uint8(b.state), uint8(IPopperRegistry.BondState.NONE));
        assertEq(b.shares, 0);
        assertEq(b.claimParams.length, 0);
    }

    function test_survivalCapitalSeconds_accrual_freeze_terminal() public {
        assertEq(reg.survivalCapitalSeconds(1), 0);
        uint256 id = createBond(PRINCIPAL);
        assertEq(reg.survivalCapitalSeconds(id), 0);
        skip(1);
        assertEq(reg.survivalCapitalSeconds(id), PRINCIPAL);
        skip(1 days);
        assertEq(reg.survivalCapitalSeconds(id), PRINCIPAL * (1 days + 1));
        // falsified: frozen at the exact moment of falsification
        bytes32 h = commit(id, hunter, PROOF, SALT);
        skip(10 minutes);
        uint256 atReveal = PRINCIPAL * (1 days + 1 + 10 minutes);
        assertEq(reg.getCommit(hunter, h).committedAt, block.timestamp - 10 minutes);
        reveal(id, hunter, PROOF, SALT);
        assertEq(reg.survivalCapitalSeconds(id), atReveal);
        skip(30 days);
        assertEq(reg.survivalCapitalSeconds(id), atReveal);
    }

    function test_slashableAssets_tracksVault_andReportsFailure() public {
        AdvVault adv = newAdv(3);
        uint256 id = createAdvBond(adv, PRINCIPAL);
        (bool ok, uint256 a) = reg.slashableAssets(id);
        assertTrue(ok);
        assertEq(a, PRINCIPAL);
        adv.simulateYield(1_000 * ONE);
        (ok, a) = reg.slashableAssets(id);
        assertTrue(ok);
        assertApproxEqAbs(a, PRINCIPAL + 1_000 * ONE, 2);
        adv.setFail(adv.BIT_CTA(), FailMode.BOMB);
        (ok, a) = reg.slashableAssets(id);
        assertFalse(ok);
        assertEq(a, 0);
        (ok, a) = reg.slashableAssets(4242); // unknown bond: vault is address(0) -> call to an EOA fails
        assertFalse(ok);
    }

    function test_isChallenged_followsDeadlineAndTerminalStates() public {
        uint256 id = createBond(PRINCIPAL);
        assertFalse(reg.isChallenged(id));
        assertFalse(reg.isChallenged(999));
        commit(id, hunter, PROOF, SALT);
        assertTrue(reg.isChallenged(id));
        skip(10 minutes + 24 hours - 1);
        assertTrue(reg.isChallenged(id));
        skip(1);
        // `now <= deadline`: at now == deadline a reveal is still VALID, so the flag is still true
        assertTrue(reg.isChallenged(id));
        skip(1);
        assertFalse(reg.isChallenged(id));
    }

    function test_nonexistentBond_revertsWithStateErrors() public {
        // A never-created bond id has state NONE: operations revert with WrongState / NotSlashable / NoSuchCommit.
        uint256 ghost = 31337;
        vm.expectRevert(IPopperRegistry.WrongState.selector);
        reg.topUp(ghost, 1, 0);
        vm.expectRevert(IPopperRegistry.WrongState.selector);
        reg.skimYield(ghost);
        vm.expectRevert(IPopperRegistry.WrongState.selector);
        reg.harvestYield(ghost);
        vm.expectRevert(IPopperRegistry.WrongState.selector);
        reg.initiateUnbond(ghost);
        vm.expectRevert(IPopperRegistry.WrongState.selector);
        reg.settle(ghost);
        vm.expectRevert(IPopperRegistry.NotSlashable.selector);
        reg.commitChallenge{value: 0.01 ether}(ghost, bytes32(uint256(1)));
        vm.expectRevert(IPopperRegistry.NotSlashable.selector);
        reg.revealAndFalsify(ghost, PROOF, SALT);
        vm.expectRevert(IPopperRegistry.NoSuchCommit.selector);
        reg.resolveCommit(ghost, hunter, bytes32(uint256(1)));
    }

    // ================================================================== SafeCalls direct (library surface)

    function test_safeCalls_staticWord_staticBool_branches() public {
        SafeCallsHarness h = new SafeCallsHarness();
        // a target returning exactly one word 1
        MisbehavingVerifier ok1 = new MisbehavingVerifier(FailMode.NONE);
        (bool ok, uint256 w) = h.word(address(ok1), hex"", 100_000);
        assertTrue(ok);
        assertEq(w, 1);
        (bool okb, bool v) = h.boolean(address(ok1), hex"", 100_000);
        assertTrue(okb);
        assertTrue(v);

        // zero gas cap is rejected up front
        vm.expectRevert(SafeCalls.InsufficientGas.selector);
        h.word(address(ok1), hex"", 0);

        // failure modes all collapse to ok == false, word == 0
        FailMode[6] memory bad = [
            FailMode.REVERT,
            FailMode.BURN_GAS,
            FailMode.BOMB,
            FailMode.SHORT_31,
            FailMode.LONG_64,
            FailMode.EMPTY
        ];
        for (uint256 i; i < bad.length; ++i) {
            MisbehavingVerifier m = new MisbehavingVerifier(bad[i]);
            (ok, w) = h.word(address(m), hex"", 100_000);
            assertFalse(ok, "hostile callee must not look ok");
            assertEq(w, 0);
            (okb, v) = h.boolean(address(m), hex"", 100_000);
            assertFalse(okb);
            assertFalse(v);
        }

        // non-canonical bool words: staticWord says ok, staticBool says not ok
        FailMode[4] memory words =
            [FailMode.WORD_ZERO, FailMode.WORD_TWO, FailMode.WORD_DIRTY, FailMode.WORD_MAX];
        for (uint256 i; i < words.length; ++i) {
            MisbehavingVerifier m = new MisbehavingVerifier(words[i]);
            (ok, w) = h.word(address(m), hex"", 100_000);
            assertTrue(ok);
            (okb, v) = h.boolean(address(m), hex"", 100_000);
            if (words[i] == FailMode.WORD_ZERO) {
                assertTrue(okb);
                assertFalse(v);
            } else {
                assertFalse(okb, "only 0 and 1 are valid bools");
                assertFalse(v);
            }
        }

        // an EOA / empty target: staticcall succeeds with 0 bytes -> not a valid word
        (ok, w) = h.word(makeAddr("nobody"), hex"", 100_000);
        assertFalse(ok);
    }

    function test_safeCalls_gasFloor_exactBoundary() public {
        SafeCallsHarness h = new SafeCallsHarness();
        MisbehavingVerifier ok1 = new MisbehavingVerifier(FailMode.NONE);
        uint256 cap = 300_000;
        uint256 floor = (cap * 64) / 63 + 10_000; // 314_761
        assertEq(floor, 314_761);
        // find the smallest outer gas that gets through; below it the library must say InsufficientGas
        uint256 lo = floor; // outer gas must exceed the floor by the call overhead
        uint256 hi = floor + 100_000;
        while (hi - lo > 1) {
            uint256 mid = (lo + hi) / 2;
            (bool s,) = address(h).call{gas: mid}(abi.encodeCall(h.word, (address(ok1), hex"", cap)));
            if (s) hi = mid;
            else lo = mid;
        }
        // at hi: ok. at hi-1 (== lo): reverts with InsufficientGas exactly
        (bool s1, bytes memory r1) =
            address(h).call{gas: hi}(abi.encodeCall(h.word, (address(ok1), hex"", cap)));
        assertTrue(s1);
        (s1, r1) = address(h).call{gas: hi - 1}(abi.encodeCall(h.word, (address(ok1), hex"", cap)));
        assertFalse(s1);
        assertEq(bytes4(r1), SafeCalls.InsufficientGas.selector);
        assertGt(hi, floor, "outer gas must exceed the floor by the harness overhead");
        assertLt(hi, floor + 20_000, "and only by a small overhead");
    }
}
