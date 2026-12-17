// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IERC4626} from "@openzeppelin/contracts/interfaces/IERC4626.sol";
import {IFalsifier} from "./IFalsifier.sol";

/// @title IPopperRegistry
/// @notice Types, events, errors, and external surface of the immutable Standing Falsification Bond registry.
/// @dev Author: Popper protocol contributors. Licence: MIT. See docs/superpowers/specs for normative behaviour.
interface IPopperRegistry {
    /*//////////////////////////////////////////////////////////////
                                  TYPES
    //////////////////////////////////////////////////////////////*/

    /// @dev CHALLENGED is intentionally not a stored state (design D2); see {isChallenged}.
    enum BondState {
        NONE,
        ACTIVE,
        UNBONDING,
        FALSIFIED,
        WITHDRAWN
    }

    struct CreateParams {
        IERC4626 vault; // collateral vault; the claimant's trust decision, client-tiered
        IFalsifier verifier; // immutable verifier for this bond
        bytes claimParams; // opaque to the core, <= MAX_CLAIM_PARAMS bytes, stored on-chain
        bytes32 specHash; // hash of the human-readable claim text (anchor for clients)
        string uri; // emitted only, never stored
        uint40 unbondingPeriod; // seconds, in [MIN_UNBONDING, MAX_UNBONDING]
        uint16 trancheBps; // share of a slash that is permanently burned, <= MAX_TRANCHE_BPS
        uint96 commitDepositWei; // native-token deposit hunters must post per commit
        uint256 assets; // initial principal in vault.asset() units
        uint256 minShares; // slippage floor for the initial deposit
    }

    struct Bond {
        address claimant;
        BondState state;
        uint40 createdAt;
        uint40 unbondReadyAt; // 0 unless UNBONDING/closed after unbonding
        uint40 unbondingPeriod;
        uint40 holdUntil; // settle blocked until then (design D16)
        uint40 challengeDeadline; // latest commit reveal deadline (informational CHALLENGED flag)
        uint40 scdCheckpoint;
        uint40 closedAt; // 0 while open
        uint40 lastSkimAt;
        uint16 trancheBps;
        IERC4626 vault;
        IFalsifier verifier;
        address asset; // vault.asset() pinned at creation; SCD/principal are denominated in it
        uint96 commitDepositWei;
        bytes32 verifierCodehash;
        bytes32 specHash;
        uint256 shares; // vault shares held for this bond
        // sum of realised deposit values (convertToAssets of shares received, D22); events carry the claimed assets
        uint256 principalAssets;
        uint256 baselineAssets; // fee high-water mark in asset units (design D4)
        uint256 scdAccum; // asset-unit-seconds accrued while ACTIVE
        bytes claimParams;
    }

    struct Commit {
        uint256 bondId;
        uint96 deposit;
        uint40 committedAt;
    }

    /*//////////////////////////////////////////////////////////////
                                  EVENTS
    //////////////////////////////////////////////////////////////*/

    event BondCreated(
        uint256 indexed bondId,
        address indexed claimant,
        address indexed vault,
        address verifier,
        bytes32 verifierCodehash,
        bytes32 specHash,
        uint40 unbondingPeriod,
        uint16 trancheBps,
        uint96 commitDepositWei,
        address asset,
        uint256 assets,
        uint256 shares
    );
    event BondMetadata(uint256 indexed bondId, bytes claimParams, string uri);
    event ToppedUp(uint256 indexed bondId, address indexed payer, uint256 assets, uint256 shares);
    event YieldSkimmed(uint256 indexed bondId, uint256 feeShares, uint256 newBaselineAssets);
    event YieldHarvested(uint256 indexed bondId, uint256 shares);
    /// @dev The "dinner bell" for hunters: principal stays 100% slashable until `readyAt` (and `holdUntil`).
    event UnbondingStarted(uint256 indexed bondId, uint40 readyAt);
    event ChallengeCommitted(
        uint256 indexed bondId, address indexed hunter, bytes32 commitHash, uint40 revealDeadline
    );
    event BondFalsified(
        uint256 indexed bondId,
        address indexed hunter,
        uint256 hunterShares,
        uint256 feeShares,
        uint256 trancheShares
    );
    event BondWithdrawn(uint256 indexed bondId, uint256 claimantShares);
    event CommitRefunded(uint256 indexed bondId, address indexed hunter, bytes32 commitHash, uint96 deposit);
    /// @dev Forfeited deposits are burned (credited to the dead address): nobody profits from griefing.
    event CommitForfeited(uint256 indexed bondId, address indexed hunter, bytes32 commitHash, uint96 burned);
    event SharesWithdrawn(address indexed vault, address indexed account, address to, uint256 amount);
    event EthWithdrawn(address indexed account, address to, uint256 amount);

    /*//////////////////////////////////////////////////////////////
                                  ERRORS
    //////////////////////////////////////////////////////////////*/

    error ZeroAmount();
    error ZeroAddress();
    error NotAContract();
    error ClaimParamsTooLarge();
    error UnbondingPeriodOutOfRange();
    error TrancheOutOfRange();
    error CommitDepositOutOfRange();
    error AssetIsVault();
    error AssetMismatch();
    error AssetTransferMismatch();
    error ShareAccountingMismatch();
    error AmountTooLarge();
    error DepositLossTooHigh();
    error DelegatedVerifier();
    error SlippageExceeded();
    error VaultCallFailed();
    error WrongState();
    error NotClaimant();
    error NothingToHarvest();
    error NotYetWithdrawable();
    error NotSlashable();
    error WrongDeposit();
    error CommitExists();
    error NoSuchCommit();
    error CommitNotMature();
    error RevealWindowClosed();
    error CommitStillLive();
    error VerifierCodeChanged();
    error VerifierCallFailed();
    error NotFalsified();
    error InsufficientCredit();
    error EthTransferFailed();

    /*//////////////////////////////////////////////////////////////
                              STATE-CHANGING
    //////////////////////////////////////////////////////////////*/

    function createBond(CreateParams calldata p) external returns (uint256 bondId);
    function topUp(uint256 bondId, uint256 assets, uint256 minShares) external returns (uint256 shares);
    function skimYield(uint256 bondId) external;
    function harvestYield(uint256 bondId) external returns (uint256 shares);
    function initiateUnbond(uint256 bondId) external;
    function settle(uint256 bondId) external;
    /// @notice Step 1 of 2: post `commitHash` = {commitHashOf}(bondId, msg.sender, proofDigest, salt) with the bond's
    ///         exact deposit, where `proofDigest = keccak256(abi.encodePacked(salt, proof))`.
    function commitChallenge(uint256 bondId, bytes32 commitHash) external payable;
    /// @notice Step 2 of 2 (after COMMIT_MATURITY, inside REVEAL_WINDOW): reveal `proof` and `salt`. The registry
    ///         recomputes `keccak256(abi.encodePacked(salt, proof))`, so a commit can only be revealed with the
    ///         proof it was built from.
    function revealAndFalsify(uint256 bondId, bytes calldata proof, bytes32 salt) external;
    function resolveCommit(uint256 bondId, address hunter, bytes32 commitHash) external;
    function withdrawShares(address vault, address to, uint256 amount) external;
    function withdrawEth(address to, uint256 amount) external;
    function sweepFees(address vault) external;

    /*//////////////////////////////////////////////////////////////
                                   VIEWS
    //////////////////////////////////////////////////////////////*/

    function bondCount() external view returns (uint256);
    function getBond(uint256 bondId) external view returns (Bond memory);
    function getCommit(address hunter, bytes32 commitHash) external view returns (Commit memory);
    /// @notice The commitment a hunter posts with {commitChallenge}: a domain-separated hash of the chain id, this
    ///         registry, `bondId`, the `hunter` address, `proofDigest` and `salt`.
    /// @dev `proofDigest` MUST be `keccak256(abi.encodePacked(salt, proof))` (salt is a fixed 32 bytes, so the
    ///      packing is unambiguous), the salt-blinded digest {revealAndFalsify} recomputes from its calldata. The
    ///      hunter binding stops a copied commitment; the blinding stops a standing pre-commit made without the proof
    ///      (a plain `keccak256(proof)` is the public `claimParams` word for a Canary claim). Compute it OFFLINE
    ///      and never send the proof to an RPC (eth_call) before the reveal.
    function commitHashOf(uint256 bondId, address hunter, bytes32 proofDigest, bytes32 salt)
        external
        view
        returns (bytes32);
    function survivalCapitalSeconds(uint256 bondId) external view returns (uint256);
    function slashableAssets(uint256 bondId) external view returns (bool ok, uint256 assets);
    function isChallenged(uint256 bondId) external view returns (bool);
    function shareCredits(address vault, address account) external view returns (uint256);
    function ethCredits(address account) external view returns (uint256);
}
