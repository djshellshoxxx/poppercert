// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Base} from "./Base.t.sol";
import {PopperRegistry} from "../src/PopperRegistry.sol";
import {IPopperRegistry} from "../src/interfaces/IPopperRegistry.sol";
import {IFalsifier} from "../src/interfaces/IFalsifier.sol";
import {IERC4626} from "@openzeppelin/contracts/interfaces/IERC4626.sol";
import {AlwaysFalseFalsifier, AlwaysTrueFalsifier} from "./mocks/MockFalsifiers.sol";
import {MockVault} from "./mocks/MockVault.sol";
import {MockERC20} from "./mocks/MockERC20.sol";

/// @dev Every function and every revert of the registry.
contract RegistryUnitTest is Base {
    uint256 internal constant P = 1_000_000 * ONE;
    bytes32 internal constant SALT = bytes32(uint256(0x5a17));

    function commit(uint256 id, address who, bytes memory proof, bytes32 salt) internal returns (bytes32 h) {
        h = reg.commitHashOf(id, who, keccak256(proof), salt);
        uint96 dep = reg.getBond(id).commitDepositWei;
        vm.prank(who);
        reg.commitChallenge{value: dep}(id, h);
    }

    // ---------------- constructor ----------------
    function test_constructor_immutables() public view {
        assertEq(reg.FEE_SINK(), sink);
        assertEq(reg.MIN_COMMIT_DEPOSIT(), MIN_DEP);
        assertEq(reg.MAX_COMMIT_DEPOSIT(), MAX_DEP);
    }

    function test_constructor_reverts() public {
        vm.expectRevert(IPopperRegistry.ZeroAddress.selector);
        new PopperRegistry(address(0), 1, 2);
        vm.expectRevert(IPopperRegistry.CommitDepositOutOfRange.selector);
        new PopperRegistry(sink, 0, 2);
        vm.expectRevert(IPopperRegistry.CommitDepositOutOfRange.selector);
        new PopperRegistry(sink, 3, 2);
        vm.expectRevert(IPopperRegistry.CommitDepositOutOfRange.selector);
        new PopperRegistry(sink, 1, uint256(type(uint96).max) + 1);
    }

    // ---------------- createBond ----------------
    function _expectCreateRevert(IPopperRegistry.CreateParams memory p, bytes4 sel) internal {
        usd.mint(claimant, p.assets);
        vm.startPrank(claimant);
        usd.approve(address(reg), p.assets);
        vm.expectRevert(sel);
        reg.createBond(p);
        vm.stopPrank();
    }

    function test_create_reverts() public {
        IPopperRegistry.CreateParams memory p = params(P);
        p.assets = 0;
        _expectCreateRevert(p, IPopperRegistry.ZeroAmount.selector);

        p = params(P);
        p.vault = IERC4626(address(0xBEEF));
        _expectCreateRevert(p, IPopperRegistry.NotAContract.selector);

        p = params(P);
        p.verifier = IFalsifier(address(0xBEEF));
        _expectCreateRevert(p, IPopperRegistry.NotAContract.selector);

        p = params(P);
        p.claimParams = new bytes(2049);
        _expectCreateRevert(p, IPopperRegistry.ClaimParamsTooLarge.selector);

        p = params(P);
        p.unbondingPeriod = 14 days - 1;
        _expectCreateRevert(p, IPopperRegistry.UnbondingPeriodOutOfRange.selector);
        p.unbondingPeriod = 365 days + 1;
        _expectCreateRevert(p, IPopperRegistry.UnbondingPeriodOutOfRange.selector);

        p = params(P);
        p.trancheBps = 1501;
        _expectCreateRevert(p, IPopperRegistry.TrancheOutOfRange.selector);
        p = params(P);
        p.trancheBps = 0;
        p.trancheRecipient = other;
        _expectCreateRevert(p, IPopperRegistry.TrancheOutOfRange.selector);

        p = params(P);
        p.commitDepositWei = uint96(MIN_DEP - 1);
        _expectCreateRevert(p, IPopperRegistry.CommitDepositOutOfRange.selector);
        p.commitDepositWei = uint96(MAX_DEP + 1);
        _expectCreateRevert(p, IPopperRegistry.CommitDepositOutOfRange.selector);
    }

    function test_create_boundsAccepted() public {
        IPopperRegistry.CreateParams memory p = params(P);
        p.unbondingPeriod = 14 days;
        p.commitDepositWei = uint96(MIN_DEP);
        p.trancheBps = 1500;
        createBond(p);
        p.unbondingPeriod = 365 days;
        p.commitDepositWei = uint96(MAX_DEP);
        createBond(p);
        assertEq(reg.bondCount(), 2);
    }

    function test_create_slippageReverts() public {
        IPopperRegistry.CreateParams memory p = params(P);
        p.minShares = type(uint256).max;
        _expectCreateRevert(p, IPopperRegistry.SlippageExceeded.selector);
    }

    function test_create_emitsEvents() public {
        IPopperRegistry.CreateParams memory p = params(P);
        usd.mint(claimant, P);
        vm.startPrank(claimant);
        usd.approve(address(reg), P);
        vm.expectEmit(true, false, false, true);
        emit IPopperRegistry.BondMetadata(1, p.claimParams, p.uri);
        reg.createBond(p);
        vm.stopPrank();
    }

    function test_create_leavesNoAllowance() public {
        createBond(P);
        assertEq(usd.allowance(address(reg), address(vault)), 0);
        assertEq(usd.balanceOf(address(reg)), 0);
    }

    // ---------------- topUp ----------------
    function test_topUp_anyoneFundsClaimantsBond() public {
        uint256 id = createBond(P);
        usd.mint(other, 500 * ONE);
        vm.startPrank(other);
        usd.approve(address(reg), 500 * ONE);
        reg.topUp(id, 500 * ONE, 0);
        vm.stopPrank();
        IPopperRegistry.Bond memory b = reg.getBond(id);
        assertEq(b.principalAssets, P + 500 * ONE);
        assertEq(b.claimant, claimant);
    }

    function test_topUp_reverts() public {
        uint256 id = createBond(P);
        vm.expectRevert(IPopperRegistry.ZeroAmount.selector);
        reg.topUp(id, 0, 0);
        vm.expectRevert(IPopperRegistry.WrongState.selector);
        reg.topUp(999, 1, 0);

        usd.mint(other, 10 * ONE);
        vm.startPrank(other);
        usd.approve(address(reg), 10 * ONE);
        vm.expectRevert(IPopperRegistry.SlippageExceeded.selector);
        reg.topUp(id, 10 * ONE, type(uint256).max);
        vm.stopPrank();

        vm.prank(claimant);
        reg.initiateUnbond(id);
        vm.expectRevert(IPopperRegistry.WrongState.selector);
        reg.topUp(id, 10 * ONE, 0);
    }

    function test_topUp_chargesOldYieldBeforeNewPrincipal() public {
        uint256 id = createBond(P);
        vault.simulateYield(100_000 * ONE);
        usd.mint(claimant, P);
        vm.startPrank(claimant);
        usd.approve(address(reg), P);
        reg.topUp(id, P, 0);
        vm.stopPrank();
        uint256 feeValue = vault.convertToAssets(reg.shareCredits(address(vault), sink));
        assertApproxEqAbs(feeValue, 10_000 * ONE, 3 * ONE);
        // new principal did not itself count as yield
        reg.skimYield(id);
        assertApproxEqAbs(
            vault.convertToAssets(reg.shareCredits(address(vault), sink)), 10_000 * ONE, 3 * ONE
        );
    }

    // ---------------- skim / harvest ----------------
    function test_skim_wrongState() public {
        vm.expectRevert(IPopperRegistry.WrongState.selector);
        reg.skimYield(1);
    }

    function test_skim_noFeeOnDrawdownOrRecoveryToMark() public {
        uint256 id = createBond(P);
        vault.simulateLoss(200_000 * ONE);
        reg.skimYield(id);
        assertEq(reg.shareCredits(address(vault), sink), 0);
        vault.simulateYield(150_000 * ONE); // still below the mark
        reg.skimYield(id);
        assertEq(reg.shareCredits(address(vault), sink), 0);
    }

    function test_harvest_reverts() public {
        uint256 id = createBond(P);
        vm.expectRevert(IPopperRegistry.NotClaimant.selector);
        reg.harvestYield(id);
        vm.prank(claimant);
        vm.expectRevert(IPopperRegistry.NothingToHarvest.selector);
        reg.harvestYield(id);
        vm.prank(claimant);
        reg.initiateUnbond(id);
        vm.prank(claimant);
        vm.expectRevert(IPopperRegistry.WrongState.selector);
        reg.harvestYield(id);
    }

    function test_harvest_thenFalsify_stillPaysAtLeastPrincipalToHunter() public {
        uint256 id = createBond(P);
        vault.simulateYield(100_000 * ONE);
        vm.prank(claimant);
        reg.harvestYield(id);
        falsify(id, hunter, PROOF, SALT);
        uint256 hunterAssets = vault.convertToAssets(reg.shareCredits(address(vault), hunter));
        assertGe(hunterAssets, (P * 97) / 100 - 3 * ONE);
    }

    // ---------------- unbond / settle ----------------
    function test_unbond_reverts() public {
        uint256 id = createBond(P);
        vm.expectRevert(IPopperRegistry.NotClaimant.selector);
        reg.initiateUnbond(id);
        vm.prank(claimant);
        reg.initiateUnbond(id);
        vm.prank(claimant);
        vm.expectRevert(IPopperRegistry.WrongState.selector);
        reg.initiateUnbond(id);
    }

    function test_unbond_setsReadyAtAndEmits() public {
        uint256 id = createBond(P);
        vm.expectEmit(true, false, false, true);
        emit IPopperRegistry.UnbondingStarted(id, uint40(block.timestamp + 14 days));
        vm.prank(claimant);
        reg.initiateUnbond(id);
    }

    function test_settle_wrongState() public {
        uint256 id = createBond(P);
        vm.expectRevert(IPopperRegistry.WrongState.selector);
        reg.settle(id);
    }

    function test_settle_holdbackFromCommitDuringUnbonding() public {
        uint256 id = createBond(P);
        vm.prank(claimant);
        reg.initiateUnbond(id);
        skip(14 days - 1 hours);
        commit(id, hunter, PROOF, SALT); // before readyAt -> holdUntil
        skip(1 hours);
        vm.expectRevert(IPopperRegistry.NotYetWithdrawable.selector);
        reg.settle(id);
        // hunter can still win inside their window even though readyAt passed
        skip(reg.COMMIT_MATURITY());
        vm.prank(hunter);
        reg.revealAndFalsify(id, PROOF, SALT);
        assertEq(uint8(reg.getBond(id).state), uint8(IPopperRegistry.BondState.FALSIFIED));
    }

    function test_settle_holdbackIsCappedToOneWindow() public {
        uint256 id = createBond(P);
        vm.prank(claimant);
        reg.initiateUnbond(id);
        // spam commits all the way to the last second
        for (uint256 i; i < 5; i++) {
            skip(2 days);
            commit(id, other, "x", bytes32(i));
        }
        skip(14 days - 10 days - 1);
        commit(id, other, "y", bytes32(uint256(99)));
        skip(1);
        // readyAt passed; hold lasts at most one window past it
        skip(reg.COMMIT_MATURITY() + reg.REVEAL_WINDOW() + 1);
        reg.settle(id);
        assertEq(uint8(reg.getBond(id).state), uint8(IPopperRegistry.BondState.WITHDRAWN));
    }

    function test_settle_commitAfterReadyAtDoesNotExtend() public {
        uint256 id = createBond(P);
        vm.prank(claimant);
        reg.initiateUnbond(id);
        skip(14 days);
        commit(id, other, "z", SALT); // at/after readyAt
        reg.settle(id); // not held back
        assertEq(uint8(reg.getBond(id).state), uint8(IPopperRegistry.BondState.WITHDRAWN));
    }

    function test_settle_isTerminal() public {
        uint256 id = createBond(P);
        vm.prank(claimant);
        reg.initiateUnbond(id);
        skip(14 days);
        reg.settle(id);
        vm.expectRevert(IPopperRegistry.WrongState.selector);
        reg.settle(id);
        vm.expectRevert(IPopperRegistry.NotSlashable.selector);
        reg.commitChallenge{value: 0.01 ether}(id, bytes32(uint256(1)));
        vm.expectRevert(IPopperRegistry.WrongState.selector);
        reg.skimYield(id);
    }

    // ---------------- commit ----------------
    function test_commit_reverts() public {
        uint256 id = createBond(P);
        vm.expectRevert(IPopperRegistry.NotSlashable.selector);
        reg.commitChallenge{value: 0.01 ether}(77, bytes32(uint256(1)));
        vm.prank(hunter);
        vm.expectRevert(IPopperRegistry.WrongDeposit.selector);
        reg.commitChallenge{value: 0.01 ether - 1}(id, bytes32(uint256(1)));
        vm.prank(hunter);
        vm.expectRevert(IPopperRegistry.WrongDeposit.selector);
        reg.commitChallenge{value: 0.01 ether + 1}(id, bytes32(uint256(1)));
        commit(id, hunter, PROOF, SALT);
        bytes32 dup = reg.commitHashOf(id, hunter, keccak256(PROOF), SALT);
        vm.prank(hunter);
        vm.expectRevert(IPopperRegistry.CommitExists.selector);
        reg.commitChallenge{value: 0.01 ether}(id, dup);
    }

    function test_commit_squattingAnotherHuntersHashIsHarmless() public {
        uint256 id = createBond(P);
        bytes32 h = reg.commitHashOf(id, hunter, keccak256(PROOF), SALT);
        vm.prank(other);
        reg.commitChallenge{value: 0.01 ether}(id, h); // squat the exact hash
        vm.prank(hunter);
        reg.commitChallenge{value: 0.01 ether}(id, h); // hunter's own key differs, no collision
        skip(reg.COMMIT_MATURITY());
        vm.prank(hunter);
        reg.revealAndFalsify(id, PROOF, SALT);
        assertEq(uint8(reg.getBond(id).state), uint8(IPopperRegistry.BondState.FALSIFIED));
    }

    function test_isChallenged_derivedFromDeadline() public {
        uint256 id = createBond(P);
        assertFalse(reg.isChallenged(id));
        commit(id, hunter, PROOF, SALT);
        assertTrue(reg.isChallenged(id));
        skip(reg.COMMIT_MATURITY() + reg.REVEAL_WINDOW());
        assertTrue(reg.isChallenged(id));
        skip(1);
        assertFalse(reg.isChallenged(id));
    }

    function test_commit_concurrentCommitsDoNotBlockTheWinner() public {
        uint256 id = createBond(P);
        for (uint256 i; i < 10; i++) {
            commit(id, other, "junk", bytes32(i)); // junk commits first
        }
        commit(id, hunter, PROOF, SALT);
        skip(reg.COMMIT_MATURITY());
        vm.prank(hunter);
        reg.revealAndFalsify(id, PROOF, SALT);
        assertEq(uint8(reg.getBond(id).state), uint8(IPopperRegistry.BondState.FALSIFIED));
    }

    // ---------------- reveal ----------------
    function test_reveal_reverts() public {
        uint256 id = createBond(P);
        vm.prank(hunter);
        vm.expectRevert(IPopperRegistry.NoSuchCommit.selector);
        reg.revealAndFalsify(id, PROOF, SALT);

        commit(id, hunter, PROOF, SALT);
        skip(reg.COMMIT_MATURITY());
        // wrong bond id with a real commit
        uint256 id2 = createBond(P);
        vm.prank(hunter);
        vm.expectRevert(IPopperRegistry.NoSuchCommit.selector);
        reg.revealAndFalsify(id2, PROOF, SALT);
        // wrong salt / proof
        vm.prank(hunter);
        vm.expectRevert(IPopperRegistry.NoSuchCommit.selector);
        reg.revealAndFalsify(id, PROOF, bytes32(uint256(1)));
        // closes after window
        skip(reg.REVEAL_WINDOW() + 1);
        vm.prank(hunter);
        vm.expectRevert(IPopperRegistry.RevealWindowClosed.selector);
        reg.revealAndFalsify(id, PROOF, SALT);
    }

    function test_reveal_lastSecondOfWindowStillValid() public {
        uint256 id = createBond(P);
        commit(id, hunter, PROOF, SALT);
        skip(reg.COMMIT_MATURITY() + reg.REVEAL_WINDOW());
        vm.prank(hunter);
        reg.revealAndFalsify(id, PROOF, SALT);
        assertEq(uint8(reg.getBond(id).state), uint8(IPopperRegistry.BondState.FALSIFIED));
    }

    function test_reveal_invalidProofRevertsAndKeepsCommit() public {
        uint256 id = createBond(P);
        bytes memory bad = "not the swan";
        commit(id, hunter, bad, SALT);
        skip(reg.COMMIT_MATURITY());
        vm.prank(hunter);
        vm.expectRevert(IPopperRegistry.NotFalsified.selector);
        reg.revealAndFalsify(id, bad, SALT);
        assertEq(
            reg.getCommit(hunter, reg.commitHashOf(id, hunter, keccak256(bad), SALT)).committedAt != 0, true
        );
        assertEq(uint8(reg.getBond(id).state), uint8(IPopperRegistry.BondState.ACTIVE));
    }

    function test_reveal_afterTerminalReverts() public {
        uint256 id = createBond(P);
        falsify(id, hunter, PROOF, SALT);
        vm.prank(other);
        vm.expectRevert(IPopperRegistry.NotSlashable.selector);
        reg.revealAndFalsify(id, PROOF, SALT);
    }

    function test_reveal_verifierCodeChangedReverts() public {
        uint256 id = createBond(P);
        commit(id, hunter, PROOF, SALT);
        skip(reg.COMMIT_MATURITY());
        vm.etch(address(verifier), address(new AlwaysTrueFalsifier()).code); // metamorphic swap
        vm.prank(hunter);
        vm.expectRevert(IPopperRegistry.VerifierCodeChanged.selector);
        reg.revealAndFalsify(id, PROOF, SALT);
    }

    function test_reveal_alwaysFalseVerifierNeverFalsifies() public {
        IPopperRegistry.CreateParams memory p = params(P);
        p.verifier = IFalsifier(address(new AlwaysFalseFalsifier()));
        uint256 id = createBond(p);
        commit(id, hunter, PROOF, SALT);
        skip(reg.COMMIT_MATURITY());
        vm.prank(hunter);
        vm.expectRevert(IPopperRegistry.NotFalsified.selector);
        reg.revealAndFalsify(id, PROOF, SALT);
    }

    // ---------------- payouts ----------------
    function test_falsify_trancheBurn() public {
        IPopperRegistry.CreateParams memory p = params(P);
        p.trancheBps = 1000;
        uint256 id = createBond(p);
        uint256 s = reg.getBond(id).shares;
        falsify(id, hunter, PROOF, SALT);
        uint256 fee = s * 300 / 10_000;
        uint256 tr = s * 1000 / 10_000;
        assertEq(reg.shareCredits(address(vault), reg.BURN_ADDRESS()), tr);
        assertEq(reg.shareCredits(address(vault), sink), fee);
        assertEq(reg.shareCredits(address(vault), hunter), s - fee - tr);
    }

    function test_falsify_trancheToVictimPool() public {
        IPopperRegistry.CreateParams memory p = params(P);
        p.trancheBps = 1500;
        p.trancheRecipient = other;
        uint256 id = createBond(p);
        uint256 s = reg.getBond(id).shares;
        falsify(id, hunter, PROOF, SALT);
        assertEq(reg.shareCredits(address(vault), other), s * 1500 / 10_000);
    }

    function testFuzz_falsify_sharesConserved(uint256 principal, uint16 tranche, uint256 yieldAmt) public {
        principal = bound(principal, 1 * ONE, 1_000_000_000 * ONE);
        tranche = uint16(bound(tranche, 0, 1500));
        yieldAmt = bound(yieldAmt, 0, principal);
        IPopperRegistry.CreateParams memory p = params(principal);
        p.trancheBps = tranche;
        uint256 id = createBond(p);
        vault.simulateYield(yieldAmt);
        reg.skimYield(id);
        uint256 s = reg.getBond(id).shares;
        uint256 sinkBefore = reg.shareCredits(address(vault), sink);
        falsify(id, hunter, PROOF, SALT);
        address r = reg.BURN_ADDRESS();
        uint256 out = (reg.shareCredits(address(vault), sink) - sinkBefore)
            + reg.shareCredits(address(vault), hunter) + reg.shareCredits(address(vault), r);
        assertEq(out, s, "every share accounted for");
        assertGe(reg.shareCredits(address(vault), hunter), s - s * 300 / 10_000 - s * tranche / 10_000);
    }

    // ---------------- resolveCommit ----------------
    function test_resolve_refundWhenBondClosedInsideWindow() public {
        uint256 id = createBond(P);
        bytes32 h = commit(id, other, "late", SALT);
        falsify(id, hunter, PROOF, bytes32(uint256(2)));
        reg.resolveCommit(id, other, h);
        assertEq(reg.ethCredits(other), 0.01 ether);
        vm.expectRevert(IPopperRegistry.NoSuchCommit.selector);
        reg.resolveCommit(id, other, h);
    }

    function test_resolve_refundWhenBondSettledInsideWindow() public {
        uint256 id = createBond(P);
        vm.prank(claimant);
        reg.initiateUnbond(id);
        skip(14 days);
        bytes32 h = commit(id, other, "x", SALT); // after readyAt: no holdback
        reg.settle(id);
        reg.resolveCommit(id, other, h);
        assertEq(reg.ethCredits(other), 0.01 ether);
        assertEq(reg.ethCredits(claimant), 0);
    }

    function test_resolve_forfeitWhenAliveThroughWindow() public {
        uint256 id = createBond(P);
        bytes32 h = commit(id, other, "x", SALT);
        skip(reg.COMMIT_MATURITY() + reg.REVEAL_WINDOW() + 1);
        reg.resolveCommit(id, other, h);
        assertEq(reg.ethCredits(claimant), 0.005 ether);
        assertEq(reg.ethCredits(sink), 0.005 ether);
        assertEq(reg.ethCredits(other), 0);
    }

    function test_resolve_missingOrWrongBond() public {
        uint256 id = createBond(P);
        vm.expectRevert(IPopperRegistry.NoSuchCommit.selector);
        reg.resolveCommit(id, other, bytes32(uint256(1)));
        bytes32 h = commit(id, other, "x", SALT);
        uint256 id2 = createBond(P);
        vm.expectRevert(IPopperRegistry.NoSuchCommit.selector);
        reg.resolveCommit(id2, other, h);
    }

    function test_resolve_lateFalsifyAfterWindowStillForfeits() public {
        uint256 id = createBond(P);
        bytes32 h = commit(id, other, "x", SALT);
        skip(reg.COMMIT_MATURITY() + reg.REVEAL_WINDOW() + 1);
        falsify(id, hunter, PROOF, bytes32(uint256(3))); // closes after other's window
        reg.resolveCommit(id, other, h);
        assertEq(reg.ethCredits(other), 0);
    }

    // ---------------- pull payments ----------------
    function test_withdrawShares_reverts() public {
        vm.expectRevert(IPopperRegistry.ZeroAddress.selector);
        reg.withdrawShares(address(vault), address(0), 0);
        vm.expectRevert(IPopperRegistry.InsufficientCredit.selector);
        reg.withdrawShares(address(vault), other, 1);
    }

    function test_withdrawEth_flowAndReverts() public {
        uint256 id = createBond(P);
        falsify(id, hunter, PROOF, SALT);
        vm.prank(hunter);
        vm.expectRevert(IPopperRegistry.ZeroAddress.selector);
        reg.withdrawEth(address(0), 1);
        vm.prank(hunter);
        vm.expectRevert(IPopperRegistry.InsufficientCredit.selector);
        reg.withdrawEth(hunter, 0.01 ether + 1);
        address dest = makeAddr("dest");
        vm.prank(hunter);
        reg.withdrawEth(dest, 0.01 ether);
        assertEq(dest.balance, 0.01 ether);
        assertEq(reg.ethCredits(hunter), 0);
    }

    function test_withdrawEth_revertingReceiverKeepsCredit() public {
        uint256 id = createBond(P);
        falsify(id, hunter, PROOF, SALT);
        vm.prank(hunter);
        vm.expectRevert(IPopperRegistry.EthTransferFailed.selector);
        reg.withdrawEth(address(usd), 0.01 ether); // token has no receive()
        assertEq(reg.ethCredits(hunter), 0.01 ether);
    }

    function test_sweepFees_andSweepEth() public {
        uint256 id = createBond(P);
        vm.expectRevert(IPopperRegistry.ZeroAmount.selector);
        reg.sweepFees(address(vault));
        vm.expectRevert(IPopperRegistry.ZeroAmount.selector);
        reg.sweepEth();

        bytes32 h = commit(id, other, "x", SALT);
        skip(reg.COMMIT_MATURITY() + reg.REVEAL_WINDOW() + 1);
        reg.resolveCommit(id, other, h);
        falsify(id, hunter, PROOF, bytes32(uint256(5)));

        uint256 credit = reg.shareCredits(address(vault), sink);
        reg.sweepFees(address(vault)); // permissionless
        assertEq(vault.balanceOf(sink), credit);
        assertEq(reg.shareCredits(address(vault), sink), 0);
        reg.sweepEth();
        assertEq(sink.balance, 0.005 ether);
    }

    // ---------------- views ----------------
    function test_slashableAssets_tracksVaultAndSurvivesFailure() public {
        uint256 id = createBond(P);
        (bool ok, uint256 a) = reg.slashableAssets(id);
        assertTrue(ok);
        assertApproxEqAbs(a, P, 2);
        vault.simulateLoss(100_000 * ONE);
        (ok, a) = reg.slashableAssets(id);
        assertLt(a, P);
    }

    function test_commitHashOf_isDomainSeparated() public {
        uint256 id = createBond(P);
        bytes32 h = reg.commitHashOf(id, hunter, keccak256(PROOF), SALT);
        PopperRegistry other2 = new PopperRegistry(sink, MIN_DEP, MAX_DEP);
        assertTrue(h != other2.commitHashOf(id, hunter, keccak256(PROOF), SALT));
        // binds bond, hunter, proof, salt
        assertTrue(h != reg.commitHashOf(id + 1, hunter, keccak256(PROOF), SALT));
        assertTrue(h != reg.commitHashOf(id, other, keccak256(PROOF), SALT));
        assertTrue(h != reg.commitHashOf(id, hunter, keccak256("p2"), SALT));
        assertTrue(h != reg.commitHashOf(id, hunter, keccak256(PROOF), bytes32(uint256(1))));
        // and the chain
        vm.chainId(block.chainid + 1);
        assertTrue(h != reg.commitHashOf(id, hunter, keccak256(PROOF), SALT));
    }

    function testFuzz_survival_isLinearInTimeAndPrincipal(uint256 principal, uint32 dt) public {
        principal = bound(principal, 1, type(uint96).max);
        uint256 id = createBond(principal);
        skip(dt);
        assertEq(reg.survivalCapitalSeconds(id), principal * dt);
    }

    // ---------------- regressions found by the mutation sweep ----------------
    function test_reveal_deletesWinningCommit_noDoubleCredit() public {
        uint256 id = createBond(P);
        bytes32 h = commit(id, hunter, PROOF, SALT);
        skip(reg.COMMIT_MATURITY());
        vm.prank(hunter);
        reg.revealAndFalsify(id, PROOF, SALT);
        vm.expectRevert(IPopperRegistry.NoSuchCommit.selector);
        reg.resolveCommit(id, hunter, h); // would refund the deposit a second time
        assertEq(reg.ethCredits(hunter), 0.01 ether);
        assertEq(reg.getCommit(hunter, h).committedAt, 0);
    }

    function test_resolve_refundAtExactDeadlineClose() public {
        uint256 id = createBond(P);
        bytes32 h = commit(id, other, "x", SALT);
        commit(id, hunter, PROOF, bytes32(uint256(4))); // same block: identical window
        // bond closes exactly on the last second of `other`'s reveal window
        skip(reg.COMMIT_MATURITY() + reg.REVEAL_WINDOW());
        vm.prank(hunter);
        reg.revealAndFalsify(id, PROOF, bytes32(uint256(4)));
        reg.resolveCommit(id, other, h);
        assertEq(reg.ethCredits(other), 0.01 ether, "closed inside window: refund, not forfeit");
    }

    function test_scd_finalOnSlashAndFrozenOnUnbond() public {
        uint256 id = createBond(P);
        skip(10 days);
        falsify(id, hunter, PROOF, SALT); // matures 10 minutes later
        uint256 expected = P * (10 days + reg.COMMIT_MATURITY());
        assertEq(reg.survivalCapitalSeconds(id), expected, "slash accrues up to the reveal");
        skip(30 days);
        assertEq(reg.survivalCapitalSeconds(id), expected, "then frozen");

        uint256 id2 = createBond(P);
        skip(10 days);
        vm.prank(claimant);
        reg.initiateUnbond(id2);
        skip(20 days);
        assertEq(reg.survivalCapitalSeconds(id2), P * 10 days, "unbond freezes at initiation");
    }

    function test_harvest_resetsFeeMark() public {
        uint256 id = createBond(P);
        vault.simulateYield(100_000 * ONE);
        vm.prank(claimant);
        reg.harvestYield(id); // fee on first 100k, claimant takes the rest
        uint256 feeAfterFirst = reg.shareCredits(address(vault), sink);
        vault.simulateYield(100_000 * ONE);
        reg.skimYield(id);
        uint256 second = reg.shareCredits(address(vault), sink) - feeAfterFirst;
        // The bond holds ~1.0M of ~1.1M vault assets, so it earns ~90.9k of the second 100k: fee ~9.09k.
        // If the fee mark were left stale after harvest this would be ~0.09k.
        assertApproxEqAbs(vault.convertToAssets(second), 9_090 * ONE, 100 * ONE);
    }

    function test_settle_zerosBondSharesAndMovesThemToClaimant() public {
        uint256 id = createBond(P);
        uint256 s = reg.getBond(id).shares;
        vm.prank(claimant);
        reg.initiateUnbond(id);
        skip(14 days);
        reg.settle(id);
        assertEq(reg.getBond(id).shares, 0);
        assertEq(reg.shareCredits(address(vault), claimant), s);
        assertEq(reg.getBond(id).closedAt, block.timestamp);
    }

    function test_deposit_underpullingVaultLeavesNoAllowance() public {
        UnderPullVault uv = new UnderPullVault(usd);
        IPopperRegistry.CreateParams memory p = params(P);
        p.vault = IERC4626(address(uv));
        createBond(p);
        assertEq(
            usd.allowance(address(reg), address(uv)), 0, "allowance cleared even if the vault pulled less"
        );
    }
}

/// @dev TEST ONLY. Vault that pulls only half of the approved assets but mints full shares.
contract UnderPullVault is MockVault {
    constructor(MockERC20 a) MockVault(a, 3) {}

    function deposit(uint256 assets, address receiver) external override returns (uint256 shares) {
        shares = previewDeposit(assets);
        require(underlying.transferFrom(msg.sender, address(this), assets / 2), "pull");
        _mint(receiver, shares);
    }
}
