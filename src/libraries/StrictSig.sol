// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @title StrictSig
/// @notice Canonical secp256k1 signature recovery: exactly 65 bytes `r || s || v`, `v` in {27, 28}, low-`s`,
///         non-zero signer. Anything else recovers to `address(0)`, so a caller that has already required a
///         non-zero expected signer can compare directly. Unique encodings: no malleable twin of a signature exists.
/// @dev Author: Popper protocol contributors. Licence: MIT.
library StrictSig {
    /// @dev secp256k1n / 2 (EIP-2 upper bound for `s`).
    uint256 internal constant HALF_N = 0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0;

    /// @return signer The recovered address, or `address(0)` if the signature is not canonical or invalid.
    function recover(bytes32 digest, bytes memory sig) internal pure returns (address signer) {
        if (sig.length != 65) return address(0);
        bytes32 r;
        bytes32 s;
        uint8 v;
        assembly ("memory-safe") {
            r := mload(add(sig, 0x20))
            s := mload(add(sig, 0x40))
            v := byte(0, mload(add(sig, 0x60)))
        }
        if (v != 27 && v != 28) return address(0);
        if (uint256(s) > HALF_N || uint256(s) == 0 || uint256(r) == 0) return address(0);
        signer = ecrecover(digest, v, r, s);
    }
}
