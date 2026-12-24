// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {PopperRegistry} from "../src/PopperRegistry.sol";
import {IPopperRegistry} from "../src/interfaces/IPopperRegistry.sol";
import {IFalsifier} from "../src/interfaces/IFalsifier.sol";
import {IERC4626} from "@openzeppelin/contracts/interfaces/IERC4626.sol";
import {CanaryPreimageFalsifier} from "../src/falsifiers/CanaryPreimageFalsifier.sol";
import {RegistrySolvencyFalsifier} from "../extensions/RegistrySolvencyFalsifier.sol";
import {PopperTrustGate} from "../extensions/PopperTrustGate.sol";
import {HuntPool} from "../extensions/HuntPool.sol";
import {DeployExtensions} from "../script/DeployExtensions.s.sol";
import {
    DeployTestVault,
    WorthlessTestToken,
    WorthlessTestVault,
    TestnetOnly
} from "../script/DeployTestVault.s.sol";

/// @dev TEST ONLY. Every env-mutating phase lives in one test: `vm.setEnv` changes the process environment shared by
///      parallel tests and there is no unsetEnv. Run without pre-exported deploy env vars.
contract DeployExtensionsTest is Test {
    function test_deployScripts_guardsSaltPresenceAndCodehash() public {
        require(
            !vm.envExists("EXPECTED_CHAIN_ID") && !vm.envExists("DEPLOY_SALT")
                && !vm.envExists("DEPLOY_TRUST_GATE"),
            "deploy env vars must be unset"
        );
        bytes32 solvencyHash = address(new RegistrySolvencyFalsifier()).codehash;
        bytes32 gateHash = address(new PopperTrustGate()).codehash;
        DeployExtensions ext = new DeployExtensions();
        DeployTestVault tv = new DeployTestVault();

        // DEPLOY_SALT unset: plain CREATE, gate not deployed by default.
        uint64 nonce = vm.getNonce(DEFAULT_SENDER);
        (RegistrySolvencyFalsifier s1, PopperTrustGate g1) = ext.run();
        assertEq(address(s1), vm.computeCreateAddress(DEFAULT_SENDER, nonce), "plain CREATE");
        assertEq(address(s1).codehash, solvencyHash, "solvency codehash");
        assertEq(address(g1), address(0), "gate is opt-in");

        nonce = vm.getNonce(DEFAULT_SENDER);
        (WorthlessTestToken token, WorthlessTestVault vault) = tv.run();
        assertEq(address(token), vm.computeCreateAddress(DEFAULT_SENDER, nonce), "plain CREATE token");
        assertEq(vault.asset(), address(token));

        // Chain guard: a wrong EXPECTED_CHAIN_ID reverts every entry point.
        vm.setEnv("EXPECTED_CHAIN_ID", "84532");
        vm.expectRevert(bytes("wrong chain: EXPECTED_CHAIN_ID"));
        ext.run();
        vm.expectRevert(bytes("wrong chain: EXPECTED_CHAIN_ID"));
        ext.runHuntPool();
        vm.expectRevert(bytes("wrong chain: EXPECTED_CHAIN_ID"));
        tv.run();

        // The test vault is hard-limited to 31337 and 84532 even when EXPECTED_CHAIN_ID agrees.
        vm.chainId(8453);
        vm.setEnv("EXPECTED_CHAIN_ID", "8453");
        vm.expectRevert(abi.encodeWithSelector(TestnetOnly.selector, uint256(8453)));
        tv.run();
        vm.chainId(31337);
        vm.setEnv("EXPECTED_CHAIN_ID", "31337");

        // DEPLOY_TRUST_GATE is 0 or 1; anything else fails instead of silently skipping the gate.
        string[4] memory bad = ["2", "true", "yes", ""];
        for (uint256 i; i < bad.length; ++i) {
            vm.setEnv("DEPLOY_TRUST_GATE", bad[i]);
            vm.expectRevert();
            ext.run();
        }
        vm.setEnv("DEPLOY_TRUST_GATE", "0");
        (, PopperTrustGate g0) = ext.run();
        assertEq(address(g0), address(0), "0 skips the gate");

        // DEPLOY_SALT set to zero is still a salt: CREATE2 through the deterministic factory, gate included.
        vm.setEnv("DEPLOY_SALT", vm.toString(bytes32(0)));
        vm.setEnv("DEPLOY_TRUST_GATE", "1");
        (RegistrySolvencyFalsifier s2, PopperTrustGate g2) = ext.run();
        assertEq(
            address(s2),
            vm.computeCreate2Address(
                bytes32(0), keccak256(type(RegistrySolvencyFalsifier).creationCode), CREATE2_FACTORY
            ),
            "CREATE2 solvency"
        );
        assertEq(
            address(g2),
            vm.computeCreate2Address(
                bytes32(0), keccak256(type(PopperTrustGate).creationCode), CREATE2_FACTORY
            ),
            "CREATE2 gate"
        );
        assertEq(address(s2).codehash, solvencyHash);
        assertEq(address(g2).codehash, gateHash);
        (WorthlessTestToken t2,) = tv.run();
        assertEq(
            address(t2),
            vm.computeCreate2Address(
                bytes32(0), keccak256(type(WorthlessTestToken).creationCode), CREATE2_FACTORY
            ),
            "CREATE2 token"
        );

        _checkHuntPool(ext, token, vault);
    }

    function _checkHuntPool(DeployExtensions ext, WorthlessTestToken token, WorthlessTestVault vault)
        private
    {
        PopperRegistry reg = new PopperRegistry(makeAddr("sink"), 1, 1 ether);
        CanaryPreimageFalsifier canary = new CanaryPreimageFalsifier();
        token.faucet(address(this), 1000e18);
        token.approve(address(reg), 1000e18);
        uint256 id = reg.createBond(
            IPopperRegistry.CreateParams({
                vault: IERC4626(address(vault)),
                verifier: IFalsifier(address(canary)),
                claimParams: abi.encode(keccak256("x")),
                specHash: keccak256("spec"),
                uri: "",
                unbondingPeriod: 14 days,
                trancheBps: 0,
                commitDepositWei: 1,
                assets: 1000e18,
                minShares: 0
            })
        );
        vm.setEnv("HUNT_REGISTRY", vm.toString(address(reg)));
        vm.setEnv("HUNT_BOND_ID", vm.toString(id));
        vm.setEnv("HUNT_BOUNTY_TOKEN", vm.toString(address(token)));
        vm.setEnv("HUNT_DEADLINE", vm.toString(block.timestamp + 7 days));
        HuntPool pool = ext.runHuntPool();
        assertEq(address(pool.REGISTRY()), address(reg));
        assertEq(pool.BOND_ID(), id);
        assertGt(address(pool).code.length, 0);
    }
}
