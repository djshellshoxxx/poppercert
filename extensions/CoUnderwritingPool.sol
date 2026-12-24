// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC4626} from "@openzeppelin/contracts/interfaces/IERC4626.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

import {IFalsifier} from "../src/interfaces/IFalsifier.sol";
import {IPopperRegistry} from "../src/interfaces/IPopperRegistry.sol";

/// @dev Minimal view slice for `PopperRegistry`'s creation bounds (not part of `IPopperRegistry`).
interface IPopperRegistryBounds {
    function MAX_TRANCHE_BPS() external view returns (uint16);
    function MIN_UNBONDING() external view returns (uint40);
    function MAX_UNBONDING() external view returns (uint40);
    function MIN_COMMIT_DEPOSIT() external view returns (uint256);
    function MAX_COMMIT_DEPOSIT() external view returns (uint256);
}

/// @title CoUnderwritingPool
/// @notice Immutable, zero-admin, pull-based senior/junior co-underwriting pool that posts a single Standing
///         Falsification Bond on `PopperRegistry` (SPEC section 6, design D1).
/// @dev A `SPONSOR` funds a first-loss junior tranche (`sponsorFirstLoss >= MIN_FIRST_LOSS`) plus an upfront
///      `premiumAssets` stream (`>= MIN_PREMIUM`) paid to co-underwriters. Permissionless co-underwriters
///      deposit senior collateral up to `MAX_UNDERWRITER_ASSETS` until `FUNDING_DEADLINE` and can take it back with
///      {withdrawUnderwriting} until the bond is launched. The claim identity (`VERIFIER`,
///      `CLAIM_PARAMS_HASH = keccak256(claimParams)`, `SPEC_HASH`) is pinned at construction so the sponsor
///      cannot swap the risk profile before calling {launchBond}. Once the sponsor launches the bond,
///      the pool itself becomes `b.claimant` on `REGISTRY` with combined capital
///      `sponsorFirstLoss + totalUnderwritten`.
///      At settlement:
///        - `WITHDRAWN`: shares returned by `REGISTRY` are distributed senior-first by **vault share count**
///          (NOT asset-per-share value). Underwriters receive up to their pro-rata share of `initialBondShares`
///          (rounded up, capped at `initialBondShares`), plus their pro-rata share of any surplus shares above
///          `initialBondShares` (rounded down), plus 100% of `premiumAssets` pro-rata. The sponsor receives the
///          residual shares.
///        - `FALSIFIED`: the bond shares are slashed by the hunter on `REGISTRY`; underwriters recover 100% of
///          `premiumAssets` pro-rata and zero shares; the sponsor receives zero.
///        - Sponsor-only bond (`totalUnderwritten == 0`): `premiumAssets` is refunded to the sponsor on either
///          `WITHDRAWN` or `FALSIFIED`.
///        - `CANCELED` (funding deadline passed without launch): everyone pulls 100% of their deposited assets.
///      Key security invariants and caveats:
///        - Zero admin, owner, pause, upgradeability, or protocol fees.
///        - All mutators are `nonReentrant` and follow CEI; all payouts are strictly pull-based.
///        - `underwriterSharePool + sponsorSharePayout == returnedShares` always holds after `SETTLED_WITHDRAWN`,
///          and floored pro-rata claims never exceed the finalized pool balances.
///        - Seniority is denominated in **vault share count**, NOT asset-per-share value: the sponsor's first-loss
///          share fraction absorbs yield-skim fee shares and any share-count shortfall below `initialBondShares`;
///          standard ERC-4626 asset-per-share drawdowns (e.g., bad debt lowering `convertToAssets`) are borne
///          pro-rata by share holders. On `PopperRegistry` the skim fee is the ONLY shortfall a withdrawn bond of
///          this pool can show, so the first-loss tranche covers neither vault losses nor a slash.
///        - A slash costs underwriters 100% of their principal; they keep only the premium.
///        - Insider-provable verifiers (e.g. `CanaryPreimage`, `KeyCompromise`, `SignedRelease`) still allow a
///          malicious sponsor holding the secret/key to self-slash through a burner address. The sponsor then
///          recovers `1 - SLASH_FEE_BPS - TRANCHE_BPS` of the WHOLE bond, underwriters' principal included.
///        - {launchBond} does not check whether the claim is already falsified. If it turns false during `FUNDING`,
///          {withdrawUnderwriting} saves an underwriter only if it is mined before the sponsor's launch. A sponsor
///          who learns first, or who sees the withdrawal pending, can still launch, falsify the bond through a
///          burner and take the principal of everyone still in, with any verifier whose proof it can produce. The
///          exit helps those who watch the claim; whoever leaves first leaves the loss to the others.
///          `minUnderwritten` makes this race free for such a sponsor: set to the stake it targets, it lets the
///          launch through while that stake is in and, once the stake has left, reverts it at the cost of gas.
///        - Before launch a stake is no commitment. Any underwriter, the sponsor in its own underwriter role
///          included, can show a large stake and take it back just ahead of {launchBond}. `minUnderwritten` turns
///          that into a revert but cannot prevent it: someone who joins and leaves again can make one launch after
///          another fail, for gas. The sponsor's first loss and premium stay locked meanwhile, until launch or
///          cancellation, so underwriters hold the better hand if they ask for a larger premium.
///        - `premiumAssets` is a lump sum split over `totalUnderwritten`, however small that is. With
///          `minUnderwritten == 0`, one base unit deposited just before {launchBond}, or left behind by a large
///          stake that withdrew just before it, takes the whole premium of an otherwise sponsor-only pool. With or
///          without a premium it also takes up to one whole vault share from the sponsor (rounding, see below).
///        - `minUnderwritten` is a floor and nothing else: the bond may launch with exactly that much, the sponsor's
///          own stake counts towards it, and it cannot express "nobody but me". A sponsor launching alone with a
///          premium defends against dust by calling {underwrite} itself (its stake dilutes the dust).
///        - A stake's part of the premium is known only at launch. Count on no more than
///          `premiumAssets * stake / MAX_UNDERWRITER_ASSETS`: anyone, the sponsor included, can fill the cap just
///          before the launch, and {underwrite} has no counterpart to `minUnderwritten`.
///        - Filling `MAX_UNDERWRITER_ASSETS` and leaving again costs only gas and the temporary use of the capital,
///          so anyone who has it can shut other underwriters out for as long as they like, up to the launch.
///        - `FUNDING_DEADLINE` is at most `MAX_FUNDING_PERIOD` after deployment. That bounds how long the sponsor's
///          money can wait for a launch or a cancellation, not the time after a launch: `TERM_SECONDS`, the
///          unbonding period and any holdback come on top, and there is no exit during them.
///        - {launchBond} bonds 100% of deposits. If `VAULT` cannot take that much, launch reverts until capacity
///          frees up, underwriters leave or `FUNDING_DEADLINE` passes. Anyone can cause this by depositing into
///          `VAULT` or here, and can take a deposit made here back afterwards.
///        - The sum of the `Underwritten` events is not the current total: subtract `UnderwritingWithdrawn`, or read
///          `totalUnderwritten` and `underwrites`. {previewUnderwriterClaim} shows nothing during `FUNDING`.
///        - The underwriters' part is rounded up to a whole share, then each claim is rounded down and the remainder
///          stays in the pool for good. An underwriter who is alone with a stake worth less than one share is paid
///          one whole share, at the sponsor's expense; beside other underwriters such a stake may be paid none.
///          That matters only when one share is worth a lot, as after a donation to a (nearly) empty `VAULT`; the
///          sponsor alone chooses the `minShares` that would catch it.
///        - Direct third-party `REGISTRY.topUp()` shares pushing `returnedShares > initialBondShares` are shared
///          pro-rata with underwriters.
///        - `finalize()` pulls shares via `REGISTRY.withdrawShares`, so a paused or blocklisting `VAULT`
///          temporarily delays `premiumAssets` claims alongside share claims.
///        - `launchBond` accepts caller-supplied `minShares` (allowing up to `PopperRegistry.MAX_DEPOSIT_LOSS_BPS`
///          entry loss). It counts the shares of the whole deposit: quoted for the total on display, a small
///          withdrawal makes the launch revert (`SlippageExceeded`) although `minUnderwritten` is met. Quote it for
///          `sponsorFirstLoss + minUnderwritten`; it is then a loose price bound for a larger total. At exact
///          `MAX_AMOUNT`, vault rounding upward by 1 wei can revert `AmountTooLarge` until `cancelFunding()`.
///        - Separate {claimUnderwriter} and {claimSponsor} entry points allow the sponsor to also participate as
///          a co-underwriter without claim ambiguity.
///        - Token support: fee-on-transfer and rebasing ERC-20 tokens are unsupported for `ASSET` and `VAULT`
///          shares. Transfer-time fees are rejected via exact balance-diff verification; off-transfer rebasing
///          tokens can desynchronise tracked balances and must not be used.
///      Author: Popper protocol contributors. Licence: MIT.
contract CoUnderwritingPool is ReentrancyGuard {
    using SafeERC20 for IERC20;

    /*//////////////////////////////////////////////////////////////
                                  TYPES
    //////////////////////////////////////////////////////////////*/

    enum PoolState {
        FUNDING,
        BONDED,
        UNBONDING,
        SETTLED_WITHDRAWN,
        SETTLED_FALSIFIED,
        CANCELED
    }

    struct PoolConfig {
        IPopperRegistry registry;
        IERC4626 vault;
        address sponsor;
        IFalsifier verifier;
        bytes32 claimParamsHash;
        bytes32 specHash;
        uint256 minFirstLoss;
        uint256 maxUnderwriterAssets;
        uint256 minPremium;
        uint40 fundingDeadline;
        uint40 termSeconds;
        uint16 trancheBps;
        uint40 unbondingPeriod;
        uint96 commitDepositWei;
    }

    /*//////////////////////////////////////////////////////////////
                                CONSTANTS
    //////////////////////////////////////////////////////////////*/

    /// @notice Hard ceiling on tracked asset amounts to match `PopperRegistry.MAX_AMOUNT` and prevent overflow.
    uint256 public constant MAX_AMOUNT = type(uint128).max;

    /// @notice Hard ceiling on `TERM_SECONDS` (10 years) to prevent indefinite lockups without sponsor action.
    uint40 public constant MAX_TERM_SECONDS = 3650 days;

    /// @notice Hard ceiling on the time from deployment to `FUNDING_DEADLINE`: no funding phase is open-ended.
    uint40 public constant MAX_FUNDING_PERIOD = 180 days;

    /*//////////////////////////////////////////////////////////////
                               IMMUTABLES
    //////////////////////////////////////////////////////////////*/

    IPopperRegistry public immutable REGISTRY;
    IERC4626 public immutable VAULT;
    IERC20 public immutable ASSET;
    address public immutable SPONSOR;
    IFalsifier public immutable VERIFIER;
    bytes32 public immutable CLAIM_PARAMS_HASH;
    bytes32 public immutable SPEC_HASH;
    uint256 public immutable MIN_FIRST_LOSS;
    uint256 public immutable MAX_UNDERWRITER_ASSETS;
    uint256 public immutable MIN_PREMIUM;
    uint40 public immutable FUNDING_DEADLINE;
    uint40 public immutable TERM_SECONDS;
    uint16 public immutable TRANCHE_BPS;
    uint40 public immutable UNBONDING_PERIOD;
    uint96 public immutable COMMIT_DEPOSIT_WEI;

    /*//////////////////////////////////////////////////////////////
                                 STORAGE
    //////////////////////////////////////////////////////////////*/

    PoolState public state;
    uint256 public bondId;
    uint40 public launchedAt;
    uint256 public initialBondShares;
    uint256 public sponsorFirstLoss;
    uint256 public premiumAssets;
    uint256 public totalUnderwritten;
    uint256 public totalBondedAssets;
    uint256 public underwriterSharePool;
    uint256 public sponsorSharePayout;
    uint256 public sponsorPremiumRefund;
    bool public sponsorClaimed;

    mapping(address underwriter => uint256) public underwrites;
    mapping(address underwriter => bool) public claimed;

    /*//////////////////////////////////////////////////////////////
                                  EVENTS
    //////////////////////////////////////////////////////////////*/

    event SponsorFunded(uint256 firstLoss, uint256 premium);
    event Underwritten(address indexed underwriter, uint256 assets);
    event UnderwritingWithdrawn(address indexed underwriter, address indexed to, uint256 assets);
    event FundingCanceled();
    event BondLaunched(uint256 indexed bondId, uint256 bondedAssets, uint256 initialShares);
    event UnbondingInitiated(uint256 indexed bondId, address indexed caller);
    event Finalized(
        PoolState indexed finalState, uint256 returnedShares, uint256 underwriterShares, uint256 sponsorShares
    );
    event UnderwriterClaimed(
        address indexed underwriter, address indexed to, uint256 sharesOut, uint256 assetOut
    );
    event SponsorClaimed(address indexed to, uint256 sharesOut, uint256 assetOut);

    /*//////////////////////////////////////////////////////////////
                                  ERRORS
    //////////////////////////////////////////////////////////////*/

    error ZeroAddress();
    error InvalidRecipient();
    error NotAContract();
    error AssetIsVault();
    error ZeroAmount();
    error AmountTooLarge();
    error CapExceeded();
    error DelegatedVerifier();
    error InvalidDeadline();
    error InvalidTerm();
    error TrancheOutOfRange();
    error UnbondingPeriodOutOfRange();
    error CommitDepositOutOfRange();
    error NotSponsor();
    error WrongState();
    error DeadlinePassed();
    error FundingActive();
    error InsufficientFirstLoss();
    error InsufficientPremium();
    error InsufficientUnderwriting();
    error InsufficientStake();
    error VerifierMismatch();
    error ClaimParamsMismatch();
    error SpecHashMismatch();
    error ZeroShares();
    error UnauthorizedOrTermActive();
    error NotFinalizable();
    error AlreadyClaimed();
    error NothingToClaim();
    error TokenTransferMismatch();

    /*//////////////////////////////////////////////////////////////
                               CONSTRUCTOR
    //////////////////////////////////////////////////////////////*/

    constructor(PoolConfig memory cfg) {
        if (
            address(cfg.registry) == address(0) || address(cfg.vault) == address(0)
                || cfg.sponsor == address(0) || address(cfg.verifier) == address(0)
        ) {
            revert ZeroAddress();
        }
        if (
            address(cfg.registry).code.length == 0 || address(cfg.vault).code.length == 0
                || address(cfg.verifier).code.length == 0
        ) {
            revert NotAContract();
        }
        // `createBond` refuses such a verifier, so the pool could take deposits but never launch.
        if (_isDelegated(address(cfg.verifier))) revert DelegatedVerifier();

        address asset_ = cfg.vault.asset();
        if (asset_ == address(0)) revert ZeroAddress();
        if (asset_ == address(cfg.vault)) revert AssetIsVault();
        if (asset_.code.length == 0) revert NotAContract();

        if (cfg.minFirstLoss == 0 || cfg.maxUnderwriterAssets == 0) revert ZeroAmount();
        if (
            cfg.minFirstLoss > MAX_AMOUNT || cfg.maxUnderwriterAssets > MAX_AMOUNT
                || cfg.minPremium > MAX_AMOUNT
        ) {
            revert AmountTooLarge();
        }
        if (cfg.minFirstLoss + cfg.maxUnderwriterAssets > MAX_AMOUNT) revert AmountTooLarge();

        if (
            cfg.fundingDeadline <= block.timestamp
                || cfg.fundingDeadline > block.timestamp + MAX_FUNDING_PERIOD
        ) {
            revert InvalidDeadline();
        }
        if (cfg.termSeconds == 0 || cfg.termSeconds > MAX_TERM_SECONDS) revert InvalidTerm();

        IPopperRegistryBounds bounds = IPopperRegistryBounds(address(cfg.registry));
        if (cfg.trancheBps > bounds.MAX_TRANCHE_BPS()) revert TrancheOutOfRange();
        if (cfg.unbondingPeriod < bounds.MIN_UNBONDING() || cfg.unbondingPeriod > bounds.MAX_UNBONDING()) {
            revert UnbondingPeriodOutOfRange();
        }
        if (
            cfg.commitDepositWei < bounds.MIN_COMMIT_DEPOSIT()
                || cfg.commitDepositWei > bounds.MAX_COMMIT_DEPOSIT()
        ) {
            revert CommitDepositOutOfRange();
        }

        REGISTRY = cfg.registry;
        VAULT = cfg.vault;
        ASSET = IERC20(asset_);
        SPONSOR = cfg.sponsor;
        VERIFIER = cfg.verifier;
        CLAIM_PARAMS_HASH = cfg.claimParamsHash;
        SPEC_HASH = cfg.specHash;
        MIN_FIRST_LOSS = cfg.minFirstLoss;
        MAX_UNDERWRITER_ASSETS = cfg.maxUnderwriterAssets;
        MIN_PREMIUM = cfg.minPremium;
        FUNDING_DEADLINE = cfg.fundingDeadline;
        TERM_SECONDS = cfg.termSeconds;
        TRANCHE_BPS = cfg.trancheBps;
        UNBONDING_PERIOD = cfg.unbondingPeriod;
        COMMIT_DEPOSIT_WEI = cfg.commitDepositWei;
    }

    /*//////////////////////////////////////////////////////////////
                                 FUNDING
    //////////////////////////////////////////////////////////////*/

    /// @notice Deposits sponsor first-loss capital and/or upfront underwriter premium while `FUNDING`.
    function fundSponsor(uint256 firstLoss, uint256 premium) external nonReentrant {
        if (msg.sender != SPONSOR) revert NotSponsor();
        if (state != PoolState.FUNDING) revert WrongState();
        if (block.timestamp > FUNDING_DEADLINE) revert DeadlinePassed();
        if (firstLoss == 0 && premium == 0) revert ZeroAmount();
        if (firstLoss > MAX_AMOUNT || premium > MAX_AMOUNT) revert AmountTooLarge();

        uint256 newFirstLoss = sponsorFirstLoss + firstLoss;
        uint256 newPremium = premiumAssets + premium;
        if (
            newFirstLoss > MAX_AMOUNT || newPremium > MAX_AMOUNT
                || newFirstLoss + totalUnderwritten > MAX_AMOUNT
        ) {
            revert AmountTooLarge();
        }

        sponsorFirstLoss = newFirstLoss;
        premiumAssets = newPremium;

        _safeTransferFromExact(ASSET, msg.sender, firstLoss + premium);
        emit SponsorFunded(firstLoss, premium);
    }

    /// @notice Permissionlessly deposits senior co-underwriting collateral while `FUNDING`.
    function underwrite(uint256 assets) external nonReentrant {
        if (state != PoolState.FUNDING) revert WrongState();
        if (block.timestamp > FUNDING_DEADLINE) revert DeadlinePassed();
        if (assets == 0) revert ZeroAmount();
        if (assets > MAX_AMOUNT) revert AmountTooLarge();

        uint256 newTotalUnderwritten = totalUnderwritten + assets;
        if (newTotalUnderwritten > MAX_UNDERWRITER_ASSETS) revert CapExceeded();
        if (sponsorFirstLoss + newTotalUnderwritten > MAX_AMOUNT) revert AmountTooLarge();

        underwrites[msg.sender] += assets;
        totalUnderwritten = newTotalUnderwritten;

        _safeTransferFromExact(ASSET, msg.sender, assets);
        emit Underwritten(msg.sender, assets);
    }

    /// @notice Returns `assets` of `msg.sender`'s own stake to `to` while `FUNDING`: part of it or all of it.
    /// @dev Also open after `FUNDING_DEADLINE` until somebody calls {cancelFunding}: a launch is impossible by then,
    ///      so nobody is harmed. Once canceled, {claimUnderwriter} pays the same amount instead. Calls `ASSET` only,
    ///      so neither the sponsor nor `VAULT` nor `REGISTRY` can stand in the way. The sponsor's first loss and
    ///      premium cannot leave through it.
    function withdrawUnderwriting(uint256 assets, address to) external nonReentrant {
        if (to == address(0)) revert ZeroAddress();
        if (to == address(this)) revert InvalidRecipient();
        if (state != PoolState.FUNDING) revert WrongState();
        if (assets == 0) revert ZeroAmount();

        uint256 stake = underwrites[msg.sender];
        if (assets > stake) revert InsufficientStake();

        underwrites[msg.sender] = stake - assets;
        totalUnderwritten -= assets;

        _safeTransferExact(ASSET, to, assets);
        emit UnderwritingWithdrawn(msg.sender, to, assets);
    }

    /// @notice Permissionlessly cancels the pool once `FUNDING_DEADLINE` has strictly elapsed without launch.
    function cancelFunding() external nonReentrant {
        if (state != PoolState.FUNDING) revert WrongState();
        if (block.timestamp <= FUNDING_DEADLINE) revert FundingActive();

        state = PoolState.CANCELED;
        emit FundingCanceled();
    }

    /*//////////////////////////////////////////////////////////////
                             BOND LIFECYCLE
    //////////////////////////////////////////////////////////////*/

    /// @notice Launches the Standing Falsification Bond on `REGISTRY` with pooled collateral.
    /// @dev Restricted to `SPONSOR` at or before `FUNDING_DEADLINE` once `sponsorFirstLoss >= MIN_FIRST_LOSS`,
    ///      `premiumAssets >= MIN_PREMIUM`, and `(verifier, keccak256(claimParams), specHash)` match the
    ///      constructor-pinned immutables.
    /// @param minShares Least vault shares for the whole deposit. Quote it for `sponsorFirstLoss + minUnderwritten`,
    ///        not for the total on display, which underwriters can still reduce.
    /// @param minUnderwritten Least `totalUnderwritten` the sponsor accepts; below it the call reverts
    ///        {InsufficientUnderwriting} before any external call. `0` accepts any amount: a dust deposit may then
    ///        collect the whole premium. Set it to what the premium is meant to buy.
    function launchBond(
        IFalsifier verifier,
        bytes calldata claimParams,
        bytes32 specHash,
        string calldata uri,
        uint256 minShares,
        uint256 minUnderwritten
    ) external nonReentrant returns (uint256 id) {
        if (msg.sender != SPONSOR) revert NotSponsor();
        if (state != PoolState.FUNDING) revert WrongState();
        if (block.timestamp > FUNDING_DEADLINE) revert DeadlinePassed();
        if (verifier != VERIFIER) revert VerifierMismatch();
        if (keccak256(claimParams) != CLAIM_PARAMS_HASH) revert ClaimParamsMismatch();
        if (specHash != SPEC_HASH) revert SpecHashMismatch();

        uint256 firstLoss = sponsorFirstLoss;
        if (firstLoss < MIN_FIRST_LOSS) revert InsufficientFirstLoss();
        if (premiumAssets < MIN_PREMIUM) revert InsufficientPremium();
        if (totalUnderwritten < minUnderwritten) revert InsufficientUnderwriting();

        uint256 bonded = firstLoss + totalUnderwritten;
        state = PoolState.BONDED;
        launchedAt = uint40(block.timestamp);
        totalBondedAssets = bonded;

        ASSET.forceApprove(address(REGISTRY), bonded);
        id = REGISTRY.createBond(
            IPopperRegistry.CreateParams({
                vault: VAULT,
                verifier: verifier,
                claimParams: claimParams,
                specHash: specHash,
                uri: uri,
                unbondingPeriod: UNBONDING_PERIOD,
                trancheBps: TRANCHE_BPS,
                commitDepositWei: COMMIT_DEPOSIT_WEI,
                assets: bonded,
                minShares: minShares
            })
        );
        ASSET.forceApprove(address(REGISTRY), 0);

        IPopperRegistry.Bond memory b = REGISTRY.getBond(id);
        if (b.shares == 0) revert ZeroShares();

        bondId = id;
        initialBondShares = b.shares;

        emit BondLaunched(id, bonded, b.shares);
    }

    /// @notice Initiates unbonding on `REGISTRY`. Callable anytime by `SPONSOR`, or permissionlessly once
    ///         `TERM_SECONDS` has elapsed since launch.
    function initiateUnbond() external nonReentrant {
        if (state != PoolState.BONDED) revert WrongState();
        if (msg.sender != SPONSOR && block.timestamp < uint256(launchedAt) + uint256(TERM_SECONDS)) {
            revert UnauthorizedOrTermActive();
        }

        state = PoolState.UNBONDING;
        REGISTRY.initiateUnbond(bondId);
        emit UnbondingInitiated(bondId, msg.sender);
    }

    /// @notice Permissionlessly settles (if ready) and finalizes the pool outcome using a senior-first waterfall.
    /// @dev Transitions from either `BONDED` or `UNBONDING` into `SETTLED_FALSIFIED` or `SETTLED_WITHDRAWN`.
    function finalize() external nonReentrant {
        PoolState st = state;
        if (st != PoolState.BONDED && st != PoolState.UNBONDING) revert WrongState();

        uint256 id = bondId;
        IPopperRegistry.Bond memory b = REGISTRY.getBond(id);

        if (b.state == IPopperRegistry.BondState.FALSIFIED) {
            state = PoolState.SETTLED_FALSIFIED;
            if (totalUnderwritten == 0) {
                sponsorPremiumRefund = premiumAssets;
            }
            emit Finalized(PoolState.SETTLED_FALSIFIED, 0, 0, 0);
            return;
        }

        if (
            b.state == IPopperRegistry.BondState.UNBONDING && block.timestamp > b.unbondReadyAt
                && block.timestamp > b.holdUntil
        ) {
            // Write terminal state before calling `REGISTRY.settle` (CEI; reverts roll back if not WITHDRAWN).
            state = PoolState.SETTLED_WITHDRAWN;
            REGISTRY.settle(id);
            b = REGISTRY.getBond(id);
            if (b.state != IPopperRegistry.BondState.WITHDRAWN) revert NotFinalizable();
        } else if (b.state == IPopperRegistry.BondState.WITHDRAWN) {
            state = PoolState.SETTLED_WITHDRAWN;
        } else {
            revert NotFinalizable();
        }

        uint256 credited = REGISTRY.shareCredits(address(VAULT), address(this));
        uint256 returnedShares = credited > 0 ? _pullSharesFromRegistry(credited) : 0;

        uint256 uwAssets = totalUnderwritten;
        if (uwAssets == 0) {
            underwriterSharePool = 0;
            sponsorSharePayout = returnedShares;
            sponsorPremiumRefund = premiumAssets;
        } else {
            uint256 initShares = initialBondShares;
            uint256 bonded = totalBondedAssets;
            uint256 rawSenior = Math.mulDiv(initShares, uwAssets, bonded, Math.Rounding.Ceil);
            uint256 seniorCap = rawSenior > initShares ? initShares : rawSenior;
            uint256 senior = returnedShares < seniorCap ? returnedShares : seniorCap;
            uint256 surplusShares = returnedShares > initShares ? returnedShares - initShares : 0;
            uint256 uwSurplus =
                surplusShares > 0 ? Math.mulDiv(surplusShares, uwAssets, bonded, Math.Rounding.Floor) : 0;
            // Guaranteed <= returnedShares: if surplusShares > 0 then returnedShares > initShares >= senior.
            uint256 uwTotal = senior + uwSurplus;
            underwriterSharePool = uwTotal;
            sponsorSharePayout = returnedShares - uwTotal;
        }

        emit Finalized(PoolState.SETTLED_WITHDRAWN, returnedShares, underwriterSharePool, sponsorSharePayout);
    }

    /*//////////////////////////////////////////////////////////////
                              PULL CLAIMS
    //////////////////////////////////////////////////////////////*/

    /// @notice Pulls `msg.sender`'s underwriter payout (vault shares and/or asset refund/premium) to `to`.
    function claimUnderwriter(address to) external nonReentrant {
        if (to == address(0)) revert ZeroAddress();
        if (to == address(this)) revert InvalidRecipient();

        PoolState st = state;
        if (
            st != PoolState.CANCELED && st != PoolState.SETTLED_WITHDRAWN && st != PoolState.SETTLED_FALSIFIED
        ) {
            revert WrongState();
        }
        if (claimed[msg.sender]) revert AlreadyClaimed();

        uint256 stake = underwrites[msg.sender];
        if (stake == 0) revert NothingToClaim();

        claimed[msg.sender] = true;

        uint256 sharesOut = 0;
        uint256 assetOut = 0;
        if (st == PoolState.CANCELED) {
            assetOut = stake;
        } else if (st == PoolState.SETTLED_WITHDRAWN) {
            sharesOut = Math.mulDiv(underwriterSharePool, stake, totalUnderwritten, Math.Rounding.Floor);
            assetOut = Math.mulDiv(premiumAssets, stake, totalUnderwritten, Math.Rounding.Floor);
        } else {
            assetOut = Math.mulDiv(premiumAssets, stake, totalUnderwritten, Math.Rounding.Floor);
        }

        if (sharesOut > 0) {
            _safeTransferExact(IERC20(address(VAULT)), to, sharesOut);
        }
        if (assetOut > 0) {
            _safeTransferExact(ASSET, to, assetOut);
        }

        emit UnderwriterClaimed(msg.sender, to, sharesOut, assetOut);
    }

    /// @notice Pulls the sponsor's payout (residual vault shares and/or asset refund) to `to`.
    function claimSponsor(address to) external nonReentrant {
        if (msg.sender != SPONSOR) revert NotSponsor();
        if (to == address(0)) revert ZeroAddress();
        if (to == address(this)) revert InvalidRecipient();

        PoolState st = state;
        if (
            st != PoolState.CANCELED && st != PoolState.SETTLED_WITHDRAWN && st != PoolState.SETTLED_FALSIFIED
        ) {
            revert WrongState();
        }
        if (sponsorClaimed) revert AlreadyClaimed();

        sponsorClaimed = true;

        uint256 sharesOut = 0;
        uint256 assetOut = 0;
        if (st == PoolState.CANCELED) {
            assetOut = sponsorFirstLoss + premiumAssets;
        } else if (st == PoolState.SETTLED_WITHDRAWN) {
            sharesOut = sponsorSharePayout;
            assetOut = sponsorPremiumRefund;
        } else {
            assetOut = sponsorPremiumRefund;
        }

        if (sharesOut > 0) {
            _safeTransferExact(IERC20(address(VAULT)), to, sharesOut);
        }
        if (assetOut > 0) {
            _safeTransferExact(ASSET, to, assetOut);
        }

        emit SponsorClaimed(to, sharesOut, assetOut);
    }

    /*//////////////////////////////////////////////////////////////
                                  VIEWS
    //////////////////////////////////////////////////////////////*/

    /// @notice True iff `cancelFunding()` can currently succeed.
    function canCancel() public view returns (bool) {
        return state == PoolState.FUNDING && block.timestamp > FUNDING_DEADLINE;
    }

    /// @notice True iff `initiateUnbond()` can currently be called permissionlessly.
    function canInitiateUnbond() public view returns (bool) {
        return state == PoolState.BONDED && block.timestamp >= uint256(launchedAt) + uint256(TERM_SECONDS);
    }

    /// @notice True iff `finalize()` can currently succeed.
    function canFinalize() public view returns (bool) {
        PoolState st = state;
        if (st != PoolState.BONDED && st != PoolState.UNBONDING) return false;

        IPopperRegistry.Bond memory b = REGISTRY.getBond(bondId);
        if (b.state == IPopperRegistry.BondState.FALSIFIED || b.state == IPopperRegistry.BondState.WITHDRAWN)
        {
            return true;
        }
        return b.state == IPopperRegistry.BondState.UNBONDING && block.timestamp > b.unbondReadyAt
            && block.timestamp > b.holdUntil;
    }

    /// @notice Returns the pending `(sharesOut, assetOut)` claimable by `account` via {claimUnderwriter}.
    function previewUnderwriterClaim(address account)
        external
        view
        returns (uint256 sharesOut, uint256 assetOut)
    {
        if (claimed[account]) return (0, 0);
        uint256 stake = underwrites[account];
        if (stake == 0) return (0, 0);

        PoolState st = state;
        if (st == PoolState.CANCELED) {
            return (0, stake);
        }
        if (st == PoolState.SETTLED_WITHDRAWN) {
            sharesOut = Math.mulDiv(underwriterSharePool, stake, totalUnderwritten, Math.Rounding.Floor);
            assetOut = Math.mulDiv(premiumAssets, stake, totalUnderwritten, Math.Rounding.Floor);
            return (sharesOut, assetOut);
        }
        if (st == PoolState.SETTLED_FALSIFIED) {
            assetOut = Math.mulDiv(premiumAssets, stake, totalUnderwritten, Math.Rounding.Floor);
            return (0, assetOut);
        }
        return (0, 0);
    }

    /// @notice Returns the pending `(sharesOut, assetOut)` claimable by `SPONSOR` via {claimSponsor}.
    function previewSponsorClaim() external view returns (uint256 sharesOut, uint256 assetOut) {
        if (sponsorClaimed) return (0, 0);

        PoolState st = state;
        if (st == PoolState.CANCELED) {
            return (0, sponsorFirstLoss + premiumAssets);
        }
        if (st == PoolState.SETTLED_WITHDRAWN) {
            return (sponsorSharePayout, sponsorPremiumRefund);
        }
        if (st == PoolState.SETTLED_FALSIFIED) {
            return (0, sponsorPremiumRefund);
        }
        return (0, 0);
    }

    /*//////////////////////////////////////////////////////////////
                                INTERNALS
    //////////////////////////////////////////////////////////////*/

    /// @dev EIP-7702 delegation designator (0xef0100 ++ address, 23 bytes). Same test as `PopperRegistry` (D13).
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

    /// @dev Pulls `amount` of `token` from `from` and requires an exact balance increase on this contract.
    function _safeTransferFromExact(IERC20 token, address from, uint256 amount) private {
        uint256 before_ = token.balanceOf(address(this));
        token.safeTransferFrom(from, address(this), amount);
        uint256 after_ = token.balanceOf(address(this));
        if (after_ < before_ || after_ - before_ != amount) revert TokenTransferMismatch();
    }

    /// @dev Withdraws `credited` vault shares from `REGISTRY` and returns the exact received share delta.
    function _pullSharesFromRegistry(uint256 credited) private returns (uint256 received) {
        IERC20 shareToken = IERC20(address(VAULT));
        uint256 before_ = shareToken.balanceOf(address(this));
        REGISTRY.withdrawShares(address(VAULT), address(this), credited);
        received = shareToken.balanceOf(address(this)) - before_;
    }

    /// @dev Transfers `amount` of `token` to `to` and requires an exact balance decrease on this contract.
    function _safeTransferExact(IERC20 token, address to, uint256 amount) private {
        uint256 before_ = token.balanceOf(address(this));
        token.safeTransfer(to, amount);
        uint256 after_ = token.balanceOf(address(this));
        if (after_ > before_ || before_ - after_ != amount) revert TokenTransferMismatch();
    }
}
