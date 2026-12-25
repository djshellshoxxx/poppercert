// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Script, console2} from "forge-std/Script.sol";
import {PopperRegistry} from "../src/PopperRegistry.sol";
import {CanaryPreimageFalsifier} from "../src/falsifiers/CanaryPreimageFalsifier.sol";
import {KeyCompromiseFalsifier} from "../src/falsifiers/KeyCompromiseFalsifier.sol";
import {SignedReleaseFalsifier} from "../src/falsifiers/SignedReleaseFalsifier.sol";
import {OnChainInvariantFalsifier} from "../src/falsifiers/OnChainInvariantFalsifier.sol";

/// @title Deploy
/// @notice Deploys the immutable registry and the four phase-1 verifiers, then echoes the inputs it was given.
/// @dev Operational values are never defaulted; every one must be supplied through the environment:
///        FEE_SINK            address receiving 10% of yield, 3% of slashes (immutable forever; verify it twice).
///                            A mixed-case value must carry a valid EIP-55 checksum; a single-case one warns.
///        MIN_COMMIT_DEPOSIT  wei, inclusive lower bound of a bond's per-commit hunter deposit
///        MAX_COMMIT_DEPOSIT  wei, inclusive upper bound
///      Optional:
///        ALLOW_CONTRACT_SINK=1  otherwise a FEE_SINK with code is refused.
///        EXPECTED_CHAIN_ID      if set, revert unless block.chainid equals it. Guards a wrong RPC_URL: sink and
///                               bounds are per-chain by design and an immutable deploy cannot be undone.
///        DEPLOY_SALT            bytes32. If SET (0x00..00 included) everything deploys with CREATE2 through the
///                               standard deterministic factory; if UNSET, plain CREATE (address depends on the
///                               deployer nonce). Constructor arguments are part of the CREATE2 init code, so the
///                               registry address is reproducible across chains only for identical
///                               (FEE_SINK, MIN_COMMIT_DEPOSIT, MAX_COMMIT_DEPOSIT); the argument-less verifiers
///                               are reproducible for any values. A verifier already at its CREATE2 address is
///                               reused (logged, and absent from the broadcast file) if its codehash matches this
///                               build; other code there, or a registry already at its address, stops the run.
///      Signing: pass `--account <keystore>` or `--ledger`; never put a private key in the environment or in
///      shell history. Dry run first: omit `--broadcast --slow` (forge simulates against the RPC and prints everything).
///      Nothing is read back from the chain after broadcasting, so confirm the deployed code yourself
///      (`cast codehash <registry> --rpc-url <url>` vs the value printed here) before pinning it.
///      Author: Popper protocol contributors. Licence: MIT.
contract Deploy is Script {
    function run() external returns (PopperRegistry reg) {
        address feeSink = vm.envAddress("FEE_SINK");
        _checkSinkChecksum(feeSink);
        uint256 minDep = vm.envUint("MIN_COMMIT_DEPOSIT");
        uint256 maxDep = vm.envUint("MAX_COMMIT_DEPOSIT");
        bool allowContractSink = vm.envOr("ALLOW_CONTRACT_SINK", uint256(0)) == 1;
        // Presence, not value, selects CREATE2: an explicit DEPLOY_SALT=0x00..00 is a valid salt, not "unset".
        bool useCreate2 = vm.envExists("DEPLOY_SALT");
        bytes32 salt = useCreate2 ? vm.envBytes32("DEPLOY_SALT") : bytes32(0);

        if (vm.envExists("EXPECTED_CHAIN_ID")) {
            require(block.chainid == vm.envUint("EXPECTED_CHAIN_ID"), "wrong chain: EXPECTED_CHAIN_ID");
        }

        require(feeSink != address(0), "FEE_SINK is zero");
        require(
            feeSink.code.length == 0 || allowContractSink,
            "FEE_SINK has code: set ALLOW_CONTRACT_SINK=1 if intended"
        );
        if (allowContractSink && feeSink.code.length == 0) {
            console2.log("WARNING: ALLOW_CONTRACT_SINK=1 but FEE_SINK has no code on this chain");
        }
        require(minDep != 0 && maxDep >= minDep && maxDep <= type(uint96).max, "bad commit deposit bounds");

        console2.log("chainid", block.chainid);
        console2.log(useCreate2 ? "deploy mode: CREATE2" : "deploy mode: CREATE");
        console2.log("FEE_SINK", feeSink);
        console2.log("MIN_COMMIT_DEPOSIT", minDep);
        console2.log("MAX_COMMIT_DEPOSIT", maxDep);

        vm.startBroadcast();
        if (!useCreate2) {
            reg = new PopperRegistry(feeSink, minDep, maxDep);
            new CanaryPreimageFalsifier();
            new KeyCompromiseFalsifier();
            new SignedReleaseFalsifier();
            new OnChainInvariantFalsifier();
        } else {
            // Every CREATE2 address is checked before the first deployment; a revert here sends nothing.
            bytes memory registryInit =
                abi.encodePacked(type(PopperRegistry).creationCode, abi.encode(feeSink, minDep, maxDep));
            address registryAt = vm.computeCreate2Address(salt, keccak256(registryInit));
            // The registry is never reused: an existing one may already hold bonds.
            if (registryAt.code.length != 0) console2.log("PopperRegistry already deployed at", registryAt);
            require(
                registryAt.code.length == 0,
                "PopperRegistry already exists at its CREATE2 address: use a new DEPLOY_SALT"
            );
            bool[4] memory needed = _missingVerifiers(salt);

            reg = new PopperRegistry{salt: salt}(feeSink, minDep, maxDep);
            if (needed[0]) new CanaryPreimageFalsifier{salt: salt}();
            if (needed[1]) new KeyCompromiseFalsifier{salt: salt}();
            if (needed[2]) new SignedReleaseFalsifier{salt: salt}();
            if (needed[3]) new OnChainInvariantFalsifier{salt: salt}();
        }
        vm.stopBroadcast();

        // Echo of the constructor inputs. These read the in-script object just built by `new`, so they cannot
        // detect a wrong chain or wrong on-chain code: see EXPECTED_CHAIN_ID and `cast codehash` above.
        require(reg.FEE_SINK() == feeSink, "sink mismatch");
        require(reg.MIN_COMMIT_DEPOSIT() == minDep && reg.MAX_COMMIT_DEPOSIT() == maxDep, "bounds mismatch");
        require(reg.bondCount() == 0, "bondCount != 0");

        console2.log("PopperRegistry", address(reg));
        console2.log("registry codehash (pin this in client/tiers.json with chainId + address):");
        console2.logBytes32(address(reg).codehash);
    }

    /// @dev `vm.envAddress` ignores EIP-55, and the echo below re-checksums, so a mistyped sink would look valid.
    function _checkSinkChecksum(address feeSink) internal view {
        bytes memory raw = bytes(vm.envString("FEE_SINK"));
        if (keccak256(raw) == keccak256(bytes(vm.toString(feeSink)))) return;
        bool lower;
        bool upper;
        for (uint256 i; i < raw.length; ++i) {
            if (raw[i] >= "a" && raw[i] <= "f") lower = true;
            if (raw[i] >= "A" && raw[i] <= "F") upper = true;
        }
        require(
            !(lower && upper), "FEE_SINK has a wrong EIP-55 checksum: check the address against its source"
        );
        console2.log("WARNING: FEE_SINK carries no EIP-55 checksum: verify it against its source");
    }

    function _missingVerifiers(bytes32 salt) internal view returns (bool[4] memory needed) {
        needed[0] = _isMissing(
            salt,
            type(CanaryPreimageFalsifier).creationCode,
            type(CanaryPreimageFalsifier).runtimeCode,
            "CanaryPreimageFalsifier"
        );
        needed[1] = _isMissing(
            salt,
            type(KeyCompromiseFalsifier).creationCode,
            type(KeyCompromiseFalsifier).runtimeCode,
            "KeyCompromiseFalsifier"
        );
        needed[2] = _isMissing(
            salt,
            type(SignedReleaseFalsifier).creationCode,
            type(SignedReleaseFalsifier).runtimeCode,
            "SignedReleaseFalsifier"
        );
        needed[3] = _isMissing(
            salt,
            type(OnChainInvariantFalsifier).creationCode,
            type(OnChainInvariantFalsifier).runtimeCode,
            "OnChainInvariantFalsifier"
        );
    }

    /// @dev True if nothing is at the CREATE2 address. Existing code must be this build's runtime code.
    function _isMissing(bytes32 salt, bytes memory initCode, bytes memory runtime, string memory name)
        internal
        view
        returns (bool)
    {
        address at = vm.computeCreate2Address(salt, keccak256(initCode));
        if (at.code.length == 0) return true;
        require(
            at.codehash == keccak256(runtime), string.concat(name, ": unexpected code at its CREATE2 address")
        );
        console2.log(string.concat("reusing existing ", name), at);
        return false;
    }
}
