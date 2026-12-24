// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {Deploy} from "../script/Deploy.s.sol";
import {PopperRegistry} from "../src/PopperRegistry.sol";
import {CanaryPreimageFalsifier} from "../src/falsifiers/CanaryPreimageFalsifier.sol";
import {KeyCompromiseFalsifier} from "../src/falsifiers/KeyCompromiseFalsifier.sol";
import {SignedReleaseFalsifier} from "../src/falsifiers/SignedReleaseFalsifier.sol";
import {OnChainInvariantFalsifier} from "../src/falsifiers/OnChainInvariantFalsifier.sol";

/// @dev Dummy contract used to test the `FEE_SINK.code.length == 0 || ALLOW_CONTRACT_SINK=1` guard.
contract ContractSink {
    receive() external payable {}
}

/// @notice End-to-end test suite for {Deploy} (`script/Deploy.s.sol`).
/// @dev All env-mutating phases intentionally live inside a single test entry point: Foundry's `vm.setEnv` mutates
///      the OS process environment (shared across parallel test threads) and has no `unsetEnv` cheatcode
///      (`vm.setEnv(k, "")` leaves `vm.envExists(k) == true`). Run `forge test` without pre-exported deploy env vars
///      or a `.env` file defining `FEE_SINK`, `MIN_COMMIT_DEPOSIT`, `MAX_COMMIT_DEPOSIT`, `ALLOW_CONTRACT_SINK`,
///      `EXPECTED_CHAIN_ID`, or `DEPLOY_SALT`. Phases progress monotonically from unset optional env vars to set ones
///      with `vm.snapshotState`/`vm.revertToState` isolation between cases, exercising every real `!vm.envExists(...)`
///      branch of `Deploy` with zero parallel env races.
contract DeployTest is Test {
    address internal eoaSink = makeAddr("deploy-eoa-sink");
    address internal altSink = makeAddr("deploy-alt-sink");
    ContractSink internal contractSink;

    uint256 internal constant MIN_DEP = 0.001 ether;
    uint256 internal constant MAX_DEP = 1 ether;
    bytes32 internal constant ZERO_SALT = bytes32(0);
    bytes32 internal constant NONZERO_SALT = keccak256("POPPER/DeployTest/salt-v1");

    bytes32 internal canaryCodehash;
    bytes32 internal keyCompromiseCodehash;
    bytes32 internal signedReleaseCodehash;
    bytes32 internal onChainInvariantCodehash;

    function setUp() public {
        contractSink = new ContractSink();
        // Reference runtime codehashes from fresh direct deployments (executed by this test contract, leaving
        // DEFAULT_SENDER's nonce untouched for Deploy.run()'s broadcast).
        canaryCodehash = address(new CanaryPreimageFalsifier()).codehash;
        keyCompromiseCodehash = address(new KeyCompromiseFalsifier()).codehash;
        signedReleaseCodehash = address(new SignedReleaseFalsifier()).codehash;
        onChainInvariantCodehash = address(new OnChainInvariantFalsifier()).codehash;
    }

    function test_deployScript_allModesAndGuards() public {
        require(
            !vm.envExists("FEE_SINK") && !vm.envExists("MIN_COMMIT_DEPOSIT")
                && !vm.envExists("MAX_COMMIT_DEPOSIT") && !vm.envExists("ALLOW_CONTRACT_SINK")
                && !vm.envExists("EXPECTED_CHAIN_ID") && !vm.envExists("DEPLOY_SALT"),
            "Deploy env vars must be unset before running DeployTest"
        );

        // Phase 0: required env vars are never defaulted (each missing one reverts)
        _checkMissingRequiredEnvReverts();

        // Phase 1: all optional env vars UNSET (plain CREATE mode, unset ALLOW_CONTRACT_SINK, unset EXPECTED_CHAIN_ID)
        _checkPlainCreateMode();
        _checkFeeSinkGuardsWhenAllowContractUnset();
        _checkDepositBoundsGuards();

        // Phase 2: ALLOW_CONTRACT_SINK explicitly set (0, 2, 1) while DEPLOY_SALT & EXPECTED_CHAIN_ID remain unset
        _checkAllowContractSinkValues();

        // Phase 3: EXPECTED_CHAIN_ID set (match & mismatch) while DEPLOY_SALT remains unset
        _checkExpectedChainIdGuard();

        // Phase 4: DEPLOY_SALT set — first explicit bytes32(0) (review-2 I-2 regression), then non-zero salt
        _checkCreate2ZeroSaltRegressionI2();
        _checkCreate2NonZeroSaltDeterminismAndArgSensitivity();
        _checkCreate2WithContractSink();

        // Phase 5: CREATE2 reuse of existing verifiers, taken registry address, FEE_SINK checksum
        _checkCreate2ReusesExistingVerifiers();
        _checkCreate2Refusals();
        _checkFeeSinkChecksum();

        // Leave the process environment in a safe default state (M-5).
        _env("ALLOW_CONTRACT_SINK", "0");
    }

    // ------------------------------------------------------------------ Phase 0: Missing required env vars

    function _checkMissingRequiredEnvReverts() internal {
        Deploy script = new Deploy();

        // None of FEE_SINK / MIN_COMMIT_DEPOSIT / MAX_COMMIT_DEPOSIT set -> reverts.
        vm.expectRevert();
        script.run();

        // Only FEE_SINK set -> missing MIN_COMMIT_DEPOSIT reverts.
        _env("FEE_SINK", vm.toString(eoaSink));
        vm.expectRevert();
        script.run();

        // FEE_SINK + MIN_COMMIT_DEPOSIT set -> missing MAX_COMMIT_DEPOSIT reverts.
        _env("MIN_COMMIT_DEPOSIT", vm.toString(MIN_DEP));
        vm.expectRevert();
        script.run();
    }

    // ------------------------------------------------------------------ Phase 1: Plain CREATE & core guards

    function _checkPlainCreateMode() internal {
        uint256 snap = vm.snapshotState();
        _setCoreEnv(eoaSink, MIN_DEP, MAX_DEP);

        Deploy script = new Deploy();
        uint64 nonceBefore = vm.getNonce(DEFAULT_SENDER);
        PopperRegistry reg1 = script.run();

        // Broadcast deploys 5 contracts from DEFAULT_SENDER via plain CREATE.
        assertEq(vm.getNonce(DEFAULT_SENDER), nonceBefore + 5, "CREATE must advance deployer nonce by 5");
        assertEq(
            address(reg1), vm.computeCreateAddress(DEFAULT_SENDER, nonceBefore), "registry CREATE address"
        );

        address[4] memory verifiers = [
            vm.computeCreateAddress(DEFAULT_SENDER, nonceBefore + 1),
            vm.computeCreateAddress(DEFAULT_SENDER, nonceBefore + 2),
            vm.computeCreateAddress(DEFAULT_SENDER, nonceBefore + 3),
            vm.computeCreateAddress(DEFAULT_SENDER, nonceBefore + 4)
        ];
        _assertFullDeployment(reg1, verifiers, eoaSink, MIN_DEP, MAX_DEP);

        // Confirm unset DEPLOY_SALT did NOT deploy to CREATE2_FACTORY zero-salt addresses.
        assertEq(
            _expectedRegistryC2(ZERO_SALT, eoaSink, MIN_DEP, MAX_DEP).code.length,
            0,
            "CREATE mode must not deploy to CREATE2 registry address"
        );
        address[4] memory zeroC2Verifiers = _expectedVerifiersC2(ZERO_SALT);
        for (uint256 i; i < 4; ++i) {
            assertEq(
                zeroC2Verifiers[i].code.length, 0, "CREATE mode must not deploy to CREATE2 verifier address"
            );
        }

        // A second CREATE run on the same state deploys to the next 5 nonces (address depends on deployer nonce).
        PopperRegistry reg2 = script.run();
        assertEq(vm.getNonce(DEFAULT_SENDER), nonceBefore + 10);
        assertEq(address(reg2), vm.computeCreateAddress(DEFAULT_SENDER, nonceBefore + 5));
        assertTrue(address(reg2) != address(reg1), "second CREATE deploy must have a new address");

        vm.revertToState(snap);
    }

    function _checkFeeSinkGuardsWhenAllowContractUnset() internal {
        uint256 snap = vm.snapshotState();
        Deploy script = new Deploy();

        // Zero address sink is always rejected.
        _setCoreEnv(address(0), MIN_DEP, MAX_DEP);
        vm.expectRevert(bytes("FEE_SINK is zero"));
        script.run();

        // Contract sink is rejected when ALLOW_CONTRACT_SINK is unset.
        _setCoreEnv(address(contractSink), MIN_DEP, MAX_DEP);
        vm.expectRevert(bytes("FEE_SINK has code: set ALLOW_CONTRACT_SINK=1 if intended"));
        script.run();

        vm.revertToState(snap);
    }

    function _checkDepositBoundsGuards() internal {
        uint256 snap = vm.snapshotState();
        Deploy script = new Deploy();
        uint256 max96 = uint256(type(uint96).max);

        // Invalid bounds: min == 0
        _setCoreEnv(eoaSink, 0, MAX_DEP);
        vm.expectRevert(bytes("bad commit deposit bounds"));
        script.run();

        _setCoreEnv(eoaSink, 0, 0);
        vm.expectRevert(bytes("bad commit deposit bounds"));
        script.run();

        // Invalid bounds: max < min
        _setCoreEnv(eoaSink, MAX_DEP, MAX_DEP - 1);
        vm.expectRevert(bytes("bad commit deposit bounds"));
        script.run();

        // Invalid bounds: max > type(uint96).max
        _setCoreEnv(eoaSink, 1, max96 + 1);
        vm.expectRevert(bytes("bad commit deposit bounds"));
        script.run();

        _setCoreEnv(eoaSink, max96 + 1, max96 + 1);
        vm.expectRevert(bytes("bad commit deposit bounds"));
        script.run();

        vm.revertToState(snap);

        // Valid boundary cases: min == 1, min == max, max == type(uint96).max, min == max == type(uint96).max.
        uint256[4] memory mins = [uint256(1), 0.05 ether, 1, max96];
        uint256[4] memory maxs = [MAX_DEP, 0.05 ether, max96, max96];
        for (uint256 i; i < mins.length; ++i) {
            uint256 s = vm.snapshotState();
            _setCoreEnv(eoaSink, mins[i], maxs[i]);
            uint64 n = vm.getNonce(DEFAULT_SENDER);
            PopperRegistry reg = new Deploy().run();
            address[4] memory verifiers = [
                vm.computeCreateAddress(DEFAULT_SENDER, n + 1),
                vm.computeCreateAddress(DEFAULT_SENDER, n + 2),
                vm.computeCreateAddress(DEFAULT_SENDER, n + 3),
                vm.computeCreateAddress(DEFAULT_SENDER, n + 4)
            ];
            _assertFullDeployment(reg, verifiers, eoaSink, mins[i], maxs[i]);
            vm.revertToState(s);
        }
    }

    // ------------------------------------------------------------------ Phase 2: ALLOW_CONTRACT_SINK

    function _checkAllowContractSinkValues() internal {
        // ALLOW_CONTRACT_SINK=0 refuses a contract sink.
        uint256 snap = vm.snapshotState();
        _setCoreEnv(address(contractSink), MIN_DEP, MAX_DEP);
        _env("ALLOW_CONTRACT_SINK", "0");
        Deploy script = new Deploy();
        vm.expectRevert(bytes("FEE_SINK has code: set ALLOW_CONTRACT_SINK=1 if intended"));
        script.run();

        // Any value other than 1 (e.g. 2) also refuses a contract sink.
        _env("ALLOW_CONTRACT_SINK", "2");
        vm.expectRevert(bytes("FEE_SINK has code: set ALLOW_CONTRACT_SINK=1 if intended"));
        script.run();

        // ALLOW_CONTRACT_SINK=1 permits a contract sink.
        _env("ALLOW_CONTRACT_SINK", "1");
        uint64 n = vm.getNonce(DEFAULT_SENDER);
        PopperRegistry reg = script.run();
        address[4] memory verifiers = [
            vm.computeCreateAddress(DEFAULT_SENDER, n + 1),
            vm.computeCreateAddress(DEFAULT_SENDER, n + 2),
            vm.computeCreateAddress(DEFAULT_SENDER, n + 3),
            vm.computeCreateAddress(DEFAULT_SENDER, n + 4)
        ];
        _assertFullDeployment(reg, verifiers, address(contractSink), MIN_DEP, MAX_DEP);

        vm.revertToState(snap);
        _env("ALLOW_CONTRACT_SINK", "0");
    }

    // ------------------------------------------------------------------ Phase 3: EXPECTED_CHAIN_ID

    function _checkExpectedChainIdGuard() internal {
        uint256 defaultChain = block.chainid;

        // Matches default block.chainid -> succeeds.
        uint256 snap = vm.snapshotState();
        _setCoreEnv(eoaSink, MIN_DEP, MAX_DEP);
        _env("EXPECTED_CHAIN_ID", vm.toString(defaultChain));
        PopperRegistry regDefault = new Deploy().run();
        assertEq(regDefault.FEE_SINK(), eoaSink);
        assertEq(regDefault.bondCount(), 0);
        vm.revertToState(snap);

        // Matches custom vm.chainId(8453) -> succeeds.
        snap = vm.snapshotState();
        vm.chainId(8453);
        _setCoreEnv(eoaSink, MIN_DEP, MAX_DEP);
        _env("EXPECTED_CHAIN_ID", "8453");
        PopperRegistry regBase = new Deploy().run();
        assertEq(regBase.FEE_SINK(), eoaSink);
        vm.revertToState(snap);

        // Mismatch: EXPECTED_CHAIN_ID != block.chainid -> reverts.
        snap = vm.snapshotState();
        vm.chainId(8453);
        _setCoreEnv(eoaSink, MIN_DEP, MAX_DEP);
        _env("EXPECTED_CHAIN_ID", "1");
        Deploy script = new Deploy();
        vm.expectRevert(bytes("wrong chain: EXPECTED_CHAIN_ID"));
        script.run();

        vm.chainId(1);
        _env("EXPECTED_CHAIN_ID", "8453");
        vm.expectRevert(bytes("wrong chain: EXPECTED_CHAIN_ID"));
        script.run();
        vm.revertToState(snap);

        // Leave EXPECTED_CHAIN_ID aligned with the default chainid for Phase 4.
        _env("EXPECTED_CHAIN_ID", vm.toString(defaultChain));
    }

    // ------------------------------------------------------------------ Phase 4: CREATE2 (zero & non-zero salts)

    /// @dev Regression for review-2 I-2: explicit DEPLOY_SALT=0x00..00 must deploy via CREATE2 (presence, not
    ///      non-zero value, selects CREATE2), never silently falling back to plain CREATE.
    function _checkCreate2ZeroSaltRegressionI2() internal {
        _env("DEPLOY_SALT", "0x0000000000000000000000000000000000000000000000000000000000000000");
        _setCoreEnv(eoaSink, MIN_DEP, MAX_DEP);

        address expectedReg = _expectedRegistryC2(ZERO_SALT, eoaSink, MIN_DEP, MAX_DEP);
        address[4] memory expectedVerifiers = _expectedVerifiersC2(ZERO_SALT);

        // Snapshot 1: fresh state, default deployer nonce.
        uint256 snap = vm.snapshotState();
        uint64 n0 = vm.getNonce(DEFAULT_SENDER);
        PopperRegistry reg1 = new Deploy().run();
        assertEq(address(reg1), expectedReg, "DEPLOY_SALT=0x00..00 must use CREATE2 factory");
        assertTrue(
            address(reg1) != vm.computeCreateAddress(DEFAULT_SENDER, n0),
            "DEPLOY_SALT=0x00..00 must not fall back to plain CREATE"
        );
        _assertFullDeployment(reg1, expectedVerifiers, eoaSink, MIN_DEP, MAX_DEP);
        vm.revertToState(snap);

        // Snapshot 2: completely different deployer nonce -> exact same CREATE2 addresses for all 5 contracts.
        snap = vm.snapshotState();
        vm.setNonce(DEFAULT_SENDER, 777);
        PopperRegistry reg2 = new Deploy().run();
        assertEq(address(reg2), address(reg1), "zero-salt CREATE2 registry must be nonce-independent");
        _assertFullDeployment(reg2, expectedVerifiers, eoaSink, MIN_DEP, MAX_DEP);
        vm.revertToState(snap);
    }

    function _checkCreate2NonZeroSaltDeterminismAndArgSensitivity() internal {
        _env("DEPLOY_SALT", vm.toString(NONZERO_SALT));
        _setCoreEnv(eoaSink, MIN_DEP, MAX_DEP);

        address expectedRegBase = _expectedRegistryC2(NONZERO_SALT, eoaSink, MIN_DEP, MAX_DEP);
        address[4] memory expectedVerifiers = _expectedVerifiersC2(NONZERO_SALT);

        // Non-zero salt produces distinct addresses from zero salt for all 5 contracts.
        assertTrue(expectedRegBase != _expectedRegistryC2(ZERO_SALT, eoaSink, MIN_DEP, MAX_DEP));
        address[4] memory zeroVerifiers = _expectedVerifiersC2(ZERO_SALT);
        for (uint256 i; i < 4; ++i) {
            assertTrue(expectedVerifiers[i] != zeroVerifiers[i]);
        }

        // Run A: baseline config (eoaSink, MIN_DEP, MAX_DEP).
        uint256 snap = vm.snapshotState();
        PopperRegistry regA = new Deploy().run();
        assertEq(address(regA), expectedRegBase, "non-zero salt registry CREATE2 address");
        _assertFullDeployment(regA, expectedVerifiers, eoaSink, MIN_DEP, MAX_DEP);

        // L-4 CREATE2 collision regression: a second CREATE2 run with the same salt on the same state reverts.
        // Cap forwarded gas above a normal deploy (~6.2M) so the CREATE2 collision does not burn 63/64 of the test budget.
        Deploy colliding = new Deploy();
        vm.expectRevert();
        colliding.run{gas: 10_000_000}();
        // Reset broadcast state since the reverted script exited before `vm.stopBroadcast()`.
        vm.stopBroadcast();
        vm.revertToState(snap);

        // Run A2: different chainId + different deployer nonce, identical constructor args -> identical addresses.
        snap = vm.snapshotState();
        vm.chainId(42_161);
        _env("EXPECTED_CHAIN_ID", "42161");
        vm.setNonce(DEFAULT_SENDER, 999);
        PopperRegistry regA2 = new Deploy().run();
        assertEq(address(regA2), address(regA), "identical args across chains/nonces -> identical registry");
        _assertFullDeployment(regA2, expectedVerifiers, eoaSink, MIN_DEP, MAX_DEP);
        vm.revertToState(snap);
        _env("EXPECTED_CHAIN_ID", vm.toString(block.chainid));

        // Run B: changing FEE_SINK changes registry CREATE2 address, verifiers stay identical.
        snap = vm.snapshotState();
        _setCoreEnv(altSink, MIN_DEP, MAX_DEP);
        PopperRegistry regB = new Deploy().run();
        assertEq(address(regB), _expectedRegistryC2(NONZERO_SALT, altSink, MIN_DEP, MAX_DEP));
        assertTrue(address(regB) != address(regA), "changing FEE_SINK must change registry CREATE2 address");
        _assertFullDeployment(regB, expectedVerifiers, altSink, MIN_DEP, MAX_DEP);
        vm.revertToState(snap);

        // Run C: changing MIN_COMMIT_DEPOSIT changes registry CREATE2 address, verifiers stay identical.
        snap = vm.snapshotState();
        _setCoreEnv(eoaSink, MIN_DEP + 1, MAX_DEP);
        PopperRegistry regC = new Deploy().run();
        assertEq(address(regC), _expectedRegistryC2(NONZERO_SALT, eoaSink, MIN_DEP + 1, MAX_DEP));
        assertTrue(
            address(regC) != address(regA), "changing min deposit must change registry CREATE2 address"
        );
        assertTrue(address(regC) != address(regB));
        _assertFullDeployment(regC, expectedVerifiers, eoaSink, MIN_DEP + 1, MAX_DEP);
        vm.revertToState(snap);

        // Run D: changing MAX_COMMIT_DEPOSIT changes registry CREATE2 address, verifiers stay identical.
        snap = vm.snapshotState();
        _setCoreEnv(eoaSink, MIN_DEP, MAX_DEP - 1);
        PopperRegistry regD = new Deploy().run();
        assertEq(address(regD), _expectedRegistryC2(NONZERO_SALT, eoaSink, MIN_DEP, MAX_DEP - 1));
        assertTrue(
            address(regD) != address(regA), "changing max deposit must change registry CREATE2 address"
        );
        assertTrue(address(regD) != address(regB));
        assertTrue(address(regD) != address(regC));
        _assertFullDeployment(regD, expectedVerifiers, eoaSink, MIN_DEP, MAX_DEP - 1);
        vm.revertToState(snap);
    }

    function _checkCreate2WithContractSink() internal {
        uint256 snap = vm.snapshotState();
        _env("DEPLOY_SALT", vm.toString(NONZERO_SALT));
        _setCoreEnv(address(contractSink), MIN_DEP, MAX_DEP);

        // Guard still enforces ALLOW_CONTRACT_SINK in CREATE2 mode.
        _env("ALLOW_CONTRACT_SINK", "0");
        Deploy script = new Deploy();
        vm.expectRevert(bytes("FEE_SINK has code: set ALLOW_CONTRACT_SINK=1 if intended"));
        script.run();

        _env("ALLOW_CONTRACT_SINK", "1");
        PopperRegistry reg = script.run();
        assertEq(address(reg), _expectedRegistryC2(NONZERO_SALT, address(contractSink), MIN_DEP, MAX_DEP));
        _assertFullDeployment(
            reg, _expectedVerifiersC2(NONZERO_SALT), address(contractSink), MIN_DEP, MAX_DEP
        );

        vm.revertToState(snap);
        _env("ALLOW_CONTRACT_SINK", "0");
    }

    // ------------------------------------------------------------------ Phase 5: reuse, refusals, checksum

    /// @dev The verifier init code is public and the factory permissionless, so anyone may occupy a verifier address first.
    function _checkCreate2ReusesExistingVerifiers() internal {
        uint256 snap = vm.snapshotState();
        _env("DEPLOY_SALT", vm.toString(NONZERO_SALT));
        _setCoreEnv(eoaSink, MIN_DEP, MAX_DEP);
        address[4] memory verifiers = _expectedVerifiersC2(NONZERO_SALT);

        _factoryDeploy(NONZERO_SALT, type(CanaryPreimageFalsifier).creationCode);
        assertGt(verifiers[0].code.length, 0, "precondition: canary pre-deployed by a stranger");
        PopperRegistry reg = new Deploy().run();
        assertEq(address(reg), _expectedRegistryC2(NONZERO_SALT, eoaSink, MIN_DEP, MAX_DEP));
        _assertFullDeployment(reg, verifiers, eoaSink, MIN_DEP, MAX_DEP);

        // Same salt, corrected FEE_SINK: all four verifiers are reused and only the registry is new.
        _setCoreEnv(altSink, MIN_DEP, MAX_DEP);
        uint64 n = vm.getNonce(DEFAULT_SENDER);
        PopperRegistry reg2 = new Deploy().run();
        assertEq(address(reg2), _expectedRegistryC2(NONZERO_SALT, altSink, MIN_DEP, MAX_DEP));
        assertEq(vm.getNonce(DEFAULT_SENDER), n + 1, "only the registry may be broadcast");
        _assertFullDeployment(reg2, verifiers, altSink, MIN_DEP, MAX_DEP);
        vm.revertToState(snap);
    }

    function _checkCreate2Refusals() internal {
        _env("DEPLOY_SALT", vm.toString(NONZERO_SALT));
        _setCoreEnv(eoaSink, MIN_DEP, MAX_DEP);

        // A taken registry address is never reused, and nothing else is deployed on the way.
        uint256 snap = vm.snapshotState();
        _factoryDeploy(
            NONZERO_SALT,
            abi.encodePacked(type(PopperRegistry).creationCode, abi.encode(eoaSink, MIN_DEP, MAX_DEP))
        );
        Deploy script = new Deploy();
        vm.expectRevert(bytes("PopperRegistry already exists at its CREATE2 address: use a new DEPLOY_SALT"));
        script.run();
        vm.stopBroadcast(); // the reverted script never reached its own stopBroadcast
        assertEq(_expectedVerifiersC2(NONZERO_SALT)[0].code.length, 0, "no verifier deployed");
        vm.revertToState(snap);

        // Wrong code at a verifier address is refused before the registry is deployed.
        snap = vm.snapshotState();
        vm.etch(_expectedVerifiersC2(NONZERO_SALT)[3], hex"00");
        script = new Deploy();
        vm.expectRevert(bytes("OnChainInvariantFalsifier: unexpected code at its CREATE2 address"));
        script.run();
        vm.stopBroadcast();
        assertEq(
            _expectedRegistryC2(NONZERO_SALT, eoaSink, MIN_DEP, MAX_DEP).code.length,
            0,
            "no registry deployed"
        );
        vm.revertToState(snap);
    }

    /// @dev EIP-55: a wrong mixed-case checksum is refused; a single-case address is accepted (the printed warning is not observable here).
    function _checkFeeSinkChecksum() internal {
        uint256 snap = vm.snapshotState();
        _setCoreEnv(eoaSink, MIN_DEP, MAX_DEP);
        Deploy script = new Deploy();

        // Valid address is 0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed; the last digit is changed.
        _env("FEE_SINK", "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAeE");
        uint64 n = vm.getNonce(DEFAULT_SENDER);
        vm.expectRevert(bytes("FEE_SINK has a wrong EIP-55 checksum: check the address against its source"));
        script.run();
        assertEq(vm.getNonce(DEFAULT_SENDER), n, "nothing broadcast");

        string[2] memory singleCase =
            ["0x5aaeb6053f3e94c9b9a09f33669435e7ef1beaed", "0x5AAEB6053F3E94C9B9A09F33669435E7EF1BEAED"];
        for (uint256 i; i < 2; ++i) {
            _env("FEE_SINK", singleCase[i]);
            uint256 s = vm.snapshotState(); // DEPLOY_SALT stays set: one registry per address
            assertEq(script.run().FEE_SINK(), 0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed);
            vm.revertToState(s);
        }
        _env("FEE_SINK", vm.toString(eoaSink));
        script.run();
        vm.revertToState(snap);
    }

    function _factoryDeploy(bytes32 salt, bytes memory initCode) internal {
        (bool ok,) = CREATE2_FACTORY.call(abi.encodePacked(salt, initCode));
        assertTrue(ok, "factory deploy");
    }

    // ------------------------------------------------------------------ Helpers

    function _env(string memory key, string memory val) internal {
        // forge-lint: disable-next-line(unsafe-cheatcode)
        vm.setEnv(key, val);
    }

    function _setCoreEnv(address sink_, uint256 minDep, uint256 maxDep) internal {
        _env("FEE_SINK", vm.toString(sink_));
        _env("MIN_COMMIT_DEPOSIT", vm.toString(minDep));
        _env("MAX_COMMIT_DEPOSIT", vm.toString(maxDep));
    }

    function _expectedRegistryC2(bytes32 salt, address sink_, uint256 minDep, uint256 maxDep)
        internal
        pure
        returns (address)
    {
        bytes memory initCode =
            abi.encodePacked(type(PopperRegistry).creationCode, abi.encode(sink_, minDep, maxDep));
        return vm.computeCreate2Address(salt, keccak256(initCode));
    }

    function _expectedVerifiersC2(bytes32 salt) internal pure returns (address[4] memory addrs) {
        addrs[0] = vm.computeCreate2Address(salt, keccak256(type(CanaryPreimageFalsifier).creationCode));
        addrs[1] = vm.computeCreate2Address(salt, keccak256(type(KeyCompromiseFalsifier).creationCode));
        addrs[2] = vm.computeCreate2Address(salt, keccak256(type(SignedReleaseFalsifier).creationCode));
        addrs[3] = vm.computeCreate2Address(salt, keccak256(type(OnChainInvariantFalsifier).creationCode));
    }

    function _assertFullDeployment(
        PopperRegistry reg,
        address[4] memory verifiers,
        address expectedSink,
        uint256 expectedMin,
        uint256 expectedMax
    ) internal {
        assertGt(address(reg).code.length, 0, "registry deployed");
        assertEq(reg.FEE_SINK(), expectedSink, "FEE_SINK immutable");
        assertEq(reg.MIN_COMMIT_DEPOSIT(), expectedMin, "MIN_COMMIT_DEPOSIT immutable");
        assertEq(reg.MAX_COMMIT_DEPOSIT(), expectedMax, "MAX_COMMIT_DEPOSIT immutable");
        assertEq(reg.bondCount(), 0, "fresh registry bondCount == 0");

        PopperRegistry refReg = new PopperRegistry(expectedSink, expectedMin, expectedMax);
        assertEq(address(reg).codehash, address(refReg).codehash, "registry codehash matches fresh instance");

        bytes32[4] memory expectedHashes =
            [canaryCodehash, keyCompromiseCodehash, signedReleaseCodehash, onChainInvariantCodehash];
        for (uint256 i; i < 4; ++i) {
            assertGt(verifiers[i].code.length, 0, "verifier deployed");
            assertEq(verifiers[i].codehash, expectedHashes[i], "verifier codehash matches fresh instance");
        }

        // Smoke-check live interfaces on all 4 deployed verifiers.
        assertTrue(CanaryPreimageFalsifier(verifiers[0]).validateClaim(abi.encode(keccak256("canary"))));
        assertTrue(
            KeyCompromiseFalsifier(verifiers[1]).validateClaim(abi.encode(expectedSink, keccak256("tag")))
        );
        assertTrue(
            SignedReleaseFalsifier(verifiers[2]).validateClaim(abi.encode(expectedSink, keccak256("root")))
        );
        assertTrue(
            OnChainInvariantFalsifier(verifiers[3])
                .validateClaim(abi.encode(verifiers[0], canaryCodehash, hex"deadbeef", uint8(0), uint256(1)))
        );
    }
}
