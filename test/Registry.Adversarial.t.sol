// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Base} from "./Base.t.sol";
import {PopperRegistry} from "../src/PopperRegistry.sol";
import {IPopperRegistry} from "../src/interfaces/IPopperRegistry.sol";
import {IFalsifier} from "../src/interfaces/IFalsifier.sol";
import {IERC4626} from "@openzeppelin/contracts/interfaces/IERC4626.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {
    RevertingFalsifier,
    GasBurnFalsifier,
    ReturndataBombFalsifier,
    NonCanonicalBoolFalsifier
} from "./mocks/MockFalsifiers.sol";
import {FeeToken, HostileVault, ReentrantVault, ReentrantReceiver} from "./mocks/Hostile.sol";
import {MockERC20} from "./mocks/MockERC20.sol";
import {MockVault} from "./mocks/MockVault.sol";

/// @dev Hostile verifiers, vaults, tokens and receivers (design section 11).
contract RegistryAdversarialTest is Base {
    uint256 internal constant P = 1_000_000 * ONE;
    bytes32 internal constant SALT = bytes32(uint256(0xabc));

    function _bondWithVerifier(address v) internal returns (uint256 id) {
        IPopperRegistry.CreateParams memory p = params(P);
        p.verifier = IFalsifier(v);
        id = createBond(p);
    }

    function _commitAndMature(uint256 id, address who) internal {
        bytes32 h = reg.commitHashOf(id, who, keccak256(PROOF), SALT);
        vm.prank(who);
        reg.commitChallenge{value: 0.01 ether}(id, h);
        skip(reg.COMMIT_MATURITY());
    }

    // ---------------- verifier attacks ----------------
    function test_verifier_reverting_isVerifierCallFailed() public {
        uint256 id = _bondWithVerifier(address(new RevertingFalsifier()));
        _commitAndMature(id, hunter);
        vm.prank(hunter);
        vm.expectRevert(IPopperRegistry.VerifierCallFailed.selector);
        reg.revealAndFalsify(id, PROOF, SALT);
    }

    function test_verifier_returndataBomb_rejectedCheaply() public {
        uint256 id = _bondWithVerifier(address(new ReturndataBombFalsifier()));
        _commitAndMature(id, hunter);
        vm.prank(hunter);
        // The callee pays for building its own 1 MiB return blob (its gas, the hunter's tx); the registry never
        // copies it, so only the strict length check runs and the call is a clean revert.
        vm.expectRevert(IPopperRegistry.VerifierCallFailed.selector);
        reg.revealAndFalsify(id, PROOF, SALT);
    }

    function test_verifier_nonCanonicalBool_rejected() public {
        uint256 id = _bondWithVerifier(address(new NonCanonicalBoolFalsifier()));
        _commitAndMature(id, hunter);
        vm.prank(hunter);
        vm.expectRevert(IPopperRegistry.VerifierCallFailed.selector);
        reg.revealAndFalsify(id, PROOF, SALT);
    }

    function test_verifier_gasBurner_cannotTrapState() public {
        uint256 id = _bondWithVerifier(address(new GasBurnFalsifier()));
        _commitAndMature(id, hunter);
        vm.prank(hunter);
        (bool ok,) = address(reg).call{gas: 2_000_000}(
            abi.encodeCall(IPopperRegistry.revealAndFalsify, (id, PROOF, SALT))
        );
        assertFalse(ok);
        // bond untouched, still unbondable by claimant, commit still there
        assertEq(uint8(reg.getBond(id).state), uint8(IPopperRegistry.BondState.ACTIVE));
        vm.prank(claimant);
        reg.initiateUnbond(id);
    }

    function test_verifier_noCodeAtRevealReverts() public {
        uint256 id = createBond(P);
        _commitAndMature(id, hunter);
        vm.etch(address(verifier), "");
        vm.prank(hunter);
        vm.expectRevert(IPopperRegistry.VerifierCodeChanged.selector);
        reg.revealAndFalsify(id, PROOF, SALT);
    }

    // ---------------- hostile vault views ----------------
    function _hostileBond() internal returns (HostileVault hv, uint256 id) {
        hv = new HostileVault(usd);
        IPopperRegistry.CreateParams memory p = params(P);
        p.vault = IERC4626(address(hv));
        id = createBond(p);
    }

    function test_hostileVault_cannotBlockFalsification() public {
        (HostileVault hv, uint256 id) = _hostileBond();
        hv.setMode(HostileVault.Mode.BURN_GAS);
        // G2: falsification performs no vault call at all
        falsify(id, hunter, PROOF, SALT);
        assertEq(uint8(reg.getBond(id).state), uint8(IPopperRegistry.BondState.FALSIFIED));
        assertGt(reg.shareCredits(address(hv), hunter), 0);
    }

    function test_hostileVault_cannotTrapClaimantAtSettle() public {
        HostileVault.Mode[4] memory modes = [
            HostileVault.Mode.REVERT,
            HostileVault.Mode.BURN_GAS,
            HostileVault.Mode.BOMB,
            HostileVault.Mode.SHORT
        ];
        for (uint256 i; i < modes.length; i++) {
            (HostileVault hv, uint256 id) = _hostileBond();
            vm.prank(claimant);
            reg.initiateUnbond(id);
            hv.setMode(modes[i]);
            skip(14 days);
            uint256 s = reg.getBond(id).shares;
            reg.settle(id);
            assertEq(reg.shareCredits(address(hv), claimant), s, "all shares go back to claimant");
            assertEq(uint8(reg.getBond(id).state), uint8(IPopperRegistry.BondState.WITHDRAWN));
        }
    }

    function test_hostileVault_explicitMaintenanceRevertsInsteadOfMisaccounting() public {
        (HostileVault hv, uint256 id) = _hostileBond();
        hv.setMode(HostileVault.Mode.REVERT);
        vm.expectRevert(IPopperRegistry.VaultCallFailed.selector);
        reg.skimYield(id);
        vm.prank(claimant);
        vm.expectRevert(IPopperRegistry.VaultCallFailed.selector);
        reg.harvestYield(id);
    }

    function test_hostileVault_gasBurnIsBounded() public {
        (HostileVault hv, uint256 id) = _hostileBond();
        hv.setMode(HostileVault.Mode.BURN_GAS);
        uint256 g = gasleft();
        (bool ok, uint256 a) = reg.slashableAssets(id);
        assertFalse(ok);
        assertEq(a, 0);
        assertLt(g - gasleft(), 600_000);
    }

    // ---------------- token attacks ----------------
    function test_feeOnTransferAsset_rejected() public {
        FeeToken ft = new FeeToken();
        MockVault fv = new MockVault(ft, 3);
        IPopperRegistry.CreateParams memory p = params(P);
        p.vault = IERC4626(address(fv));
        ft.mint(claimant, P);
        vm.startPrank(claimant);
        ft.approve(address(reg), P);
        vm.expectRevert(IPopperRegistry.AssetTransferMismatch.selector);
        reg.createBond(p);
        vm.stopPrank();
    }

    function test_assetIsVault_rejected() public {
        // a vault that names itself as its own asset
        SelfAssetVault sv = new SelfAssetVault();
        IPopperRegistry.CreateParams memory p = params(P);
        p.vault = IERC4626(address(sv));
        vm.prank(claimant);
        vm.expectRevert(IPopperRegistry.AssetIsVault.selector);
        reg.createBond(p);
    }

    // ---------------- reentrancy ----------------
    function _reentrantBond(bytes memory payload)
        internal
        returns (ReentrantVault rv, bool ok, bytes memory ret)
    {
        rv = new ReentrantVault(usd);
        rv.arm(address(reg), payload);
        IPopperRegistry.CreateParams memory p = params(P);
        p.vault = IERC4626(address(rv));
        createBond(p);
        ok = rv.reentrySucceeded();
        ret = rv.reentryRevertData();
    }

    function test_reentrancy_viaVaultDeposit_blocked() public {
        bytes[4] memory payloads = [
            abi.encodeCall(IPopperRegistry.skimYield, (1)),
            abi.encodeCall(IPopperRegistry.withdrawEth, (address(this), 0)),
            abi.encodeCall(IPopperRegistry.sweepEth, ()),
            abi.encodeCall(IPopperRegistry.topUp, (1, 1, 0))
        ];
        for (uint256 i; i < payloads.length; i++) {
            (ReentrantVault rv, bool ok, bytes memory ret) = _reentrantBond(payloads[i]);
            assertTrue(rv.attempted());
            assertFalse(ok, "reentry must fail");
            assertEq(bytes4(ret), ReentrancyGuard.ReentrancyGuardReentrantCall.selector);
        }
    }

    function test_reentrancy_ethWithdrawCannotDoubleSpend() public {
        uint256 id = createBond(P);
        ReentrantReceiver rr = new ReentrantReceiver();
        bytes32 h = reg.commitHashOf(id, address(rr), keccak256(PROOF), SALT);
        vm.deal(address(rr), 1 ether);
        vm.prank(address(rr));
        reg.commitChallenge{value: 0.01 ether}(id, h);
        skip(reg.COMMIT_MATURITY());
        vm.prank(address(rr));
        reg.revealAndFalsify(id, PROOF, SALT);
        assertEq(reg.ethCredits(address(rr)), 0.01 ether);

        rr.arm(address(reg), abi.encodeCall(IPopperRegistry.withdrawEth, (address(rr), 0.01 ether)));
        vm.prank(address(rr));
        reg.withdrawEth(address(rr), 0.01 ether);
        assertFalse(rr.reentrySucceeded());
        assertEq(reg.ethCredits(address(rr)), 0);
        assertEq(address(rr).balance, 1 ether - 0.01 ether + 0.01 ether);
    }

    // ---------------- misc griefing ----------------
    function test_spamCommits_costTheSpammerHalf() public {
        uint256 id = createBond(P);
        for (uint256 i; i < 20; i++) {
            bytes32 h = bytes32(i + 1);
            vm.prank(other);
            reg.commitChallenge{value: 0.01 ether}(id, h);
        }
        skip(reg.COMMIT_MATURITY() + reg.REVEAL_WINDOW() + 1);
        for (uint256 i; i < 20; i++) {
            reg.resolveCommit(id, other, bytes32(i + 1));
        }
        assertEq(reg.ethCredits(claimant), 0.1 ether);
        assertEq(reg.ethCredits(sink), 0.1 ether);
        assertEq(reg.ethCredits(other), 0);
    }

    function test_claimantCannotFalsifyAroundFee() public {
        // self-slash still pays the 3% slash fee + tranche: capital is destroyed
        uint256 id = createBond(P);
        uint256 s = reg.getBond(id).shares;
        falsify(id, claimant, PROOF, SALT);
        assertEq(reg.shareCredits(address(vault), sink), s * 300 / 10_000);
    }

    /// @dev SPEC 5.5: an attacker front-runs the first deposit into an empty vault with a donation. The registry
    ///      measures shares received, so `minShares` is the claimant's slippage guard and it triggers.
    function test_emptyVaultDonation_minSharesGuardTriggers() public {
        MockVault v0 = new MockVault(usd, 0); // offset 0 = classic ERC-4626 inflation surface
        usd.mint(other, 1);
        vm.startPrank(other);
        usd.approve(address(v0), 1);
        v0.deposit(1, other); // 1 share
        vm.stopPrank();
        v0.simulateYield(10 * P); // donation: share price explodes
        IPopperRegistry.CreateParams memory p = params(P);
        p.vault = IERC4626(address(v0));
        p.minShares = 1; // claimant expects at least some shares; honest price would give ~P/(price)
        usd.mint(claimant, P);
        vm.startPrank(claimant);
        usd.approve(address(reg), P);
        // P / (10P + 1) rounds to 0 shares: refused outright even with a tiny minShares floor
        vm.expectRevert(IPopperRegistry.SlippageExceeded.selector);
        reg.createBond(p);
        vm.stopPrank();
    }

    function test_donationToRegistryIsIgnored() public {
        uint256 id = createBond(P);
        uint256 before = reg.getBond(id).shares;
        usd.mint(address(this), 100 * ONE);
        usd.approve(address(vault), 100 * ONE);
        uint256 donated = vault.deposit(100 * ONE, address(reg));
        assertGt(donated, 0);
        assertEq(reg.getBond(id).shares, before);
        falsify(id, hunter, PROOF, SALT);
        // donated shares are not distributed to anyone: they stay as unclaimed surplus
        uint256 credited = reg.shareCredits(address(vault), hunter) + reg.shareCredits(address(vault), sink);
        assertEq(vault.balanceOf(address(reg)), credited + donated);
    }

    receive() external payable {}
}

contract SelfAssetVault {
    function asset() external view returns (address) {
        return address(this);
    }
}
