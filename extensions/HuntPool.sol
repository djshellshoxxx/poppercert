// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Create2} from "@openzeppelin/contracts/utils/Create2.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

import {IPopperRegistry} from "../src/interfaces/IPopperRegistry.sol";
import {HuntCommitEscrow} from "./HuntCommitEscrow.sol";

/// @dev Minimal view slice for `PopperRegistry`'s timing constants (not part of `IPopperRegistry`).
interface IPopperRegistryTiming {
    function COMMIT_MATURITY() external view returns (uint40);
    function REVEAL_WINDOW() external view returns (uint40);
}

/// @title HuntPool
/// @notice Immutable, zero-admin, pull-based Adversarial Verification Syndicate / Side-Bounty Pool targeting a single
///         `(registry, bondId, bountyToken, deadline)` (SPEC sections 3.1 & 6, research A18(2)).
/// @dev Skeptics pledge ERC-20 side-bounty tokens to subsidise expensive off-chain falsification against `BOND_ID`.
///      Each committer's `(msg.sender, commitNonce)` deploys a dedicated deterministic {HuntCommitEscrow} via `CREATE2`
///      that acts as its own isolated `hunter` on `PopperRegistry` (D3/D8). The first committer whose reveal falsifies
///      the bond wins:
///        - 100% of `totalPledged` in `BOUNTY_TOKEN` (pull via {claimBounty}),
///        - 100% of the slashed vault shares credited to their escrow on `REGISTRY` (pull via {claimRegistryShares}),
///        - their refunded commit deposit in ETH (pull via {withdrawEth} or directly on their {HuntCommitEscrow}).
///      Key security invariants:
///        - Per-commit ETH isolation: because every `(committer, commitNonce)` has its own `HuntCommitEscrow` hunter
///          address on `REGISTRY`, `REGISTRY.ethCredits(escrow)` belongs 100% exclusively to that commit's owner.
///          Permissionless external calls to `REGISTRY.resolveCommit` can never steal, mix, or lock another committer's
///          ETH regardless of verifier breakage or resolution ordering, and copycat commit hashes cannot squat on a
///          victim's commit slot.
///        - No token, vault, or ETH transfers occur during {revealAndFalsify} (preserves core G2: a hostile vault
///          share token or bounty token cannot block a valid slash).
///        - Holdback (`holdUntil`, mirroring core D16): any commit posted at or before `DEADLINE` extends `holdUntil`
///          to cover its full maturity + reveal window, so pledgers cannot front-run refunds against a live commit.
///          Because new commits revert after `DEADLINE`, `holdUntil` is strictly bounded by
///          `DEADLINE + COMMIT_MATURITY + REVEAL_WINDOW`.
///        - Token support: fee-on-transfer and rebasing ERC-20 tokens are unsupported as `BOUNTY_TOKEN`. Transfer-time
///          fees are rejected via exact balance-diff verification at {pledge} and {_sendBounty}; off-transfer rebasing
///          tokens can desynchronise `totalPledged` from real balances and must not be used.
///      Limits to know before pledging or hunting:
///        - The winner may be the bond's own claimant. On an insider-provable claim (`CanaryPreimage`,
///          `KeyCompromise`, `SignedRelease`, or an `OnChainInvariant` whose target the claimant controls) the
///          claimant can self-slash through a burner and collect the pledges. A self-slash costs it
///          `SLASH_FEE_BPS + trancheBps` of the bond value (3% plus the tranche), so it turns into a profit as soon
///          as `totalPledged` is worth more than that. Do not pledge above that amount, or at all, on such a claim.
///        - `DEADLINE` has no practical upper bound, and pledges cannot be withdrawn before it (and `holdUntil`) while
///          the bond stays open and its verifier code unchanged.
///        - {revealAndFalsify} needs about 77,000 more gas than a direct registry reveal. Use a transaction gas limit
///          of 800,000, not the 500,000 advised for `REGISTRY.revealAndFalsify` (figures in extensions/README.md).
///      Author: Popper protocol contributors. Licence: MIT.
contract HuntPool is ReentrancyGuard {
    using SafeERC20 for IERC20;

    /*//////////////////////////////////////////////////////////////
                                  TYPES
    //////////////////////////////////////////////////////////////*/

    struct PoolCommit {
        address owner;
        uint96 deposit;
        uint40 committedAt;
        bytes32 commitHash;
    }

    /*//////////////////////////////////////////////////////////////
                                CONSTANTS
    //////////////////////////////////////////////////////////////*/

    /// @notice Hard ceiling on `totalPledged` to match `PopperRegistry.MAX_AMOUNT` and prevent arithmetic overflow.
    uint256 public constant MAX_AMOUNT = type(uint128).max;

    /*//////////////////////////////////////////////////////////////
                               IMMUTABLES
    //////////////////////////////////////////////////////////////*/

    IPopperRegistry public immutable REGISTRY;
    uint256 public immutable BOND_ID;
    IERC20 public immutable BOUNTY_TOKEN;
    uint40 public immutable DEADLINE;
    address public immutable BOND_VAULT;
    uint40 public immutable COMMIT_MATURITY;
    uint40 public immutable REVEAL_WINDOW;

    /*//////////////////////////////////////////////////////////////
                                 STORAGE
    //////////////////////////////////////////////////////////////*/

    /// @notice Winning committer who falsified `BOND_ID` through this pool; `address(0)` until won.
    address public winner;
    /// @notice Winning per-commit {HuntCommitEscrow} that holds the pool's won registry vault shares.
    address public winningEscrow;
    /// @notice True once `winner` has pulled the ERC-20 side-bounty via {claimBounty}.
    bool public bountyClaimed;
    /// @notice Latest commit reveal deadline across commits posted through this pool (blocks early pledge refunds).
    uint40 public holdUntil;
    /// @notice Live unclaimed ERC-20 side-bounty liability owed either to `winner` or back to pledgers on refund.
    ///         Zeroed on {claimBounty} or as pledgers pull refunds.
    uint256 public totalPledged;
    /// @notice Vault shares credited to `winningEscrow` on `REGISTRY` when won, remaining to be pulled by `winner`.
    uint256 public poolRegistryShares;

    /// @notice Individual pledger contributions in `BOUNTY_TOKEN`.
    mapping(address pledger => uint256) public pledges;

    mapping(address committer => mapping(bytes32 commitNonce => address)) private _escrows;
    mapping(address escrow => PoolCommit) private _commits;

    /*//////////////////////////////////////////////////////////////
                                  EVENTS
    //////////////////////////////////////////////////////////////*/

    event Pledged(address indexed pledger, uint256 amount);
    event PledgeRefunded(address indexed pledger, address indexed to, uint256 amount);
    event ChallengeCommitted(
        address indexed escrow,
        address indexed committer,
        bytes32 indexed commitNonce,
        bytes32 commitHash,
        uint96 deposit,
        uint40 holdUntil
    );
    event PoolWon(
        address indexed winner,
        address indexed escrow,
        bytes32 indexed commitNonce,
        bytes32 commitHash,
        uint256 registryShares,
        uint256 bountyAmount,
        uint256 ethRefunded
    );
    event CommitResolved(
        address indexed escrow,
        address indexed committer,
        bytes32 indexed commitNonce,
        bytes32 commitHash,
        uint256 ethRefunded
    );
    event BountyClaimed(address indexed winner, address indexed to, uint256 amount);
    event RegistrySharesClaimed(address indexed winner, address indexed to, uint256 amount);
    event EthWithdrawn(address indexed account, address indexed escrow, address indexed to, uint256 amount);

    /*//////////////////////////////////////////////////////////////
                                  ERRORS
    //////////////////////////////////////////////////////////////*/

    error ZeroAddress();
    error InvalidRecipient();
    error NotAContract();
    error InvalidDeadline();
    error InvalidTiming();
    error BondNotOpen();
    error VerifierCodeChanged();
    error ZeroAmount();
    error AmountTooLarge();
    error DeadlinePassed();
    error AlreadyWon();
    error CommitExists();
    error NoSuchCommit();
    error NotWinner();
    error BountyAlreadyClaimed();
    error RefundNotAvailable();
    error NothingToRefund();
    error InsufficientCredit();
    error TokenTransferMismatch();

    /*//////////////////////////////////////////////////////////////
                               CONSTRUCTOR
    //////////////////////////////////////////////////////////////*/

    constructor(IPopperRegistry registry_, uint256 bondId_, IERC20 bountyToken_, uint40 deadline_) {
        if (address(registry_) == address(0) || address(bountyToken_) == address(0)) revert ZeroAddress();
        if (address(registry_).code.length == 0 || address(bountyToken_).code.length == 0) {
            revert NotAContract();
        }
        if (deadline_ <= block.timestamp) revert InvalidDeadline();

        uint40 commitMaturity = IPopperRegistryTiming(address(registry_)).COMMIT_MATURITY();
        uint40 revealWindow = IPopperRegistryTiming(address(registry_)).REVEAL_WINDOW();
        if (commitMaturity == 0 || revealWindow == 0) revert InvalidTiming();
        if (uint256(deadline_) + uint256(commitMaturity) + uint256(revealWindow) > type(uint40).max) {
            revert InvalidDeadline();
        }

        IPopperRegistry.Bond memory b = registry_.getBond(bondId_);
        if (b.state != IPopperRegistry.BondState.ACTIVE && b.state != IPopperRegistry.BondState.UNBONDING) {
            revert BondNotOpen();
        }
        if (address(b.vault) == address(0)) revert ZeroAddress();
        if (address(b.verifier).codehash != b.verifierCodehash) revert VerifierCodeChanged();

        REGISTRY = registry_;
        BOND_ID = bondId_;
        BOUNTY_TOKEN = bountyToken_;
        DEADLINE = deadline_;
        BOND_VAULT = address(b.vault);
        COMMIT_MATURITY = commitMaturity;
        REVEAL_WINDOW = revealWindow;
    }

    /*//////////////////////////////////////////////////////////////
                                 PLEDGING
    //////////////////////////////////////////////////////////////*/

    /// @notice Adds `amount` of `BOUNTY_TOKEN` to the side-bounty pool.
    /// @dev Rejects transfer-time fee-on-transfer tokens whose received balance delta does not equal `amount`;
    ///      off-transfer rebasing tokens are unsupported and must not be used as `BOUNTY_TOKEN`.
    function pledge(uint256 amount) external nonReentrant {
        if (winner != address(0)) revert AlreadyWon();
        if (block.timestamp > DEADLINE) revert DeadlinePassed();
        if (amount == 0) revert ZeroAmount();
        if (amount > MAX_AMOUNT || totalPledged + amount > MAX_AMOUNT) revert AmountTooLarge();

        IPopperRegistry.Bond memory b = REGISTRY.getBond(BOND_ID);
        if (b.state != IPopperRegistry.BondState.ACTIVE && b.state != IPopperRegistry.BondState.UNBONDING) {
            revert BondNotOpen();
        }
        if (address(b.verifier).codehash != b.verifierCodehash) revert VerifierCodeChanged();

        uint256 before_ = BOUNTY_TOKEN.balanceOf(address(this));
        pledges[msg.sender] += amount;
        totalPledged += amount;
        BOUNTY_TOKEN.safeTransferFrom(msg.sender, address(this), amount);
        uint256 after_ = BOUNTY_TOKEN.balanceOf(address(this));
        if (after_ < before_ || after_ - before_ != amount) revert TokenTransferMismatch();

        emit Pledged(msg.sender, amount);
    }

    /*//////////////////////////////////////////////////////////////
                           COMMIT / FALSIFY
    //////////////////////////////////////////////////////////////*/

    /// @notice Step 1 of 2: deploys a dedicated {HuntCommitEscrow} for `(msg.sender, commitNonce)` and posts
    ///         `commitHash` on `REGISTRY` with that escrow as the bound hunter.
    /// @dev Compute `escrow = predictCommitter(msg.sender, commitNonce)`, `proofDigest = keccak256(abi.encodePacked(salt, proof))`,
    ///      and `commitHash = REGISTRY.commitHashOf(BOND_ID, escrow, proofDigest, salt)` OFFLINE; never send `proof`
    ///      to an RPC before reveal. Extends `holdUntil` so pledgers cannot withdraw refunds while this commit's
    ///      reveal window is live.
    function commitChallenge(bytes32 commitNonce, bytes32 commitHash)
        external
        payable
        nonReentrant
        returns (address escrow)
    {
        if (winner != address(0)) revert AlreadyWon();
        if (block.timestamp > DEADLINE) revert DeadlinePassed();
        if (msg.value > type(uint96).max) revert AmountTooLarge();
        if (_escrows[msg.sender][commitNonce] != address(0)) revert CommitExists();

        uint40 now_ = uint40(block.timestamp);
        uint40 commitDeadline = now_ + COMMIT_MATURITY + REVEAL_WINDOW;
        uint40 nextHold = commitDeadline > holdUntil ? commitDeadline : holdUntil;

        bytes32 create2Salt = keccak256(abi.encode(msg.sender, commitNonce));
        HuntCommitEscrow deployed = new HuntCommitEscrow{salt: create2Salt}(REGISTRY, BOND_ID, msg.sender);
        escrow = address(deployed);

        _escrows[msg.sender][commitNonce] = escrow;
        _commits[escrow] = PoolCommit({
            owner: msg.sender, deposit: uint96(msg.value), committedAt: now_, commitHash: commitHash
        });
        holdUntil = nextHold;

        deployed.commit{value: msg.value}(commitHash);
        emit ChallengeCommitted(escrow, msg.sender, commitNonce, commitHash, uint96(msg.value), nextHold);
    }

    /// @notice Step 2 of 2: reveals `proof` and `salt` through `msg.sender`'s {HuntCommitEscrow} for `commitNonce`.
    /// @dev Intentionally allowed after `DEADLINE` as long as the commit was posted at or before `DEADLINE` and is
    ///      still within its `REGISTRY` reveal window (protected by `holdUntil`). Makes zero token, vault, or ETH
    ///      transfers (preserves Popper core G2). Send 800,000 gas: too low a limit reverts, which changes nothing and
    ///      can be retried inside the reveal window.
    function revealAndFalsify(bytes32 commitNonce, bytes calldata proof, bytes32 salt) external nonReentrant {
        if (winner != address(0)) revert AlreadyWon();

        address escrow = _escrows[msg.sender][commitNonce];
        if (escrow == address(0)) revert NoSuchCommit();

        bytes32 proofDigest = keccak256(abi.encodePacked(salt, proof));
        bytes32 commitHash = REGISTRY.commitHashOf(BOND_ID, escrow, proofDigest, salt);
        if (commitHash != _commits[escrow].commitHash) revert NoSuchCommit();

        winner = msg.sender;
        winningEscrow = escrow;

        uint256 sharesBefore = REGISTRY.shareCredits(BOND_VAULT, escrow);
        uint256 ethBefore = REGISTRY.ethCredits(escrow);

        HuntCommitEscrow(escrow).revealAndFalsify(proof, salt);

        uint256 sharesWon = REGISTRY.shareCredits(BOND_VAULT, escrow) - sharesBefore;
        uint256 ethRefunded = REGISTRY.ethCredits(escrow) - ethBefore;

        poolRegistryShares += sharesWon;

        emit PoolWon(msg.sender, escrow, commitNonce, commitHash, sharesWon, totalPledged, ethRefunded);
    }

    /// @notice Permissionlessly resolves a finished commit on `REGISTRY` for `(committer, commitNonce)`.
    /// @dev Convenience wrapper around `REGISTRY.resolveCommit(BOND_ID, escrow, commitHash)`. Because each commit uses
    ///      its own isolated {HuntCommitEscrow}, a third party resolving directly on `REGISTRY` credits `escrow`
    ///      exclusively and {withdrawEth} (or `HuntCommitEscrow.withdrawEth`) works identically either way.
    function resolveCommit(address committer, bytes32 commitNonce) external nonReentrant {
        address escrow = _escrows[committer][commitNonce];
        if (escrow == address(0)) revert NoSuchCommit();

        bytes32 commitHash = _commits[escrow].commitHash;
        uint256 ethBefore = REGISTRY.ethCredits(escrow);
        REGISTRY.resolveCommit(BOND_ID, escrow, commitHash);
        uint256 refunded = REGISTRY.ethCredits(escrow) - ethBefore;

        emit CommitResolved(escrow, committer, commitNonce, commitHash, refunded);
    }

    /*//////////////////////////////////////////////////////////////
                             PULL CLAIMS
    //////////////////////////////////////////////////////////////*/

    /// @notice Pulls the full ERC-20 side-bounty pool to `to`. Callable once by `winner`.
    function claimBounty(address to) external nonReentrant {
        if (msg.sender != winner) revert NotWinner();
        if (bountyClaimed) revert BountyAlreadyClaimed();
        if (to == address(0)) revert ZeroAddress();
        if (to == address(this)) revert InvalidRecipient();

        uint256 amount = totalPledged;
        if (amount == 0) revert ZeroAmount();

        bountyClaimed = true;
        totalPledged = 0;
        _sendBounty(to, amount);
        emit BountyClaimed(msg.sender, to, amount);
    }

    /// @notice Pulls `amount` of the won bond vault shares directly from `REGISTRY` to `to`. Callable by `winner`.
    function claimRegistryShares(address to, uint256 amount) external nonReentrant {
        if (msg.sender != winner) revert NotWinner();
        if (to == address(0)) revert ZeroAddress();
        if (to == address(this) || to == winningEscrow) revert InvalidRecipient();
        if (amount == 0) revert ZeroAmount();

        uint256 bal = poolRegistryShares;
        if (amount > bal) revert InsufficientCredit();
        unchecked {
            poolRegistryShares = bal - amount;
        }

        HuntCommitEscrow(winningEscrow).withdrawShares(BOND_VAULT, to, amount);
        emit RegistrySharesClaimed(msg.sender, to, amount);
    }

    /// @notice Pulls `amount` of refunded commit-deposit ETH for `(msg.sender, commitNonce)` from `REGISTRY` to `to`.
    /// @dev `msg.sender` may also call `HuntCommitEscrow(escrow).withdrawEth(to, amount)` directly without this pool.
    function withdrawEth(bytes32 commitNonce, address to, uint256 amount) external nonReentrant {
        address escrow = _escrows[msg.sender][commitNonce];
        if (escrow == address(0)) revert NoSuchCommit();
        if (to == address(0)) revert ZeroAddress();
        if (to == address(this) || to == escrow) revert InvalidRecipient();
        if (amount == 0) revert ZeroAmount();
        if (amount > REGISTRY.ethCredits(escrow)) revert InsufficientCredit();

        HuntCommitEscrow(escrow).withdrawEth(to, amount);
        emit EthWithdrawn(msg.sender, escrow, to, amount);
    }

    /// @notice Refunds 100% of `msg.sender`'s pledged `BOUNTY_TOKEN` to `to` once the pool can no longer win.
    function refundPledge(address to) external nonReentrant {
        if (to == address(0)) revert ZeroAddress();
        if (to == address(this)) revert InvalidRecipient();
        if (!canRefund()) revert RefundNotAvailable();

        uint256 amount = pledges[msg.sender];
        if (amount == 0) revert NothingToRefund();

        pledges[msg.sender] = 0;
        totalPledged -= amount;
        _sendBounty(to, amount);
        emit PledgeRefunded(msg.sender, to, amount);
    }

    /*//////////////////////////////////////////////////////////////
                                  VIEWS
    //////////////////////////////////////////////////////////////*/

    /// @notice Counterfactual `CREATE2` address of the {HuntCommitEscrow} for `(committer, commitNonce)`.
    /// @dev Depends only on `(address(this), REGISTRY, BOND_ID, committer, commitNonce)`, never on `proof` or `salt`.
    function predictCommitter(address committer, bytes32 commitNonce) public view returns (address) {
        if (committer == address(0)) revert ZeroAddress();
        bytes32 create2Salt = keccak256(abi.encode(committer, commitNonce));
        bytes32 initCodeHash = keccak256(
            abi.encodePacked(type(HuntCommitEscrow).creationCode, abi.encode(REGISTRY, BOND_ID, committer))
        );
        return Create2.computeAddress(create2Salt, initCodeHash);
    }

    /// @notice Helper returning the registry commitment hash bound to `(BOND_ID, predictCommitter(...), proofDigest, salt)`.
    /// @dev Compute `proofDigest = keccak256(abi.encodePacked(salt, proof))` offline; never pass raw proofs to RPCs.
    function commitHashFor(address committer, bytes32 commitNonce, bytes32 proofDigest, bytes32 salt)
        external
        view
        returns (bytes32)
    {
        return REGISTRY.commitHashOf(BOND_ID, predictCommitter(committer, commitNonce), proofDigest, salt);
    }

    /// @notice Returns the deployed {HuntCommitEscrow} for `(committer, commitNonce)`, or `address(0)` if uncommitted.
    function escrowOf(address committer, bytes32 commitNonce) external view returns (address) {
        return _escrows[committer][commitNonce];
    }

    /// @notice Returns stored metadata for `(committer, commitNonce)` (`owner == address(0)` if uncommitted).
    function getPoolCommit(address committer, bytes32 commitNonce) external view returns (PoolCommit memory) {
        return _commits[_escrows[committer][commitNonce]];
    }

    /// @notice Returns current pullable ETH deposit credit on `REGISTRY` for `(committer, commitNonce)`.
    function ethCreditOf(address committer, bytes32 commitNonce) external view returns (uint256) {
        address escrow = _escrows[committer][commitNonce];
        return escrow == address(0) ? 0 : REGISTRY.ethCredits(escrow);
    }

    /// @notice True iff the pool can no longer win and pledgers may safely call {refundPledge}.
    /// @dev Mutually exclusive with a future successful {revealAndFalsify}: requires `winner == address(0)` and
    ///      either the target bond closed externally (`FALSIFIED` or `WITHDRAWN`), the target bond's verifier code
    ///      changed and `holdUntil` has strictly elapsed, or both `DEADLINE` and `holdUntil` have strictly elapsed.
    function canRefund() public view returns (bool) {
        if (winner != address(0)) return false;
        IPopperRegistry.Bond memory b = REGISTRY.getBond(BOND_ID);
        if (b.state == IPopperRegistry.BondState.FALSIFIED || b.state == IPopperRegistry.BondState.WITHDRAWN)
        {
            return true;
        }
        if (address(b.verifier).codehash != b.verifierCodehash && block.timestamp > holdUntil) {
            return true;
        }
        return block.timestamp > DEADLINE && block.timestamp > holdUntil;
    }

    /*//////////////////////////////////////////////////////////////
                                INTERNALS
    //////////////////////////////////////////////////////////////*/

    /// @dev Transfers `amount` of `BOUNTY_TOKEN` to `to` and requires an exact balance decrease on this contract.
    function _sendBounty(address to, uint256 amount) private {
        uint256 before_ = BOUNTY_TOKEN.balanceOf(address(this));
        BOUNTY_TOKEN.safeTransfer(to, amount);
        uint256 after_ = BOUNTY_TOKEN.balanceOf(address(this));
        if (after_ > before_ || before_ - after_ != amount) revert TokenTransferMismatch();
    }
}
