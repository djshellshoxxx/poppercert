// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Script, console2} from "forge-std/Script.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IPopperRegistry} from "../src/interfaces/IPopperRegistry.sol";
import {RegistrySolvencyFalsifier} from "../extensions/RegistrySolvencyFalsifier.sol";
import {PopperTrustGate} from "../extensions/PopperTrustGate.sol";
import {HuntPool} from "../extensions/HuntPool.sol";

/// @title DeployExtensions
/// @notice Deploys `RegistrySolvencyFalsifier` (always) and, on request, `PopperTrustGate`. A separate entry point
///         deploys one `HuntPool` instance. The extensions are unaudited and are not part of the core release.
/// @dev Run under the extensions profile so the bytecode comes from the same build the client table is checked against:
///        FOUNDRY_PROFILE=extensions forge script script/DeployExtensions.s.sol:DeployExtensions \
///          --rpc-url "$RPC_URL" --account "$DEPLOYER_ACCOUNT" -vvv          (dry run; add --broadcast --slow to send)
///      Optional environment, same meaning as in Deploy.s.sol:
///        DEPLOY_TRUST_GATE=1  also deploy PopperTrustGate. Unset or 0 skips it; any other value reverts.
///        EXPECTED_CHAIN_ID    if set, revert unless block.chainid equals it.
///        DEPLOY_SALT          bytes32. If SET (0x00..00 included) use CREATE2, otherwise plain CREATE.
///      HuntPool: add `--sig "runHuntPool()"` and set HUNT_REGISTRY, HUNT_BOND_ID, HUNT_BOUNTY_TOKEN and
///      HUNT_DEADLINE (unix seconds). No value is defaulted; the pool constructor validates them against the chain.
///      `CoUnderwritingPool` is deliberately not covered: it takes a large per-pool config (sponsor, verifier, claim
///      parameters, economics) that needs its own reviewed deployment input rather than a list of env variables.
///      The self-checks run in forge's simulation. Confirm on chain with `cast codehash` before relying on anything.
///      Author: Popper protocol contributors. Licence: MIT.
contract DeployExtensions is Script {
    function run() external returns (RegistrySolvencyFalsifier solvency, PopperTrustGate gate) {
        (bool useCreate2, bytes32 salt) = _guard();
        uint256 gateFlag = vm.envExists("DEPLOY_TRUST_GATE") ? vm.envUint("DEPLOY_TRUST_GATE") : 0;
        require(gateFlag <= 1, "DEPLOY_TRUST_GATE must be 0 or 1");
        bool withGate = gateFlag == 1;
        console2.log(withGate ? "PopperTrustGate: deploy" : "PopperTrustGate: skipped");

        vm.startBroadcast();
        solvency = useCreate2 ? new RegistrySolvencyFalsifier{salt: salt}() : new RegistrySolvencyFalsifier();
        if (withGate) gate = useCreate2 ? new PopperTrustGate{salt: salt}() : new PopperTrustGate();
        vm.stopBroadcast();

        // Sample claims: a deployed address as registry with no vault is accepted, the zero registry is not.
        require(solvency.validateClaim(abi.encode(address(solvency), address(0))), "validateClaim: sample");
        require(!solvency.validateClaim(abi.encode(address(0), address(0))), "validateClaim: zero registry");
        _report("RegistrySolvencyFalsifier", address(solvency));
        if (withGate) {
            require(gate.FAIL_CHALLENGED() == 1 << 11, "trust gate: constants");
            _report("PopperTrustGate", address(gate));
        }
    }

    function runHuntPool() external returns (HuntPool pool) {
        (bool useCreate2, bytes32 salt) = _guard();
        IPopperRegistry registry = IPopperRegistry(vm.envAddress("HUNT_REGISTRY"));
        uint256 bondId = vm.envUint("HUNT_BOND_ID");
        IERC20 token = IERC20(vm.envAddress("HUNT_BOUNTY_TOKEN"));
        uint256 deadline = vm.envUint("HUNT_DEADLINE");
        require(deadline <= type(uint40).max, "HUNT_DEADLINE exceeds uint40");

        vm.startBroadcast();
        // forge-lint: disable-next-line(unsafe-typecast)
        uint40 until = uint40(deadline);
        pool = useCreate2
            ? new HuntPool{salt: salt}(registry, bondId, token, until)
            : new HuntPool(registry, bondId, token, until);
        vm.stopBroadcast();

        require(address(pool.REGISTRY()) == address(registry) && pool.BOND_ID() == bondId, "pool mismatch");
        require(address(pool.BOUNTY_TOKEN()) == address(token) && pool.DEADLINE() == until, "pool mismatch");
        _report("HuntPool", address(pool));
    }

    function _guard() private view returns (bool useCreate2, bytes32 salt) {
        // Presence, not value, selects CREATE2: an explicit DEPLOY_SALT=0x00..00 is a valid salt, not "unset".
        useCreate2 = vm.envExists("DEPLOY_SALT");
        salt = useCreate2 ? vm.envBytes32("DEPLOY_SALT") : bytes32(0);
        if (vm.envExists("EXPECTED_CHAIN_ID")) {
            require(block.chainid == vm.envUint("EXPECTED_CHAIN_ID"), "wrong chain: EXPECTED_CHAIN_ID");
        }
        console2.log("chainid", block.chainid);
        console2.log(useCreate2 ? "deploy mode: CREATE2" : "deploy mode: CREATE");
    }

    function _report(string memory name, address at) private view {
        console2.log(name, at);
        console2.log("codehash");
        console2.logBytes32(at.codehash);
    }
}
