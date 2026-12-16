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

    /// @dev Lint rejects the hash of the empty preimage: no admissible proof (1..1024 bytes) can ever match it, and the
    ///      only way to "match" is the empty proof, which `isFalsified` rejects with BadProof.
    function test_validateClaim_rejectsEmptyPreimageHash() public {
        bytes32 emptyHash = keccak256("");
        assertEq(emptyHash, 0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470);
        assertFalse(f.validateClaim(abi.encode(emptyHash)));
        vm.expectRevert(CanaryPreimageFalsifier.BadProof.selector);
        f.isFalsified(abi.encode(emptyHash), "");
        assertFalse(f.isFalsified(abi.encode(emptyHash), hex"00")); // a non-empty proof never matches it
    }

    /// @dev Documented limitation (NatSpec): a pure lint cannot see how long the secret behind a hash is.
    function test_oversizedSecretLintsTrueButCanNeverBeFalsified() public {
        bytes memory pem = new bytes(1700);
        for (uint256 i; i < pem.length; ++i) {
            pem[i] = bytes1(uint8(i));
        }
        bytes memory claim = abi.encode(keccak256(pem));
        assertTrue(f.validateClaim(claim));
        vm.expectRevert(CanaryPreimageFalsifier.BadProof.selector);
        f.isFalsified(claim, pem);
        // the workaround the NatSpec gives: bond the digest of the big secret instead
        bytes memory digest = abi.encodePacked(keccak256(pem));
        assertTrue(f.isFalsified(abi.encode(keccak256(digest)), digest));
    }

    /// @dev Lint and verifier read the claim with the same length rule, whatever the bytes.
    function testFuzz_validateClaimMatchesIsFalsifiedClaimGate(bytes calldata claim) public view {
        bool lint = f.validateClaim(claim);
        bool accepted = claim.length == 32;
        try f.isFalsified(claim, hex"00") returns (bool) {
            assertTrue(accepted, "isFalsified accepted a non-32-byte claim");
        } catch {
            assertFalse(accepted, "isFalsified rejected a 32-byte claim");
        }
        // lint is the verifier's claim gate minus the two hashes no admissible proof can match
        assertEq(lint, accepted && bytes32(claim) != bytes32(0) && bytes32(claim) != keccak256(""));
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

    /// @dev Lint and verifier read the claim with the same rule (length 64, clean non-zero address word, any tag):
    ///      `validateClaim` is true iff `isFalsified` does not reject the claim, for any bytes.
    function testFuzz_validateClaimMatchesIsFalsifiedClaimGate(uint256 w0, bytes32 t, uint8 shape)
        public
        view
    {
        if (shape % 4 == 0) w0 &= type(uint160).max; // clean address word
        bytes memory claim = abi.encodePacked(w0, t);
        if (shape % 4 == 2) claim = bytes.concat(claim, hex"00"); // 65 bytes
        if (shape % 4 == 3) claim = abi.encodePacked(w0); // 32 bytes
        bool rejected;
        try f.isFalsified(claim, new bytes(65)) returns (bool) {}
        catch {
            rejected = true;
        }
        assertEq(f.validateClaim(claim), !rejected);
    }

    /// @dev Documented limitation (NatSpec): a pure lint cannot know that anyone holds `key`. A precompile address
    ///      lints true and can never be falsified.
    function test_unsignableKeyLintsTrueButCanNeverBeFalsified() public view {
        bytes memory claim = abi.encode(address(1), tag);
        assertTrue(f.validateClaim(claim));
        assertFalse(f.isFalsified(claim, _sig(pk, f.digestOf(address(1), tag))));
        assertFalse(f.isFalsified(claim, new bytes(65)));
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
        // 4-leaf manifest; ours is index 2. Leaves and nodes are built HERE with the documented formulas
        // (`keccak256(0x00 ++ data)`, `keccak256(0x01 ++ min ++ max)`), not with MerkleLib, so a change to the library's
        // domain prefixes makes the verifier disagree with this manifest and the tests below fail.
        leaves.push(_leaf(abi.encode(keccak256("a"), keccak256("1"), keccak256("ha"))));
        leaves.push(_leaf(abi.encode(keccak256("b"), keccak256("1"), keccak256("hb"))));
        leaves.push(_leaf(abi.encode(nameH, verH, good)));
        leaves.push(_leaf(abi.encode(keccak256("d"), keccak256("1"), keccak256("hd"))));
        root = _pair(_pair(leaves[0], leaves[1]), _pair(leaves[2], leaves[3]));
    }

    function _leaf(bytes memory data) internal pure returns (bytes32) {
        return keccak256(bytes.concat(bytes1(0x00), data));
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

    /// @dev Leaf/node domain separation (second-preimage attack). The attacker presents the inner node over leaves 0 and 1
    ///      as if it were a leaf: the "leaf data" is the node's own preimage body `min ++ max`, and the one-element proof
    ///      `[node(2,3)]` climbs to the real root. Without the 0x00/0x01 split, `leafHash(body) == node` and this
    ///      verifies; with it, it must not. The control proves the proof path itself is right.
    function test_innerNodeCannotBePassedAsLeaf() public view {
        bytes32 inner = _pair(leaves[0], leaves[1]);
        (bytes32 lo, bytes32 hi) = leaves[0] < leaves[1] ? (leaves[0], leaves[1]) : (leaves[1], leaves[0]);
        bytes memory body = abi.encodePacked(lo, hi);
        bytes32[] memory proof = new bytes32[](1);
        proof[0] = _pair(leaves[2], leaves[3]);

        assertTrue(MerkleLib.verify(proof, root, inner), "control: the genuine inner node climbs to the root");
        assertTrue(MerkleLib.leafHash(body) != inner, "leaf-hashing a node body must not reproduce the node");
        assertFalse(MerkleLib.verify(proof, root, MerkleLib.leafHash(body)), "inner node accepted as a leaf");
        // the reverse confusion: data that LOOKS like a node preimage (0x01 ++ min ++ max) must not leaf-hash to it
        assertTrue(
            MerkleLib.leafHash(abi.encodePacked(bytes1(0x01), lo, hi)) != inner,
            "leaf prefix equals node prefix"
        );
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
        bytes32 leaf = _leaf(abi.encode(nameH, verH, good));
        bytes memory p = _proof(evil, _sign(pk, nameH, verH, evil), new bytes32[](0));
        assertTrue(f.isFalsified(abi.encode(key, leaf), p));
    }

    function test_validateClaim() public view {
        assertTrue(f.validateClaim(_claim()));
        assertFalse(f.validateClaim(abi.encode(address(0), root)));
        assertFalse(f.validateClaim(abi.encode(key, bytes32(0))));
        assertFalse(f.validateClaim(hex"00"));
    }

    /// @dev Lint and verifier read the claim with the same rule (length 64, clean non-zero key word, non-zero root):
    ///      `validateClaim` is true iff `isFalsified` does not reject the claim, for any bytes.
    function testFuzz_validateClaimMatchesIsFalsifiedClaimGate(uint256 w0, bytes32 r, uint8 shape)
        public
        view
    {
        if (shape % 4 == 0) w0 &= type(uint160).max; // clean address word
        if (shape % 8 >= 4) r = bytes32(0);
        bytes memory claim = abi.encodePacked(w0, r);
        if (shape % 4 == 2) claim = bytes.concat(claim, hex"00"); // 65 bytes
        if (shape % 4 == 3) claim = abi.encodePacked(w0); // 32 bytes
        // a canonical, well-formed proof for a release that matches the manifest: never reverts when the claim is fine
        bytes memory proof =
            abi.encode(bytes32(0), bytes32(0), bytes32(0), bytes32(0), new bytes(65), new bytes32[](0));
        bool rejected;
        try f.isFalsified(claim, proof) returns (bool) {}
        catch {
            rejected = true;
        }
        assertEq(f.validateClaim(claim), !rejected);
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

/// @dev Returns 100,000 bytes of zeros: about 28k gas of memory expansion, so it finishes INSIDE the verifier's
///      TARGET_GAS cap and the verifier really sees `returndatasize() != 32` (a 1 MiB bomb would just run out of gas).
contract BombGauge {
    uint256 internal constant BOMB_SIZE = 100_000;

    fallback() external {
        uint256 n = BOMB_SIZE;
        assembly {
            return(0, n)
        }
    }
}

/// @dev Returns `size` bytes of zeros for any call: a gauge whose word is 0 whenever `size == 32`.
contract SizedReturnGauge {
    uint256 internal immutable SIZE;

    constructor(uint256 size) {
        SIZE = size;
    }

    fallback() external {
        uint256 n = SIZE;
        assembly {
            return(0, n)
        }
    }
}

/// @dev TEST ONLY. The acceptance rule `OnChainInvariantFalsifier` used before V4 (abi.decode + field checks + re-encode
///      comparison), kept as an oracle: the shared hand-parsed gate must accept exactly this set. Reverts on malformed ABI.
contract LegacyInvariantGate {
    function accepts(bytes calldata claimParams) external pure returns (bool) {
        if (claimParams.length < 160) return false;
        (address target, bytes32 codehash, bytes memory callData, uint8 op, uint256 bound) =
            abi.decode(claimParams, (address, bytes32, bytes, uint8, uint256));
        if (target == address(0) || codehash == bytes32(0)) return false;
        if (callData.length < 4 || callData.length > 512 || op > 5) return false;
        return keccak256(abi.encode(target, codehash, callData, op, bound)) == keccak256(claimParams);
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
        address t = address(b);
        uint256 cap = f.TARGET_GAS();
        bytes memory cd = hex"deadbeef";

        // (1) The target must COMPLETE inside the verifier's cap and return far more than one word. If it merely ran out
        //     of gas the verifier would never reach the `returndatasize() != 32` check and this test would be hollow.
        //     Raw assembly call with no output buffer: this measures the target's own cost without copying its return.
        bool ok;
        uint256 rds;
        uint256 targetGas;
        assembly {
            pop(staticcall(cap, t, add(cd, 0x20), 4, 0, 0)) // warm the account (EIP-2929) so both measurements match
            let g0 := gas()
            ok := staticcall(cap, t, add(cd, 0x20), 4, 0, 0)
            targetGas := sub(g0, gas())
            rds := returndatasize()
        }
        assertTrue(ok, "bomb must finish within TARGET_GAS");
        assertEq(rds, 100_000, "bomb must return 100,000 bytes");
        assertLt(targetGas, cap);

        // (2) `v >= 1` over the bomb's first word (0) would be FALSIFIED if the verifier took a word out of an oversized
        //     return, so `false` here proves the strict length check ran.
        bytes memory c = _claim(t, t.codehash, cd, f.OP_GTE(), 1);
        uint256 g0 = gasleft();
        bool falsified = f.isFalsified(c, "");
        uint256 used = g0 - gasleft();
        assertFalse(falsified, "oversized return must not be read as a word");

        // (3) No returndata copy: the verifier's own work on top of the target's is a few thousand gas and independent
        //     of the return size (measured ~5k). Copying 100,000 bytes would add >= 37k (3 gas per word + memory).
        assertLt(
            used, targetGas + 15_000, "verifier overhead over the target's own gas: returndata was copied"
        );
    }

    /// @dev Only an EXACT 32-byte return is a word. Every other size, with a word of 0 that would falsify `v >= 1`,
    ///      is "not falsified"; the 32-byte control proves the same claim IS falsified when the length is right.
    function test_onlyExactlyOneWordReturnIsRead() public {
        uint256[7] memory sizes = [uint256(0), 1, 31, 33, 64, 4096, 100_000];
        for (uint256 i; i < sizes.length; ++i) {
            SizedReturnGauge s = new SizedReturnGauge(sizes[i]);
            assertFalse(
                f.isFalsified(_claim(address(s), address(s).codehash, hex"deadbeef", f.OP_GTE(), 1), ""),
                "non-word return was read"
            );
        }
        SizedReturnGauge one = new SizedReturnGauge(32);
        assertTrue(
            f.isFalsified(_claim(address(one), address(one).codehash, hex"deadbeef", f.OP_GTE(), 1), "")
        );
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

    // ---------------------------------------------------------------------------------------------------------------
    // V4: `validateClaim` and `isFalsified` share ONE acceptance rule. Lint true <=> isFalsified does not reject the
    // claim; lint false <=> isFalsified reverts BadClaimParams. Lint never reverts, malformed ABI included.
    // ---------------------------------------------------------------------------------------------------------------

    /// @dev Hand-built canonical encoding (independent of `abi.encode`): the layout the NatSpec documents.
    function _raw(
        uint256 target,
        bytes32 codehash,
        uint256 offset,
        uint256 op,
        uint256 bound,
        bytes memory tail
    ) internal pure returns (bytes memory) {
        return bytes.concat(bytes32(target), codehash, bytes32(offset), bytes32(op), bytes32(bound), tail);
    }

    function _tail(bytes memory cd) internal pure returns (bytes memory) {
        return bytes.concat(bytes32(cd.length), cd, new bytes((32 - (cd.length % 32)) % 32));
    }

    function _assertRejectedEverywhere(bytes memory c) internal {
        assertFalse(f.validateClaim(c), "lint accepted a claim isFalsified rejects");
        vm.expectRevert(OnChainInvariantFalsifier.BadClaimParams.selector);
        f.isFalsified(c, "");
    }

    function _assertAcceptedEverywhere(bytes memory c) internal view {
        assertTrue(f.validateClaim(c), "lint rejected a claim isFalsified accepts");
        f.isFalsified(c, ""); // does not revert (verdict is irrelevant here)
    }

    function test_handBuiltLayoutIsTheCanonicalEncoding() public view {
        bytes memory cd = abi.encodeCall(Gauge.reading, ());
        assertEq(
            _raw(uint160(address(g)), address(g).codehash, 160, 3, 77, _tail(cd)),
            _claim(address(g), address(g).codehash, cd, 3, 77)
        );
    }

    function test_validateClaim_acceptsCanonicalClaims() public view {
        for (uint8 op; op <= 5; ++op) {
            _assertAcceptedEverywhere(_gaugeClaim(op, 0));
            _assertAcceptedEverywhere(_gaugeClaim(op, type(uint256).max));
        }
        uint256[8] memory lens = [uint256(4), 5, 31, 32, 33, 36, 64, 512];
        for (uint256 i; i < lens.length; ++i) {
            _assertAcceptedEverywhere(_claim(address(g), address(g).codehash, new bytes(lens[i]), 1, 9));
        }
    }

    function test_validateClaim_rejectsTrailingBytes() public {
        bytes memory good = _gaugeClaim(0, 1);
        _assertRejectedEverywhere(bytes.concat(good, hex"00"));
        _assertRejectedEverywhere(bytes.concat(good, hex"01"));
        _assertRejectedEverywhere(bytes.concat(good, new bytes(31)));
        _assertRejectedEverywhere(bytes.concat(good, new bytes(32)));
        _assertRejectedEverywhere(bytes.concat(good, good));
        // truncated by one byte: the last padding byte is missing
        bytes memory cut = new bytes(good.length - 1);
        for (uint256 i; i < cut.length; ++i) {
            cut[i] = good[i];
        }
        _assertRejectedEverywhere(cut);
    }

    function test_validateClaim_rejectsNonMinimalOffsets() public {
        bytes memory cd = abi.encodeCall(Gauge.reading, ());
        bytes32 ch = address(g).codehash;
        // the exact canonical claim, to show the helper is sound
        _assertAcceptedEverywhere(_raw(uint160(address(g)), ch, 160, 0, 1, _tail(cd)));
        // abi.decode tolerates a gap between head and tail (offset 0xc0 + one filler word); the canonical form does not
        _assertRejectedEverywhere(
            _raw(uint160(address(g)), ch, 192, 0, 1, bytes.concat(bytes32(0), _tail(cd)))
        );
        _assertRejectedEverywhere(
            _raw(uint160(address(g)), ch, 192, 0, 1, bytes.concat(bytes32(type(uint256).max), _tail(cd)))
        );
        // offset pointing before / past / into nonsense
        _assertRejectedEverywhere(_raw(uint160(address(g)), ch, 128, 0, 1, _tail(cd)));
        _assertRejectedEverywhere(_raw(uint160(address(g)), ch, 161, 0, 1, _tail(cd)));
        _assertRejectedEverywhere(_raw(uint160(address(g)), ch, 0, 0, 1, _tail(cd)));
        _assertRejectedEverywhere(_raw(uint160(address(g)), ch, type(uint256).max, 0, 1, _tail(cd)));
        _assertRejectedEverywhere(_raw(uint160(address(g)), ch, 1 << 255, 0, 1, _tail(cd)));
    }

    function test_validateClaim_rejectsDirtyWordsWithoutReverting() public {
        bytes memory cd = abi.encodeCall(Gauge.reading, ());
        bytes32 ch = address(g).codehash;
        uint256 t = uint160(address(g));
        // dirty op word: high bits set (abi.decode panics on these; lint must say false, not revert)
        _assertRejectedEverywhere(_raw(t, ch, 160, 1 << 100, 1, _tail(cd)));
        _assertRejectedEverywhere(_raw(t, ch, 160, 256, 1, _tail(cd))); // 0x100: bit above uint8
        _assertRejectedEverywhere(_raw(t, ch, 160, 6, 1, _tail(cd))); // clean but out of range
        _assertRejectedEverywhere(_raw(t, ch, 160, type(uint256).max, 1, _tail(cd)));
        // dirty address word
        _assertRejectedEverywhere(_raw(t | (1 << 160), ch, 160, 0, 1, _tail(cd)));
        _assertRejectedEverywhere(_raw(t | (1 << 255), ch, 160, 0, 1, _tail(cd)));
        // zero address / zero codehash
        _assertRejectedEverywhere(_raw(0, ch, 160, 0, 1, _tail(cd)));
        _assertRejectedEverywhere(_raw(t, bytes32(0), 160, 0, 1, _tail(cd)));
    }

    function test_validateClaim_rejectsShortAndMalformedLengths() public {
        // fewer bytes than the five head words + the length word
        uint256[10] memory shorts = [uint256(0), 1, 31, 32, 64, 128, 159, 160, 191, 192];
        for (uint256 i; i < shorts.length; ++i) {
            _assertRejectedEverywhere(new bytes(shorts[i]));
        }
        bytes memory cd = abi.encodeCall(Gauge.reading, ());
        bytes32 ch = address(g).codehash;
        uint256 t = uint160(address(g));
        // head only (160 bytes), head + length word only
        _assertRejectedEverywhere(_raw(t, ch, 160, 0, 1, ""));
        _assertRejectedEverywhere(_raw(t, ch, 160, 0, 1, bytes.concat(bytes32(uint256(4)))));
        // length word that lies: huge, just past the cap, claims more data than present, claims less
        _assertRejectedEverywhere(_raw(t, ch, 160, 0, 1, bytes.concat(bytes32(type(uint256).max), cd)));
        _assertRejectedEverywhere(_raw(t, ch, 160, 0, 1, bytes.concat(bytes32(uint256(1 << 255)), cd)));
        _assertRejectedEverywhere(_raw(t, ch, 160, 0, 1, bytes.concat(bytes32(uint256(40)), cd)));
        _assertRejectedEverywhere(_raw(t, ch, 160, 0, 1, bytes.concat(bytes32(uint256(2)), cd)));
        // call data size bounds: 3 and 513 are out, 4 and 512 are in
        _assertRejectedEverywhere(_claim(address(g), ch, new bytes(3), 0, 1));
        _assertRejectedEverywhere(_claim(address(g), ch, new bytes(513), 0, 1));
        _assertRejectedEverywhere(_claim(address(g), ch, new bytes(0), 0, 1));
        _assertAcceptedEverywhere(_claim(address(g), ch, new bytes(4), 0, 1));
        _assertAcceptedEverywhere(_claim(address(g), ch, new bytes(512), 0, 1));
    }

    function test_validateClaim_rejectsDirtyCallDataPadding() public {
        bytes memory good = _gaugeClaim(0, 1); // call data is 4 bytes, so 28 padding bytes follow it
        assertEq(good.length, 192 + 32);
        _assertAcceptedEverywhere(good);
        for (uint256 i = good.length - 28; i < good.length; i += 9) {
            bytes memory dirty = bytes.concat(good);
            dirty[i] = 0x01;
            _assertRejectedEverywhere(dirty);
        }
        bytes memory last = bytes.concat(good);
        last[last.length - 1] = 0xff;
        _assertRejectedEverywhere(last);
        // a call data that is already a whole number of words has no padding to be dirty
        _assertAcceptedEverywhere(_claim(address(g), address(g).codehash, new bytes(32), 0, 1));
    }

    /// @dev The shared gate accepts EXACTLY what the pre-V4 verifier accepted (abi.decode + re-encode comparison), over
    ///      claims derived from a valid encoding by one structural mutation. The oracle's malformed-ABI reverts count
    ///      as rejection.
    function testFuzz_validateClaimMatchesLegacyGateAndIsFalsified(
        uint8 cdLen,
        uint8 op,
        uint256 bound,
        uint8 mutKind,
        uint16 mutPos,
        uint8 mutVal
    ) public {
        bytes memory cd = new bytes(uint256(cdLen) * 3 % 600); // 0..597: both sides of the 4 and 512 bounds
        for (uint256 i; i < cd.length; ++i) {
            cd[i] = bytes1(uint8(i + 1));
        }
        bytes memory c = _claim(address(g), address(g).codehash, cd, op % 9, bound); // op 6..8 are out of range
        mutKind %= 6;
        if (mutKind == 1) {
            c[mutPos % c.length] = bytes1(uint8(c[mutPos % c.length]) ^ (mutVal | 1)); // flip some bits of one byte
        } else if (mutKind == 2) {
            c = bytes.concat(c, new bytes(1 + (mutVal % 40))); // zero tail
        } else if (mutKind == 3) {
            c = bytes.concat(c, bytes1(mutVal | 1)); // non-zero tail byte
        } else if (mutKind == 4) {
            uint256 cut = 1 + (mutPos % c.length);
            bytes memory shorter = new bytes(c.length - cut);
            for (uint256 i; i < shorter.length; ++i) {
                shorter[i] = c[i];
            }
            c = shorter;
        } else if (mutKind == 5) {
            c[mutPos % c.length] = bytes1(mutVal); // overwrite one byte
        }

        bool lint = f.validateClaim(c); // must not revert, whatever c is

        bool legacy;
        try new LegacyInvariantGate().accepts(c) returns (bool a) {
            legacy = a;
        } catch {}
        assertEq(lint, legacy, "lint differs from the pre-V4 acceptance rule");

        bool verifierRejects;
        try f.isFalsified(c, "") returns (bool) {}
        catch (bytes memory err) {
            assertEq(
                bytes4(err),
                OnChainInvariantFalsifier.BadClaimParams.selector,
                "rejection is always BadClaimParams"
            );
            verifierRejects = true;
        }
        assertEq(lint, !verifierRejects, "lint differs from isFalsified");
    }

    /// @dev Arbitrary bytes: the lint never reverts and always agrees with isFalsified.
    function testFuzz_validateClaimNeverRevertsAndMatchesIsFalsified(bytes calldata raw) public view {
        bool lint = f.validateClaim(raw);
        bool verifierRejects;
        try f.isFalsified(raw, "") returns (bool) {}
        catch (bytes memory err) {
            assertEq(bytes4(err), OnChainInvariantFalsifier.BadClaimParams.selector);
            verifierRejects = true;
        }
        assertEq(lint, !verifierRejects);
    }

    /// @dev Documented limitation (NatSpec): the lint is stateless. A claim on a target that has no code, or whose
    ///      codehash differs, lints true and is never falsified.
    function test_statelessLintCannotSeeTargetState() public view {
        address eoa = address(0xE0A);
        bytes memory noCode = _claim(eoa, address(g).codehash, abi.encodeCall(Gauge.reading, ()), 3, 1);
        assertTrue(f.validateClaim(noCode));
        assertFalse(f.isFalsified(noCode, ""));
        bytes memory wrongHash =
            _claim(address(g), keccak256("other code"), abi.encodeCall(Gauge.reading, ()), 3, 1);
        assertTrue(f.validateClaim(wrongHash));
        assertFalse(f.isFalsified(wrongHash, ""));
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

    // ---------------------------------------------------------------------------------------------------------------
    // Known-answer vectors (V7). Every constant below was computed OUTSIDE this repository's Solidity, as
    // `cast keccak 0x00<data>` (leaf) and `cast keccak 0x01<min><max>` (node), so a library that drops, swaps or changes
    // a domain prefix, or stops sorting the pair, can no longer agree with itself and pass.
    // ---------------------------------------------------------------------------------------------------------------

    function test_leafHashKnownAnswers() public pure {
        // keccak256(0x00)
        assertEq(MerkleLib.leafHash(""), 0xbc36789e7a1e281436464229828f817d6612f7b477d66591ff96a9e064bcc98a);
        // keccak256(0x00deadbeef)
        assertEq(
            MerkleLib.leafHash(hex"deadbeef"),
            0x8d2c20bfcacfd5888add4fbc32208f8ba93ccc7b5670d8c5845735117907f499
        );
        // keccak256(0x00 ++ abi.encode(keccak256("popper-cli"), keccak256("1.2.3"), keccak256("good-build")))
        assertEq(
            MerkleLib.leafHash(
                abi.encode(keccak256("popper-cli"), keccak256("1.2.3"), keccak256("good-build"))
            ),
            0x8b8042c8bca9585ebb55a7264d691cefd7fae26feee1534a280da277a594770a
        );
        // keccak256(0x00 ++ uint256(1..4))
        assertEq(
            MerkleLib.leafHash(abi.encode(uint256(1))),
            0xc13ad76448cbefd1ee83b801bcd8f33061f2577d6118395e7b44ea21c7ef62e0
        );
        assertEq(
            MerkleLib.leafHash(abi.encode(uint256(2))),
            0x102d32bbf268e4831bedd5f118879bf290b1ba928e19a31048bd8e73f23a57b2
        );
        assertEq(
            MerkleLib.leafHash(abi.encode(uint256(3))),
            0x87cff47ed2fafca9ccdeaf030b6fc5afe3b8d543afe90baea9fddc853d7bef67
        );
        assertEq(
            MerkleLib.leafHash(abi.encode(uint256(4))),
            0x97cd000267b15a3feb9b0786a59bd67dad2095427750ffd7aa1aaa74da0733c1
        );
    }

    function test_nodeHashKnownAnswers() public pure {
        bytes32 one = bytes32(uint256(1));
        bytes32 two = bytes32(uint256(2));
        // keccak256(0x01 ++ uint256(1) ++ uint256(2)), in either argument order
        assertEq(
            MerkleLib.nodeHash(one, two), 0x24b0b80b6d5d449b8bb22be5c97de764f49121eacb0f202f5e8a6d54b706e674
        );
        assertEq(
            MerkleLib.nodeHash(two, one), 0x24b0b80b6d5d449b8bb22be5c97de764f49121eacb0f202f5e8a6d54b706e674
        );
        // keccak256(0x01 ++ keccak256("a") ++ keccak256("b")); keccak256("a") < keccak256("b")
        assertEq(
            MerkleLib.nodeHash(keccak256("b"), keccak256("a")),
            0x82bb4cfba0e54ea8cf3e7928b2afeb764e964163cff346fe612f9ba0b4154295
        );
        // equal children
        assertEq(MerkleLib.nodeHash(one, one), keccak256(abi.encodePacked(bytes1(0x01), one, one)));
    }

    /// @dev The four leaves above, their two inner nodes and the root, all as literal constants.
    function test_verifyKnownAnswerTree() public view {
        bytes32 l1 = 0xc13ad76448cbefd1ee83b801bcd8f33061f2577d6118395e7b44ea21c7ef62e0;
        bytes32 l2 = 0x102d32bbf268e4831bedd5f118879bf290b1ba928e19a31048bd8e73f23a57b2;
        bytes32 l3 = 0x87cff47ed2fafca9ccdeaf030b6fc5afe3b8d543afe90baea9fddc853d7bef67;
        bytes32 l4 = 0x97cd000267b15a3feb9b0786a59bd67dad2095427750ffd7aa1aaa74da0733c1;
        bytes32 n12 = 0x967383152a4eab906f36315c34891b5f40e82243092e4ef11d95a83f5da8e002;
        bytes32 n34 = 0xca5ef9b77c37eed3e99272d26512fc2a819b7aa8c21144116c22e710ddeb320e;
        bytes32 root = 0xd3c709ada3c8b6afb5f54609138a05459d8cd0b211b79e1e6b432431983a2218;

        assertEq(MerkleLib.nodeHash(l1, l2), n12);
        assertEq(MerkleLib.nodeHash(l3, l4), n34);
        assertEq(MerkleLib.nodeHash(n12, n34), root);

        bytes32[] memory pr = new bytes32[](2);
        (pr[0], pr[1]) = (l2, n34);
        assertTrue(p.verify(pr, root, MerkleLib.leafHash(abi.encode(uint256(1)))));
        (pr[0], pr[1]) = (l1, n34);
        assertTrue(p.verify(pr, root, MerkleLib.leafHash(abi.encode(uint256(2)))));
        (pr[0], pr[1]) = (l4, n12);
        assertTrue(p.verify(pr, root, MerkleLib.leafHash(abi.encode(uint256(3)))));
        (pr[0], pr[1]) = (l3, n12);
        assertTrue(p.verify(pr, root, MerkleLib.leafHash(abi.encode(uint256(4)))));
        // a leaf that is not in the tree, a leaf passed un-hashed, and an inner node passed as a leaf
        (pr[0], pr[1]) = (l2, n34);
        assertFalse(p.verify(pr, root, MerkleLib.leafHash(abi.encode(uint256(5)))));
        assertFalse(p.verify(pr, root, keccak256(abi.encode(uint256(1))))); // no 0x00 prefix
        bytes32[] memory one = new bytes32[](1);
        one[0] = n34;
        assertTrue(p.verify(one, root, n12)); // an inner node IS a valid node: it verifies as a node, never as leaf data
    }

    function testFuzz_leafHashIsZeroPrefixedKeccak(bytes memory data) public pure {
        assertEq(MerkleLib.leafHash(data), keccak256(abi.encodePacked(bytes1(0x00), data)));
    }

    function testFuzz_nodeHashIsSortedOnePrefixedKeccak(bytes32 a, bytes32 b) public pure {
        (bytes32 lo, bytes32 hi) = a < b ? (a, b) : (b, a);
        bytes32 expected = keccak256(abi.encodePacked(bytes1(0x01), lo, hi));
        assertEq(MerkleLib.nodeHash(a, b), expected);
        assertEq(MerkleLib.nodeHash(b, a), expected);
    }

    /// @dev Domain separation as a property: whatever the children, no leaf-hash of node-shaped data equals the node.
    function testFuzz_leafAndNodeDomainsNeverCollide(bytes32 a, bytes32 b) public pure {
        (bytes32 lo, bytes32 hi) = a < b ? (a, b) : (b, a);
        bytes32 node = MerkleLib.nodeHash(a, b);
        assertTrue(MerkleLib.leafHash(abi.encodePacked(lo, hi)) != node, "leaf(min++max) == node");
        assertTrue(
            MerkleLib.leafHash(abi.encodePacked(bytes1(0x01), lo, hi)) != node, "leaf(0x01++min++max) == node"
        );
    }
}
