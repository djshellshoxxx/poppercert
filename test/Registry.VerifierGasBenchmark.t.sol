// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {console2} from "forge-std/console2.sol";
import {AdvBase} from "./mocks/adv/AdvHelpers.sol";
import {PopperRegistry} from "../src/PopperRegistry.sol";
import {IPopperRegistry} from "../src/interfaces/IPopperRegistry.sol";
import {IFalsifier} from "../src/interfaces/IFalsifier.sol";
import {CanaryPreimageFalsifier} from "../src/falsifiers/CanaryPreimageFalsifier.sol";
import {KeyCompromiseFalsifier} from "../src/falsifiers/KeyCompromiseFalsifier.sol";
import {SignedReleaseFalsifier} from "../src/falsifiers/SignedReleaseFalsifier.sol";
import {OnChainInvariantFalsifier} from "../src/falsifiers/OnChainInvariantFalsifier.sol";
import {MerkleLib} from "../src/libraries/MerkleLib.sol";

/// @dev Typical cold-storage target for {OnChainInvariantFalsifier} benchmarking: accepts a full 512-byte
///      calldata payload, executes 1 cold SLOAD, and returns one 32-byte word without modifying state (STATICCALL-safe).
contract BenchInvariantTarget {
    uint256 public value;

    function set(uint256 v) external {
        value = v;
    }

    fallback(bytes calldata data) external returns (bytes memory) {
        require(data.length == 512, "expected max calldata");
        // Mix the first and last byte into a pure check so the compiler keeps the 512-byte payload live.
        require(data[0] != 0 && data[511] != 0, "nonzero payload");
        return abi.encode(value);
    }
}

/// @dev Worst-case valid target for {OnChainInvariantFalsifier} benchmarking (M-3): accepts a full 512-byte calldata
///      payload, executes a cold SLOAD, and burns gas down to a small deterministic reserve inside
///      `OnChainInvariantFalsifier.TARGET_GAS = 150_000` (~142k-145k gas consumed by the target) before returning
///      one 32-byte word.
contract BenchHeavyInvariantTarget {
    uint256 public value;

    function set(uint256 v) external {
        value = v;
    }

    fallback(bytes calldata data) external returns (bytes memory) {
        require(data.length == 512, "expected max calldata");
        require(data[0] != 0 && data[511] != 0, "nonzero payload");
        uint256 v = value;
        bytes32 acc = keccak256(data);
        while (gasleft() > 6_500) {
            acc = keccak256(abi.encodePacked(acc, v));
        }
        require(acc != bytes32(0), "acc");
        return abi.encode(v);
    }
}

/// @dev TEST-ONLY BN254 Groth16 pairing-check benchmark verifier (Design Q2 / Research A8).
///      Uses real EVM precompiles 0x06 (ecAdd), 0x07 (ecMul), and 0x08 (ecPairing) with 4 standard BN254 pairing pairs
///      matching production Groth16 verification cost:
///          e(A, B) * e(-alpha, beta) * e(-vk_x, gamma) * e(-C, delta) == 1
///      where `vk_x = IC[0] + sum_{i=0..k-1} pubInputs[i] * IC[i + 1]` for k in 1..5 (covering minimal 1-input
///      Groth16, SP1-class 2-input Groth16, and RISC Zero-class 5-input Groth16). VK points live in bytecode as
///      immutables/constants (zero SLOADs), matching generated snarkjs / gnark / risc0 / sp1 verifiers.
contract BenchGroth16Verifier is IFalsifier {
    // BN254 base field prime p and scalar field order r (EIP-196 / EIP-197).
    uint256 public constant P = 21888242871839275222246405745257275088696311157297823662689037894645226208583;
    uint256 public constant R = 21888242871839275222246405745257275088548364400416034343698204186575808495617;

    // BN254 G1 generator (1, 2).
    uint256 public constant G1_X = 1;
    uint256 public constant G1_Y = 2;

    // BN254 G2 generator in EIP-197 (x_im, x_re, y_im, y_re) order.
    uint256 public constant G2_X1 =
        11559732032986387107991004021392285783925812861821192530917403151452391805634;
    uint256 public constant G2_X2 =
        10857046999023057135944570762232829481370756359578518086990519993285655852781;
    uint256 public constant G2_Y1 =
        4082367875863433681332203403145435568316851327593401208105741076214120093531;
    uint256 public constant G2_Y2 =
        8495653923123431417604973247489272438418190587263600148770280649306958101930;

    // Deterministic non-trivial G1 scalars used to synthesize valid VK points in the constructor.
    uint256 public constant ALPHA_SCALAR = 11;
    uint256 public constant IC0_SCALAR = 2;
    uint256 public constant IC1_SCALAR = 3;
    uint256 public constant IC2_SCALAR = 5;
    uint256 public constant IC3_SCALAR = 7;
    uint256 public constant IC4_SCALAR = 13;
    uint256 public constant IC5_SCALAR = 17;

    uint256 internal immutable NEG_ALPHA_X;
    uint256 internal immutable NEG_ALPHA_Y;
    uint256 internal immutable IC0_X;
    uint256 internal immutable IC0_Y;
    uint256 internal immutable IC1_X;
    uint256 internal immutable IC1_Y;
    uint256 internal immutable IC2_X;
    uint256 internal immutable IC2_Y;
    uint256 internal immutable IC3_X;
    uint256 internal immutable IC3_Y;
    uint256 internal immutable IC4_X;
    uint256 internal immutable IC4_Y;
    uint256 internal immutable IC5_X;
    uint256 internal immutable IC5_Y;

    constructor() {
        (uint256 ax, uint256 ay) = ecMulG1(ALPHA_SCALAR);
        NEG_ALPHA_X = ax;
        NEG_ALPHA_Y = P - ay;
        (IC0_X, IC0_Y) = ecMulG1(IC0_SCALAR);
        (IC1_X, IC1_Y) = ecMulG1(IC1_SCALAR);
        (IC2_X, IC2_Y) = ecMulG1(IC2_SCALAR);
        (IC3_X, IC3_Y) = ecMulG1(IC3_SCALAR);
        (IC4_X, IC4_Y) = ecMulG1(IC4_SCALAR);
        (IC5_X, IC5_Y) = ecMulG1(IC5_SCALAR);
    }

    /// @inheritdoc IFalsifier
    /// @dev claimParams = `abi.encode(bytes32 pubInputsHash)`.
    ///      proof = `abi.encode(uint256[2] a, uint256[4] b, uint256[2] c, uint256[] pubInputs)`.
    function isFalsified(bytes calldata claimParams, bytes calldata proof) external view returns (bool) {
        if (claimParams.length != 32) return false;
        (uint256[2] memory a, uint256[4] memory b, uint256[2] memory c, uint256[] memory pubInputs) =
            abi.decode(proof, (uint256[2], uint256[4], uint256[2], uint256[]));

        uint256 n = pubInputs.length;
        if (n == 0 || n > 5) return false;
        if (keccak256(abi.encode(pubInputs)) != abi.decode(claimParams, (bytes32))) return false;

        if (a[0] >= P || a[1] >= P || c[0] >= P || c[1] >= P) return false;
        if (b[0] >= P || b[1] >= P || b[2] >= P || b[3] >= P) return false;

        // vk_x = IC[0] + sum_{i=0..n-1} pubInputs[i] * IC[i + 1]
        uint256 vkxX = IC0_X;
        uint256 vkxY = IC0_Y;
        for (uint256 i; i < n; ++i) {
            uint256 s = pubInputs[i];
            if (s >= R) return false;
            (uint256 ix, uint256 iy) = _icPoint(i + 1);
            (uint256 mx, uint256 my) = _ecMul(ix, iy, s);
            (vkxX, vkxY) = _ecAdd(vkxX, vkxY, mx, my);
        }

        // 4-pair BN254 pairing check: e(A, B) * e(-alpha, beta) * e(-vk_x, gamma) * e(-C, delta) == 1.
        uint256[24] memory input;
        // Pair 1: (A, B)
        input[0] = a[0];
        input[1] = a[1];
        input[2] = b[0];
        input[3] = b[1];
        input[4] = b[2];
        input[5] = b[3];
        // Pair 2: (-alpha, beta = G2)
        input[6] = NEG_ALPHA_X;
        input[7] = NEG_ALPHA_Y;
        input[8] = G2_X1;
        input[9] = G2_X2;
        input[10] = G2_Y1;
        input[11] = G2_Y2;
        // Pair 3: (-vk_x, gamma = G2)
        input[12] = vkxX;
        input[13] = vkxY == 0 ? 0 : P - vkxY;
        input[14] = G2_X1;
        input[15] = G2_X2;
        input[16] = G2_Y1;
        input[17] = G2_Y2;
        // Pair 4: (-C, delta = G2)
        input[18] = c[0];
        input[19] = c[1] == 0 ? 0 : P - c[1];
        input[20] = G2_X1;
        input[21] = G2_X2;
        input[22] = G2_Y1;
        input[23] = G2_Y2;

        uint256 out;
        bool ok;
        assembly ("memory-safe") {
            ok := staticcall(gas(), 0x08, input, 0x300, 0x00, 0x20)
            out := mload(0x00)
        }
        return ok && out == 1;
    }

    /// @notice Helper for test proof generation: computes `scalar * G1` via precompile 0x07.
    function ecMulG1(uint256 scalar) public view returns (uint256 x, uint256 y) {
        return _ecMul(G1_X, G1_Y, scalar);
    }

    function _icPoint(uint256 idx) internal view returns (uint256, uint256) {
        if (idx == 1) return (IC1_X, IC1_Y);
        if (idx == 2) return (IC2_X, IC2_Y);
        if (idx == 3) return (IC3_X, IC3_Y);
        if (idx == 4) return (IC4_X, IC4_Y);
        return (IC5_X, IC5_Y);
    }

    function _ecAdd(uint256 x1, uint256 y1, uint256 x2, uint256 y2)
        internal
        view
        returns (uint256 x, uint256 y)
    {
        uint256[4] memory inp = [x1, y1, x2, y2];
        bool ok;
        assembly ("memory-safe") {
            ok := staticcall(gas(), 0x06, inp, 0x80, 0x00, 0x40)
            x := mload(0x00)
            y := mload(0x20)
        }
        require(ok, "ecAdd failed");
    }

    function _ecMul(uint256 x1, uint256 y1, uint256 s) internal view returns (uint256 x, uint256 y) {
        uint256[3] memory inp = [x1, y1, s];
        bool ok;
        assembly ("memory-safe") {
            ok := staticcall(gas(), 0x07, inp, 0x60, 0x00, 0x40)
            x := mload(0x00)
            y := mload(0x20)
        }
        require(ok, "ecMul failed");
    }
}

/// @notice Concrete, cold-state EVM gas benchmarks answering Design Q2 / Research A8 for all 4 Phase-1 verifiers
///         at worst-case valid inputs plus a real BN254 Groth16 4-pairing benchmark verifier.
/// @dev Measured on Shanghai EVM (solc 0.8.28, optimizer_runs = 20_000, `vm.cool` before every timed call):
///
///      EIP-2929 cold-account caveat (M-4): Foundry's `vm.cool()` cools storage slots (`+2,000`/cold SLOAD or SSTORE)
///      but does NOT charge EIP-2929 cold account access (`+2,500`) for contracts created earlier in the same test
///      execution. On a live EIP-2929 chain, `PopperRegistry.revealAndFalsify` pays `+2,500` on cold
///      `EXTCODEHASH(verifier)` (the verifier itself is then warm when entered inside `VERIFIER_GAS`), and
///      `OnChainInvariantFalsifier.isFalsified` pays an additional `+2,500` inside `VERIFIER_GAS` on cold
///      `EXTCODEHASH(target)`. Every headroom assertion and tx-budget check below therefore reserves
///      `LIVE_COLD_ACCOUNT_MARGIN = 5_000` gas (`+2,500` verifier + `+2,500` target) on top of the measured figures so
///      every asserted headroom holds strictly on live EIP-2929 chains.
///
///        Verifier (worst-case valid input)              isFalsified   300k Headroom   reveal(15%)   Intrinsic   Total Tx   500k Headroom
///        -------------------------------------------------------------------------------------------------------------------------------
///        CanaryPreimageFalsifier (1024 B non-zero)            1,566         298,434       153,394      38,020    191,414         308,586
///        KeyCompromiseFalsifier (65 B canonical sig)          5,112         294,888       156,494      22,800    179,294         320,706
///        SignedReleaseFalsifier (depth-32 + 65 B sig)        24,993         275,007       180,071      41,816    221,887         278,113
///        OnChainInvariantFalsifier (512 B, 1-SLOAD)           6,653         293,347       201,416      21,624    223,040         276,960
///        OnChainInvariantFalsifier (512 B, ~144k tgt)       147,944         152,056       342,707      21,624    364,331         135,669
///        BenchGroth16Verifier (4-pair + 1 pubInput)         192,974         107,026       342,898      26,224    369,122         130,878
///        BenchGroth16Verifier (4-pair + 2 pub, SP1)         200,284          99,716       350,298      26,640    376,938         123,062
///        BenchGroth16Verifier (4-pair + 5 pub, RISC0)       222,332          77,668       372,618      27,600    400,218          99,782
///
///      Note on OnChainInvariantFalsifier (I-2): storing 512 B of calldata inside `claimParams` produces a 704-byte
///      storage array (22 data slots + 1 length slot = 23 slots), which adds ~48k cold SLOAD gas inside
///      `PopperRegistry.revealAndFalsify` outside the verifier frame.
///      Takeaway for Q2 / A8: `VERIFIER_GAS = 300_000` fits standard 4-pair BN254 Groth16 verifiers (both SP1-class
///      2-input and RISC Zero-class 5-input) with ~73k-102k gas of live EIP-2929 verifier headroom and ~95k-126k live
///      tx headroom under the documented 500,000-gas reveal limit — assuming compact hashed 32-byte `claimParams`
///      (pinning a digest of public inputs / vkey). Storing a full `MAX_CLAIM_PARAMS = 2048`-byte `claimParams`
///      (64 data slots + 1 length slot) would add ~132k cold SLOAD gas inside `PopperRegistry.revealAndFalsify`.
contract RegistryVerifierGasBenchmarkTest is AdvBase {
    uint256 internal constant VERIFIER_CAP = 300_000;
    uint256 internal constant REVEAL_TX_BUDGET = 500_000;
    /// @dev Conservative EIP-2929 cold-account delta omitted by Foundry's `vm.cool()` (`+2,500` cold
    ///      `EXTCODEHASH(verifier)` in `revealAndFalsify` + `+2,500` cold `EXTCODEHASH(target)` inside
    ///      `OnChainInvariantFalsifier`). Subtracted from headroom assertions so all bounds hold on live chains.
    uint256 internal constant LIVE_COLD_ACCOUNT_MARGIN = 5_000;

    CanaryPreimageFalsifier internal canary;
    KeyCompromiseFalsifier internal keyComp;
    SignedReleaseFalsifier internal signedRel;
    OnChainInvariantFalsifier internal onChainInv;
    BenchInvariantTarget internal invTarget;
    BenchHeavyInvariantTarget internal heavyInvTarget;
    BenchGroth16Verifier internal groth16;

    struct GasReport {
        uint256 verifierColdGas;
        uint256 verifierHeadroom;
        uint256 liveVerifierHeadroom;
        uint256 revealExecTranche0;
        uint256 revealExecTrancheMax;
        uint256 intrinsicGas;
        uint256 totalTxTrancheMax;
        uint256 txHeadroom500k;
        uint256 liveTxHeadroom500k;
    }

    function setUp() public override {
        super.setUp();
        canary = new CanaryPreimageFalsifier();
        keyComp = new KeyCompromiseFalsifier();
        signedRel = new SignedReleaseFalsifier();
        onChainInv = new OnChainInvariantFalsifier();
        invTarget = new BenchInvariantTarget();
        invTarget.set(42);
        heavyInvTarget = new BenchHeavyInvariantTarget();
        heavyInvTarget.set(42);
        groth16 = new BenchGroth16Verifier();
    }

    // ------------------------------------------------------------------ Phase-1 Verifiers (worst-case valid inputs)

    function test_bench_canaryPreimage_max1024Bytes() public {
        bytes memory preimage = _nonzeroBytes(canary.MAX_PREIMAGE()); // 1024 non-zero bytes
        bytes memory claim = abi.encode(keccak256(preimage));

        GasReport memory r =
            _benchmark("CanaryPreimageFalsifier (1024B)", address(canary), address(0), claim, preimage);

        // Measured: verifier 1,566 (live headroom >= 293,434), total tx(15%) 191,414 (live headroom >= 303,586).
        assertGt(r.verifierColdGas, 1_000);
        assertLt(r.verifierColdGas + LIVE_COLD_ACCOUNT_MARGIN, 10_000, "canary worst-case verifier gas");
        assertGt(r.liveVerifierHeadroom, 290_000, "canary live EIP-2929 headroom under VERIFIER_GAS");
        assertLt(r.totalTxTrancheMax + LIVE_COLD_ACCOUNT_MARGIN, 210_000, "canary full reveal tx gas");
        assertGt(r.liveTxHeadroom500k, 290_000, "canary live EIP-2929 headroom under 500k tx budget");
    }

    function test_bench_keyCompromise_canonicalSig() public {
        uint256 pk = 0xA11CE;
        address key = vm.addr(pk);
        bytes32 tag = keccak256("popper-bench-key-compromise-v1");
        bytes memory claim = abi.encode(key, tag);
        (uint8 v, bytes32 rSig, bytes32 sSig) = vm.sign(pk, keyComp.digestOf(key, tag));
        bytes memory sig = abi.encodePacked(rSig, sSig, v);
        assertEq(sig.length, 65);

        GasReport memory r =
            _benchmark("KeyCompromiseFalsifier (65B sig)", address(keyComp), address(0), claim, sig);

        // Measured: verifier 5,112 (live headroom >= 289,888), total tx(15%) 179,294 (live headroom >= 315,706).
        assertGt(r.verifierColdGas, 3_500, "must execute ecrecover (3,000 gas)");
        assertLt(
            r.verifierColdGas + LIVE_COLD_ACCOUNT_MARGIN, 15_000, "key compromise worst-case verifier gas"
        );
        assertGt(r.liveVerifierHeadroom, 285_000, "key compromise live EIP-2929 headroom under VERIFIER_GAS");
        assertLt(r.totalTxTrancheMax + LIVE_COLD_ACCOUNT_MARGIN, 195_000, "key compromise full reveal tx gas");
        assertGt(r.liveTxHeadroom500k, 305_000, "key compromise live EIP-2929 headroom under 500k tx budget");
    }

    function test_bench_signedRelease_depth32MerklePlusSig() public {
        uint256 pk = 0xBEEF;
        address releaseKey = vm.addr(pk);
        bytes32 nameH = keccak256("popper-release-binary");
        bytes32 verH = keccak256("v1.0.0");
        bytes32 expectedH = keccak256("published-manifest-hash");
        bytes32 signedH = keccak256("backdoored-release-hash");

        bytes32[] memory mp = new bytes32[](MerkleLib.MAX_DEPTH);
        bytes32 cur = MerkleLib.leafHash(abi.encode(nameH, verH, expectedH));
        for (uint256 i; i < MerkleLib.MAX_DEPTH; ++i) {
            mp[i] = keccak256(abi.encode("popper-bench-sibling", i));
            cur = MerkleLib.nodeHash(cur, mp[i]);
        }
        bytes32 root = cur;

        (uint8 v, bytes32 rSig, bytes32 sSig) = vm.sign(pk, signedRel.digestOf(nameH, verH, signedH));
        bytes memory sig = abi.encodePacked(rSig, sSig, v);
        bytes memory claim = abi.encode(releaseKey, root);
        bytes memory proof = abi.encode(nameH, verH, signedH, expectedH, sig, mp);

        GasReport memory r = _benchmark(
            "SignedReleaseFalsifier (depth-32 + sig)", address(signedRel), address(0), claim, proof
        );

        // Measured: verifier 24,993 (live headroom >= 270,007), total tx(15%) 221,887 (live headroom >= 273,113).
        assertGt(r.verifierColdGas, 15_000, "must hash 32 Merkle levels + ecrecover");
        assertLt(
            r.verifierColdGas + LIVE_COLD_ACCOUNT_MARGIN,
            35_000,
            "signed release depth-32 worst-case verifier gas"
        );
        assertGt(r.liveVerifierHeadroom, 265_000, "signed release live EIP-2929 headroom under VERIFIER_GAS");
        assertLt(r.totalTxTrancheMax + LIVE_COLD_ACCOUNT_MARGIN, 240_000, "signed release full reveal tx gas");
        assertGt(r.liveTxHeadroom500k, 260_000, "signed release live EIP-2929 headroom under 500k tx budget");
    }

    function test_bench_onChainInvariant_max512BytesColdTarget() public {
        bytes memory callData = _nonzeroBytes(onChainInv.MAX_CALLDATA()); // 512 non-zero bytes
        // Target holds value = 42; invariant claims value >= 100, so it is falsified.
        bytes memory claim = abi.encode(
            address(invTarget), address(invTarget).codehash, callData, onChainInv.OP_GTE(), uint256(100)
        );

        GasReport memory r = _benchmark(
            "OnChainInvariantFalsifier (512B + 1-SLOAD cold target)",
            address(onChainInv),
            address(invTarget),
            claim,
            ""
        );

        // Measured: verifier 6,653 (live headroom >= 288,347), total tx(15%) 223,040 (live headroom >= 271,960).
        // The extra ~48k inside revealAndFalsify comes from reading the 704-byte claimParams
        // (22 data slots + 1 length slot = 23 cold SLOADs).
        assertGt(r.verifierColdGas, 4_000, "must pay cold target SLOAD + canonical parse");
        assertLt(
            r.verifierColdGas + LIVE_COLD_ACCOUNT_MARGIN, 15_000, "on-chain invariant 1-SLOAD verifier gas"
        );
        assertGt(
            r.liveVerifierHeadroom, 285_000, "on-chain invariant 1-SLOAD live headroom under VERIFIER_GAS"
        );
        assertLt(r.totalTxTrancheMax + LIVE_COLD_ACCOUNT_MARGIN, 240_000, "on-chain invariant 1-SLOAD tx gas");
        assertGt(
            r.liveTxHeadroom500k, 260_000, "on-chain invariant 1-SLOAD live headroom under 500k tx budget"
        );
    }

    /// @dev Worst-case valid OnChainInvariantFalsifier benchmark (M-3): target consumes ~140k-145k gas (near
    ///      `OnChainInvariantFalsifier.TARGET_GAS = 150_000`) on a full 512-byte calldata payload before returning.
    function test_bench_onChainInvariant_max512BytesHeavyTargetNear150kCap() public {
        bytes memory callData = _nonzeroBytes(onChainInv.MAX_CALLDATA()); // 512 non-zero bytes
        bytes memory claim = abi.encode(
            address(heavyInvTarget),
            address(heavyInvTarget).codehash,
            callData,
            onChainInv.OP_GTE(),
            uint256(100)
        );

        GasReport memory r = _benchmark(
            "OnChainInvariantFalsifier (512B + ~144k heavy target)",
            address(onChainInv),
            address(heavyInvTarget),
            claim,
            ""
        );

        // Target burns ~140k-145k gas inside TARGET_GAS = 150_000, plus ~4k verifier overhead + 704-byte claimParams.
        assertGt(r.verifierColdGas, 144_000, "heavy target must burn ~140k-145k gas near TARGET_GAS");
        assertLt(
            r.verifierColdGas + LIVE_COLD_ACCOUNT_MARGIN,
            162_000,
            "heavy invariant verifier gas fits comfortably under VERIFIER_GAS"
        );
        assertGt(r.liveVerifierHeadroom, 138_000, "heavy invariant live EIP-2929 headroom under VERIFIER_GAS");
        assertLt(
            r.totalTxTrancheMax + LIVE_COLD_ACCOUNT_MARGIN, 385_000, "heavy invariant full reveal tx gas"
        );
        assertGt(r.liveTxHeadroom500k, 115_000, "heavy invariant live EIP-2929 headroom under 500k tx budget");
    }

    // ------------------------------------------------------------------ Phase-2 Groth16 BN254 Pairing Benchmark (Q2/A8)

    function test_bench_groth16_1pubInput() public {
        uint256[] memory pub = new uint256[](1);
        pub[0] = 0x123456789abcdef;
        (bytes memory claim, bytes memory proof) = _makeGroth16Proof(pub, 0);

        GasReport memory r = _benchmark(
            "BenchGroth16Verifier (4-pair + 1 pubInput)", address(groth16), address(0), claim, proof
        );

        // Measured: verifier 192,974 (live headroom >= 102,026), total tx(15%) 369,121 (live headroom >= 125,879).
        assertGt(r.verifierColdGas, 187_000, "must execute full 4-pair ecPairing (181k) + 1 ecMul (6k)");
        assertLt(
            r.verifierColdGas + LIVE_COLD_ACCOUNT_MARGIN, 205_000, "1-input Groth16 fits inside VERIFIER_GAS"
        );
        assertGt(r.liveVerifierHeadroom, 95_000, "1-input Groth16 live EIP-2929 headroom under 300k");
        assertLt(
            r.totalTxTrancheMax + LIVE_COLD_ACCOUNT_MARGIN, 385_000, "1-input Groth16 full reveal tx gas"
        );
        assertGt(r.liveTxHeadroom500k, 115_000, "1-input Groth16 live EIP-2929 headroom under 500k tx budget");
    }

    function test_bench_groth16_2pubInputs_sp1Class() public {
        uint256[] memory pub = new uint256[](2);
        pub[0] = 0x11111111111111111111111111111111;
        pub[1] = 0x22222222222222222222222222222222;
        (bytes memory claim, bytes memory proof) = _makeGroth16Proof(pub, 0);

        GasReport memory r = _benchmark(
            "BenchGroth16Verifier (4-pair + 2 pubInputs / SP1)", address(groth16), address(0), claim, proof
        );

        // Measured: verifier 200,284 (live headroom >= 94,716), total tx(15%) 376,938 (live headroom >= 118,062).
        assertGt(r.verifierColdGas, 193_000, "must execute full 4-pair ecPairing (181k) + 2 ecMul (12k)");
        assertLt(
            r.verifierColdGas + LIVE_COLD_ACCOUNT_MARGIN,
            212_000,
            "SP1-class Groth16 fits inside VERIFIER_GAS"
        );
        assertGt(r.liveVerifierHeadroom, 88_000, "SP1-class Groth16 live EIP-2929 headroom under 300k");
        assertLt(
            r.totalTxTrancheMax + LIVE_COLD_ACCOUNT_MARGIN, 395_000, "SP1-class Groth16 full reveal tx gas"
        );
        assertGt(
            r.liveTxHeadroom500k, 105_000, "SP1-class Groth16 live EIP-2929 headroom under 500k tx budget"
        );
    }

    function test_bench_groth16_5pubInputs_risc0Class() public {
        uint256[] memory pub = new uint256[](5);
        pub[0] = 0x10101010101010101010101010101010;
        pub[1] = 0x20202020202020202020202020202020;
        pub[2] = 0x30303030303030303030303030303030;
        pub[3] = 0x40404040404040404040404040404040;
        pub[4] = 0x50505050505050505050505050505050;
        (bytes memory claim, bytes memory proof) = _makeGroth16Proof(pub, 0);

        GasReport memory r = _benchmark(
            "BenchGroth16Verifier (4-pair + 5 pubInputs / RISC0)", address(groth16), address(0), claim, proof
        );

        // Measured: verifier 222,332 (live headroom >= 72,668), total tx(15%) 400,217 (live headroom >= 94,783).
        assertGt(r.verifierColdGas, 211_000, "must execute full 4-pair ecPairing (181k) + 5 ecMul (30k)");
        assertLt(
            r.verifierColdGas + LIVE_COLD_ACCOUNT_MARGIN,
            235_000,
            "RISC0-class Groth16 fits inside VERIFIER_GAS"
        );
        assertGt(r.liveVerifierHeadroom, 65_000, "RISC0-class Groth16 live EIP-2929 headroom under 300k");
        assertLt(
            r.totalTxTrancheMax + LIVE_COLD_ACCOUNT_MARGIN, 420_000, "RISC0-class Groth16 full reveal tx gas"
        );
        assertGt(
            r.liveTxHeadroom500k, 80_000, "RISC0-class Groth16 live EIP-2929 headroom under 500k tx budget"
        );
    }

    /// @dev Negative control: perturbing proof point A by +G1 causes the real BN254 pairing check to return 0
    ///      (not falsified), proving `BenchGroth16Verifier` executes a genuine pairing verification.
    function test_bench_groth16_invalidProofRevertsNotFalsified() public {
        uint256[] memory pub = new uint256[](2);
        pub[0] = 17;
        pub[1] = 42;
        (bytes memory claim, bytes memory badProof) = _makeGroth16Proof(pub, 1); // A shifted by +1*G1

        vm.cool(address(groth16));
        uint256 g0 = gasleft();
        bool verdict = groth16.isFalsified{gas: VERIFIER_CAP}(claim, badProof);
        uint256 used = g0 - gasleft();
        assertFalse(verdict, "perturbed proof must fail BN254 pairing check");
        assertGt(used, 190_000, "invalid proof must still pay full ecPairing cost");

        IPopperRegistry.CreateParams memory p = paramsFor(address(vault), address(groth16), PRINCIPAL);
        p.claimParams = claim;
        uint256 id = createFor(address(usd), p);
        commit(id, hunter, badProof, SALT);
        skip(reg.COMMIT_MATURITY());

        vm.cool(address(reg));
        vm.cool(address(groth16));
        revealExpectRevert(IPopperRegistry.NotFalsified.selector, id, hunter, badProof, SALT);
    }

    // ------------------------------------------------------------------ Measurement harness

    function _benchmark(
        string memory label,
        address v,
        address extraCold,
        bytes memory claim,
        bytes memory proof
    ) internal returns (GasReport memory r) {
        // (1) Measure cold-storage direct verifier STATICCALL gas inside VERIFIER_GAS = 300_000.
        bytes memory verifierCalldata = abi.encodeCall(IFalsifier.isFalsified, (claim, proof));
        uint256 snap = vm.snapshotState();
        vm.cool(v);
        if (extraCold != address(0)) vm.cool(extraCold);
        bool callOk;
        uint256 outWord;
        uint256 g0 = gasleft();
        assembly ("memory-safe") {
            callOk := staticcall(300000, v, add(verifierCalldata, 0x20), mload(verifierCalldata), 0x00, 0x20)
            outWord := mload(0x00)
        }
        r.verifierColdGas = g0 - gasleft();
        assertTrue(callOk && outWord == 1, "cold verifier staticcall must succeed and return true");
        assertLt(
            r.verifierColdGas + LIVE_COLD_ACCOUNT_MARGIN,
            VERIFIER_CAP,
            "verifier + live EIP-2929 cold-account margin must fit inside VERIFIER_GAS"
        );
        r.verifierHeadroom = VERIFIER_CAP - r.verifierColdGas;
        r.liveVerifierHeadroom = r.verifierHeadroom - LIVE_COLD_ACCOUNT_MARGIN;
        vm.revertToState(snap);

        // (2) Measure cold-storage full reg.revealAndFalsify for trancheBps = 0 and trancheBps = 1500.
        r.revealExecTranche0 = _measureRevealCold(v, extraCold, claim, proof, 0, REVEAL_TX_BUDGET);
        (r.revealExecTrancheMax, r.intrinsicGas) =
            _measureRevealColdWithTxBudget(v, extraCold, claim, proof, 1500);
        r.totalTxTrancheMax = r.intrinsicGas + r.revealExecTrancheMax;
        assertLt(
            r.totalTxTrancheMax + LIVE_COLD_ACCOUNT_MARGIN,
            REVEAL_TX_BUDGET,
            "full tx + live EIP-2929 cold-account margin must fit inside 500_000 gas"
        );
        r.txHeadroom500k = REVEAL_TX_BUDGET - r.totalTxTrancheMax;
        r.liveTxHeadroom500k = r.txHeadroom500k - LIVE_COLD_ACCOUNT_MARGIN;

        console2.log("=== Gas Benchmark:", label, "===");
        console2.log("  verifier.isFalsified (cold-slot)   ", r.verifierColdGas);
        console2.log("  VERIFIER_GAS headroom (raw / live) ", r.verifierHeadroom, r.liveVerifierHeadroom);
        console2.log("  revealAndFalsify exec (tranche 0)  ", r.revealExecTranche0);
        console2.log("  revealAndFalsify exec (tranche 15%)", r.revealExecTrancheMax);
        console2.log("  reveal tx intrinsic calldata gas   ", r.intrinsicGas);
        console2.log("  reveal total tx gas (tranche 15%)  ", r.totalTxTrancheMax);
        console2.log("  500k tx headroom (raw / live -5k)  ", r.txHeadroom500k, r.liveTxHeadroom500k);
    }

    function _measureRevealCold(
        address v,
        address extraCold,
        bytes memory claim,
        bytes memory proof,
        uint16 trancheBps,
        uint256 gasLimit
    ) internal returns (uint256 execGas) {
        uint256 snap = vm.snapshotState();
        IPopperRegistry.CreateParams memory p = paramsFor(address(vault), v, PRINCIPAL);
        p.claimParams = claim;
        p.trancheBps = trancheBps;
        uint256 id = createFor(address(usd), p);
        commit(id, hunter, proof, SALT);
        skip(reg.COMMIT_MATURITY());

        bytes memory revealCalldata = abi.encodeCall(PopperRegistry.revealAndFalsify, (id, proof, SALT));
        vm.cool(address(reg));
        vm.cool(v);
        if (extraCold != address(0)) vm.cool(extraCold);

        vm.prank(hunter);
        uint256 g0 = gasleft();
        (bool ok,) = address(reg).call{gas: gasLimit}(revealCalldata);
        execGas = g0 - gasleft();
        assertTrue(ok, "cold revealAndFalsify must succeed within gasLimit");
        assertState(id, IPopperRegistry.BondState.FALSIFIED);
        vm.revertToState(snap);
    }

    /// @dev Measures cold `revealAndFalsify` at worst-case `trancheBps = 1500` AND verifies it succeeds under both
    ///      a 500_000 call gas limit and a conservative live 500_000 tx budget (`500_000 - intrinsic - 5_000`).
    function _measureRevealColdWithTxBudget(
        address v,
        address extraCold,
        bytes memory claim,
        bytes memory proof,
        uint16 trancheBps
    ) internal returns (uint256 execGas, uint256 intrinsic) {
        uint256 snap = vm.snapshotState();
        IPopperRegistry.CreateParams memory p = paramsFor(address(vault), v, PRINCIPAL);
        p.claimParams = claim;
        p.trancheBps = trancheBps;
        uint256 id = createFor(address(usd), p);
        commit(id, hunter, proof, SALT);
        skip(reg.COMMIT_MATURITY());

        bytes memory revealCalldata = abi.encodeCall(PopperRegistry.revealAndFalsify, (id, proof, SALT));
        intrinsic = _intrinsic(revealCalldata);

        // Verify inside 500_000 call gas limit AND measure execution gas.
        uint256 snapReveal = vm.snapshotState();
        vm.cool(address(reg));
        vm.cool(v);
        if (extraCold != address(0)) vm.cool(extraCold);
        vm.prank(hunter);
        uint256 g0 = gasleft();
        (bool ok,) = address(reg).call{gas: REVEAL_TX_BUDGET}(revealCalldata);
        execGas = g0 - gasleft();
        assertTrue(ok, "reveal must succeed inside 500_000 call limit");
        assertState(id, IPopperRegistry.BondState.FALSIFIED);
        vm.revertToState(snapReveal);

        // Also verify inside real 500_000 transaction gas limit minus intrinsic AND live EIP-2929 cold-account margin.
        vm.cool(address(reg));
        vm.cool(v);
        if (extraCold != address(0)) vm.cool(extraCold);
        vm.prank(hunter);
        (ok,) =
            address(reg).call{gas: REVEAL_TX_BUDGET - intrinsic - LIVE_COLD_ACCOUNT_MARGIN}(revealCalldata);
        assertTrue(ok, "reveal must succeed inside 500_000 live transaction gas limit");
        assertState(id, IPopperRegistry.BondState.FALSIFIED);

        vm.revertToState(snap);
    }

    function _makeGroth16Proof(uint256[] memory pubInputs, uint256 aErrorDelta)
        internal
        view
        returns (bytes memory claim, bytes memory proof)
    {
        uint256 cScalar = 29;
        uint256 aScalar;
        {
            uint256 r = groth16.R();
            uint256[5] memory icScalars = [
                groth16.IC1_SCALAR(),
                groth16.IC2_SCALAR(),
                groth16.IC3_SCALAR(),
                groth16.IC4_SCALAR(),
                groth16.IC5_SCALAR()
            ];
            uint256 vkxScalar = groth16.IC0_SCALAR();
            for (uint256 i; i < pubInputs.length; ++i) {
                vkxScalar = addmod(vkxScalar, mulmod(pubInputs[i] % r, icScalars[i], r), r);
            }
            aScalar = addmod(addmod(groth16.ALPHA_SCALAR(), vkxScalar, r), cScalar + aErrorDelta, r);
        }

        uint256[2] memory a;
        (a[0], a[1]) = groth16.ecMulG1(aScalar);
        uint256[4] memory b = [groth16.G2_X1(), groth16.G2_X2(), groth16.G2_Y1(), groth16.G2_Y2()];
        uint256[2] memory c;
        (c[0], c[1]) = groth16.ecMulG1(cScalar);

        claim = abi.encode(keccak256(abi.encode(pubInputs)));
        proof = abi.encode(a, b, c, pubInputs);
    }

    function _nonzeroBytes(uint256 len) internal pure returns (bytes memory out) {
        out = new bytes(len);
        for (uint256 i; i < len; ++i) {
            out[i] = bytes1(uint8(1 + (i % 255)));
        }
    }

    /// @dev Intrinsic gas of a Shanghai transaction carrying `data` to an existing account.
    function _intrinsic(bytes memory data) internal pure returns (uint256 gas) {
        gas = 21_000;
        for (uint256 i; i < data.length; ++i) {
            gas += data[i] == 0 ? 4 : 16;
        }
    }
}
