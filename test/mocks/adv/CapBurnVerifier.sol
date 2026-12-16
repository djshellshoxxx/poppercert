// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IFalsifier} from "../../../src/interfaces/IFalsifier.sol";

/// @dev TEST ONLY. A verifier that uses (almost) its whole gas allowance, like the heaviest honest verifier the
///      design allows (a Phase-2 proof verifier at the 300k `VERIFIER_GAS` cap): it spins until 12_000 gas is left,
///      then answers `verdict`. It leaves the caller only ~12k gas plus the 1/64 the call never forwarded, so the
///      registry's own post-call ledger writes decide whether a reveal limit is enough. `GasNeedyVerifier` (AdvVerifiers)
///      only READS gas; this one SPENDS it.
contract CapBurnVerifier is IFalsifier {
    /// @dev Remaining gas at which the verifier stops burning and answers.
    uint256 public constant LEAVE = 12_000;

    bool public immutable verdict;

    constructor(bool verdict_) {
        verdict = verdict_;
    }

    function isFalsified(bytes calldata, bytes calldata) external view returns (bool) {
        while (gasleft() > LEAVE) {}
        return verdict;
    }
}
