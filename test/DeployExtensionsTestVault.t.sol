// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {IERC4626} from "@openzeppelin/contracts/interfaces/IERC4626.sol";
import {PopperRegistry} from "../src/PopperRegistry.sol";
import {IPopperRegistry} from "../src/interfaces/IPopperRegistry.sol";
import {IFalsifier} from "../src/interfaces/IFalsifier.sol";
import {CanaryPreimageFalsifier} from "../src/falsifiers/CanaryPreimageFalsifier.sol";
import {
    WorthlessTestToken,
    WorthlessTestVault,
    TestnetOnly,
    FaucetCapExceeded
} from "../script/DeployTestVault.s.sol";

/// @dev The testnet-only vault from `script/DeployTestVault.s.sol`: chain guard, faucet cap and a full registry
///      lifecycle on it. Reads no env vars, so it cannot race the deploy-script tests.
contract TestVaultTest is Test {
    bytes internal constant PROOF = "soak canary";
    bytes32 internal constant SALT = keccak256("salt");
    uint96 internal constant DEP = 0.01 ether;

    address internal sink = makeAddr("sink");
    address internal hunter = makeAddr("hunter");

    function test_constructors_revertOutsideTestChains() public {
        WorthlessTestToken token = new WorthlessTestToken();
        vm.chainId(1);
        vm.expectRevert(abi.encodeWithSelector(TestnetOnly.selector, uint256(1)));
        new WorthlessTestToken();
        vm.expectRevert(abi.encodeWithSelector(TestnetOnly.selector, uint256(1)));
        new WorthlessTestVault(token);
        vm.chainId(84532);
        new WorthlessTestVault(token);
    }

    function test_faucet_capPerCall() public {
        WorthlessTestToken token = new WorthlessTestToken();
        uint256 cap = token.FAUCET_CAP_PER_CALL();
        token.faucet(address(this), cap);
        vm.expectRevert(abi.encodeWithSelector(FaucetCapExceeded.selector, cap + 1));
        token.faucet(address(this), cap + 1);
        assertEq(token.balanceOf(address(this)), cap);
    }

    /// The faucet is public, so a stranger can donate to the vault before its first user. That must not brick it.
    function test_vault_donationBeforeFirstDepositKeepsItUsable() public {
        (WorthlessTestToken token, WorthlessTestVault vault) = _deploy();
        assertEq(vault.totalSupply(), vault.balanceOf(address(0xdEaD)), "seed is locked");
        token.faucet(address(vault), token.FAUCET_CAP_PER_CALL());
        token.faucet(address(this), 1000e18);
        token.approve(address(vault), 1000e18);
        uint256 shares = vault.deposit(1000e18, address(this));
        assertApproxEqAbs(vault.redeem(shares, address(this), address(this)), 1000e18, 2);
    }

    function test_vault_redeemNeedsAllowance() public {
        (WorthlessTestToken token, WorthlessTestVault vault) = _deploy();
        token.faucet(address(this), 10e18);
        token.approve(address(vault), 10e18);
        uint256 shares = vault.deposit(10e18, address(this));
        vm.prank(hunter);
        vm.expectRevert();
        vault.redeem(shares, hunter, address(this));
        assertEq(vault.redeem(shares, address(this), address(this)), 10e18);
    }

    function test_registryLifecycle_skimFalsifyAndSettle() public {
        (WorthlessTestToken token, WorthlessTestVault vault) = _deploy();
        PopperRegistry reg = new PopperRegistry(sink, 0.001 ether, 1 ether);
        address canary = address(new CanaryPreimageFalsifier());
        token.faucet(address(this), 2000e18);
        token.approve(address(reg), 2000e18);
        uint256 slashId = reg.createBond(_params(vault, canary, keccak256(PROOF), 500));
        uint256 settleId = reg.createBond(_params(vault, canary, keccak256("unrevealed"), 0));

        // Donating to the vault is yield; the registry takes its 10% fee on it.
        token.faucet(address(vault), 200e18);
        skip(30 days);
        reg.skimYield(slashId);
        assertGt(reg.shareCredits(address(vault), sink), 0, "yield fee");

        bytes32 hash = reg.commitHashOf(slashId, hunter, keccak256(abi.encodePacked(SALT, PROOF)), SALT);
        vm.deal(hunter, 1 ether);
        vm.prank(hunter);
        reg.commitChallenge{value: DEP}(slashId, hash);
        skip(reg.COMMIT_MATURITY() + 1);
        vm.prank(hunter);
        reg.revealAndFalsify(slashId, PROOF, SALT);
        uint256 won = reg.shareCredits(address(vault), hunter);
        assertGt(won, 0);
        vm.prank(hunter);
        reg.withdrawShares(address(vault), hunter, won);
        assertEq(vault.balanceOf(hunter), won);
        reg.sweepFees(address(vault));
        assertGt(vault.balanceOf(sink), 0);

        reg.initiateUnbond(settleId);
        skip(14 days + 1);
        reg.settle(settleId);
        uint256 mine = reg.shareCredits(address(vault), address(this));
        reg.withdrawShares(address(vault), address(this), mine);
        assertGt(vault.redeem(mine, address(this), address(this)), 0);
    }

    function _deploy() private returns (WorthlessTestToken token, WorthlessTestVault vault) {
        token = new WorthlessTestToken();
        vault = new WorthlessTestVault(token);
    }

    function _params(WorthlessTestVault vault, address verifier, bytes32 canaryHash, uint16 trancheBps)
        private
        pure
        returns (IPopperRegistry.CreateParams memory)
    {
        return IPopperRegistry.CreateParams({
            vault: IERC4626(address(vault)),
            verifier: IFalsifier(verifier),
            claimParams: abi.encode(canaryHash),
            specHash: keccak256("spec"),
            uri: "",
            unbondingPeriod: 14 days,
            trancheBps: trancheBps,
            commitDepositWei: DEP,
            assets: 1000e18,
            minShares: 0
        });
    }
}
