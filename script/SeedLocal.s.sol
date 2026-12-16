// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Script, console2} from "forge-std/Script.sol";
import {IERC4626} from "@openzeppelin/contracts/interfaces/IERC4626.sol";
import {PopperRegistry} from "../src/PopperRegistry.sol";
import {IPopperRegistry} from "../src/interfaces/IPopperRegistry.sol";
import {IFalsifier} from "../src/interfaces/IFalsifier.sol";
import {MockERC20} from "../test/mocks/MockERC20.sol";
import {MockVault} from "../test/mocks/MockVault.sol";
import {HashPreimageFalsifier, AlwaysFalseFalsifier} from "../test/mocks/MockFalsifiers.sol";

/// @title SeedLocal
/// @notice !!! TEST / LOCAL ONLY. NEVER FOR PRODUCTION. !!!
///         Deploys the registry plus mock asset / vaults / verifiers on a local anvil node and seeds six bonds so
///         the static client in client/ has something to show. It signs with anvil's public default keys and
///         refuses to run on any chain other than 31337.
///
///         Run (anvil in another terminal):
///           forge script script/SeedLocal.s.sol --rpc-url http://127.0.0.1:8545 --broadcast
///         The last stdout line starting with `SEED_JSON=` carries all addresses and the pending-hunter data.
///
///         Seeded bonds (all created by anvil account 0, "claimant"):
///           1  ACTIVE, 1,000,000 mUSD, yield added and skimmed, honest verifier, vault A, 5% tranche to a wallet
///           2  UNBONDING, 250,000 mUSD, 90 day unbonding period (still unbonding after the harness warps ~15 days)
///           3  ACTIVE with a pending hunter commit; the harness warps 11 minutes and calls revealAndFalsify
///           4  UNBONDING with a 14 day period; the harness warps 15 days and calls settle -> WITHDRAWN
///           5  ACTIVE, 400,000 mUSD, AlwaysFalseFalsifier ("theater" verifier, unknown to the client tiers)
///           6  ACTIVE, 600,000 mUSD in a second vault that then loses 20% (drawdown, unvetted vault)
///         There is no vm.warp here (a broadcast cannot warp); the e2e harness uses anvil_increaseTime.
contract SeedLocal is Script {
    // anvil default accounts (publicly known; worthless outside a local node)
    uint256 internal constant PK_CLAIMANT =
        0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80;
    uint256 internal constant PK_HUNTER = 0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d;
    address internal constant FEE_SINK = 0x90F79bf6EB2c4f870365E785982E1f101E93b906; // anvil account 3
    address internal constant TRANCHE_WALLET = 0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65; // anvil account 5

    uint256 internal constant ONE = 1e6; // 6-decimal mock USD
    bytes internal constant PROOF_FALSIFIED = "the black swan";
    bytes32 internal constant SALT = keccak256("seed-local salt");

    struct Deployed {
        PopperRegistry reg;
        MockERC20 usd;
        MockVault vaultA;
        MockVault vaultB;
        HashPreimageFalsifier honest;
        AlwaysFalseFalsifier theater;
    }

    function run() external {
        require(block.chainid == 31337, "SeedLocal: LOCAL ANVIL ONLY (chain id 31337)");
        address claimant = vm.addr(PK_CLAIMANT);
        address hunter = vm.addr(PK_HUNTER);

        Deployed memory d;
        vm.startBroadcast(PK_CLAIMANT);
        d.reg = new PopperRegistry(FEE_SINK, 0.001 ether, 1 ether);
        d.usd = new MockERC20("Mock USD", "mUSD", 6);
        d.vaultA = new MockVault(d.usd, 3);
        d.vaultB = new MockVault(d.usd, 3);
        d.honest = new HashPreimageFalsifier();
        d.theater = new AlwaysFalseFalsifier();
        d.usd.mint(claimant, 10_000_000 * ONE);
        d.usd.approve(address(d.reg), type(uint256).max);

        // 1: ACTIVE with yield
        bytes memory honestParams = abi.encode(keccak256("proof one"));
        _create(
            d,
            d.vaultA,
            d.honest,
            honestParams,
            "spec one",
            30 days,
            500,
            TRANCHE_WALLET,
            0.01 ether,
            1_000_000 * ONE
        );
        d.vaultA.simulateYield(50_000 * ONE);
        d.reg.skimYield(1);

        // 2: UNBONDING (long)
        _create(
            d,
            d.vaultA,
            d.honest,
            abi.encode(keccak256("proof two")),
            "spec two",
            90 days,
            0,
            address(0),
            0.005 ether,
            250_000 * ONE
        );
        d.reg.initiateUnbond(2);

        // 3: bond that a hunter will falsify (commit now, reveal after the harness warps 10+ minutes)
        _create(
            d,
            d.vaultA,
            d.honest,
            abi.encode(keccak256(PROOF_FALSIFIED)),
            "spec three",
            30 days,
            1000,
            address(0),
            0.01 ether,
            100_000 * ONE
        );

        // 4: UNBONDING with the minimum period (settled by the harness after warping)
        _create(
            d,
            d.vaultA,
            d.honest,
            abi.encode(keccak256("proof four")),
            "spec four",
            14 days,
            0,
            address(0),
            0.002 ether,
            50_000 * ONE
        );
        d.reg.initiateUnbond(4);

        // 5: theater verifier (never falsifiable)
        _create(d, d.vaultA, d.theater, hex"", "spec five", 30 days, 0, address(0), 0.01 ether, 400_000 * ONE);

        // 6: separate vault, then a 20% loss
        _create(
            d,
            d.vaultB,
            d.honest,
            abi.encode(keccak256("proof six")),
            "spec six",
            30 days,
            0,
            address(0),
            0.01 ether,
            600_000 * ONE
        );
        d.vaultB.simulateLoss(120_000 * ONE);
        vm.stopBroadcast();

        // hunter commit for bond 3
        bytes32 commitHash = d.reg.commitHashOf(3, hunter, keccak256(PROOF_FALSIFIED), SALT);
        vm.startBroadcast(PK_HUNTER);
        d.reg.commitChallenge{value: 0.01 ether}(3, commitHash);
        vm.stopBroadcast();

        _report(d, claimant, hunter);
    }

    /// @dev Prints one machine-readable line for the e2e harness. Kept separate to stay under the stack limit.
    function _report(Deployed memory d, address claimant, address hunter) internal view {
        string memory a = string.concat(
            '{"registry":"',
            vm.toString(address(d.reg)),
            '","asset":"',
            vm.toString(address(d.usd)),
            '","vaultA":"'
        );
        a = string.concat(a, vm.toString(address(d.vaultA)), '","vaultB":"', vm.toString(address(d.vaultB)));
        a = string.concat(a, '","honestVerifier":"', vm.toString(address(d.honest)));
        a = string.concat(a, '","theaterVerifier":"', vm.toString(address(d.theater)));
        string memory b =
            string.concat('","feeSink":"', vm.toString(FEE_SINK), '","claimant":"', vm.toString(claimant));
        b = string.concat(
            b, '","hunter":"', vm.toString(hunter), '","hunterKey":"', vm.toString(bytes32(PK_HUNTER))
        );
        b = string.concat(b, '","falsifyBond":3,"falsifyProof":"', string(PROOF_FALSIFIED));
        b = string.concat(b, '","falsifySalt":"', vm.toString(SALT), '","settleBond":4,"bondCount":');
        b = string.concat(b, vm.toString(d.reg.bondCount()), "}");
        console2.log(string.concat("SEED_JSON=", a, b));
    }

    function _create(
        Deployed memory d,
        MockVault vault,
        IFalsifier verifier,
        bytes memory claimParams,
        string memory spec,
        uint40 unbonding,
        uint16 trancheBps,
        address trancheRecipient,
        uint96 commitDeposit,
        uint256 assets
    ) internal {
        d.reg
            .createBond(
                IPopperRegistry.CreateParams({
                    vault: IERC4626(address(vault)),
                    verifier: verifier,
                    claimParams: claimParams,
                    specHash: keccak256(bytes(spec)),
                    uri: "ipfs://seed-local",
                    unbondingPeriod: unbonding,
                    trancheBps: trancheBps,
                    trancheRecipient: trancheRecipient,
                    commitDepositWei: commitDeposit,
                    assets: assets,
                    minShares: 0
                })
            );
    }
}
