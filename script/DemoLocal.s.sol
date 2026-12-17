// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Script, console} from "forge-std/Script.sol";
import {IERC4626} from "@openzeppelin/contracts/interfaces/IERC4626.sol";
import {PopperRegistry} from "../src/PopperRegistry.sol";
import {IPopperRegistry} from "../src/interfaces/IPopperRegistry.sol";
import {IFalsifier} from "../src/interfaces/IFalsifier.sol";
import {CanaryPreimageFalsifier} from "../src/verifiers/CanaryPreimageFalsifier.sol";
import {MockERC20} from "../test/mocks/MockERC20.sol";
import {MockVault} from "../test/mocks/MockVault.sol";

/// @notice LOCAL DEMO ONLY (anvil). Deploys the registry with mock collateral and opens one canary bond so the
///         static client has something to read. Never use against a real network: the mocks have open mint.
///         anvil &  forge script script/DemoLocal.s.sol --rpc-url http://127.0.0.1:8545 --broadcast --offline
contract DemoLocal is Script {
    function run() external {
        vm.startBroadcast();
        PopperRegistry reg = new PopperRegistry(msg.sender, 0.001 ether, 1 ether);
        MockERC20 usd = new MockERC20("Mock USD", "mUSD", 6);
        MockVault vault = new MockVault(usd, 3);
        CanaryPreimageFalsifier ver = new CanaryPreimageFalsifier();
        usd.mint(msg.sender, 1_000_000e6);
        usd.approve(address(reg), 1_000_000e6);
        uint256 id = reg.createBond(
            IPopperRegistry.CreateParams({
                vault: IERC4626(address(vault)),
                verifier: IFalsifier(address(ver)),
                claimParams: abi.encode(keccak256("never-leaked-secret")),
                specHash: keccak256("Our signing key canary stays secret"),
                uri: "ipfs://demo",
                unbondingPeriod: 30 days,
                trancheBps: 500,
                trancheRecipient: address(0),
                commitDepositWei: 0.01 ether,
                assets: 1_000_000e6,
                minShares: 0
            })
        );
        vm.stopBroadcast();
        console.log("registry", address(reg));
        console.log("verifier", address(ver));
        console.log("vault   ", address(vault));
        console.log("bondId  ", id);
    }
}
