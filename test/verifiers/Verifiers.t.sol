// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {Hashes} from "@openzeppelin/contracts/utils/cryptography/Hashes.sol";
import {CanaryPreimageFalsifier} from "../../src/verifiers/CanaryPreimageFalsifier.sol";
import {KeyCompromiseFalsifier} from "../../src/verifiers/KeyCompromiseFalsifier.sol";
import {SignedReleaseFalsifier} from "../../src/verifiers/SignedReleaseFalsifier.sol";
import {OnChainInvariantFalsifier} from "../../src/verifiers/OnChainInvariantFalsifier.sol";

contract Counter {
    uint256 public n = 5;

    function set(uint256 v) external {
        n = v;
    }

    function boom() external pure returns (uint256) {
        revert("x");
    }

    function two() external pure returns (uint256, uint256) {
        return (1, 2);
    }
    function none() external pure {}

    function burn() external view returns (uint256) {
        while (gasleft() > 0) {}
        return 0;
    }
}

contract CanaryTest is Test {
    CanaryPreimageFalsifier f = new CanaryPreimageFalsifier();

    function test_preimage_falsifies() public view {
        bytes memory pre = "secret canary";
        assertTrue(f.isFalsified(abi.encode(keccak256(pre)), abi.encode(pre)));
    }

    function test_wrongPreimage_doesNotFalsify() public view {
        assertFalse(f.isFalsified(abi.encode(keccak256("a")), abi.encode(bytes("b"))));
    }

    function testFuzz_onlyExactPreimage(bytes calldata a, bytes calldata b) public view {
        bool eq = keccak256(a) == keccak256(b);
        assertEq(f.isFalsified(abi.encode(keccak256(a)), abi.encode(b)), eq);
    }

    function test_malformedReverts() public {
        vm.expectRevert();
        f.isFalsified(hex"01", abi.encode(bytes("x")));
        vm.expectRevert();
        f.isFalsified(abi.encode(bytes32(0)), hex"01");
    }
}

contract KeyCompromiseTest is Test {
    KeyCompromiseFalsifier f = new KeyCompromiseFalsifier();
    uint256 pk = 0xA11CE;
    address key = vm.addr(pk);
    bytes32 tag = keccak256("never-sign-this");

    function sign(uint256 k, bytes32 d) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(k, d);
        return abi.encodePacked(r, s, v);
    }

    function test_validSignature_falsifies() public view {
        bytes memory sig = sign(pk, f.digestOf(key, tag));
        assertTrue(f.isFalsified(abi.encode(key, tag), abi.encode(sig)));
    }

    function test_wrongSigner_doesNotFalsify() public view {
        bytes memory sig = sign(0xB0B, f.digestOf(key, tag));
        assertFalse(f.isFalsified(abi.encode(key, tag), abi.encode(sig)));
    }

    function test_wrongTag_doesNotFalsify() public view {
        bytes memory sig = sign(pk, f.digestOf(key, keccak256("other")));
        assertFalse(f.isFalsified(abi.encode(key, tag), abi.encode(sig)));
    }

    function test_highS_malleatedSignatureRejected() public view {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, f.digestOf(key, tag));
        uint256 n = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141;
        bytes32 hs = bytes32(n - uint256(s));
        uint8 hv = v == 27 ? 28 : 27;
        assertFalse(f.isFalsified(abi.encode(key, tag), abi.encode(abi.encodePacked(r, hs, hv))));
    }

    function test_zeroKey_neverFalsifies() public view {
        assertFalse(f.isFalsified(abi.encode(address(0), tag), abi.encode(new bytes(65))));
    }

    function test_garbageSignature_doesNotFalsify() public view {
        assertFalse(f.isFalsified(abi.encode(key, tag), abi.encode(bytes("short"))));
        assertFalse(f.isFalsified(abi.encode(key, tag), abi.encode(new bytes(65))));
    }
}

contract SignedReleaseTest is Test {
    SignedReleaseFalsifier f = new SignedReleaseFalsifier();
    uint256 pk = 0xBEEF;
    address relKey = vm.addr(pk);
    bytes32 constant GOOD = keccak256("good-binary");
    bytes32 constant BAD = keccak256("evil-binary");

    bytes32 leafA;
    bytes32 leafB;
    bytes32 root;

    function setUp() public {
        leafA = f.leafOf("app", "1.0.0", GOOD);
        leafB = f.leafOf("app", "1.1.0", keccak256("other"));
        root = Hashes.commutativeKeccak256(leafA, leafB);
    }

    function proofFor(string memory n, string memory v, bytes32 signedHash, bytes32 expected, uint256 key)
        internal
        view
        returns (bytes memory)
    {
        (uint8 vv, bytes32 r, bytes32 s) = vm.sign(key, f.signDigest(n, v, signedHash));
        bytes32[] memory mp = new bytes32[](1);
        mp[0] = leafB;
        return
            abi.encode(
                SignedReleaseFalsifier.Proof(n, v, signedHash, abi.encodePacked(r, s, vv), expected, mp)
            );
    }

    function test_contradictingRelease_falsifies() public view {
        assertTrue(f.isFalsified(abi.encode(relKey, root), proofFor("app", "1.0.0", BAD, GOOD, pk)));
    }

    function test_matchingHash_doesNotFalsify() public view {
        assertFalse(f.isFalsified(abi.encode(relKey, root), proofFor("app", "1.0.0", GOOD, GOOD, pk)));
    }

    function test_wrongSigner_doesNotFalsify() public view {
        assertFalse(f.isFalsified(abi.encode(relKey, root), proofFor("app", "1.0.0", BAD, GOOD, 0xDEAD)));
    }

    function test_leafNotInManifest_doesNotFalsify() public view {
        // claim expectedHash that the manifest never committed to
        assertFalse(
            f.isFalsified(abi.encode(relKey, root), proofFor("app", "1.0.0", BAD, keccak256("lie"), pk))
        );
    }

    function test_innerNodeAsLeaf_doesNotFalsify() public view {
        // A hunter cannot pass an internal node off as a leaf thanks to double hashing.
        bytes32[] memory mp = new bytes32[](0);
        (uint8 vv, bytes32 r, bytes32 s) = vm.sign(pk, f.signDigest("a", "b", BAD));
        bytes memory proof =
            abi.encode(SignedReleaseFalsifier.Proof("a", "b", BAD, abi.encodePacked(r, s, vv), root, mp));
        assertFalse(f.isFalsified(abi.encode(relKey, root), proof));
    }

    function test_zeroKey_neverFalsifies() public view {
        assertFalse(f.isFalsified(abi.encode(address(0), root), proofFor("app", "1.0.0", BAD, GOOD, pk)));
    }
}

contract InvariantVerifierTest is Test {
    OnChainInvariantFalsifier f = new OnChainInvariantFalsifier();
    Counter c = new Counter();

    function cp(bytes memory cd, uint8 op, uint256 bound) internal view returns (bytes memory) {
        return abi.encode(address(c), cd, op, bound);
    }

    function test_holds_notFalsified_thenBreaks() public {
        bytes memory cd = abi.encodeWithSignature("n()");
        assertFalse(f.isFalsified(cp(cd, 0, 10), "")); // n <= 10 holds
        c.set(11);
        assertTrue(f.isFalsified(cp(cd, 0, 10), "")); // broken
    }

    function testFuzz_ops(uint256 v, uint256 bound) public {
        c.set(v);
        bytes memory cd = abi.encodeWithSignature("n()");
        assertEq(f.isFalsified(cp(cd, 0, bound), ""), !(v <= bound));
        assertEq(f.isFalsified(cp(cd, 1, bound), ""), !(v >= bound));
        assertEq(f.isFalsified(cp(cd, 2, bound), ""), !(v == bound));
        assertEq(f.isFalsified(cp(cd, 3, bound), ""), !(v != bound));
        assertEq(f.isFalsified(cp(cd, 4, bound), ""), !(v < bound));
        assertEq(f.isFalsified(cp(cd, 5, bound), ""), !(v > bound));
    }

    function test_badTarget_countsAsNotFalsified() public view {
        assertFalse(f.isFalsified(cp(abi.encodeCall(Counter.boom, ()), 2, 0), "")); // reverts
        assertFalse(f.isFalsified(cp(abi.encodeCall(Counter.two, ()), 2, 0), "")); // 64 bytes
        assertFalse(f.isFalsified(cp(abi.encodeCall(Counter.none, ()), 2, 0), "")); // 0 bytes
        assertFalse(f.isFalsified(abi.encode(address(0xdead), hex"", uint8(2), uint256(0)), "")); // no code
    }

    function test_gasBurningTarget_isBoundedAndNotFalsified() public view {
        uint256 before = gasleft();
        assertFalse(f.isFalsified(cp(abi.encodeCall(Counter.burn, ()), 2, 1), ""));
        assertLt(before - gasleft(), 400_000);
    }

    function test_unknownOpReverts() public {
        vm.expectRevert(OnChainInvariantFalsifier.UnknownOp.selector);
        f.isFalsified(cp(abi.encodeWithSignature("n()"), 6, 0), "");
    }
}
