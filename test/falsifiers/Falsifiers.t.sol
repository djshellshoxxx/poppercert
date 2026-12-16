// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {CanaryPreimageFalsifier} from "../../src/falsifiers/CanaryPreimageFalsifier.sol";
import {KeyCompromiseFalsifier} from "../../src/falsifiers/KeyCompromiseFalsifier.sol";
import {SignedReleaseFalsifier} from "../../src/falsifiers/SignedReleaseFalsifier.sol";
import {OnChainInvariantFalsifier} from "../../src/falsifiers/OnChainInvariantFalsifier.sol";
import {StrictSig} from "../../src/libraries/StrictSig.sol";
import {MerkleLib} from "../../src/libraries/MerkleLib.sol";

/// @dev External wrapper so `vm.expectRevert` can target library reverts and calldata decoding.
contract Probe {
    function verify(bytes32[] calldata proof, bytes32 root, bytes32 leaf) external pure returns (bool) {
        return MerkleLib.verify(proof, root, leaf);
    }

    function recover(bytes32 d, bytes calldata sig) external pure returns (address) {
        return StrictSig.recover(d, sig);
    }
}

contract CanaryTest is Test {
    CanaryPreimageFalsifier internal f = new CanaryPreimageFalsifier();
    bytes internal secret = "correct horse battery staple, 128-bit entropy needed in practice";

    function test_validPreimageFalsifies() public view {
        assertTrue(f.isFalsified(abi.encode(keccak256(secret)), secret));
    }

    function test_wrongPreimageDoesNotFalsify() public view {
        assertFalse(f.isFalsified(abi.encode(keccak256(secret)), "other"));
    }

    function test_emptyProofReverts() public {
        vm.expectRevert(CanaryPreimageFalsifier.BadProof.selector);
        f.isFalsified(abi.encode(keccak256(secret)), "");
    }

    function test_oversizedProofReverts() public {
        vm.expectRevert(CanaryPreimageFalsifier.BadProof.selector);
        f.isFalsified(abi.encode(keccak256(secret)), new bytes(1025));
    }

    function test_maxSizedProofAllowed() public view {
        bytes memory big = new bytes(1024);
        assertTrue(f.isFalsified(abi.encode(keccak256(big)), big));
    }

    function test_badClaimLengthReverts() public {
        vm.expectRevert(CanaryPreimageFalsifier.BadClaimParams.selector);
        f.isFalsified(hex"00", secret);
        vm.expectRevert(CanaryPreimageFalsifier.BadClaimParams.selector);
        f.isFalsified(abi.encodePacked(keccak256(secret), uint8(0)), secret);
        vm.expectRevert(CanaryPreimageFalsifier.BadClaimParams.selector);
        f.isFalsified("", secret);
    }

    function test_validateClaim() public view {
        assertTrue(f.validateClaim(abi.encode(keccak256(secret))));
        assertFalse(f.validateClaim(abi.encode(bytes32(0))));
        assertFalse(f.validateClaim(hex"1234"));
    }

    function testFuzz_onlyExactPreimage(bytes calldata p, bytes calldata q) public view {
        vm.assume(p.length > 0 && p.length <= 1024 && q.length > 0 && q.length <= 1024);
        assertTrue(f.isFalsified(abi.encode(keccak256(p)), p));
        if (keccak256(p) != keccak256(q)) assertFalse(f.isFalsified(abi.encode(keccak256(p)), q));
    }
}

contract KeyCompromiseTest is Test {
    KeyCompromiseFalsifier internal f = new KeyCompromiseFalsifier();
    uint256 internal pk = 0xA11CE;
    address internal key = vm.addr(pk);
    bytes32 internal tag = keccak256("tag-1");
    uint256 internal constant N = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141;

    function _sig(uint256 k, bytes32 d) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(k, d);
        return abi.encodePacked(r, s, v);
    }

    function _claim() internal view returns (bytes memory) {
        return abi.encode(key, tag);
    }

    function test_validSignatureFalsifies() public view {
        bytes memory sig = _sig(pk, f.digestOf(key, tag));
        assertTrue(f.isFalsified(_claim(), sig));
    }

    function test_otherKeyDoesNotFalsify() public view {
        bytes memory sig = _sig(0xB0B, f.digestOf(key, tag));
        assertFalse(f.isFalsified(_claim(), sig));
    }

    function test_otherTagDoesNotFalsify() public view {
        bytes memory sig = _sig(pk, f.digestOf(key, keccak256("tag-2")));
        assertFalse(f.isFalsified(_claim(), sig));
    }

    function test_rawTagSignatureDoesNotFalsify() public view {
        // Signing the bare tag (or any non-domain digest) must not count.
        assertFalse(f.isFalsified(_claim(), _sig(pk, tag)));
    }

    function test_highSMalleatedTwinRejected() public view {
        bytes memory sig = _sig(pk, f.digestOf(key, tag));
        bytes32 r;
        bytes32 s;
        uint8 v;
        assembly {
            r := mload(add(sig, 0x20))
            s := mload(add(sig, 0x40))
            v := byte(0, mload(add(sig, 0x60)))
        }
        bytes memory twin = abi.encodePacked(r, bytes32(N - uint256(s)), uint8(v == 27 ? 28 : 27));
        // the twin recovers the same key on-chain via raw ecrecover, but the strict verifier must reject it
        assertEq(ecrecover(f.digestOf(key, tag), v == 27 ? 28 : 27, r, bytes32(N - uint256(s))), key);
        assertFalse(f.isFalsified(_claim(), twin));
    }

    function test_badVRejected() public view {
        bytes memory sig = _sig(pk, f.digestOf(key, tag));
        sig[64] = bytes1(uint8(0)); // v = 0
        assertFalse(f.isFalsified(_claim(), sig));
        sig[64] = bytes1(uint8(29));
        assertFalse(f.isFalsified(_claim(), sig));
    }

    function test_wrongLengthProofReverts() public {
        vm.expectRevert(KeyCompromiseFalsifier.BadProof.selector);
        f.isFalsified(_claim(), new bytes(64));
        vm.expectRevert(KeyCompromiseFalsifier.BadProof.selector);
        f.isFalsified(_claim(), new bytes(66));
        vm.expectRevert(KeyCompromiseFalsifier.BadProof.selector);
        f.isFalsified(_claim(), "");
    }

    function test_zeroKeyClaimReverts() public {
        vm.expectRevert(KeyCompromiseFalsifier.BadClaimParams.selector);
        f.isFalsified(abi.encode(address(0), tag), new bytes(65));
    }

    function test_badClaimLengthReverts() public {
        vm.expectRevert(KeyCompromiseFalsifier.BadClaimParams.selector);
        f.isFalsified(abi.encodePacked(key, tag), new bytes(65)); // 52 bytes
        vm.expectRevert(KeyCompromiseFalsifier.BadClaimParams.selector);
        f.isFalsified(bytes.concat(_claim(), hex"00"), new bytes(65));
    }

    function test_dirtyAddressWordReverts() public {
        bytes memory dirty = abi.encodePacked(bytes32(uint256(uint160(key)) | (uint256(1) << 200)), tag);
        vm.expectRevert(); // abi.decode rejects non-clean address word
        f.isFalsified(dirty, new bytes(65));
        assertFalse(f.validateClaim(dirty));
    }

    function test_garbageSignatureNeverFalsifies() public view {
        assertFalse(f.isFalsified(_claim(), new bytes(65))); // all-zero: r = s = 0, v = 0
        bytes memory junk = new bytes(65);
        junk[64] = bytes1(uint8(27));
        junk[0] = 0x01;
        junk[32] = 0x01;
        assertFalse(f.isFalsified(_claim(), junk));
    }

    function test_validateClaim() public view {
        assertTrue(f.validateClaim(_claim()));
        assertFalse(f.validateClaim(abi.encode(address(0), tag)));
        assertFalse(f.validateClaim(hex"00"));
    }
}

contract SignedReleaseTest is Test {
    SignedReleaseFalsifier internal f = new SignedReleaseFalsifier();
    uint256 internal pk = 0xBEEF;
    address internal key = vm.addr(pk);
    bytes32 internal nameH = keccak256("popper-cli");
    bytes32 internal verH = keccak256("1.2.3");
    bytes32 internal good = keccak256("good-build");
    bytes32 internal evil = keccak256("backdoored-build");
    bytes32[] internal leaves;
    bytes32 internal root;

    function setUp() public {
        // 4-leaf manifest; ours is index 2.
        leaves.push(MerkleLib.leafHash(abi.encode(keccak256("a"), keccak256("1"), keccak256("ha"))));
        leaves.push(MerkleLib.leafHash(abi.encode(keccak256("b"), keccak256("1"), keccak256("hb"))));
        leaves.push(MerkleLib.leafHash(abi.encode(nameH, verH, good)));
        leaves.push(MerkleLib.leafHash(abi.encode(keccak256("d"), keccak256("1"), keccak256("hd"))));
        root = _pair(_pair(leaves[0], leaves[1]), _pair(leaves[2], leaves[3]));
    }

    function _pair(bytes32 a, bytes32 b) internal pure returns (bytes32) {
        return
            a < b ? keccak256(bytes.concat(bytes1(0x01), a, b)) : keccak256(bytes.concat(bytes1(0x01), b, a));
    }

    function _proofForOurs() internal view returns (bytes32[] memory p) {
        p = new bytes32[](2);
        p[0] = leaves[3];
        p[1] = _pair(leaves[0], leaves[1]);
    }

    function _sign(uint256 k, bytes32 n, bytes32 v, bytes32 h) internal view returns (bytes memory) {
        (uint8 vv, bytes32 r, bytes32 s) = vm.sign(k, f.digestOf(n, v, h));
        return abi.encodePacked(r, s, vv);
    }

    function _proof(bytes32 signedHash, bytes memory sig, bytes32[] memory mp)
        internal
        view
        returns (bytes memory)
    {
        return abi.encode(nameH, verH, signedHash, good, sig, mp);
    }

    function _claim() internal view returns (bytes memory) {
        return abi.encode(key, root);
    }

    function test_backdooredSignedReleaseFalsifies() public view {
        bytes memory p = _proof(evil, _sign(pk, nameH, verH, evil), _proofForOurs());
        assertTrue(f.isFalsified(_claim(), p));
    }

    function test_matchingReleaseDoesNotFalsify() public view {
        bytes memory p = _proof(good, _sign(pk, nameH, verH, good), _proofForOurs());
        assertFalse(f.isFalsified(_claim(), p));
    }

    function test_wrongSignerDoesNotFalsify() public view {
        bytes memory p = _proof(evil, _sign(0xBAD, nameH, verH, evil), _proofForOurs());
        assertFalse(f.isFalsified(_claim(), p));
    }

    function test_signatureOverDifferentReleaseDoesNotFalsify() public view {
        bytes memory p = _proof(evil, _sign(pk, nameH, keccak256("9.9.9"), evil), _proofForOurs());
        assertFalse(f.isFalsified(_claim(), p));
    }

    function test_leafNotInManifestDoesNotFalsify() public view {
        // claims an "expected" hash that is not what the manifest holds
        bytes memory p = abi.encode(
            nameH, verH, evil, keccak256("fake-expected"), _sign(pk, nameH, verH, evil), _proofForOurs()
        );
        assertFalse(f.isFalsified(_claim(), p));
    }

    function test_innerNodeCannotBePassedAsLeaf() public view {
        // Domain separation: present an inner node as if it were a leaf with an empty proof against that node's parent.
        bytes32 inner = _pair(leaves[0], leaves[1]);
        bytes32[] memory proof = new bytes32[](1);
        proof[0] = _pair(leaves[2], leaves[3]);
        // A forged "leaf" would need keccak256(0x00 ++ abi.encode(3 words)) == inner: impossible; verify directly:
        assertFalse(MerkleLib.verify(proof, root, MerkleLib.leafHash(abi.encode(inner))));
    }

    function test_trailingBytesRejected() public {
        bytes memory p = bytes.concat(_proof(evil, _sign(pk, nameH, verH, evil), _proofForOurs()), hex"00");
        vm.expectRevert(SignedReleaseFalsifier.BadProof.selector);
        f.isFalsified(_claim(), p);
    }

    function test_deepProofRejected() public {
        bytes32[] memory deep = new bytes32[](33);
        bytes memory p = _proof(evil, _sign(pk, nameH, verH, evil), deep);
        vm.expectRevert(SignedReleaseFalsifier.BadProof.selector);
        f.isFalsified(_claim(), p);
    }

    function test_proofAtMaxDepthIsEvaluated() public view {
        bytes32[] memory deep = new bytes32[](32);
        bytes memory p = _proof(evil, _sign(pk, nameH, verH, evil), deep);
        assertFalse(f.isFalsified(_claim(), p)); // well-formed but not in manifest
    }

    function test_shortOrGarbageProofReverts() public {
        vm.expectRevert();
        f.isFalsified(_claim(), "");
        vm.expectRevert();
        f.isFalsified(_claim(), hex"deadbeef");
    }

    function test_zeroKeyOrRootReverts() public {
        vm.expectRevert(SignedReleaseFalsifier.BadClaimParams.selector);
        f.isFalsified(abi.encode(address(0), root), "");
        vm.expectRevert(SignedReleaseFalsifier.BadClaimParams.selector);
        f.isFalsified(abi.encode(key, bytes32(0)), "");
        vm.expectRevert(SignedReleaseFalsifier.BadClaimParams.selector);
        f.isFalsified(hex"00", "");
    }

    function test_highSSignatureRejected() public view {
        bytes memory sig = _sign(pk, nameH, verH, evil);
        bytes32 r;
        bytes32 s;
        uint8 v;
        assembly {
            r := mload(add(sig, 0x20))
            s := mload(add(sig, 0x40))
            v := byte(0, mload(add(sig, 0x60)))
        }
        uint256 n = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141;
        bytes memory twin = abi.encodePacked(r, bytes32(n - uint256(s)), uint8(v == 27 ? 28 : 27));
        assertFalse(f.isFalsified(_claim(), _proof(evil, twin, _proofForOurs())));
    }

    function test_singleLeafManifest() public view {
        bytes32 leaf = MerkleLib.leafHash(abi.encode(nameH, verH, good));
        bytes memory p = _proof(evil, _sign(pk, nameH, verH, evil), new bytes32[](0));
        assertTrue(f.isFalsified(abi.encode(key, leaf), p));
    }

    function test_validateClaim() public view {
        assertTrue(f.validateClaim(_claim()));
        assertFalse(f.validateClaim(abi.encode(address(0), root)));
        assertFalse(f.validateClaim(abi.encode(key, bytes32(0))));
        assertFalse(f.validateClaim(hex"00"));
    }
}

/// @dev Target whose value we can set / break; plus misbehaving variants.
contract Gauge {
    uint256 public value;

    function set(uint256 v) external {
        value = v;
    }

    function reading() external view returns (uint256) {
        return value;
    }
}

contract RevertingGauge {
    function reading() external pure returns (uint256) {
        revert("boom");
    }
}

contract LongReturnGauge {
    function reading() external pure returns (uint256, uint256) {
        return (1, 2);
    }
}

contract BombGauge {
    fallback() external {
        assembly {
            return(0, 0x100000)
        }
    }
}

contract BurnGauge {
    function reading() external view returns (uint256) {
        while (gasleft() > 0) {}
        return 0;
    }
}

contract OnChainInvariantTest is Test {
    OnChainInvariantFalsifier internal f = new OnChainInvariantFalsifier();
    Gauge internal g = new Gauge();

    function _claim(address t, bytes32 h, bytes memory cd, uint8 op, uint256 bound)
        internal
        pure
        returns (bytes memory)
    {
        return abi.encode(t, h, cd, op, bound);
    }

    function _gaugeClaim(uint8 op, uint256 bound) internal view returns (bytes memory) {
        return _claim(address(g), address(g).codehash, abi.encodeCall(Gauge.reading, ()), op, bound);
    }

    function test_allOperators() public {
        g.set(10);
        // invariant holds => not falsified; fails => falsified
        assertFalse(f.isFalsified(_gaugeClaim(0, 11), "")); // 10 < 11
        assertTrue(f.isFalsified(_gaugeClaim(0, 10), "")); //  10 < 10 false
        assertFalse(f.isFalsified(_gaugeClaim(1, 10), "")); // 10 <= 10
        assertTrue(f.isFalsified(_gaugeClaim(1, 9), ""));
        assertFalse(f.isFalsified(_gaugeClaim(2, 9), "")); //  10 > 9
        assertTrue(f.isFalsified(_gaugeClaim(2, 10), ""));
        assertFalse(f.isFalsified(_gaugeClaim(3, 10), "")); // 10 >= 10
        assertTrue(f.isFalsified(_gaugeClaim(3, 11), ""));
        assertFalse(f.isFalsified(_gaugeClaim(4, 10), "")); // == 10
        assertTrue(f.isFalsified(_gaugeClaim(4, 11), ""));
        assertFalse(f.isFalsified(_gaugeClaim(5, 11), "")); // != 11
        assertTrue(f.isFalsified(_gaugeClaim(5, 10), ""));
    }

    function test_invariantFlipsWithState() public {
        g.set(100);
        bytes memory c = _gaugeClaim(3, 50); // reading >= 50
        assertFalse(f.isFalsified(c, ""));
        g.set(49);
        assertTrue(f.isFalsified(c, ""));
    }

    function test_proofIsIgnored() public {
        g.set(1);
        assertFalse(f.isFalsified(_gaugeClaim(3, 1), hex"deadbeef"));
        assertFalse(f.isFalsified(_gaugeClaim(3, 1), ""));
    }

    function test_revertingTargetIsNotFalsified() public {
        RevertingGauge r = new RevertingGauge();
        assertFalse(
            f.isFalsified(
                _claim(address(r), address(r).codehash, abi.encodeCall(RevertingGauge.reading, ()), 0, 0), ""
            )
        );
    }

    function test_nonWordReturnIsNotFalsified() public {
        LongReturnGauge l = new LongReturnGauge();
        assertFalse(
            f.isFalsified(
                _claim(address(l), address(l).codehash, abi.encodeCall(LongReturnGauge.reading, ()), 0, 0), ""
            )
        );
    }

    function test_returndataBombIsNotFalsified() public {
        BombGauge b = new BombGauge();
        assertFalse(f.isFalsified(_claim(address(b), address(b).codehash, hex"deadbeef", 0, 0), ""));
    }

    function test_gasBurningTargetIsNotFalsifiedAndBounded() public {
        BurnGauge b = new BurnGauge();
        bytes memory c = _claim(address(b), address(b).codehash, abi.encodeCall(BurnGauge.reading, ()), 0, 0);
        uint256 before_ = gasleft();
        assertFalse(f.isFalsified{gas: 300_000}(c, ""));
        assertLt(before_ - gasleft(), 320_000);
    }

    function test_codehashMismatchIsNotFalsified() public {
        g.set(0);
        bytes memory c = _claim(address(g), keccak256("other code"), abi.encodeCall(Gauge.reading, ()), 3, 1);
        assertFalse(f.isFalsified(c, "")); // would be falsified (0 >= 1 false) if the pin were ignored
    }

    function test_targetWithoutCodeIsNotFalsified() public view {
        address eoa = address(0xE0A);
        bytes32 emptyHash = bytes32(0); // codehash of a non-existent account is 0 -> rejected as BadClaimParams below
        emptyHash;
        bytes memory c = _claim(eoa, keccak256(""), abi.encodeCall(Gauge.reading, ()), 3, 1);
        assertFalse(f.isFalsified(c, "")); // codehash(eoa) == 0 != keccak256("")
    }

    function test_nonCanonicalOrBadParamsRevert() public {
        bytes memory good = _gaugeClaim(0, 1);
        vm.expectRevert(OnChainInvariantFalsifier.BadClaimParams.selector);
        f.isFalsified(bytes.concat(good, hex"00"), ""); // trailing byte
        vm.expectRevert(OnChainInvariantFalsifier.BadClaimParams.selector);
        f.isFalsified(_gaugeClaim(6, 1), ""); // op out of range
        vm.expectRevert(OnChainInvariantFalsifier.BadClaimParams.selector);
        f.isFalsified(_claim(address(0), address(g).codehash, hex"deadbeef", 0, 0), "");
        vm.expectRevert(OnChainInvariantFalsifier.BadClaimParams.selector);
        f.isFalsified(_claim(address(g), bytes32(0), hex"deadbeef", 0, 0), "");
        vm.expectRevert(OnChainInvariantFalsifier.BadClaimParams.selector);
        f.isFalsified(_claim(address(g), address(g).codehash, hex"aabb", 0, 0), ""); // selector too short
        vm.expectRevert(OnChainInvariantFalsifier.BadClaimParams.selector);
        f.isFalsified(_claim(address(g), address(g).codehash, new bytes(513), 0, 0), "");
        vm.expectRevert(OnChainInvariantFalsifier.BadClaimParams.selector);
        f.isFalsified(hex"00", "");
    }

    function test_validateClaim() public view {
        assertTrue(f.validateClaim(_gaugeClaim(0, 1)));
        assertFalse(f.validateClaim(_gaugeClaim(6, 1)));
        assertFalse(f.validateClaim(hex"00"));
    }
}

contract LibraryTest is Test {
    Probe internal p = new Probe();

    function test_strictSigRejectsBadLengths() public view {
        assertEq(p.recover(bytes32(uint256(1)), new bytes(64)), address(0));
        assertEq(p.recover(bytes32(uint256(1)), new bytes(66)), address(0));
        assertEq(p.recover(bytes32(uint256(1)), ""), address(0));
    }

    function test_merkleEmptyProofIsRootEqualsLeaf() public view {
        bytes32[] memory e = new bytes32[](0);
        assertTrue(p.verify(e, bytes32(uint256(5)), bytes32(uint256(5))));
        assertFalse(p.verify(e, bytes32(uint256(5)), bytes32(uint256(6))));
    }

    function test_merkleTooDeepRejected() public view {
        assertFalse(p.verify(new bytes32[](33), bytes32(uint256(1)), bytes32(uint256(1))));
    }
}
