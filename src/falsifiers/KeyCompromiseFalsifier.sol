// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IFalsifier} from "../interfaces/IFalsifier.sol";
import {StrictSig} from "../libraries/StrictSig.sol";

/// @title KeyCompromiseFalsifier
/// @notice "Key `K` is uncompromised": the claimant publishes a `tag` and promises `K` never signs the domain-separated
///         digest of `(K, tag)`. A valid signature over it by `K` proves the key is no longer solely the claimant's.
/// @dev claimParams = `abi.encode(address key, bytes32 tag)` (exactly 64 bytes, `key != 0`). proof = 65-byte canonical
///      signature `r || s || v` (low-s, v in {27,28}). The digest is deliberately chain-independent: a key compromise
///      is universal, so one signature falsifies the claim on every chain. INSIDER-PROVABLE: whoever holds `K` can
///      sign, including the claimant through a burner (cost: protocol fees + burn). Smart-contract-wallet keys
///      (ERC-1271) are not supported. No state, no admin, no external call beyond the ecrecover precompile.
///      LINT vs VERIFIER: `validateClaim` accepts exactly the claims `isFalsified` does not reject with
///      {BadClaimParams} (64 bytes, clean non-zero address word, any tag); both read the claim through the same rule.
///      A pure check cannot know whether `key` is held by anyone: a contract / smart-wallet or precompile address
///      lints true yet can never be falsified.
///      Author: Popper protocol contributors. Licence: MIT.
contract KeyCompromiseFalsifier is IFalsifier {
    bytes32 public constant DOMAIN = keccak256("POPPER/KeyCompromise/v1");

    error BadClaimParams();
    error BadProof();

    /// @inheritdoc IFalsifier
    function isFalsified(bytes calldata claimParams, bytes calldata proof) external pure returns (bool) {
        if (claimParams.length != 64) revert BadClaimParams();
        (address key, bytes32 tag) = abi.decode(claimParams, (address, bytes32));
        if (key == address(0)) revert BadClaimParams();
        if (proof.length != 65) revert BadProof();
        return StrictSig.recover(digestOf(key, tag), proof) == key;
    }

    /// @notice The exact 32-byte digest that `key` must sign to falsify the claim (for hunters and clients).
    function digestOf(address key, bytes32 tag) public pure returns (bytes32) {
        return keccak256(abi.encode(DOMAIN, key, tag));
    }

    /// @notice Client lint: true iff `claimParams` is exactly 64 bytes with a clean, non-zero `key` word (the same
    ///         claim gate {isFalsified} applies, so it never disagrees with it); never reverts. Does not (cannot) check
    ///         that `key` is a key anyone controls.
    function validateClaim(bytes calldata claimParams) external pure returns (bool) {
        if (claimParams.length != 64) return false;
        uint256 w = uint256(bytes32(claimParams[0:32]));
        return w != 0 && w <= type(uint160).max;
    }
}
