// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IPopperRegistry} from "../src/interfaces/IPopperRegistry.sol";

/// @title PopperTrustGateLib
/// @notice Stateless, zero-admin policy evaluator for Standing Falsification Bonds (SPEC section 6).
/// @dev Intended for DeFi routers, package managers, and AI agent frameworks that gate execution on a bond's
///      live on-chain properties. Makes only view calls to `IPopperRegistry` plus `extcodehash` on the bond's
///      verifier. Note on read-only reentrancy (threat-model T15): integrators must not call {evaluate} or
///      {enforce} from inside a vault or asset callback that they themselves triggered during a registry write.
///      Author: Popper protocol contributors. Licence: MIT.
library PopperTrustGateLib {
    /*//////////////////////////////////////////////////////////////
                                  TYPES
    //////////////////////////////////////////////////////////////*/

    /// @notice Policy thresholds evaluated against a bond in `IPopperRegistry`.
    /// @param requiredVault Required ERC-4626 vault address; `address(0)` allows any vault.
    /// @param expectedVerifierCodehash Required snapshotted `b.verifierCodehash`; `bytes32(0)` allows any verifier.
    /// @param minPrincipalAssets Minimum nominal principal (`b.principalAssets`) in vault asset units.
    /// @param minLiveSlashableAssets Minimum live slashable value via `registry.slashableAssets(bondId)`;
    ///        `0` skips the live vault view call.
    /// @param minSurvivalCapitalSeconds Minimum `registry.survivalCapitalSeconds(bondId)` in asset-unit-seconds.
    /// @param minUnbondingPeriod Minimum immutable unbonding delay (`b.unbondingPeriod`) in seconds.
    /// @param maxTrancheBps Maximum allowed burned slash tranche (`b.trancheBps <= maxTrancheBps`); values
    ///        >= 1500 (e.g. `10_000`) effectively uncap against PopperRegistry's 1500 bps ceiling.
    /// @param requireActive When true, bond state must be `ACTIVE`. When false, allows `ACTIVE` or `UNBONDING`
    ///        (never allows `NONE`, `FALSIFIED`, or `WITHDRAWN`).
    /// @param requireUnchallenged When true, requires `!registry.isChallenged(bondId)`.
    /// @param requireVerifierIntact When true, requires `b.verifierCodehash != bytes32(0)` and
    ///        `address(b.verifier).codehash == b.verifierCodehash` (chain-state-independent on `NONE` bonds).
    struct Policy {
        address requiredVault;
        bytes32 expectedVerifierCodehash;
        uint256 minPrincipalAssets;
        uint256 minLiveSlashableAssets;
        uint256 minSurvivalCapitalSeconds;
        uint40 minUnbondingPeriod;
        uint16 maxTrancheBps;
        bool requireActive;
        bool requireUnchallenged;
        bool requireVerifierIntact;
    }

    /*//////////////////////////////////////////////////////////////
                             FAILURE BITMASK
    //////////////////////////////////////////////////////////////*/

    uint256 internal constant FAIL_NOT_ACTIVE = 1 << 0;
    uint256 internal constant FAIL_NOT_OPEN = 1 << 1;
    uint256 internal constant FAIL_VAULT_MISMATCH = 1 << 2;
    uint256 internal constant FAIL_VERIFIER_CODEHASH = 1 << 3;
    uint256 internal constant FAIL_VERIFIER_CHANGED = 1 << 4;
    uint256 internal constant FAIL_PRINCIPAL_LOW = 1 << 5;
    uint256 internal constant FAIL_LIVE_UNAVAILABLE = 1 << 6;
    uint256 internal constant FAIL_LIVE_LOW = 1 << 7;
    uint256 internal constant FAIL_SCD_LOW = 1 << 8;
    uint256 internal constant FAIL_UNBONDING_LOW = 1 << 9;
    uint256 internal constant FAIL_TRANCHE_HIGH = 1 << 10;
    uint256 internal constant FAIL_CHALLENGED = 1 << 11;

    /*//////////////////////////////////////////////////////////////
                                  ERRORS
    //////////////////////////////////////////////////////////////*/

    error ZeroAddress();
    error TrustGateFailed(uint256 bondId, uint256 failMask);

    /*//////////////////////////////////////////////////////////////
                                EVALUATION
    //////////////////////////////////////////////////////////////*/

    /// @notice Evaluates `bondId` on `registry` against `policy` without reverting on policy failure.
    /// @return ok True iff every policy check passed (`failMask == 0`).
    /// @return failMask Bitwise OR of `FAIL_*` flags for every check that failed.
    function evaluate(IPopperRegistry registry, uint256 bondId, Policy memory policy)
        internal
        view
        returns (bool ok, uint256 failMask)
    {
        if (address(registry) == address(0)) revert ZeroAddress();

        IPopperRegistry.Bond memory b = registry.getBond(bondId);

        bool isActive = b.state == IPopperRegistry.BondState.ACTIVE;
        bool isOpen = isActive || b.state == IPopperRegistry.BondState.UNBONDING;
        if (!isOpen) failMask |= FAIL_NOT_OPEN;
        if (policy.requireActive && !isActive) failMask |= FAIL_NOT_ACTIVE;

        if (policy.requiredVault != address(0) && address(b.vault) != policy.requiredVault) {
            failMask |= FAIL_VAULT_MISMATCH;
        }

        if (
            policy.expectedVerifierCodehash != bytes32(0)
                && b.verifierCodehash != policy.expectedVerifierCodehash
        ) {
            failMask |= FAIL_VERIFIER_CODEHASH;
        }

        if (
            policy.requireVerifierIntact
                && (b.verifierCodehash == bytes32(0) || address(b.verifier).codehash != b.verifierCodehash)
        ) {
            failMask |= FAIL_VERIFIER_CHANGED;
        }

        if (b.principalAssets < policy.minPrincipalAssets) {
            failMask |= FAIL_PRINCIPAL_LOW;
        }

        if (policy.minLiveSlashableAssets != 0) {
            (bool liveOk, uint256 liveAssets) = registry.slashableAssets(bondId);
            if (!liveOk) {
                failMask |= FAIL_LIVE_UNAVAILABLE;
            } else if (liveAssets < policy.minLiveSlashableAssets) {
                failMask |= FAIL_LIVE_LOW;
            }
        }

        if (policy.minSurvivalCapitalSeconds != 0) {
            if (registry.survivalCapitalSeconds(bondId) < policy.minSurvivalCapitalSeconds) {
                failMask |= FAIL_SCD_LOW;
            }
        }

        if (b.unbondingPeriod < policy.minUnbondingPeriod) {
            failMask |= FAIL_UNBONDING_LOW;
        }

        if (b.trancheBps > policy.maxTrancheBps) {
            failMask |= FAIL_TRANCHE_HIGH;
        }

        if (policy.requireUnchallenged && registry.isChallenged(bondId)) {
            failMask |= FAIL_CHALLENGED;
        }

        ok = failMask == 0;
    }

    /// @notice Reverts with {TrustGateFailed} if `bondId` fails any requirement in `policy`.
    function enforce(IPopperRegistry registry, uint256 bondId, Policy memory policy) internal view {
        (bool ok, uint256 failMask) = evaluate(registry, bondId, policy);
        if (!ok) revert TrustGateFailed(bondId, failMask);
    }
}

/// @title PopperTrustGate
/// @notice Stateless external view wrapper around {PopperTrustGateLib} for off-chain and cross-contract callers.
/// @dev Zero admin, zero storage, zero custody, zero unbounded external calls.
///      Author: Popper protocol contributors. Licence: MIT.
contract PopperTrustGate {
    uint256 public constant FAIL_NOT_ACTIVE = PopperTrustGateLib.FAIL_NOT_ACTIVE;
    uint256 public constant FAIL_NOT_OPEN = PopperTrustGateLib.FAIL_NOT_OPEN;
    uint256 public constant FAIL_VAULT_MISMATCH = PopperTrustGateLib.FAIL_VAULT_MISMATCH;
    uint256 public constant FAIL_VERIFIER_CODEHASH = PopperTrustGateLib.FAIL_VERIFIER_CODEHASH;
    uint256 public constant FAIL_VERIFIER_CHANGED = PopperTrustGateLib.FAIL_VERIFIER_CHANGED;
    uint256 public constant FAIL_PRINCIPAL_LOW = PopperTrustGateLib.FAIL_PRINCIPAL_LOW;
    uint256 public constant FAIL_LIVE_UNAVAILABLE = PopperTrustGateLib.FAIL_LIVE_UNAVAILABLE;
    uint256 public constant FAIL_LIVE_LOW = PopperTrustGateLib.FAIL_LIVE_LOW;
    uint256 public constant FAIL_SCD_LOW = PopperTrustGateLib.FAIL_SCD_LOW;
    uint256 public constant FAIL_UNBONDING_LOW = PopperTrustGateLib.FAIL_UNBONDING_LOW;
    uint256 public constant FAIL_TRANCHE_HIGH = PopperTrustGateLib.FAIL_TRANCHE_HIGH;
    uint256 public constant FAIL_CHALLENGED = PopperTrustGateLib.FAIL_CHALLENGED;

    /// @notice Evaluates `bondId` on `registry` against `policy` and returns `(ok, failMask)`.
    function evaluate(IPopperRegistry registry, uint256 bondId, PopperTrustGateLib.Policy calldata policy)
        external
        view
        returns (bool ok, uint256 failMask)
    {
        return PopperTrustGateLib.evaluate(registry, bondId, policy);
    }

    /// @notice Enforces `policy` against `bondId` on `registry`, reverting with {TrustGateFailed} on failure.
    function enforce(IPopperRegistry registry, uint256 bondId, PopperTrustGateLib.Policy calldata policy)
        external
        view
    {
        PopperTrustGateLib.enforce(registry, bondId, policy);
    }
}
