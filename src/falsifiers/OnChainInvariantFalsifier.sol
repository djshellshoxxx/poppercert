// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IFalsifier} from "../interfaces/IFalsifier.sol";
import {SafeCalls} from "../libraries/SafeCalls.sol";

/// @title OnChainInvariantFalsifier
/// @notice "`target.f(args) <op> bound` holds": falsified iff a gas-capped STATICCALL to a pinned-codehash target returns
///         a 32-byte word `v` for which `v <op> bound` is false.
/// @dev claimParams = canonical `abi.encode(address target, bytes32 targetCodehash, bytes callData, uint8 op, uint256
///      bound)` with `op` in 0..5 meaning `< <= > >= == !=`, `target != 0`, `targetCodehash != 0` and `callData` of
///      4..{MAX_CALLDATA} bytes. Canonical means byte-for-byte what `abi.encode` of that tuple produces: no trailing
///      bytes, no dirty (non-zero) padding or high bits, `callData` offset exactly 0xa0. Anything else, including
///      malformed ABI, is rejected the same way everywhere: `isFalsified` reverts {BadClaimParams} (the registry reads a
///      revert as "not falsified") and `validateClaim` returns false (it never reverts). Both go through ONE
///      non-reverting check, so the lint and the verifier cannot disagree on what is accepted. proof is ignored
///      (anything, including empty).
///      A reverting target, a non-32-byte return, a codehash mismatch or a call that runs out of its gas cap is "not
///      falsified" (never falsified by failure). The lint is stateless (`pure`): it cannot see chain state, so a claim
///      whose target has no code / a different codehash, or whose `callData` never returns exactly one word, lints true
///      yet can never be falsified; clients check those against the chain. CAVEATS (read before using): this is a *current-block spot predicate*.
///      It proves nothing about history, and it is flash-loan / donation / same-block manipulable unless the target's
///      value cannot be moved inside one transaction; the claim is therefore contestable by anyone who can move it for a
///      block. Clients flag it `flipContestable`. No state, no admin.
///      Author: Popper protocol contributors. Licence: MIT.
contract OnChainInvariantFalsifier is IFalsifier {
    uint8 public constant OP_LT = 0;
    uint8 public constant OP_LTE = 1;
    uint8 public constant OP_GT = 2;
    uint8 public constant OP_GTE = 3;
    uint8 public constant OP_EQ = 4;
    uint8 public constant OP_NEQ = 5;

    /// @dev Gas forwarded to the target. The registry grants the verifier 300k, leaving ample headroom.
    uint256 public constant TARGET_GAS = 150_000;
    uint256 public constant MAX_CALLDATA = 512;

    error BadClaimParams();

    /// @inheritdoc IFalsifier
    function isFalsified(bytes calldata claimParams, bytes calldata) external view returns (bool) {
        (address target, bytes32 codehash, bytes memory callData, uint8 op, uint256 bound) =
            _decode(claimParams);
        if (target.codehash != codehash) return false;

        (bool ok, uint256 v) = SafeCalls.staticWord(target, callData, TARGET_GAS);
        if (!ok) return false;
        return !_holds(v, op, bound);
    }

    /// @notice Client lint: true iff `claimParams` is exactly what `isFalsified` accepts, i.e. the canonical
    ///         `abi.encode(target, targetCodehash, callData, op, bound)` of a valid tuple (see the contract NatSpec).
    ///         Returns false (never reverts) for everything else, malformed ABI included. Stateless: does not check
    ///         that `target` has code, that its codehash matches, or that the call returns one word.
    function validateClaim(bytes calldata claimParams) external pure returns (bool) {
        return _isCanonical(claimParams);
    }

    /// @dev The single acceptance gate behind both {isFalsified} and {validateClaim}. Hand-parses the one byte string
    ///      `abi.encode(target, codehash, callData, op, bound)` can produce for an accepted tuple and never reverts:
    ///        [0x00) target (clean address, non-zero)   [0x20) codehash (non-zero)   [0x40) offset == 0xa0
    ///        [0x60) op (<= 5, so no dirty high bits)   [0x80) bound (any word)      [0xa0) len(callData) in 4..512
    ///        [0xc0) callData, zero-padded to a whole word, and then the end of the input.
    function _isCanonical(bytes calldata p) private pure returns (bool) {
        uint256 n = p.length;
        if (n < 192) return false; // five head words plus the length word of `callData`
        uint256 len = uint256(bytes32(p[160:192]));
        if (len < 4 || len > MAX_CALLDATA) return false;
        uint256 pad = (32 - (len & 31)) & 31;
        if (n != 192 + len + pad) return false; // the size is fixed by `len`: no trailing bytes, no gap
        uint256 target = uint256(bytes32(p[0:32]));
        if (target == 0 || target > type(uint160).max) return false; // non-zero, clean address word
        if (bytes32(p[32:64]) == bytes32(0)) return false; // non-zero codehash pin
        if (uint256(bytes32(p[64:96])) != 160) return false; // `callData` tail starts right after the head
        if (uint256(bytes32(p[96:128])) > OP_NEQ) return false; // valid operator, clean uint8 word
        // The padding bytes are the low `pad` bytes of the last word of the input and must be zero.
        return pad == 0 || (uint256(bytes32(p[n - 32:n])) & ((uint256(1) << (pad * 8)) - 1)) == 0;
    }

    /// @dev Reverts {BadClaimParams} unless {_isCanonical}; after that `abi.decode` cannot revert (exact shape proven).
    function _decode(bytes calldata claimParams)
        private
        pure
        returns (address target, bytes32 codehash, bytes memory callData, uint8 op, uint256 bound)
    {
        if (!_isCanonical(claimParams)) revert BadClaimParams();
        (target, codehash, callData, op, bound) =
            abi.decode(claimParams, (address, bytes32, bytes, uint8, uint256));
    }

    function _holds(uint256 v, uint8 op, uint256 bound) private pure returns (bool) {
        if (op == OP_LT) return v < bound;
        if (op == OP_LTE) return v <= bound;
        if (op == OP_GT) return v > bound;
        if (op == OP_GTE) return v >= bound;
        if (op == OP_EQ) return v == bound;
        return v != bound;
    }
}
