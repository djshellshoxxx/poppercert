// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

import {IFalsifier} from "../src/interfaces/IFalsifier.sol";
import {IPopperRegistry} from "../src/interfaces/IPopperRegistry.sol";
import {SafeCalls} from "../src/libraries/SafeCalls.sol";

/// @title RegistrySolvencyFalsifier
/// @notice Design section 11b dogfood solvency verifier: proves a `PopperRegistry` is insolvent in either
///         (1) a pinned ERC-4626 vault's shares (`sum(bond.shares) + sum(shareCredits) > vault.balanceOf(registry)`),
///         or (2) native ETH (`sum(live commit deposits) + sum(ethCredits) > registry.balance`).
/// @dev Immutable, stateless, zero-admin, zero storage, zero forbidden opcodes (`CREATE`, `CREATE2`, `CALLCODE`,
///      `DELEGATECALL`, `SELFDESTRUCT`).
///      `claimParams` = canonical `abi.encode(address registry, address vault)` (exact 64 bytes, clean address words,
///      `registry != address(0)` with `registry.code.length > 0`, and `vault == address(0)` for ETH-only solvency OR
///      `vault.code.length > 0` for both share and ETH solvency). Pinning `vault` inside `claimParams` prevents an
///      attacker from supplying a malicious fake vault to falsely slash a dogfood bond.
///      `proof` = canonical ABI encoding of one of two witness formats:
///        - `KIND_SHARE_INSOLVENCY = 1` (requires `vault != address(0)`):
///            `abi.encode(uint8(1), uint256[] bondIds, address[] creditHolders)`
///            with `1 <= bondIds.length + creditHolders.length <= MAX_WITNESS_ITEMS`, strictly ascending `bondIds`
///            (`bondIds[0] >= 1`), strictly ascending `creditHolders`, and every `bondId` belonging to `vault`.
///        - `KIND_ETH_INSOLVENCY = 2` (allowed for any valid `claimParams`):
///            `abi.encode(uint8(2), CommitRef[] commits, address[] creditHolders)`
///            with `1 <= commits.length + creditHolders.length <= MAX_WITNESS_ITEMS`, strictly ascending `(hunter,
///            commitHash)` in `commits`, and strictly ascending `creditHolders`. Resolved commits (`committedAt == 0`)
///            contribute 0 rather than failing the witness, so resolving a commit during a hunter's maturity window
///            cannot grief an in-flight proof whose remaining items + `ethCredits` still exceed `registry.balance`.
///      FAIL-CLOSED: malformed `claimParams`, malformed/non-canonical/unsorted/duplicate `proof`, failed registry view
///      calls, or a reverting / gas-burning / return-bombing `vault.balanceOf(registry)` return `false` without
///      reverting (except `SafeCalls.InsufficientGas` if the caller itself starves `gasleft()` below `BALANCE_CALL_GAS`).
///      CAVEATS:
///        - For `vault != address(0)`, share solvency assumes the pinned vault does not unilaterally rebase down or
///          confiscate the registry's share balance; only pin vetted, non-rebasing ERC-4626 vaults.
///        - For `KIND_ETH_INSOLVENCY` on a dogfood bond hosted by the *same* `PopperRegistry`, a commit's `commitHash`
///          depends on `proof`, so `proof` cannot reference the revealing commit itself; the hunter's own reveal
///          `commitDepositWei` therefore sits in `registry.balance` during `isFalsified`, meaning an ETH shortfall
///          must exceed the dogfood bond's `commitDepositWei` (use `MIN_COMMIT_DEPOSIT` on dogfood bonds). Share
///          insolvency has no such floor because commits post ETH rather than vault shares.
///      Author: Popper protocol contributors. Licence: MIT.
contract RegistrySolvencyFalsifier is IFalsifier {
    /*//////////////////////////////////////////////////////////////
                                 TYPES
    //////////////////////////////////////////////////////////////*/

    /// @notice Reference to a pending challenge commitment in `IPopperRegistry`.
    struct CommitRef {
        address hunter;
        bytes32 commitHash;
    }

    /*//////////////////////////////////////////////////////////////
                               CONSTANTS
    //////////////////////////////////////////////////////////////*/

    /// @notice Proof kind for ERC-4626 share-ledger insolvency on the pinned `(registry, vault)`.
    uint8 public constant KIND_SHARE_INSOLVENCY = 1;

    /// @notice Proof kind for native-ETH commit/credit-ledger insolvency on the pinned `registry`.
    uint8 public constant KIND_ETH_INSOLVENCY = 2;

    /// @notice Maximum combined witness entries per proof (`bondIds.length + creditHolders.length` or
    ///         `commits.length + creditHolders.length`). Bounds loop work inside `PopperRegistry.VERIFIER_GAS`.
    uint256 public constant MAX_WITNESS_ITEMS = 64;

    /// @notice Gas cap forwarded to `vault.balanceOf(registry)` via {SafeCalls.staticWord}.
    uint256 public constant BALANCE_CALL_GAS = 50_000;

    /*//////////////////////////////////////////////////////////////
                               VERIFIER
    //////////////////////////////////////////////////////////////*/

    /// @inheritdoc IFalsifier
    function isFalsified(bytes calldata claimParams, bytes calldata proof) external view returns (bool) {
        (bool ok, address registry, address vault) = _parseClaimParams(claimParams);
        if (!ok || proof.length < 160) return false;

        uint256 kind = uint256(bytes32(proof[0:32]));
        if (kind == KIND_SHARE_INSOLVENCY) {
            if (vault == address(0)) return false;
            return _verifyShareInsolvency(registry, vault, proof);
        }
        if (kind == KIND_ETH_INSOLVENCY) {
            return _verifyEthInsolvency(registry, proof);
        }
        return false;
    }

    /// @notice Client lint: true iff `claimParams` is the exact canonical 64-byte `abi.encode(registry, vault)` with
    ///         clean address words, `registry` deployed (`code.length > 0`), and `vault` either `address(0)` or
    ///         deployed (`code.length > 0`). Uses the exact same gate as {isFalsified}; never reverts.
    function validateClaim(bytes calldata claimParams) external view returns (bool ok) {
        (ok,,) = _parseClaimParams(claimParams);
    }

    /*//////////////////////////////////////////////////////////////
                               INTERNALS
    //////////////////////////////////////////////////////////////*/

    /// @dev Single acceptance gate shared by {validateClaim} and {isFalsified}. Rejects non-64-byte inputs, dirty
    ///      upper 12 bytes in either address word, zero/EOA `registry`, and non-zero EOA `vault`.
    function _parseClaimParams(bytes calldata claimParams)
        private
        view
        returns (bool ok, address registry, address vault)
    {
        if (claimParams.length != 64) return (false, address(0), address(0));

        uint256 regWord = uint256(bytes32(claimParams[0:32]));
        if (regWord == 0 || regWord > type(uint160).max) return (false, address(0), address(0));

        uint256 vaultWord = uint256(bytes32(claimParams[32:64]));
        if (vaultWord > type(uint160).max) return (false, address(0), address(0));

        // Bounds checked above (`regWord <= type(uint160).max`).
        // forge-lint: disable-next-line(unsafe-typecast)
        registry = address(uint160(regWord));
        if (registry.code.length == 0) return (false, address(0), address(0));

        // Bounds checked above (`vaultWord <= type(uint160).max`).
        // forge-lint: disable-next-line(unsafe-typecast)
        vault = address(uint160(vaultWord));
        if (vault != address(0) && vault.code.length == 0) return (false, address(0), address(0));

        return (true, registry, vault);
    }

    /// @dev Verifies a canonical `KIND_SHARE_INSOLVENCY` witness against `vault.balanceOf(registry)`.
    function _verifyShareInsolvency(address registry, address vault, bytes calldata proof)
        private
        view
        returns (bool)
    {
        (bool layoutOk, uint256 bondCount, uint256 holdersStart, uint256 holderCount) =
            _validateShareProofLayout(proof);
        if (!layoutOk) return false;

        // Read actual vault holdings first via bounded SafeCalls so hostile vaults fail closed immediately and
        // `BALANCE_CALL_GAS` always has full headroom before the registry read loops.
        (bool balOk, uint256 actualBalance) =
            SafeCalls.staticWord(vault, abi.encodeCall(IERC20.balanceOf, (registry)), BALANCE_CALL_GAS);
        if (!balOk) return false;

        (bool ok, uint256 totalLiabilities, bool overflowed) =
            _sumBondShares(IPopperRegistry(registry), vault, proof, bondCount);
        if (!ok) return false;

        (ok, totalLiabilities, overflowed) = _sumShareCredits(
            IPopperRegistry(registry), vault, proof, holdersStart, holderCount, totalLiabilities, overflowed
        );
        if (!ok) return false;

        return overflowed || totalLiabilities > actualBalance;
    }

    function _sumBondShares(IPopperRegistry reg, address vault, bytes calldata proof, uint256 bondCount)
        private
        view
        returns (bool ok, uint256 total, bool overflowed)
    {
        for (uint256 i; i < bondCount; ++i) {
            uint256 off = 128 + i * 32;
            uint256 bondId = uint256(bytes32(proof[off:off + 32]));
            try reg.getBond(bondId) returns (IPopperRegistry.Bond memory b) {
                if (address(b.vault) != vault) return (false, 0, false);
                (total, overflowed) = _addLiability(total, overflowed, b.shares);
            } catch {
                return (false, 0, false);
            }
        }
        return (true, total, overflowed);
    }

    function _sumShareCredits(
        IPopperRegistry reg,
        address vault,
        bytes calldata proof,
        uint256 holdersStart,
        uint256 holderCount,
        uint256 total,
        bool overflowed
    ) private view returns (bool ok, uint256 newTotal, bool newOverflowed) {
        newTotal = total;
        newOverflowed = overflowed;
        for (uint256 i; i < holderCount; ++i) {
            uint256 off = holdersStart + i * 32;
            address holder = address(uint160(uint256(bytes32(proof[off:off + 32]))));
            try reg.shareCredits(vault, holder) returns (uint256 credit) {
                (newTotal, newOverflowed) = _addLiability(newTotal, newOverflowed, credit);
            } catch {
                return (false, 0, false);
            }
        }
        return (true, newTotal, newOverflowed);
    }

    /// @dev Verifies a canonical `KIND_ETH_INSOLVENCY` witness against `registry.balance`.
    function _verifyEthInsolvency(address registry, bytes calldata proof) private view returns (bool) {
        (bool layoutOk, uint256 commitCount, uint256 holdersStart, uint256 holderCount) =
            _validateEthProofLayout(proof);
        if (!layoutOk) return false;

        (bool ok, uint256 totalLiabilities, bool overflowed) =
            _sumCommitDeposits(IPopperRegistry(registry), proof, commitCount);
        if (!ok) return false;

        (ok, totalLiabilities, overflowed) = _sumEthCredits(
            IPopperRegistry(registry), proof, holdersStart, holderCount, totalLiabilities, overflowed
        );
        if (!ok) return false;

        return overflowed || totalLiabilities > registry.balance;
    }

    function _sumCommitDeposits(IPopperRegistry reg, bytes calldata proof, uint256 commitCount)
        private
        view
        returns (bool ok, uint256 total, bool overflowed)
    {
        for (uint256 i; i < commitCount; ++i) {
            uint256 off = 128 + i * 64;
            address hunter = address(uint160(uint256(bytes32(proof[off:off + 32]))));
            bytes32 commitHash = bytes32(proof[off + 32:off + 64]);
            try reg.getCommit(hunter, commitHash) returns (IPopperRegistry.Commit memory c) {
                if (c.committedAt != 0) {
                    (total, overflowed) = _addLiability(total, overflowed, uint256(c.deposit));
                }
            } catch {
                return (false, 0, false);
            }
        }
        return (true, total, overflowed);
    }

    function _sumEthCredits(
        IPopperRegistry reg,
        bytes calldata proof,
        uint256 holdersStart,
        uint256 holderCount,
        uint256 total,
        bool overflowed
    ) private view returns (bool ok, uint256 newTotal, bool newOverflowed) {
        newTotal = total;
        newOverflowed = overflowed;
        for (uint256 i; i < holderCount; ++i) {
            uint256 off = holdersStart + i * 32;
            address holder = address(uint160(uint256(bytes32(proof[off:off + 32]))));
            try reg.ethCredits(holder) returns (uint256 credit) {
                (newTotal, newOverflowed) = _addLiability(newTotal, newOverflowed, credit);
            } catch {
                return (false, 0, false);
            }
        }
        return (true, newTotal, newOverflowed);
    }

    /// @dev Hand-validates exact canonical `abi.encode(uint8(1), uint256[] bondIds, address[] creditHolders)` layout,
    ///      item bounds, strictly ascending `bondIds` (`>= 1`), and strictly ascending clean `creditHolders`.
    function _validateShareProofLayout(bytes calldata proof)
        private
        pure
        returns (bool ok, uint256 bondCount, uint256 holdersStart, uint256 holderCount)
    {
        if (uint256(bytes32(proof[32:64])) != 96) return (false, 0, 0, 0);

        bondCount = uint256(bytes32(proof[96:128]));
        if (bondCount > MAX_WITNESS_ITEMS) return (false, 0, 0, 0);

        uint256 holdersOffset = 128 + bondCount * 32;
        if (uint256(bytes32(proof[64:96])) != holdersOffset) return (false, 0, 0, 0);
        if (proof.length < holdersOffset + 32) return (false, 0, 0, 0);

        holderCount = uint256(bytes32(proof[holdersOffset:holdersOffset + 32]));
        if (holderCount > MAX_WITNESS_ITEMS - bondCount || bondCount + holderCount == 0) {
            return (false, 0, 0, 0);
        }

        holdersStart = holdersOffset + 32;
        if (proof.length != holdersStart + holderCount * 32) return (false, 0, 0, 0);

        uint256 prevBondId = 0;
        for (uint256 i; i < bondCount; ++i) {
            uint256 off = 128 + i * 32;
            uint256 bondId = uint256(bytes32(proof[off:off + 32]));
            if (bondId <= prevBondId) return (false, 0, 0, 0);
            prevBondId = bondId;
        }

        if (!_validateSortedAddresses(proof, holdersStart, holderCount)) return (false, 0, 0, 0);

        return (true, bondCount, holdersStart, holderCount);
    }

    /// @dev Hand-validates exact canonical `abi.encode(uint8(2), CommitRef[] commits, address[] creditHolders)` layout,
    ///      item bounds, strictly ascending `(hunter, commitHash)` with clean `hunter` words, and strictly ascending
    ///      clean `creditHolders`.
    function _validateEthProofLayout(bytes calldata proof)
        private
        pure
        returns (bool ok, uint256 commitCount, uint256 holdersStart, uint256 holderCount)
    {
        if (uint256(bytes32(proof[32:64])) != 96) return (false, 0, 0, 0);

        commitCount = uint256(bytes32(proof[96:128]));
        if (commitCount > MAX_WITNESS_ITEMS) return (false, 0, 0, 0);

        uint256 holdersOffset = 128 + commitCount * 64;
        if (uint256(bytes32(proof[64:96])) != holdersOffset) return (false, 0, 0, 0);
        if (proof.length < holdersOffset + 32) return (false, 0, 0, 0);

        holderCount = uint256(bytes32(proof[holdersOffset:holdersOffset + 32]));
        if (holderCount > MAX_WITNESS_ITEMS - commitCount || commitCount + holderCount == 0) {
            return (false, 0, 0, 0);
        }

        holdersStart = holdersOffset + 32;
        if (proof.length != holdersStart + holderCount * 32) return (false, 0, 0, 0);

        uint256 prevHunter = 0;
        bytes32 prevHash = bytes32(0);
        for (uint256 i; i < commitCount; ++i) {
            uint256 off = 128 + i * 64;
            uint256 hunterWord = uint256(bytes32(proof[off:off + 32]));
            if (hunterWord > type(uint160).max) return (false, 0, 0, 0);
            bytes32 commitHash = bytes32(proof[off + 32:off + 64]);
            if (i != 0 && (hunterWord < prevHunter || (hunterWord == prevHunter && commitHash <= prevHash))) {
                return (false, 0, 0, 0);
            }
            prevHunter = hunterWord;
            prevHash = commitHash;
        }

        if (!_validateSortedAddresses(proof, holdersStart, holderCount)) return (false, 0, 0, 0);

        return (true, commitCount, holdersStart, holderCount);
    }

    /// @dev Verifies `count` ABI-encoded `address` words starting at `start` have zero upper 12 bytes and are strictly
    ///      ascending.
    function _validateSortedAddresses(bytes calldata proof, uint256 start, uint256 count)
        private
        pure
        returns (bool)
    {
        uint256 prev = 0;
        for (uint256 i; i < count; ++i) {
            uint256 off = start + i * 32;
            uint256 word = uint256(bytes32(proof[off:off + 32]));
            if (word > type(uint160).max) return false;
            if (i != 0 && word <= prev) return false;
            prev = word;
        }
        return true;
    }

    /// @dev Overflow-sticky addition: if the exact mathematical sum exceeds `type(uint256).max`, `nextOverflowed` latches
    ///      to `true` (which is strictly greater than any `uint256` balance).
    function _addLiability(uint256 acc, bool overflowed, uint256 addend)
        private
        pure
        returns (uint256 next, bool nextOverflowed)
    {
        unchecked {
            next = acc + addend;
            nextOverflowed = overflowed || next < acc;
        }
    }
}
