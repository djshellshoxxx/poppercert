// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IPopperRegistry} from "../src/interfaces/IPopperRegistry.sol";

/// @title PopperTrustGateLib
/// @notice Stateless, zero-admin policy evaluator for Standing Falsification Bonds (SPEC section 6).
/// @dev Intended for DeFi routers, package managers, and AI agent frameworks that gate execution on a bond's
///      live on-chain properties. Makes only view calls to `IPopperRegistry` plus `extcodehash` on the bond's
///      verifier. Note on read-only reentrancy (threat-model T15): integrators must not call {evaluate} or
///      {enforce} from inside a vault or asset callback that they themselves triggered during a registry write.
///      WHAT A PASS DOES NOT SAY: a verifier codehash says how a claim is checked, not what is claimed. A policy that
///      leaves `expectedClaimHash` at zero accepts ANY claim that uses the approved verifier, including one nobody can
///      ever falsify. Set it, or compare `keccak256(getBond(bondId).claimParams)` yourself, whenever the bondId is
///      not one you have read and hard-coded. Never accept a caller-supplied bondId on the other fields alone.
///      Author: Popper protocol contributors. Licence: MIT.
library PopperTrustGateLib {
    /*//////////////////////////////////////////////////////////////
                                  TYPES
    //////////////////////////////////////////////////////////////*/

    /// @notice Policy thresholds evaluated against a bond in `IPopperRegistry`.
    /// @param requiredVault Required ERC-4626 vault address. `address(0)` allows any vault, but only in a policy without
    ///        economic minimums: if `minPrincipalAssets`, `minLiveSlashableAssets` or `minSurvivalCapitalSeconds` is
    ///        non-zero, the gate fails every bond with {FAIL_VAULT_UNPINNED}. The three count units of the bond's own
    ///        vault asset, and a claimant can bond any amount of a worthless token and vault it made itself, for gas
    ///        only. A pin is worth what the vault is worth: the gate does not judge the vault you name.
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
    /// @param requireUnchallenged When true, requires `!registry.isChallenged(bondId)`. GRIEFING: any single commit,
    ///        a random hash included, makes this check fail until its reveal window closes (24 h 10 min), so anyone
    ///        can hold it failed for one `commitDepositWei` per window. Treat it as advisory: leave it false on paths
    ///        that must stay live, or accept only bonds whose deposit is high enough to price the spam.
    /// @param requireVerifierIntact When true, requires `b.verifierCodehash != bytes32(0)` and
    ///        `address(b.verifier).codehash == b.verifierCodehash` (chain-state-independent on `NONE` bonds).
    /// @param expectedClaimHash Required `keccak256(b.claimParams)`; `bytes32(0)` allows any claim (see the warning
    ///        on the library). Set it together with `expectedVerifierCodehash`: the same bytes mean something else to
    ///        another verifier.
    /// @param expectedSpecHash Required `b.specHash`; `bytes32(0)` allows any spec.
    /// @param requiredClaimant Required `b.claimant`; `address(0)` allows any claimant.
    /// @param maxCommitDepositWei Maximum `b.commitDepositWei` a hunter must post (a high deposit deters hunters);
    ///        `0` allows any deposit.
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
        bytes32 expectedClaimHash;
        bytes32 expectedSpecHash;
        address requiredClaimant;
        uint96 maxCommitDepositWei;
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
    uint256 internal constant FAIL_CLAIM_HASH = 1 << 12;
    uint256 internal constant FAIL_SPEC_HASH = 1 << 13;
    uint256 internal constant FAIL_CLAIMANT_MISMATCH = 1 << 14;
    uint256 internal constant FAIL_COMMIT_DEPOSIT_HIGH = 1 << 15;
    /// @dev A defect of the policy, not of the bond: an economic minimum is set while `requiredVault` is `address(0)`.
    uint256 internal constant FAIL_VAULT_UNPINNED = 1 << 16;

    /*//////////////////////////////////////////////////////////////
                                  ERRORS
    //////////////////////////////////////////////////////////////*/

    error ZeroAddress();
    error TrustGateFailed(uint256 bondId, uint256 failMask);

    /*//////////////////////////////////////////////////////////////
                                EVALUATION
    //////////////////////////////////////////////////////////////*/

    /// @notice Evaluates `bondId` on `registry` against `policy` without reverting on policy failure.
    /// @dev "Without reverting" holds only with enough gas: with `minLiveSlashableAssets != 0` a caller below the gas
    ///      floor gets `SafeCalls.InsufficientGas` instead of a mask. The floor grows with the bond's `claimParams`,
    ///      which its claimant chooses; forward at least 800k gas (measured floors in extensions/README.md).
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
            policy.requiredVault == address(0)
                && (policy.minPrincipalAssets != 0
                    || policy.minLiveSlashableAssets != 0
                    || policy.minSurvivalCapitalSeconds != 0)
        ) {
            failMask |= FAIL_VAULT_UNPINNED;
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

        if (policy.expectedClaimHash != bytes32(0) && keccak256(b.claimParams) != policy.expectedClaimHash) {
            failMask |= FAIL_CLAIM_HASH;
        }

        if (policy.expectedSpecHash != bytes32(0) && b.specHash != policy.expectedSpecHash) {
            failMask |= FAIL_SPEC_HASH;
        }

        if (policy.requiredClaimant != address(0) && b.claimant != policy.requiredClaimant) {
            failMask |= FAIL_CLAIMANT_MISMATCH;
        }

        if (policy.maxCommitDepositWei != 0 && b.commitDepositWei > policy.maxCommitDepositWei) {
            failMask |= FAIL_COMMIT_DEPOSIT_HIGH;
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
    uint256 public constant FAIL_CLAIM_HASH = PopperTrustGateLib.FAIL_CLAIM_HASH;
    uint256 public constant FAIL_SPEC_HASH = PopperTrustGateLib.FAIL_SPEC_HASH;
    uint256 public constant FAIL_CLAIMANT_MISMATCH = PopperTrustGateLib.FAIL_CLAIMANT_MISMATCH;
    uint256 public constant FAIL_COMMIT_DEPOSIT_HIGH = PopperTrustGateLib.FAIL_COMMIT_DEPOSIT_HIGH;
    uint256 public constant FAIL_VAULT_UNPINNED = PopperTrustGateLib.FAIL_VAULT_UNPINNED;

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
