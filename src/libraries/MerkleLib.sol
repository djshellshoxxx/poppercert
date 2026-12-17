// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @title MerkleLib
/// @notice Domain-separated, sorted-pair Merkle verification. Leaves are hashed with a `0x00` prefix and inner nodes
///         with `0x01`, so an inner node can never be passed off as a leaf (second-preimage attack). Pairs are sorted
///         so a proof needs no direction bits. A proof is at most `MAX_DEPTH` long (bounded gas).
/// @dev Author: Popper protocol contributors. Licence: MIT.
library MerkleLib {
    uint256 internal constant MAX_DEPTH = 32;

    /// @notice `keccak256(0x00 ++ data)`.
    function leafHash(bytes memory data) internal pure returns (bytes32) {
        return keccak256(bytes.concat(bytes1(0x00), data));
    }

    /// @notice `keccak256(0x01 ++ min(a, b) ++ max(a, b))`: the inner node over two children, order-independent.
    function nodeHash(bytes32 a, bytes32 b) internal pure returns (bytes32) {
        return
            a < b ? keccak256(bytes.concat(bytes1(0x01), a, b)) : keccak256(bytes.concat(bytes1(0x01), b, a));
    }

    /// @notice Verify `leaf` (already passed through {leafHash}) against `root`. An empty proof means `root == leaf`.
    function verify(bytes32[] memory proof, bytes32 root, bytes32 leaf) internal pure returns (bool) {
        if (proof.length > MAX_DEPTH) return false;
        bytes32 h = leaf;
        for (uint256 i; i < proof.length; ++i) {
            h = nodeHash(h, proof[i]);
        }
        return h == root;
    }
}
