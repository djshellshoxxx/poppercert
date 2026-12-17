// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

import {IPopperRegistry} from "../src/interfaces/IPopperRegistry.sol";

/// @dev Minimal view slice for `PopperRegistry`'s timing constants (not part of `IPopperRegistry`).
interface IPopperRegistryTiming {
    function COMMIT_MATURITY() external view returns (uint40);
    function REVEAL_WINDOW() external view returns (uint40);
}

/// @title HuntPool
/// @notice Immutable, zero-admin, pull-based Adversarial Verification Syndicate / Side-Bounty Pool targeting a single
///         `(registry, bondId, bountyToken, deadline)` (SPEC sections 3.1 & 6, research A18(2)).
/// @dev Skeptics pledge ERC-20 side-bounty tokens to subsidise expensive off-chain falsification against `BOND_ID`.
///      Hunters route their commit-reveal through this contract so `address(this)` is the hunter bound in
///      `PopperRegistry` (D3/D8). The first committer whose reveal falsifies the bond wins:
///        - 100% of `totalPledged` in `BOUNTY_TOKEN` (pull via {claimBounty}),
///        - 100% of the slashed vault shares credited to this pool on `REGISTRY` (pull via {claimRegistryShares}), and
///        - their refunded commit deposit in ETH (pull via {withdrawEth}).
///      Key security invariants:
///        - No token, vault, or ETH transfers occur during {revealAndFalsify} (preserves core G2: a hostile vault
///          share token or bounty token cannot block a valid slash).
///        - Holdback (`holdUntil`, mirroring core D16): any commit posted at or before `DEADLINE` extends `holdUntil`
///          to cover its full maturity + reveal window, so pledgers cannot front-run refunds against a live commit.
///          Because new commits revert after `DEADLINE`, `holdUntil` is strictly bounded by
///          `DEADLINE + COMMIT_MATURITY + REVEAL_WINDOW`.
///        - External-resolution safety: even if a third party calls `REGISTRY.resolveCommit` directly for a commit
///          posted through this pool, {resolveCommit} reconciles the commit and credits the committer without
///          trapping ETH or violating `totalEthAccounted <= REGISTRY.ethCredits(address(this))`.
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
    /// @notice True once `winner` has pulled the ERC-20 side-bounty via {claimBounty}.
    bool public bountyClaimed;
    /// @notice Latest commit reveal deadline across commits posted through this pool (blocks early pledge refunds).
    uint40 public holdUntil;
    /// @notice Active ERC-20 side-bounty pool balance owed either to `winner` or back to pledgers on refund.
    uint256 public totalPledged;
    /// @notice Vault shares credited to this pool on `REGISTRY` when the pool won, remaining to be pulled by `winner`.
    uint256 public poolRegistryShares;
    /// @notice Sum of all outstanding `ethCredits[account]` owed by this pool (backed by `REGISTRY.ethCredits(this)`).
    uint256 public totalEthAccounted;

    /// @notice Individual pledger contributions in `BOUNTY_TOKEN`.
    mapping(address pledger => uint256) public pledges;
    /// @notice Pull-based ETH credit ledger for refunded commit deposits (pulled directly from `REGISTRY`).
    mapping(address account => uint256) public ethCredits;

    mapping(bytes32 commitHash => PoolCommit) private _commits;

    /*//////////////////////////////////////////////////////////////
                                  EVENTS
    //////////////////////////////////////////////////////////////*/

    event Pledged(address indexed pledger, uint256 amount);
    event PledgeRefunded(address indexed pledger, address indexed to, uint256 amount);
    event ChallengeCommitted(
        bytes32 indexed commitHash, address indexed committer, uint96 deposit, uint40 holdUntil
    );
    event PoolWon(
        address indexed winner,
        bytes32 indexed commitHash,
        uint256 registryShares,
        uint256 bountyAmount,
        uint256 ethRefunded
    );
    event CommitResolved(bytes32 indexed commitHash, address indexed committer, uint256 ethRefunded);
    event BountyClaimed(address indexed winner, address indexed to, uint256 amount);
    event RegistrySharesClaimed(address indexed winner, address indexed to, uint256 amount);
    event EthWithdrawn(address indexed account, address indexed to, uint256 amount);

    /*//////////////////////////////////////////////////////////////
                                  ERRORS
    //////////////////////////////////////////////////////////////*/

    error ZeroAddress();
    error InvalidRecipient();
    error NotAContract();
    error InvalidDeadline();
    error InvalidTiming();
    error BondNotOpen();
    error ZeroAmount();
    error AmountTooLarge();
    error DeadlinePassed();
    error AlreadyWon();
    error CommitExists();
    error NoSuchCommit();
    error NotCommitOwner();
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
    /// @dev Rejects fee-on-transfer or rebasing tokens whose received balance delta does not equal `amount`.
    function pledge(uint256 amount) external nonReentrant {
        if (winner != address(0)) revert AlreadyWon();
        if (block.timestamp > DEADLINE) revert DeadlinePassed();
        if (amount == 0) revert ZeroAmount();
        if (amount > MAX_AMOUNT || totalPledged + amount > MAX_AMOUNT) revert AmountTooLarge();

        IPopperRegistry.BondState st = REGISTRY.getBond(BOND_ID).state;
        if (st != IPopperRegistry.BondState.ACTIVE && st != IPopperRegistry.BondState.UNBONDING) {
            revert BondNotOpen();
        }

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

    /// @notice Step 1 of 2: posts `commitHash` on `REGISTRY` with `address(this)` as the bound hunter.
    /// @dev Compute `proofDigest = keccak256(abi.encodePacked(salt, proof))` and
    ///      `commitHash = commitHashFor(proofDigest, salt)` OFFLINE; never send `proof` to an RPC before reveal.
    ///      Extends `holdUntil` so pledgers cannot withdraw refunds while this commit's reveal window is live.
    function commitChallenge(bytes32 commitHash) external payable nonReentrant {
        if (winner != address(0)) revert AlreadyWon();
        if (block.timestamp > DEADLINE) revert DeadlinePassed();
        if (msg.value > type(uint96).max) revert AmountTooLarge();
        if (_commits[commitHash].owner != address(0)) revert CommitExists();

        uint40 now_ = uint40(block.timestamp);
        uint40 commitDeadline = now_ + COMMIT_MATURITY + REVEAL_WINDOW;
        uint40 nextHold = commitDeadline > holdUntil ? commitDeadline : holdUntil;

        _commits[commitHash] = PoolCommit({owner: msg.sender, deposit: uint96(msg.value), committedAt: now_});
        holdUntil = nextHold;

        REGISTRY.commitChallenge{value: msg.value}(BOND_ID, commitHash);
        emit ChallengeCommitted(commitHash, msg.sender, uint96(msg.value), nextHold);
    }

    /// @notice Step 2 of 2: reveals `proof` and `salt` for a commit posted by `msg.sender` through this pool.
    /// @dev Intentionally allowed after `DEADLINE` as long as the commit was posted at or before `DEADLINE` and is
    ///      still within its `REGISTRY` reveal window (protected by `holdUntil`). Makes zero token, vault, or ETH
    ///      transfers (preserves Popper core G2).
    function revealAndFalsify(bytes calldata proof, bytes32 salt) external nonReentrant {
        if (winner != address(0)) revert AlreadyWon();

        bytes32 proofDigest = keccak256(abi.encodePacked(salt, proof));
        bytes32 commitHash = REGISTRY.commitHashOf(BOND_ID, address(this), proofDigest, salt);
        PoolCommit memory c = _commits[commitHash];
        if (c.owner == address(0)) revert NoSuchCommit();
        if (c.owner != msg.sender) revert NotCommitOwner();

        delete _commits[commitHash];
        winner = msg.sender;

        uint256 sharesBefore = REGISTRY.shareCredits(BOND_VAULT, address(this));
        uint256 ethBefore = REGISTRY.ethCredits(address(this));

        REGISTRY.revealAndFalsify(BOND_ID, proof, salt);

        uint256 sharesWon = REGISTRY.shareCredits(BOND_VAULT, address(this)) - sharesBefore;
        uint256 ethRefunded = REGISTRY.ethCredits(address(this)) - ethBefore;

        poolRegistryShares += sharesWon;
        if (ethRefunded != 0) {
            ethCredits[msg.sender] += ethRefunded;
            totalEthAccounted += ethRefunded;
        }

        emit PoolWon(msg.sender, commitHash, sharesWon, totalPledged, ethRefunded);
    }

    /// @notice Permissionlessly resolves a finished commit posted through this pool and credits any ETH refund to its
    ///         original committer.
    /// @dev Handles both normal resolution (calling `REGISTRY.resolveCommit`) and the edge case where a third party
    ///      already invoked `REGISTRY.resolveCommit(BOND_ID, address(this), commitHash)` directly on the registry.
    function resolveCommit(bytes32 commitHash) external nonReentrant {
        PoolCommit memory c = _commits[commitHash];
        if (c.owner == address(0)) revert NoSuchCommit();

        delete _commits[commitHash];

        uint256 refunded = 0;
        IPopperRegistry.Commit memory rc = REGISTRY.getCommit(address(this), commitHash);
        if (rc.committedAt != 0) {
            uint256 ethBefore = REGISTRY.ethCredits(address(this));
            REGISTRY.resolveCommit(BOND_ID, address(this), commitHash);
            refunded = REGISTRY.ethCredits(address(this)) - ethBefore;
        } else {
            IPopperRegistry.Bond memory b = REGISTRY.getBond(BOND_ID);
            uint256 commitDeadline =
                uint256(c.committedAt) + uint256(COMMIT_MATURITY) + uint256(REVEAL_WINDOW);
            bool closedInWindow = b.closedAt != 0 && b.closedAt <= commitDeadline;
            bool verifierBroken = address(b.verifier).codehash != b.verifierCodehash;
            if (closedInWindow || verifierBroken) {
                uint256 regBal = REGISTRY.ethCredits(address(this));
                uint256 available = regBal > totalEthAccounted ? regBal - totalEthAccounted : 0;
                if (available >= c.deposit) {
                    refunded = c.deposit;
                }
            }
        }

        if (refunded != 0) {
            ethCredits[c.owner] += refunded;
            totalEthAccounted += refunded;
        }
        emit CommitResolved(commitHash, c.owner, refunded);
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
        _sendBounty(to, amount);
        emit BountyClaimed(msg.sender, to, amount);
    }

    /// @notice Pulls `amount` of the won bond vault shares directly from `REGISTRY` to `to`. Callable by `winner`.
    function claimRegistryShares(address to, uint256 amount) external nonReentrant {
        if (msg.sender != winner) revert NotWinner();
        if (to == address(0)) revert ZeroAddress();
        if (to == address(this)) revert InvalidRecipient();
        if (amount == 0) revert ZeroAmount();

        uint256 bal = poolRegistryShares;
        if (amount > bal) revert InsufficientCredit();
        unchecked {
            poolRegistryShares = bal - amount;
        }

        REGISTRY.withdrawShares(BOND_VAULT, to, amount);
        emit RegistrySharesClaimed(msg.sender, to, amount);
    }

    /// @notice Pulls `amount` of `msg.sender`'s refunded commit-deposit ETH directly from `REGISTRY` to `to`.
    function withdrawEth(address to, uint256 amount) external nonReentrant {
        if (to == address(0)) revert ZeroAddress();
        if (to == address(this)) revert InvalidRecipient();
        if (amount == 0) revert ZeroAmount();

        uint256 bal = ethCredits[msg.sender];
        if (amount > bal) revert InsufficientCredit();
        unchecked {
            ethCredits[msg.sender] = bal - amount;
            totalEthAccounted -= amount;
        }

        REGISTRY.withdrawEth(to, amount);
        emit EthWithdrawn(msg.sender, to, amount);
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

    /// @notice Returns the committer who posted `commitHash` through this pool (`address(0)` if none or resolved).
    function commitOwner(bytes32 commitHash) external view returns (address) {
        return _commits[commitHash].owner;
    }

    /// @notice Returns full stored metadata for a pending commit posted through this pool.
    function getPoolCommit(bytes32 commitHash) external view returns (PoolCommit memory) {
        return _commits[commitHash];
    }

    /// @notice Helper returning the registry commitment hash bound to `(BOND_ID, address(this), proofDigest, salt)`.
    /// @dev Compute `proofDigest = keccak256(abi.encodePacked(salt, proof))` offline; never pass raw proofs to RPCs.
    function commitHashFor(bytes32 proofDigest, bytes32 salt) external view returns (bytes32) {
        return REGISTRY.commitHashOf(BOND_ID, address(this), proofDigest, salt);
    }

    /// @notice True iff the pool can no longer win and pledgers may safely call {refundPledge}.
    /// @dev Mutually exclusive with a future successful {revealAndFalsify}: requires `winner == address(0)` and
    ///      either the target bond closed externally (`FALSIFIED` or `WITHDRAWN`), or both `DEADLINE` and `holdUntil`
    ///      have strictly elapsed.
    function canRefund() public view returns (bool) {
        if (winner != address(0)) return false;
        IPopperRegistry.BondState st = REGISTRY.getBond(BOND_ID).state;
        if (st == IPopperRegistry.BondState.FALSIFIED || st == IPopperRegistry.BondState.WITHDRAWN) {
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
