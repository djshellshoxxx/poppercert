// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IPopperRegistry} from "../src/interfaces/IPopperRegistry.sol";

/// @title HuntCommitEscrow
/// @notice Minimal, immutable, single-commit hunter escrow deployed deterministically by {HuntPool}.
/// @dev Gives every `(committer, commitNonce)` its own isolated `hunter` address on `PopperRegistry`, so
///      `REGISTRY.ethCredits(address(this))` and `REGISTRY.shareCredits(vault, address(this))` belong exclusively to
///      that single commit. External permissionless calls to `REGISTRY.resolveCommit` can never mix, steal, or lock
///      another committer's ETH deposit regardless of verifier breakage or resolution order.
///      Author: Popper protocol contributors. Licence: MIT.
contract HuntCommitEscrow {
    IPopperRegistry public immutable REGISTRY;
    uint256 public immutable BOND_ID;
    address public immutable POOL;
    address public immutable OWNER;

    bool public committed;

    error ZeroAddress();
    error InvalidRecipient();
    error Unauthorized();
    error AlreadyCommitted();

    constructor(IPopperRegistry registry_, uint256 bondId_, address owner_) {
        if (address(registry_) == address(0) || owner_ == address(0)) revert ZeroAddress();
        REGISTRY = registry_;
        BOND_ID = bondId_;
        POOL = msg.sender;
        OWNER = owner_;
    }

    modifier onlyPool() {
        if (msg.sender != POOL) revert Unauthorized();
        _;
    }

    /// @notice Posts a single commitment on `REGISTRY` as `address(this)`. Callable once by `POOL`.
    function commit(bytes32 commitHash) external payable onlyPool {
        if (committed) revert AlreadyCommitted();
        committed = true;
        REGISTRY.commitChallenge{value: msg.value}(BOND_ID, commitHash);
    }

    /// @notice Reveals `(proof, salt)` on `REGISTRY` as `address(this)`. Callable only by `POOL`.
    function revealAndFalsify(bytes calldata proof, bytes32 salt) external onlyPool {
        REGISTRY.revealAndFalsify(BOND_ID, proof, salt);
    }

    /// @notice Pulls won vault shares from `REGISTRY` to `to`. Callable only by `POOL`.
    function withdrawShares(address vault, address to, uint256 amount) external onlyPool {
        if (to == address(0)) revert ZeroAddress();
        if (to == address(this) || to == POOL) revert InvalidRecipient();
        REGISTRY.withdrawShares(vault, to, amount);
    }

    /// @notice Pulls refunded commit-deposit ETH from `REGISTRY` to `to`. Callable by `POOL` or directly by `OWNER`.
    function withdrawEth(address to, uint256 amount) external {
        if (msg.sender != POOL && msg.sender != OWNER) revert Unauthorized();
        if (to == address(0)) revert ZeroAddress();
        if (to == address(this) || to == POOL) revert InvalidRecipient();
        REGISTRY.withdrawEth(to, amount);
    }
}
