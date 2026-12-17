// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC4626} from "@openzeppelin/contracts/interfaces/IERC4626.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

import {IFalsifier} from "./interfaces/IFalsifier.sol";
import {IPopperRegistry} from "./interfaces/IPopperRegistry.sol";
import {SafeCalls} from "./libraries/SafeCalls.sol";

/// @title PopperRegistry
/// @notice Immutable, zero-admin singleton holding Standing Falsification Bonds: ERC-4626-backed collateral locked
///         behind a deterministic `IFalsifier`. Anyone who proves the claim false takes the bond (commit-reveal: the
///         commitment is bound to the hunter and blinded by a salt, see {commitChallenge} for what that does and
///         does not stop). Honest bonds earn yield (10% skimmed to FEE_SINK) and accrue Survival Capital-Seconds.
/// @dev No owner, proxy, pause, setter, allowlist, or oracle. Only `FEE_SINK` and the commit-deposit bounds are
///      fixed at deployment (immutables); everything else is a constant. Design: see
///      docs/superpowers/specs/2026-12-16-popper-core-design.md (decision ids D1..D23 are referenced below).
///      Falsification and settlement make NO token/vault transfer: they only write ledger credits (design 4c),
///      recipients pull. Author: Popper protocol contributors. Licence: MIT.
contract PopperRegistry is IPopperRegistry, ReentrancyGuard {
    using SafeERC20 for IERC20;

    /*//////////////////////////////////////////////////////////////
                                CONSTANTS
    //////////////////////////////////////////////////////////////*/

    uint16 public constant YIELD_FEE_BPS = 1000; // 10.00% of yield only, never principal
    uint16 public constant SLASH_FEE_BPS = 300; // 3.00% of slashed shares
    uint16 public constant MAX_TRANCHE_BPS = 1500; // permanently-burned tranche cap (D12)
    /// @notice Fee/harvest recognise at most this much yield per year of elapsed time (D21). Anything above is
    ///         deferred (carried over), never lost: it bounds what a manipulated `convertToAssets` can extract.
    uint16 public constant MAX_YIELD_BPS_PER_YEAR = 10_000;
    /// @notice The rate cap's elapsed time is clamped to this, so a long idle period cannot bank an allowance that a
    ///         transient price spike could then spend in one call (D21). One call recognises at most
    ///         `cap = MAX_YIELD_BPS_PER_YEAR * MAX_SKIM_ELAPSED / year` of the mark (24.66% at 100%/yr and 90 days),
    ///         and a spike on a flash-manipulable vault has TWO legs bounded by it, both per call after >= 90 days
    ///         idle: the fee leg to FEE_SINK, `<= YIELD_FEE_BPS * cap` (~2.47% of the mark), and, when the claimant
    ///         then calls {harvestYield}, the harvest leg to the claimant, `<= 90% of cap` (~22.2% of the mark, ~17.8%
    ///         of the shares). The clamp also caps what a long gap can charge: yield accrued over a gap longer than
    ///         the clamp is recognised only up to `cap(90 days)` (24.66% of the mark per call, not "100%/yr"); the
    ///         rest carries over to later calls but is forgone if the bond closes first, so someone must skim at
    ///         least every ~90 days.
    uint40 public constant MAX_SKIM_ELAPSED = 90 days;
    /// @notice A deposit must be worth at least `assets` minus this much (plus 1 wei rounding) in the vault's own
    ///         terms; principal and SCD are booked at that realised value, not the claimed `assets` (D22).
    uint16 public constant MAX_DEPOSIT_LOSS_BPS = 100;
    uint40 public constant MIN_UNBONDING = 14 days;
    uint40 public constant MAX_UNBONDING = 365 days;
    uint40 public constant COMMIT_MATURITY = 10 minutes;
    uint40 public constant REVEAL_WINDOW = 24 hours;
    uint256 public constant MAX_CLAIM_PARAMS = 2048;
    uint256 public constant VAULT_VIEW_GAS = 500_000;
    /// @notice Gas forwarded to a verifier. A call must supply >= this * 64/63 + margin or it reverts (never a
    ///         starved false negative). Verifiers must be designed to fit; heavier claims are out of scope (D13).
    uint256 public constant VERIFIER_GAS = 300_000;
    /// @notice Hard ceiling on every stored amount (shares, principal, baseline): keeps all products in range.
    uint256 public constant MAX_AMOUNT = type(uint128).max;
    address public constant BURN_ADDRESS = 0x000000000000000000000000000000000000dEaD;

    uint256 private constant BPS = 10_000;
    uint256 private constant YEAR = 365 days;
    bytes32 private constant COMMIT_DOMAIN = keccak256("POPPER/Commit/v1");

    /*//////////////////////////////////////////////////////////////
                               IMMUTABLES
    //////////////////////////////////////////////////////////////*/

    /// @notice Hardcoded creator fee recipient. Cannot be changed. Receives credits only; pull via {sweepFees}.
    address public immutable FEE_SINK;
    /// @notice Inclusive bounds (wei) for a bond's per-commit hunter deposit.
    uint256 public immutable MIN_COMMIT_DEPOSIT;
    uint256 public immutable MAX_COMMIT_DEPOSIT;

    /*//////////////////////////////////////////////////////////////
                                 STORAGE
    //////////////////////////////////////////////////////////////*/

    uint256 public bondCount;
    mapping(uint256 bondId => Bond) private _bonds;
    mapping(bytes32 key => Commit) private _commits;
    /// @inheritdoc IPopperRegistry
    mapping(address vault => mapping(address account => uint256)) public shareCredits;
    /// @inheritdoc IPopperRegistry
    mapping(address account => uint256) public ethCredits;

    constructor(address feeSink, uint256 minCommitDeposit, uint256 maxCommitDeposit) {
        if (feeSink == address(0)) revert ZeroAddress();
        if (
            minCommitDeposit == 0 || maxCommitDeposit < minCommitDeposit
                || maxCommitDeposit > type(uint96).max
        ) {
            revert CommitDepositOutOfRange();
        }
        FEE_SINK = feeSink;
        MIN_COMMIT_DEPOSIT = minCommitDeposit;
        MAX_COMMIT_DEPOSIT = maxCommitDeposit;
    }

    /*//////////////////////////////////////////////////////////////
                         BOND CREATION / PRINCIPAL
    //////////////////////////////////////////////////////////////*/

    /// @inheritdoc IPopperRegistry
    function createBond(CreateParams calldata p) external nonReentrant returns (uint256 bondId) {
        if (p.assets == 0) revert ZeroAmount();
        if (p.assets > MAX_AMOUNT) revert AmountTooLarge();
        if (address(p.vault).code.length == 0 || address(p.verifier).code.length == 0) revert NotAContract();
        if (p.claimParams.length > MAX_CLAIM_PARAMS) revert ClaimParamsTooLarge();
        if (p.unbondingPeriod < MIN_UNBONDING || p.unbondingPeriod > MAX_UNBONDING) {
            revert UnbondingPeriodOutOfRange();
        }
        if (p.trancheBps > MAX_TRANCHE_BPS) revert TrancheOutOfRange();
        if (_isDelegated(address(p.verifier))) revert DelegatedVerifier();
        if (p.commitDepositWei < MIN_COMMIT_DEPOSIT || p.commitDepositWei > MAX_COMMIT_DEPOSIT) {
            revert CommitDepositOutOfRange();
        }

        bondId = ++bondCount;
        Bond storage b = _bonds[bondId];
        b.claimant = msg.sender;
        b.state = BondState.ACTIVE;
        b.createdAt = uint40(block.timestamp);
        b.scdCheckpoint = uint40(block.timestamp);
        b.lastSkimAt = uint40(block.timestamp);
        b.asset = _vaultAsset(p.vault);
        b.unbondingPeriod = p.unbondingPeriod;
        b.trancheBps = p.trancheBps;
        b.vault = p.vault;
        b.verifier = p.verifier;
        b.commitDepositWei = p.commitDepositWei;
        b.verifierCodehash = address(p.verifier).codehash;
        b.specHash = p.specHash;
        b.claimParams = p.claimParams;

        uint256 received = _deposit(b, p.assets, p.minShares);
        _emitCreated(bondId, b, p.assets, received);
        emit BondMetadata(bondId, p.claimParams, p.uri);
    }

    /// @inheritdoc IPopperRegistry
    /// @dev Open to anyone, but the stake belongs to the claimant (D1). Yield earned so far is charged first so the
    ///      new principal never shares in (or is charged for) older yield.
    function topUp(uint256 bondId, uint256 assets, uint256 minShares)
        external
        nonReentrant
        returns (uint256 received)
    {
        Bond storage b = _bonds[bondId];
        if (b.state != BondState.ACTIVE) revert WrongState();
        if (assets == 0) revert ZeroAmount();
        if (assets > MAX_AMOUNT) revert AmountTooLarge();
        if (!_skim(bondId, b)) revert VaultCallFailed();
        _accrueScd(b); // SCD rule (D17): every principal/state change accrues first
        received = _deposit(b, assets, minShares);
        emit ToppedUp(bondId, msg.sender, assets, received);
    }

    /*//////////////////////////////////////////////////////////////
                              YIELD ENGINE
    //////////////////////////////////////////////////////////////*/

    /// @inheritdoc IPopperRegistry
    function skimYield(uint256 bondId) external nonReentrant {
        Bond storage b = _bonds[bondId];
        BondState st = b.state;
        if (st != BondState.ACTIVE && st != BondState.UNBONDING) revert WrongState();
        if (!_skim(bondId, b)) revert VaultCallFailed();
    }

    /// @inheritdoc IPopperRegistry
    /// @dev Moves only *recognised* yield (`baselineAssets - principalAssets`, i.e. already fee-charged and
    ///      rate-capped by {_skim}) out of the bond into the claimant's share credit. Unrecognised excess stays put
    ///      and still owes its fee, so harvest can neither dodge the fee nor hollow the bond on an unbounded spike
    ///      (D21). The remaining shares cover `principalAssets` at the price seen in this call (the reserve uses
    ///      `previewWithdraw`, rounded up); on a flash-manipulable vault that price can be transiently spiked, and
    ///      the bound is then per call, after >= 90 days idle (`cap` as defined at {MAX_SKIM_ELAPSED}): fee leg to
    ///      FEE_SINK `<= YIELD_FEE_BPS * cap` (~2.47% of the mark) AND harvest leg to the claimant `<= 90% of cap`
    ///      (~22.2% of the mark, ~17.8% of the shares). That is the accepted vault-choice residual (the claimant's
    ///      own collateral, no oracle can remove it) and it emits no {UnbondingStarted} signal.
    function harvestYield(uint256 bondId) external nonReentrant returns (uint256 harvested) {
        Bond storage b = _bonds[bondId];
        if (b.state != BondState.ACTIVE) revert WrongState();
        if (msg.sender != b.claimant) revert NotClaimant();
        if (!_skim(bondId, b)) revert VaultCallFailed();

        uint256 base = b.baselineAssets;
        uint256 principal = b.principalAssets;
        if (base <= principal) revert NothingToHarvest();

        address vault = address(b.vault);
        (bool ok, uint256 reserved) = _vaultUint(vault, abi.encodeCall(IERC4626.previewWithdraw, (principal)));
        if (!ok) revert VaultCallFailed();
        uint256 s = b.shares;
        if (s <= reserved) revert NothingToHarvest();

        uint256 want;
        (ok, want) = _vaultUint(vault, abi.encodeCall(IERC4626.convertToShares, (base - principal)));
        if (!ok) revert VaultCallFailed();
        harvested = Math.min(want, s - reserved);
        if (harvested == 0) revert NothingToHarvest();

        uint256 hv;
        (ok, hv) = _vaultUint(vault, abi.encodeCall(IERC4626.convertToAssets, (harvested)));
        if (!ok) revert VaultCallFailed();

        b.shares = s - harvested;
        b.baselineAssets = hv >= base ? 0 : base - hv;
        shareCredits[vault][b.claimant] += harvested;
        emit YieldHarvested(bondId, harvested);
    }

    /*//////////////////////////////////////////////////////////////
                               UNBONDING
    //////////////////////////////////////////////////////////////*/

    /// @inheritdoc IPopperRegistry
    /// @dev Irreversible (D15). Freezes Survival accrual. Bond stays fully slashable.
    function initiateUnbond(uint256 bondId) external nonReentrant {
        Bond storage b = _bonds[bondId];
        if (b.state != BondState.ACTIVE) revert WrongState();
        if (msg.sender != b.claimant) revert NotClaimant();
        _accrueScd(b);
        uint40 readyAt = uint40(block.timestamp) + b.unbondingPeriod;
        b.state = BondState.UNBONDING;
        b.unbondReadyAt = readyAt;
        emit UnbondingStarted(bondId, readyAt);
    }

    /// @inheritdoc IPopperRegistry
    /// @dev Permissionless once the timelock and any holdback have passed. The final skim is failure-tolerant so a
    ///      hostile vault can never trap the claimant's shares (D14).
    function settle(uint256 bondId) external nonReentrant {
        Bond storage b = _bonds[bondId];
        if (b.state != BondState.UNBONDING) revert WrongState();
        // Strict `>`: a reveal at exactly `holdUntil` / `unbondReadyAt` is still valid, so settle must wait one second.
        if (block.timestamp <= b.unbondReadyAt || block.timestamp <= b.holdUntil) {
            revert NotYetWithdrawable();
        }

        _skim(bondId, b); // result intentionally ignored (D14)

        uint256 s = b.shares;
        b.shares = 0;
        b.state = BondState.WITHDRAWN;
        b.closedAt = uint40(block.timestamp);
        shareCredits[address(b.vault)][b.claimant] += s;
        emit BondWithdrawn(bondId, s);
    }

    /*//////////////////////////////////////////////////////////////
                            CHALLENGE / FALSIFY
    //////////////////////////////////////////////////////////////*/

    /// @inheritdoc IPopperRegistry
    /// @dev Step 1 of 2. `commitHash` must equal {commitHashOf}(bondId, msg.sender, proofDigest, salt) with
    ///      `proofDigest = keccak256(abi.encodePacked(salt, proof))` (salt is a fixed 32 bytes, so the packing is
    ///      unambiguous). Compute it OFFLINE and never send the proof to an RPC (eth_call) before the reveal. Two
    ///      bindings, each stopping a different thief (D8, D23):
    ///      - the hunter address stops a copied COMMITMENT: a commit hash made for another address can never be
    ///        revealed by you;
    ///      - the salt-blinded digest stops a standing PRE-commit made without the proof: for a Canary claim
    ///        `keccak256(proof)` is the public `claimParams` word, so an unblinded digest could be computed by
    ///        anyone, while `keccak256(abi.encodePacked(salt, proof))` cannot be computed without the proof.
    ///      What they do not stop (residual A5(i)): an ordering authority that SEES the reveal can withhold it for
    ///      >= COMMIT_MATURITY, commit its own digest and reveal; and a state-only verifier whose proof is ignored
    ///      (OnChainInvariant) has no secret to blind, so ANY mature commit can race the first valid reveal.
    function commitChallenge(uint256 bondId, bytes32 commitHash) external payable nonReentrant {
        Bond storage b = _bonds[bondId];
        BondState st = b.state;
        if (st != BondState.ACTIVE && st != BondState.UNBONDING) revert NotSlashable();
        if (msg.value != b.commitDepositWei) revert WrongDeposit();
        // Do not take a deposit for a bond whose verifier is already unusable (hunter would only be refunded later).
        if (address(b.verifier).codehash != b.verifierCodehash) revert VerifierCodeChanged();

        bytes32 key = _commitKey(msg.sender, commitHash);
        if (_commits[key].committedAt != 0) revert CommitExists();
        _commits[key] =
            Commit({bondId: bondId, deposit: uint96(msg.value), committedAt: uint40(block.timestamp)});

        uint40 deadline = uint40(block.timestamp) + COMMIT_MATURITY + REVEAL_WINDOW;
        if (deadline > b.challengeDeadline) b.challengeDeadline = deadline;
        // Spam can delay settlement by at most one window past the timelock (D16).
        if (st == BondState.UNBONDING && block.timestamp < b.unbondReadyAt && deadline > b.holdUntil) {
            b.holdUntil = deadline;
        }
        emit ChallengeCommitted(bondId, msg.sender, commitHash, deadline);
    }

    /// @inheritdoc IPopperRegistry
    /// @dev Step 2 of 2. First valid reveal wins (D3). Reverts (no state change) on an invalid proof (D9). No token or
    ///      vault call happens here: only the bounded verifier STATICCALL and ledger arithmetic (G2).
    function revealAndFalsify(uint256 bondId, bytes calldata proof, bytes32 salt) external nonReentrant {
        Bond storage b = _bonds[bondId];
        BondState st = b.state;
        if (st != BondState.ACTIVE && st != BondState.UNBONDING) revert NotSlashable();

        bytes32 proofDigest = keccak256(abi.encodePacked(salt, proof)); // blinded: needs the proof itself (C1/V1)
        bytes32 key = _commitKey(msg.sender, _commitHash(bondId, msg.sender, proofDigest, salt));
        Commit memory c = _commits[key];
        if (c.committedAt == 0 || c.bondId != bondId) revert NoSuchCommit();
        uint256 matures = uint256(c.committedAt) + COMMIT_MATURITY;
        if (block.timestamp < matures) revert CommitNotMature();
        if (block.timestamp > matures + REVEAL_WINDOW) revert RevealWindowClosed();

        _requireFalsified(b, proof);

        delete _commits[key];
        _slash(bondId, b, c.deposit);
    }

    /// @dev Bounded, strictly-decoded verifier STATICCALL. Reverts unless the verifier cleanly returns `true`.
    function _requireFalsified(Bond storage b, bytes calldata proof) private view {
        address verifier = address(b.verifier);
        if (verifier.codehash != b.verifierCodehash) revert VerifierCodeChanged();
        (bool ok, bool falsified) = SafeCalls.staticBool(
            verifier, abi.encodeCall(IFalsifier.isFalsified, (b.claimParams, proof)), VERIFIER_GAS
        );
        if (!ok) revert VerifierCallFailed();
        if (!falsified) revert NotFalsified();
    }

    /// @dev Terminal slash: ledger writes only (no token, vault, or ETH transfer). Rounding dust favours the hunter.
    function _slash(uint256 bondId, Bond storage b, uint96 deposit) private {
        _accrueScd(b); // exact final Survival value; no-op if UNBONDING
        b.state = BondState.FALSIFIED;
        b.closedAt = uint40(block.timestamp);

        uint256 s = b.shares;
        b.shares = 0;
        uint256 feeShares = Math.mulDiv(s, SLASH_FEE_BPS, BPS);
        uint256 trancheShares = Math.mulDiv(s, b.trancheBps, BPS);
        uint256 hunterShares = s - feeShares - trancheShares;

        address vault = address(b.vault);
        shareCredits[vault][FEE_SINK] += feeShares;
        if (trancheShares != 0) shareCredits[vault][BURN_ADDRESS] += trancheShares; // burn-only (D12)
        shareCredits[vault][msg.sender] += hunterShares;
        ethCredits[msg.sender] += deposit;

        emit BondFalsified(bondId, msg.sender, hunterShares, feeShares, trancheShares);
    }

    /// @inheritdoc IPopperRegistry
    /// @dev Anyone may resolve. Refund if the bond closed inside the hunter's window, or its verifier code changed
    ///      (neither is the hunter's fault); burn the deposit if the bond stayed provable for the whole window and no
    ///      reveal came (D10: nobody profits from a forfeit, so nobody farms hunters); otherwise still live.
    function resolveCommit(uint256 bondId, address hunter, bytes32 commitHash) external nonReentrant {
        bytes32 key = _commitKey(hunter, commitHash);
        Commit memory c = _commits[key];
        if (c.committedAt == 0 || c.bondId != bondId) revert NoSuchCommit();

        Bond storage b = _bonds[bondId];
        uint256 deadline = uint256(c.committedAt) + COMMIT_MATURITY + REVEAL_WINDOW;
        uint40 closedAt = b.closedAt;
        bool closedInWindow = closedAt != 0 && closedAt <= deadline;
        bool verifierBroken = address(b.verifier).codehash != b.verifierCodehash;

        if (closedInWindow || verifierBroken) {
            delete _commits[key];
            ethCredits[hunter] += c.deposit;
            emit CommitRefunded(bondId, hunter, commitHash, c.deposit);
        } else if (block.timestamp > deadline) {
            delete _commits[key];
            ethCredits[BURN_ADDRESS] += c.deposit;
            emit CommitForfeited(bondId, hunter, commitHash, c.deposit);
        } else {
            revert CommitStillLive();
        }
    }

    /*//////////////////////////////////////////////////////////////
                              PULL PAYMENTS
    //////////////////////////////////////////////////////////////*/

    /// @inheritdoc IPopperRegistry
    function withdrawShares(address vault, address to, uint256 amount) external nonReentrant {
        if (to == address(0)) revert ZeroAddress();
        uint256 bal = shareCredits[vault][msg.sender];
        if (amount > bal) revert InsufficientCredit();
        unchecked {
            shareCredits[vault][msg.sender] = bal - amount;
        }
        _sendShares(vault, to, amount);
        emit SharesWithdrawn(vault, msg.sender, to, amount);
    }

    /// @inheritdoc IPopperRegistry
    function withdrawEth(address to, uint256 amount) external nonReentrant {
        if (to == address(0)) revert ZeroAddress();
        uint256 bal = ethCredits[msg.sender];
        if (amount > bal) revert InsufficientCredit();
        unchecked {
            ethCredits[msg.sender] = bal - amount;
        }
        (bool sent,) = to.call{value: amount}("");
        if (!sent) revert EthTransferFailed();
        emit EthWithdrawn(msg.sender, to, amount);
    }

    /// @inheritdoc IPopperRegistry
    /// @dev Permissionless keeper hook: pushes the sink's whole share credit for `vault` to FEE_SINK.
    function sweepFees(address vault) external nonReentrant {
        uint256 amount = shareCredits[vault][FEE_SINK];
        if (amount == 0) revert ZeroAmount();
        shareCredits[vault][FEE_SINK] = 0;
        _sendShares(vault, FEE_SINK, amount);
        emit SharesWithdrawn(vault, FEE_SINK, FEE_SINK, amount);
    }

    /*//////////////////////////////////////////////////////////////
                                  VIEWS
    //////////////////////////////////////////////////////////////*/

    /// @inheritdoc IPopperRegistry
    function getBond(uint256 bondId) external view returns (Bond memory) {
        return _bonds[bondId];
    }

    /// @inheritdoc IPopperRegistry
    function getCommit(address hunter, bytes32 commitHash) external view returns (Commit memory) {
        return _commits[_commitKey(hunter, commitHash)];
    }

    /// @inheritdoc IPopperRegistry
    function commitHashOf(uint256 bondId, address hunter, bytes32 proofDigest, bytes32 salt)
        external
        view
        returns (bytes32)
    {
        return _commitHash(bondId, hunter, proofDigest, salt);
    }

    /// @inheritdoc IPopperRegistry
    /// @dev Asset-unit-seconds of nominal principal while ACTIVE (D17). Divide by 86_400 * 10**decimals for
    ///      capital-days in whole asset units.
    function survivalCapitalSeconds(uint256 bondId) external view returns (uint256) {
        Bond storage b = _bonds[bondId];
        uint256 acc = b.scdAccum;
        if (b.state == BondState.ACTIVE) acc += b.principalAssets * (block.timestamp - b.scdCheckpoint);
        return acc;
    }

    /// @inheritdoc IPopperRegistry
    /// @dev Live asset value of the bond's shares per its vault; `ok == false` if the vault view fails.
    function slashableAssets(uint256 bondId) external view returns (bool ok, uint256 assets) {
        Bond storage b = _bonds[bondId];
        return _vaultUint(address(b.vault), abi.encodeCall(IERC4626.convertToAssets, (b.shares)));
    }

    /// @inheritdoc IPopperRegistry
    function isChallenged(uint256 bondId) external view returns (bool) {
        Bond storage b = _bonds[bondId];
        BondState st = b.state;
        return (st == BondState.ACTIVE || st == BondState.UNBONDING) && block.timestamp <= b.challengeDeadline;
    }

    /*//////////////////////////////////////////////////////////////
                                INTERNALS
    //////////////////////////////////////////////////////////////*/

    function _commitHash(uint256 bondId, address hunter, bytes32 proofDigest, bytes32 salt)
        private
        view
        returns (bytes32)
    {
        return keccak256(
            abi.encode(COMMIT_DOMAIN, block.chainid, address(this), bondId, hunter, proofDigest, salt)
        );
    }

    function _commitKey(address hunter, bytes32 commitHash) private pure returns (bytes32) {
        return keccak256(abi.encode(hunter, commitHash));
    }

    function _accrueScd(Bond storage b) private {
        if (b.state == BondState.ACTIVE) {
            b.scdAccum += b.principalAssets * (block.timestamp - b.scdCheckpoint);
            b.scdCheckpoint = uint40(block.timestamp);
        }
    }

    /// @dev Bounded vault view; the vault is attacker-chosen, so never trust it with unbounded gas or returndata.
    function _vaultUint(address vault, bytes memory data) private view returns (bool ok, uint256 v) {
        return SafeCalls.staticWord(vault, data, VAULT_VIEW_GAS);
    }

    /// @dev Vault `asset()` through the bounded caller; must be a non-zero, canonically encoded address.
    function _vaultAsset(IERC4626 vault) private view returns (address a) {
        (bool ok, uint256 w) = _vaultUint(address(vault), abi.encodeCall(IERC4626.asset, ()));
        if (!ok || w == 0 || w > type(uint160).max) revert VaultCallFailed();
        a = address(uint160(w));
    }

    /// @dev EIP-7702 delegation designator (0xef0100 ++ address, 23 bytes): the effective code is mutable by its
    ///      EOA owner, so it can never be a trustworthy verifier (D13/H3).
    function _isDelegated(address a) private view returns (bool d) {
        if (a.code.length != 23) return false;
        bytes32 w;
        assembly ("memory-safe") {
            let m := mload(0x40)
            extcodecopy(a, m, 0, 3)
            w := and(mload(m), 0xffffff0000000000000000000000000000000000000000000000000000000000)
        }
        d = w == 0xef01000000000000000000000000000000000000000000000000000000000000;
    }

    /// @dev Push shares out and require the registry's own balance fell by exactly `amount`, so a rebasing or taxed
    ///      share token can never desynchronise the credit ledger from real balances (H8).
    function _sendShares(address vault, address to, uint256 amount) private {
        uint256 before_ = IERC20(vault).balanceOf(address(this));
        IERC20(vault).safeTransfer(to, amount);
        uint256 after_ = IERC20(vault).balanceOf(address(this));
        if (after_ > before_ || before_ - after_ != amount) revert ShareAccountingMismatch();
    }

    /// @dev Pull `assets` from msg.sender, deposit into the bond's vault, credit *measured* shares (never trusted
    ///      return values) and book principal at the realised value (D22). Reverts on fee-on-transfer assets, lying
    ///      vaults, wrong asset, oversized amounts, or entry losses above MAX_DEPOSIT_LOSS_BPS.
    function _deposit(Bond storage b, uint256 assets, uint256 minShares) private returns (uint256 received) {
        IERC4626 vault = b.vault;
        IERC20 asset = IERC20(_vaultAsset(vault));
        if (address(asset) != b.asset) revert AssetMismatch();
        if (address(asset) == address(vault)) revert AssetIsVault();

        uint256 assetsBefore = asset.balanceOf(address(this));
        asset.safeTransferFrom(msg.sender, address(this), assets);
        if (asset.balanceOf(address(this)) - assetsBefore != assets) revert AssetTransferMismatch();

        asset.forceApprove(address(vault), assets);
        uint256 sharesBefore = vault.balanceOf(address(this));
        uint256 minted = vault.deposit(assets, address(this));
        received = vault.balanceOf(address(this)) - sharesBefore;
        asset.forceApprove(address(vault), 0); // never leave an allowance behind

        if (minted != received) revert ShareAccountingMismatch();
        if (received == 0 || received < minShares) revert SlippageExceeded();

        (bool ok, uint256 value) =
            _vaultUint(address(vault), abi.encodeCall(IERC4626.convertToAssets, (received)));
        if (!ok) revert VaultCallFailed();
        if (value > MAX_AMOUNT || received > MAX_AMOUNT) revert AmountTooLarge(); // before any arithmetic on `value`
        if (value + assets * MAX_DEPOSIT_LOSS_BPS / BPS + 1 < assets) revert DepositLossTooHigh();

        uint256 newShares = b.shares + received;
        uint256 newPrincipal = b.principalAssets + value;
        uint256 newBase = b.baselineAssets + value;
        if (newShares > MAX_AMOUNT || newPrincipal > MAX_AMOUNT || newBase > MAX_AMOUNT) {
            revert AmountTooLarge();
        }
        b.shares = newShares;
        b.principalAssets = newPrincipal;
        b.baselineAssets = newBase;
    }

    /// @dev Rate-capped high-water-mark yield skim (D4, D21). Recognised yield `y = min(cur - base, cap)` where
    ///      `cap = base * MAX_YIELD_BPS_PER_YEAR * min(now - lastSkimAt, MAX_SKIM_ELAPSED) / (BPS * YEAR)`. Charges 10%
    ///      of `y` in shares (floor) and sets the mark to `base + y - fee`, so each unit of yield is charged once
    ///      however often this runs and any excess above the cap carries over to later calls. Returns false (changing
    ///      nothing) when a vault view fails or `newBase > MAX_AMOUNT`. Every stored amount is <= MAX_AMOUNT, so
    ///      nothing here can overflow or revert except the gas-floor check in {SafeCalls}.
    function _skim(uint256 bondId, Bond storage b) private returns (bool) {
        address vault = address(b.vault);
        uint256 s = b.shares;

        (bool ok, uint256 cur) = _vaultUint(vault, abi.encodeCall(IERC4626.convertToAssets, (s)));
        if (!ok) return false;
        uint256 base = b.baselineAssets;
        if (cur <= base) return true; // no yield, or drawdown: no fee

        uint256 y = cur - base;
        uint256 dt = block.timestamp - b.lastSkimAt;
        if (dt > MAX_SKIM_ELAPSED) dt = MAX_SKIM_ELAPSED; // idle time cannot bank an unbounded allowance (D21)
        uint256 cap = Math.mulDiv(base, uint256(MAX_YIELD_BPS_PER_YEAR) * dt, BPS * YEAR);
        if (y > cap) y = cap;
        uint256 feeAssets = Math.mulDiv(y, YIELD_FEE_BPS, BPS);
        if (feeAssets == 0) return true;

        uint256 feeShares;
        (ok, feeShares) = _vaultUint(vault, abi.encodeCall(IERC4626.convertToShares, (feeAssets)));
        if (!ok) return false;
        if (feeShares == 0 || feeShares >= s) return true; // floor rounding: never take more than due

        uint256 newBase = base + y - feeAssets;
        if (newBase > MAX_AMOUNT) return false;

        b.shares = s - feeShares;
        b.baselineAssets = newBase;
        b.lastSkimAt = uint40(block.timestamp);
        shareCredits[vault][FEE_SINK] += feeShares;
        emit YieldSkimmed(bondId, feeShares, newBase);
        return true;
    }

    function _emitCreated(uint256 bondId, Bond storage b, uint256 assets, uint256 received) private {
        emit BondCreated(
            bondId,
            b.claimant,
            address(b.vault),
            address(b.verifier),
            b.verifierCodehash,
            b.specHash,
            b.unbondingPeriod,
            b.trancheBps,
            b.commitDepositWei,
            b.asset,
            assets,
            received
        );
    }
}
