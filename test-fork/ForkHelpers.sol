// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IFalsifier} from "../src/interfaces/IFalsifier.sol";

/// @dev FORK TEST HELPER. Minimal Shanghai-compiled contract verifying `PUSH0` (0x5f) executes on the forked EVM.
contract Push0Probe {
    function ping() external pure returns (uint256) {
        uint256 out;
        assembly ("memory-safe") {
            out := 0
        }
        return out;
    }
}

/// @dev FORK TEST HELPER. Walks runtime bytecode skipping `PUSH1`..`PUSH32` immediates (0x60..0x7f) and returns
///      true iff `PUSH0` (0x5f) appears as an executable opcode.
library ForkOpcodeLib {
    function containsPush0Opcode(bytes memory code) internal pure returns (bool) {
        uint256 len = code.length;
        uint256 i;
        while (i < len) {
            uint8 op = uint8(code[i]);
            if (op == 0x5f) return true;
            if (op >= 0x60 && op <= 0x7f) {
                i += uint256(op - 0x5f) + 1;
            } else {
                i += 1;
            }
        }
        return false;
    }
}

/// @dev FORK TEST HELPER. Self-contained Shanghai-compiled BN254 4-pair Groth16 benchmark verifier using real EVM
///      precompiles 0x06 (ecAdd), 0x07 (ecMul), and 0x08 (ecPairing) for k = 1..5 public inputs (matching
///      `BenchGroth16Verifier` in `test/Registry.VerifierGasBenchmark.t.sol` without importing a Test file).
contract ForkGroth16Verifier is IFalsifier {
    uint256 public constant P = 21888242871839275222246405745257275088696311157297823662689037894645226208583;
    uint256 public constant R = 21888242871839275222246405745257275088548364400416034343698204186575808495617;

    uint256 public constant G1_X = 1;
    uint256 public constant G1_Y = 2;

    uint256 public constant G2_X1 =
        11559732032986387107991004021392285783925812861821192530917403151452391805634;
    uint256 public constant G2_X2 =
        10857046999023057135944570762232829481370756359578518086990519993285655852781;
    uint256 public constant G2_Y1 =
        4082367875863433681332203403145435568316851327593401208105741076214120093531;
    uint256 public constant G2_Y2 =
        8495653923123431417604973247489272438418190587263600148770280649306958101930;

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
    function isFalsified(bytes calldata claimParams, bytes calldata proof) external view returns (bool) {
        if (claimParams.length != 32) return false;
        (uint256[2] memory a, uint256[4] memory b, uint256[2] memory c, uint256[] memory pubInputs) =
            abi.decode(proof, (uint256[2], uint256[4], uint256[2], uint256[]));

        uint256 n = pubInputs.length;
        if (n == 0 || n > 5) return false;
        if (keccak256(abi.encode(pubInputs)) != abi.decode(claimParams, (bytes32))) return false;

        if (a[0] >= P || a[1] >= P || c[0] >= P || c[1] >= P) return false;
        if (b[0] >= P || b[1] >= P || b[2] >= P || b[3] >= P) return false;

        uint256 vkxX = IC0_X;
        uint256 vkxY = IC0_Y;
        for (uint256 i; i < n; ++i) {
            uint256 s = pubInputs[i];
            if (s >= R) return false;
            (uint256 ix, uint256 iy) = _icPoint(i + 1);
            (uint256 mx, uint256 my) = _ecMul(ix, iy, s);
            (vkxX, vkxY) = _ecAdd(vkxX, vkxY, mx, my);
        }

        uint256[24] memory input;
        input[0] = a[0];
        input[1] = a[1];
        input[2] = b[0];
        input[3] = b[1];
        input[4] = b[2];
        input[5] = b[3];
        input[6] = NEG_ALPHA_X;
        input[7] = NEG_ALPHA_Y;
        input[8] = G2_X1;
        input[9] = G2_X2;
        input[10] = G2_Y1;
        input[11] = G2_Y2;
        input[12] = vkxX;
        input[13] = vkxY == 0 ? 0 : P - vkxY;
        input[14] = G2_X1;
        input[15] = G2_X2;
        input[16] = G2_Y1;
        input[17] = G2_Y2;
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
