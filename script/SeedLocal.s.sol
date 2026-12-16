// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Script, console2} from "forge-std/Script.sol";
import {IERC4626} from "@openzeppelin/contracts/interfaces/IERC4626.sol";
import {PopperRegistry} from "../src/PopperRegistry.sol";
import {IPopperRegistry} from "../src/interfaces/IPopperRegistry.sol";
import {IFalsifier} from "../src/interfaces/IFalsifier.sol";
import {CanaryPreimageFalsifier} from "../src/falsifiers/CanaryPreimageFalsifier.sol";
import {KeyCompromiseFalsifier} from "../src/falsifiers/KeyCompromiseFalsifier.sol";
import {SignedReleaseFalsifier} from "../src/falsifiers/SignedReleaseFalsifier.sol";
import {OnChainInvariantFalsifier} from "../src/falsifiers/OnChainInvariantFalsifier.sol";
import {MockERC20} from "../test/mocks/MockERC20.sol";
import {MockVault} from "../test/mocks/MockVault.sol";
import {HashPreimageFalsifier, AlwaysFalseFalsifier} from "../test/mocks/MockFalsifiers.sol";

/// @title SeedLocal
/// @notice !!! TEST / LOCAL ONLY. NEVER FOR PRODUCTION. !!!
///         Deploys the registry plus mock asset / vaults / verifiers on a local anvil node and seeds eleven bonds so
///         the static client in client/ has something to show. It signs with anvil's public default keys and
///         refuses to run on any chain other than 31337.
///
///         Run (anvil in another terminal):
///           forge script script/SeedLocal.s.sol --rpc-url http://127.0.0.1:8545 --broadcast
///         The last stdout line starting with `SEED_JSON=` carries all addresses and the pending-hunter data.
///
///         Seeded bonds (all created by anvil account 0, "claimant"). Forfeited commit deposits and the tranche are
///         burned by the registry; there is no tranche recipient.
///           1  ACTIVE, 1,000,000 mUSD, yield added and skimmed, mock honest verifier, vault A, 5% burn tranche
///           2  UNBONDING, 250,000 mUSD, 90 day unbonding period (still unbonding after the harness warps ~15 days)
///           3  ACTIVE with a pending hunter commit; the harness warps 11 minutes and calls revealAndFalsify
///           4  UNBONDING with a 14 day period; the harness warps 15 days and calls settle -> WITHDRAWN
///           5  ACTIVE, 400,000 mUSD, AlwaysFalseFalsifier ("theater" verifier, unknown to the client tiers)
///           6  ACTIVE, 600,000 mUSD in a second vault that then loses 20% (drawdown, unvetted vault)
///           7  ACTIVE, CanaryPreimageFalsifier (Phase 1, insider-provable), vault A
///           8  ACTIVE, KeyCompromiseFalsifier (Phase 1, insider-provable), vault A
///           9  ACTIVE, SignedReleaseFalsifier (Phase 1, insider-provable), vault A
///          10  ACTIVE, OnChainInvariantFalsifier against vault A's totalAssets() (Phase 1, flip-contestable)
///          11  ACTIVE, CanaryPreimageFalsifier in the second (unvetted) vault: a known registry and a known
///              verifier must still not read as a clean bond when the vault is not covered
///         There is no vm.warp here (a broadcast cannot warp); the e2e harness uses anvil_increaseTime.
contract SeedLocal is Script {
    // anvil default accounts (publicly known; worthless outside a local node)
    uint256 internal constant PK_CLAIMANT =
        0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80;
    uint256 internal constant PK_HUNTER = 0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d;
    address internal constant FEE_SINK = 0x90F79bf6EB2c4f870365E785982E1f101E93b906; // anvil account 3

    uint256 internal constant ONE = 1e6; // 6-decimal mock USD
    /// @dev The registry refuses to call a vault unless the caller supplied enough gas to give it its full cap
    ///      (SafeCalls.InsufficientGas), and forge's gas estimates for scripts are far below that floor. An explicit
    ///      gas limit on every registry call makes the broadcast transactions carry it.
    uint256 internal constant TX_GAS = 3_000_000;
    bytes internal constant PROOF_FALSIFIED = "the black swan";
    bytes32 internal constant SALT = keccak256("seed-local salt");

    // Phase-1 claim material (test values only; the "secrets" behind them are not kept anywhere)
    bytes32 internal constant CANARY_HASH = keccak256("seed-local canary secret");
    bytes32 internal constant KEY_TAG = keccak256("seed-local key tag");
    bytes32 internal constant RELEASE_ROOT = keccak256("seed-local release manifest root");

    struct Deployed {
        PopperRegistry reg;
        MockERC20 usd;
        MockVault vaultA;
        MockVault vaultB;
        HashPreimageFalsifier honest;
        AlwaysFalseFalsifier theater;
        CanaryPreimageFalsifier canary;
        KeyCompromiseFalsifier keyComp;
        SignedReleaseFalsifier release;
        OnChainInvariantFalsifier invariant;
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
        d.canary = new CanaryPreimageFalsifier();
        d.keyComp = new KeyCompromiseFalsifier();
        d.release = new SignedReleaseFalsifier();
        d.invariant = new OnChainInvariantFalsifier();
        d.usd.mint(claimant, 10_000_000 * ONE);
        d.usd.approve(address(d.reg), type(uint256).max);

        // 1: ACTIVE with yield
        _create(
            d,
            d.vaultA,
            d.honest,
            abi.encode(keccak256("proof one")),
            "spec one",
            30 days,
            500,
            0.01 ether,
            1_000_000 * ONE
        );
        d.vaultA.simulateYield(50_000 * ONE);
        d.reg.skimYield{gas: TX_GAS}(1);

        // 2: UNBONDING (long)
        _create(
            d,
            d.vaultA,
            d.honest,
            abi.encode(keccak256("proof two")),
            "spec two",
            90 days,
            0,
            0.005 ether,
            250_000 * ONE
        );
        d.reg.initiateUnbond{gas: TX_GAS}(2);

        // 3: bond that a hunter will falsify (commit now, reveal after the harness warps 10+ minutes)
        _create(
            d,
            d.vaultA,
            d.honest,
            abi.encode(keccak256(PROOF_FALSIFIED)),
            "spec three",
            30 days,
            1000,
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
            0.002 ether,
            50_000 * ONE
        );
        d.reg.initiateUnbond{gas: TX_GAS}(4);

        // 5: theater verifier (never falsifiable)
        _create(d, d.vaultA, d.theater, hex"", "spec five", 30 days, 0, 0.01 ether, 400_000 * ONE);

        // 6: separate vault, then a 20% loss
        _create(
            d,
            d.vaultB,
            d.honest,
            abi.encode(keccak256("proof six")),
            "spec six",
            30 days,
            0,
            0.01 ether,
            600_000 * ONE
        );
        d.vaultB.simulateLoss(120_000 * ONE);

        _seedPhase1(d);
        vm.stopBroadcast();

        // hunter commit for bond 3
        bytes32 commitHash =
            d.reg.commitHashOf(3, hunter, keccak256(abi.encodePacked(SALT, PROOF_FALSIFIED)), SALT);
        vm.startBroadcast(PK_HUNTER);
        d.reg.commitChallenge{value: 0.01 ether, gas: TX_GAS}(3, commitHash);
        vm.stopBroadcast();

        _report(d, claimant, hunter);
    }

    /// @dev Bonds 7..11: one per Phase-1 verifier, plus a Canary bond in the unvetted vault. Kept separate to stay
    ///      under the stack limit.
    function _seedPhase1(Deployed memory d) internal {
        _create(
            d,
            d.vaultA,
            d.canary,
            abi.encode(CANARY_HASH),
            "spec canary",
            30 days,
            0,
            0.01 ether,
            300_000 * ONE
        );
        _create(
            d,
            d.vaultA,
            d.keyComp,
            abi.encode(_keyAddr(), KEY_TAG),
            "spec key",
            30 days,
            0,
            0.01 ether,
            200_000 * ONE
        );
        _create(
            d,
            d.vaultA,
            d.release,
            abi.encode(_releaseAddr(), RELEASE_ROOT),
            "spec release",
            30 days,
            0,
            0.01 ether,
            150_000 * ONE
        );
        _create(
            d,
            d.vaultA,
            d.invariant,
            _invariantClaim(d),
            "spec invariant",
            30 days,
            0,
            0.01 ether,
            120_000 * ONE
        );
        _create(
            d,
            d.vaultB,
            d.canary,
            abi.encode(CANARY_HASH),
            "spec canary unvetted",
            30 days,
            0,
            0.01 ether,
            80_000 * ONE
        );
    }

    /// @dev "vaultA.totalAssets() >= 1,000,000 mUSD" (op 3 = >=). A current-block spot predicate by construction.
    function _invariantClaim(Deployed memory d) internal view returns (bytes memory) {
        return abi.encode(
            address(d.vaultA),
            address(d.vaultA).codehash,
            abi.encodeWithSignature("totalAssets()"),
            uint8(3),
            1_000_000 * ONE
        );
    }

    function _keyAddr() internal pure returns (address) {
        return vm.addr(uint256(keccak256("seed-local key")));
    }

    function _releaseAddr() internal pure returns (address) {
        return vm.addr(uint256(keccak256("seed-local release key")));
    }

    /// @dev Prints one machine-readable line for the e2e harness. Kept separate to stay under the stack limit.
    function _report(Deployed memory d, address claimant, address hunter) internal {
        string memory k = "seed";
        vm.serializeAddress(k, "registry", address(d.reg));
        vm.serializeAddress(k, "asset", address(d.usd));
        vm.serializeAddress(k, "vaultA", address(d.vaultA));
        vm.serializeAddress(k, "vaultB", address(d.vaultB));
        vm.serializeAddress(k, "honestVerifier", address(d.honest));
        vm.serializeAddress(k, "theaterVerifier", address(d.theater));
        vm.serializeAddress(k, "canaryVerifier", address(d.canary));
        vm.serializeAddress(k, "keyVerifier", address(d.keyComp));
        vm.serializeAddress(k, "releaseVerifier", address(d.release));
        vm.serializeAddress(k, "invariantVerifier", address(d.invariant));
        vm.serializeBytes32(k, "canaryHash", CANARY_HASH);
        vm.serializeAddress(k, "keyAddress", _keyAddr());
        vm.serializeBytes32(k, "keyTag", KEY_TAG);
        vm.serializeAddress(k, "releaseKey", _releaseAddr());
        vm.serializeBytes32(k, "releaseRoot", RELEASE_ROOT);
        vm.serializeBytes32(k, "invariantCodehash", address(d.vaultA).codehash);
        vm.serializeAddress(k, "feeSink", FEE_SINK);
        vm.serializeAddress(k, "claimant", claimant);
        vm.serializeAddress(k, "hunter", hunter);
        vm.serializeBytes32(k, "hunterKey", bytes32(PK_HUNTER));
        vm.serializeUint(k, "falsifyBond", 3);
        vm.serializeString(k, "falsifyProof", string(PROOF_FALSIFIED));
        vm.serializeBytes32(k, "falsifySalt", SALT);
        vm.serializeUint(k, "settleBond", 4);
        string memory json = vm.serializeUint(k, "bondCount", d.reg.bondCount());
        console2.log(string.concat("SEED_JSON=", json));
    }

    function _create(
        Deployed memory d,
        MockVault vault,
        IFalsifier verifier,
        bytes memory claimParams,
        string memory spec,
        uint40 unbonding,
        uint16 trancheBps,
        uint96 commitDeposit,
        uint256 assets
    ) internal {
        d.reg.createBond{gas: TX_GAS}(
            IPopperRegistry.CreateParams({
                vault: IERC4626(address(vault)),
                verifier: verifier,
                claimParams: claimParams,
                specHash: keccak256(bytes(spec)),
                uri: "ipfs://seed-local",
                unbondingPeriod: unbonding,
                trancheBps: trancheBps,
                commitDepositWei: commitDeposit,
                assets: assets,
                minShares: 0
            })
        );
    }
}
