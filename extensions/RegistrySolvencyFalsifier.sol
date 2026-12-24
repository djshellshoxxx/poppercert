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
/// @dev Immutable, stateless, zero-admin, zero storage, zero forbidden opcodes (`CREATE`, `CREATE2`, `CALL`,
///      `CALLCODE`, `DELEGATECALL`, `SELFDESTRUCT`, `SLOAD`, `SSTORE`, `TLOAD`, `TSTORE`).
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
///      FAIL-CLOSED: malformed `claimParams`, malformed/non-canonical/unsorted/duplicate `proof`, reverting / empty /
///      truncated / malformed / dirty-bit / gas-burning / return-bombing registry views (via scratch-space raw
///      `STATICCALL`s), or a hostile `vault.balanceOf(registry)` (via `SafeCalls.staticWord`) return `false` without
///      reverting (except `SafeCalls.InsufficientGas` if the caller itself starves `gasleft()` below the
///      `BALANCE_CALL_GAS` gas floor).
///      CAVEATS & RESIDUALS (read before deploying a dogfood bond):
///        - Witness gas ceiling under `PopperRegistry.VERIFIER_GAS = 300_000` (measured cold on Shanghai, solc 0.8.28):
///          each compact-`claimParams` `getBond` costs ~32k gas incremental (`1B`: ~45k, `8B`: ~270k), a single max
///          `MAX_CLAIM_PARAMS = 2048`B bond costs ~183k gas, `shareCredits` / `ethCredits` cost ~4.0k-4.2k gas each
///          (`0B+64C`: ~284k, `0C+64E`: ~265k), and `getCommit` costs ~7.5k gas each (`8C+8E`: ~100k). Inside
///          `VERIFIER_GAS = 300_000`, cold witnesses fit up to 8 compact bonds, 1 max-2048B bond, `4B + 12C` (~191k),
///          all 64 share or ETH credit holders, or ~30-35 commits+credits. `MAX_WITNESS_ITEMS = 64` bounds credit-heavy
///          and off-chain witnesses, NOT arbitrary 64-bond witnesses.
///        - Un-witnessable tail & 2x2048B-bond OOG residual on busy vaults: because a witness can only sum entries
///          fitting inside `VERIFIER_GAS`, if a vault holds >8 compact active bonds or >=2 bonds with max 2048B
///          `claimParams` (2 × 2048B bonds OOG a 300k verifier frame), any shortfall smaller than the omitted tail
///          cannot be proved in a single reveal.
///        - Commit-maturity balance-padding residual: during `COMMIT_MATURITY` (10 min), a defender watching the
///          mempool or `ChallengeCommitted` event can defeat a frozen witness without donating or restoring solvency
///          by creating a new liability outside the hunter's committed proof: calling `createBond` on the same `vault`
///          with `shortfall + 1` shares (Share mode; recoverable via `initiateUnbond`/`settle` after `unbondingPeriod`),
///          or posting `commitChallenge{value: shortfall + 1}` from a fresh burner on a self-owned dummy bond (ETH
///          mode; refundable via `resolveCommit`/`withdrawEth`). This raises `registry`'s balance above the frozen
///          witness's `totalLiabilities` so reveal reverts `NotFalsified()` at only temporary capital-lockup + gas
///          cost. Consequently, this verifier detects shortfalls exceeding the omitted tail plus defending liquidity,
///          not arbitrary small deficits on crowded vaults, and only for a witness built by the rule below.
///        - Liability migration (WITNESS-BUILDING RULE): permissionless calls that cost only gas move liabilities out
///          of a frozen witness while the registry is still short. `skimYield` moves bond shares to
///          `shareCredits[FEE_SINK]`; `settle` moves a whole UNBONDING bond past its timelock to its claimant's
///          credit; `revealAndFalsify` moves a listed bond to the revealing hunter, `FEE_SINK` and `BURN_ADDRESS`;
///          `resolveCommit` moves a commit deposit to its hunter's or `BURN_ADDRESS`'s ETH credit. A witness that
///          lists only today's non-zero items can therefore fail even on a large shortfall. ALWAYS add as
///          `creditHolders`, even at zero credit (accepted, ~4k gas each): `FEE_SINK`, `BURN_ADDRESS`, the claimant of
///          every listed bond (UNBONDING ones first) and hunters with a live commit on one; in ETH mode
///          `BURN_ADDRESS` and the hunter of every listed commit.
///        - Public witness: the proof is built from public state, so the blinded commitment (design D23) hides
///          nothing. Anyone, the claimant's own burner included, can keep a mature commit standing on a predictable
///          witness while the registry is solvent (one deposit per 24 h 10 min) and reveal first when a shortfall
///          appears. The bond is still slashed, but the hunter who found the shortfall gets nothing. A hunter who
///          wants the reward must keep such a commit standing itself.
///        - Correlated collateral: if the dogfood bond is itself collateralised in the `vault` of its `claimParams`,
///          the hunter's prize is a credit on the insolvent ledger, paid first come, first served and worth nothing
///          after a total loss. Collateralise it in a different, uncorrelated vault.
///        - ETH-mode commit-deposit floor: on a dogfood bond hosted by the *same* `PopperRegistry`, a commit's
///          `commitHash` depends on `proof`, so `proof` cannot reference the revealing commit itself; the hunter's own
///          `commitDepositWei` sits in `registry.balance` during `isFalsified`, so an ETH shortfall must exceed the
///          dogfood bond's `commitDepositWei` (deploy dogfood bonds with `commitDepositWei = MIN_COMMIT_DEPOSIT`).
///          Share insolvency has no such floor because commits post ETH rather than vault shares.
///        - Vault trust & gas budget: `vault.balanceOf(registry)` is capped at `BALANCE_CALL_GAS = 50_000` (sufficient
///          for standard ERC-20/ERC-4626 vaults, not exotic proxy chains exceeding 50k gas), and share solvency assumes
///          the pinned vault does not unilaterally rebase down or confiscate the registry's share balance.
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
    ///         `commits.length + creditHolders.length`). Caps loop work for credit-heavy witnesses and direct
    ///         off-chain calls; bond-heavy witnesses hit `PopperRegistry.VERIFIER_GAS = 300_000` well below 64 items
    ///         (see contract NatSpec caveats for exact cold-gas capacities).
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
    /// @dev LINT GAP: `true` does not mean `registry` is a `PopperRegistry`. Any contract passes (a token, the vault,
    ///      this verifier), and a claim that names one can never be falsified. Compare the decoded `registry` with the
    ///      registry that holds the bond.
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
        (bool ok, uint256 holdersStart) = _validateShareProofLayout(proof);
        if (!ok) return false;

        // Read actual vault holdings first via bounded SafeCalls so hostile vaults fail closed immediately and
        // `BALANCE_CALL_GAS` always has full headroom before the registry read loops.
        uint256 actualBalance;
        (ok, actualBalance) =
            SafeCalls.staticWord(vault, abi.encodeCall(IERC20.balanceOf, (registry)), BALANCE_CALL_GAS);
        if (!ok) return false;

        uint256 bondTotal;
        bool bondOver;
        (ok, bondTotal, bondOver) = _sumBondShares(registry, vault, proof[128:holdersStart - 32]);
        if (!ok) return false;

        uint256 credTotal;
        bool credOver;
        (ok, credTotal, credOver) = _sumShareCredits(registry, vault, proof[holdersStart:]);
        if (!ok) return false;

        (uint256 totalLiabilities, bool overflowed) =
            _addLiability(bondTotal, bondOver || credOver, credTotal);
        return overflowed || totalLiabilities > actualBalance;
    }

    function _sumBondShares(address registry, address vault, bytes calldata bondIdsData)
        private
        view
        returns (bool ok, uint256 total, bool overflowed)
    {
        uint256 len = bondIdsData.length;
        for (uint256 off; off < len; off += 32) {
            uint256 bondId = uint256(bytes32(bondIdsData[off:off + 32]));
            (bool callOk, uint256 shares) = _staticBondVaultAndShares(registry, bondId, vault);
            if (!callOk) return (false, 0, false);
            (total, overflowed) = _addLiability(total, overflowed, shares);
        }
        return (true, total, overflowed);
    }

    function _sumShareCredits(address registry, address vault, bytes calldata holdersData)
        private
        view
        returns (bool ok, uint256 total, bool overflowed)
    {
        uint256 len = holdersData.length;
        for (uint256 off; off < len; off += 32) {
            address holder = address(uint160(uint256(bytes32(holdersData[off:off + 32]))));
            (bool callOk, uint256 credit) = _staticShareCredits(registry, vault, holder);
            if (!callOk) return (false, 0, false);
            (total, overflowed) = _addLiability(total, overflowed, credit);
        }
        return (true, total, overflowed);
    }

    /// @dev Verifies a canonical `KIND_ETH_INSOLVENCY` witness against `registry.balance`.
    function _verifyEthInsolvency(address registry, bytes calldata proof) private view returns (bool) {
        (bool ok, uint256 holdersStart) = _validateEthProofLayout(proof);
        if (!ok) return false;

        uint256 commitTotal;
        bool commitOver;
        (ok, commitTotal, commitOver) = _sumCommitDeposits(registry, proof[128:holdersStart - 32]);
        if (!ok) return false;

        uint256 credTotal;
        bool credOver;
        (ok, credTotal, credOver) = _sumEthCredits(registry, proof[holdersStart:]);
        if (!ok) return false;

        (uint256 totalLiabilities, bool overflowed) =
            _addLiability(commitTotal, commitOver || credOver, credTotal);
        return overflowed || totalLiabilities > registry.balance;
    }

    function _sumCommitDeposits(address registry, bytes calldata commitsData)
        private
        view
        returns (bool ok, uint256 total, bool overflowed)
    {
        uint256 len = commitsData.length;
        for (uint256 off; off < len; off += 64) {
            address hunter = address(uint160(uint256(bytes32(commitsData[off:off + 32]))));
            bytes32 commitHash = bytes32(commitsData[off + 32:off + 64]);
            (bool callOk, uint96 deposit, uint40 committedAt) = _staticCommit(registry, hunter, commitHash);
            if (!callOk) return (false, 0, false);
            if (committedAt != 0) {
                (total, overflowed) = _addLiability(total, overflowed, uint256(deposit));
            }
        }
        return (true, total, overflowed);
    }

    function _sumEthCredits(address registry, bytes calldata holdersData)
        private
        view
        returns (bool ok, uint256 total, bool overflowed)
    {
        uint256 len = holdersData.length;
        for (uint256 off; off < len; off += 32) {
            address holder = address(uint160(uint256(bytes32(holdersData[off:off + 32]))));
            (bool callOk, uint256 credit) = _staticEthCredits(registry, holder);
            if (!callOk) return (false, 0, false);
            (total, overflowed) = _addLiability(total, overflowed, credit);
        }
        return (true, total, overflowed);
    }

    /*//////////////////////////////////////////////////////////////
                  SCRATCH-SPACE RAW STATICCALL HELPERS
    //////////////////////////////////////////////////////////////*/

    /// @dev Memory-safe bounded-scratch STATICCALL for `IPopperRegistry.getBond(bondId)`.
    ///      Never copies or allocates `returndatasize()` (return-bomb safe), never reverts on empty/short/malformed/
    ///      dirty returns, and strictly validates the ABI tuple envelope, `BondState` enum range (`<= WITHDRAWN`),
    ///      canonical `claimParams` offset/length, and clean `vault` address match before returning `b.shares`.
    function _staticBondVaultAndShares(address reg, uint256 bondId, address expectedVault)
        private
        view
        returns (bool ok, uint256 shares)
    {
        uint256 rsize;
        {
            bytes4 sel = IPopperRegistry.getBond.selector;
            assembly ("memory-safe") {
                mstore(0x00, sel)
                mstore(0x04, bondId)
                ok := staticcall(gas(), reg, 0x00, 0x24, 0x00, 0x00)
                rsize := returndatasize()
            }
        }
        if (!ok || rsize < 0x300) return (false, 0);

        uint256 claimLen;
        {
            uint256 outerOff;
            uint256 stateWord;
            uint256 claimOff;
            assembly ("memory-safe") {
                // 0x000: outer tuple offset (0x20); 0x040: BondState enum (0..4).
                returndatacopy(0x00, 0x00, 0x20)
                outerOff := mload(0x00)
                returndatacopy(0x20, 0x40, 0x20)
                stateWord := mload(0x20)
                // 0x2c0: claimParams offset (0x2c0); 0x2e0: claimParams.length.
                returndatacopy(0x00, 0x2c0, 0x40)
                claimOff := mload(0x00)
                claimLen := mload(0x20)
            }
            if (
                outerOff != 0x20 || stateWord > uint256(IPopperRegistry.BondState.WITHDRAWN)
                    || claimOff != 0x2c0
            ) {
                return (false, 0);
            }
        }

        unchecked {
            uint256 tailAvail = rsize - 0x300;
            if (claimLen > tailAvail) return (false, 0);
            uint256 paddedLen = (claimLen + 31) & ~uint256(31);
            if (tailAvail != paddedLen) return (false, 0);
        }

        uint256 vaultWord;
        assembly ("memory-safe") {
            // Field 11 (0x180): vault address word; field 17 (0x240): shares word.
            returndatacopy(0x00, 0x180, 0x20)
            vaultWord := mload(0x00)
            returndatacopy(0x20, 0x240, 0x20)
            shares := mload(0x20)
        }

        if (vaultWord != uint256(uint160(expectedVault))) return (false, 0);
        return (true, shares);
    }

    /// @dev Memory-safe scratch-space STATICCALL for `IPopperRegistry.shareCredits(vault, account)`.
    function _staticShareCredits(address reg, address vault, address account)
        private
        view
        returns (bool ok, uint256 credits)
    {
        bytes4 sel = IPopperRegistry.shareCredits.selector;
        assembly ("memory-safe") {
            let ptr := mload(0x40)
            mstore(ptr, sel)
            mstore(add(ptr, 0x04), vault)
            mstore(add(ptr, 0x24), account)
            ok := staticcall(gas(), reg, ptr, 0x44, 0x00, 0x20)
            if iszero(eq(returndatasize(), 0x20)) { ok := 0 }
            if ok { credits := mload(0x00) }
        }
    }

    /// @dev Memory-safe scratch-space STATICCALL for `IPopperRegistry.ethCredits(account)`.
    function _staticEthCredits(address reg, address account) private view returns (bool ok, uint256 credits) {
        bytes4 sel = IPopperRegistry.ethCredits.selector;
        assembly ("memory-safe") {
            mstore(0x00, sel)
            mstore(0x04, account)
            ok := staticcall(gas(), reg, 0x00, 0x24, 0x00, 0x20)
            if iszero(eq(returndatasize(), 0x20)) { ok := 0 }
            if ok { credits := mload(0x00) }
        }
    }

    /// @dev Memory-safe scratch-space STATICCALL for `IPopperRegistry.getCommit(hunter, commitHash)`.
    ///      Strictly checks `returndatasize() == 0x60` and clean `uint96 deposit` / `uint40 committedAt` words.
    function _staticCommit(address reg, address hunter, bytes32 commitHash)
        private
        view
        returns (bool ok, uint96 deposit, uint40 committedAt)
    {
        uint256 rsize;
        {
            bytes4 sel = IPopperRegistry.getCommit.selector;
            assembly ("memory-safe") {
                let ptr := mload(0x40)
                mstore(ptr, sel)
                mstore(add(ptr, 0x04), hunter)
                mstore(add(ptr, 0x24), commitHash)
                ok := staticcall(gas(), reg, ptr, 0x44, 0x00, 0x00)
                rsize := returndatasize()
            }
        }
        if (!ok || rsize != 0x60) return (false, 0, 0);

        uint256 depositWord;
        uint256 committedAtWord;
        assembly ("memory-safe") {
            // Word 1 (0x20): deposit (uint96); Word 2 (0x40): committedAt (uint40).
            returndatacopy(0x00, 0x20, 0x40)
            depositWord := mload(0x00)
            committedAtWord := mload(0x20)
        }
        if (depositWord > type(uint96).max || committedAtWord > type(uint40).max) {
            return (false, 0, 0);
        }

        // Bounds checked above (`depositWord <= type(uint96).max`, `committedAtWord <= type(uint40).max`).
        // forge-lint: disable-next-line(unsafe-typecast)
        deposit = uint96(depositWord);
        // forge-lint: disable-next-line(unsafe-typecast)
        committedAt = uint40(committedAtWord);
        return (true, deposit, committedAt);
    }

    /*//////////////////////////////////////////////////////////////
                       CANONICAL PROOF PARSERS
    //////////////////////////////////////////////////////////////*/

    /// @dev Hand-validates exact canonical `abi.encode(uint8(1), uint256[] bondIds, address[] creditHolders)` layout,
    ///      item bounds, strictly ascending `bondIds` (`>= 1`), and strictly ascending clean `creditHolders`.
    function _validateShareProofLayout(bytes calldata proof)
        private
        pure
        returns (bool ok, uint256 holdersStart)
    {
        if (uint256(bytes32(proof[32:64])) != 96) return (false, 0);

        uint256 bondCount = uint256(bytes32(proof[96:128]));
        if (bondCount > MAX_WITNESS_ITEMS) return (false, 0);

        uint256 holdersOffset = 128 + bondCount * 32;
        if (uint256(bytes32(proof[64:96])) != holdersOffset) return (false, 0);
        if (proof.length < holdersOffset + 32) return (false, 0);

        uint256 holderCount = uint256(bytes32(proof[holdersOffset:holdersOffset + 32]));
        if (holderCount > MAX_WITNESS_ITEMS - bondCount || bondCount + holderCount == 0) {
            return (false, 0);
        }

        holdersStart = holdersOffset + 32;
        if (proof.length != holdersStart + holderCount * 32) return (false, 0);

        uint256 prevBondId = 0;
        for (uint256 i; i < bondCount; ++i) {
            uint256 off = 128 + i * 32;
            uint256 bondId = uint256(bytes32(proof[off:off + 32]));
            if (bondId <= prevBondId) return (false, 0);
            prevBondId = bondId;
        }

        if (!_validateSortedAddresses(proof, holdersStart, holderCount)) return (false, 0);

        return (true, holdersStart);
    }

    /// @dev Hand-validates exact canonical `abi.encode(uint8(2), CommitRef[] commits, address[] creditHolders)` layout,
    ///      item bounds, strictly ascending `(hunter, commitHash)` with clean `hunter` words, and strictly ascending
    ///      clean `creditHolders`.
    function _validateEthProofLayout(bytes calldata proof)
        private
        pure
        returns (bool ok, uint256 holdersStart)
    {
        if (uint256(bytes32(proof[32:64])) != 96) return (false, 0);

        uint256 commitCount = uint256(bytes32(proof[96:128]));
        if (commitCount > MAX_WITNESS_ITEMS) return (false, 0);

        uint256 holdersOffset = 128 + commitCount * 64;
        if (uint256(bytes32(proof[64:96])) != holdersOffset) return (false, 0);
        if (proof.length < holdersOffset + 32) return (false, 0);

        uint256 holderCount = uint256(bytes32(proof[holdersOffset:holdersOffset + 32]));
        if (holderCount > MAX_WITNESS_ITEMS - commitCount || commitCount + holderCount == 0) {
            return (false, 0);
        }

        holdersStart = holdersOffset + 32;
        if (proof.length != holdersStart + holderCount * 32) return (false, 0);

        uint256 prevHunter = 0;
        bytes32 prevHash = bytes32(0);
        for (uint256 i; i < commitCount; ++i) {
            uint256 off = 128 + i * 64;
            uint256 hunterWord = uint256(bytes32(proof[off:off + 32]));
            if (hunterWord > type(uint160).max) return (false, 0);
            bytes32 commitHash = bytes32(proof[off + 32:off + 64]);
            if (i != 0 && (hunterWord < prevHunter || (hunterWord == prevHunter && commitHash <= prevHash))) {
                return (false, 0);
            }
            prevHunter = hunterWord;
            prevHash = commitHash;
        }

        if (!_validateSortedAddresses(proof, holdersStart, holderCount)) return (false, 0);

        return (true, holdersStart);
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
