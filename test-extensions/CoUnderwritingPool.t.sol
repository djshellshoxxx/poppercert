// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {IERC4626} from "@openzeppelin/contracts/interfaces/IERC4626.sol";

import {PopperRegistry} from "../src/PopperRegistry.sol";
import {IPopperRegistry} from "../src/interfaces/IPopperRegistry.sol";
import {IFalsifier} from "../src/interfaces/IFalsifier.sol";
import {CoUnderwritingPool} from "../extensions/CoUnderwritingPool.sol";

import {MockERC20} from "../test/mocks/MockERC20.sol";
import {SimpleERC20} from "../test/mocks/SimpleERC20.sol";
import {MockVault} from "../test/mocks/MockVault.sol";
import {HashPreimageFalsifier} from "../test/mocks/MockFalsifiers.sol";
import {AdvAsset} from "../test/mocks/adv/AdvAsset.sol";
import {AdvVault} from "../test/mocks/adv/AdvVault.sol";
import {UsdtLike} from "../test/mocks/adv/TokenQuirks.sol";

/// @dev TEST ONLY. Vault mock returning `address(0)` as `asset()`.
contract ZeroAssetVault {
    function asset() external pure returns (address) {
        return address(0);
    }
}

/// @dev TEST ONLY. Vault mock returning itself as `asset()`.
contract SelfAssetVault {
    function asset() external view returns (address) {
        return address(this);
    }
}

/// @dev TEST ONLY. Vault mock returning an EOA as `asset()`.
contract EoaAssetVault {
    address public immutable ASSET;

    constructor(address asset_) {
        ASSET = asset_;
    }

    function asset() external view returns (address) {
        return ASSET;
    }
}

/// @dev TEST ONLY. Minimal registry mock that can return arbitrary share deltas (surplus / shortfall / zero)
///      to deterministically test the senior-first waterfall in `CoUnderwritingPool`.
contract AdjustableRegistry {
    uint16 public constant MAX_TRANCHE_BPS = 1500;
    uint40 public constant MIN_UNBONDING = 14 days;
    uint40 public constant MAX_UNBONDING = 365 days;
    uint256 public constant MIN_COMMIT_DEPOSIT = 0.001 ether;
    uint256 public constant MAX_COMMIT_DEPOSIT = 1 ether;

    MockVault public immutable VAULT;
    MockERC20 public immutable ASSET;

    uint256 public nextId = 1;
    uint256 public overrideReturnedShares;
    bool public useOverrideShares;
    uint256 public mintBonusSharesOnWithdraw;
    uint256 public mintedSharesOnCreate;
    bool public zeroSharesOnCreate;
    bool public skipStateChangeOnSettle;

    mapping(uint256 => IPopperRegistry.Bond) private _bonds;
    mapping(address => mapping(address => uint256)) public shareCredits;

    constructor(MockVault vault_, MockERC20 asset_) {
        VAULT = vault_;
        ASSET = asset_;
    }

    function setOverrideReturnedShares(uint256 shares) external {
        useOverrideShares = true;
        overrideReturnedShares = shares;
    }

    function setMintBonusSharesOnWithdraw(uint256 bonus) external {
        mintBonusSharesOnWithdraw = bonus;
    }

    function setZeroSharesOnCreate(bool on) external {
        zeroSharesOnCreate = on;
    }

    function setSkipStateChangeOnSettle(bool on) external {
        skipStateChangeOnSettle = on;
    }

    function createBond(IPopperRegistry.CreateParams calldata p) external returns (uint256 id) {
        id = nextId++;
        require(ASSET.transferFrom(msg.sender, address(this), p.assets), "pull");
        ASSET.approve(address(VAULT), p.assets);
        uint256 shares = VAULT.deposit(p.assets, address(this));
        mintedSharesOnCreate = shares;
        uint256 storedShares = zeroSharesOnCreate ? 0 : shares;

        _bonds[id] = IPopperRegistry.Bond({
            claimant: msg.sender,
            state: IPopperRegistry.BondState.ACTIVE,
            createdAt: uint40(block.timestamp),
            unbondReadyAt: 0,
            unbondingPeriod: p.unbondingPeriod,
            holdUntil: 0,
            challengeDeadline: 0,
            scdCheckpoint: uint40(block.timestamp),
            closedAt: 0,
            lastSkimAt: uint40(block.timestamp),
            trancheBps: p.trancheBps,
            vault: p.vault,
            verifier: p.verifier,
            asset: address(ASSET),
            commitDepositWei: p.commitDepositWei,
            verifierCodehash: address(p.verifier).codehash,
            specHash: p.specHash,
            shares: storedShares,
            principalAssets: p.assets,
            baselineAssets: p.assets,
            scdAccum: 0,
            claimParams: p.claimParams
        });
    }

    function initiateUnbond(uint256 id) external {
        IPopperRegistry.Bond storage b = _bonds[id];
        require(b.state == IPopperRegistry.BondState.ACTIVE, "state");
        b.state = IPopperRegistry.BondState.UNBONDING;
        b.unbondReadyAt = uint40(block.timestamp) + b.unbondingPeriod;
    }

    function settle(uint256 id) external {
        IPopperRegistry.Bond storage b = _bonds[id];
        require(b.state == IPopperRegistry.BondState.UNBONDING, "state");
        require(block.timestamp > b.unbondReadyAt && block.timestamp > b.holdUntil, "wait");
        if (skipStateChangeOnSettle) return;
        uint256 payout = useOverrideShares ? overrideReturnedShares : b.shares;
        b.shares = 0;
        b.state = IPopperRegistry.BondState.WITHDRAWN;
        b.closedAt = uint40(block.timestamp);
        shareCredits[address(b.vault)][b.claimant] += payout + mintBonusSharesOnWithdraw;
    }

    function forceFalsify(uint256 id) external {
        IPopperRegistry.Bond storage b = _bonds[id];
        b.shares = 0;
        b.state = IPopperRegistry.BondState.FALSIFIED;
        b.closedAt = uint40(block.timestamp);
    }

    function withdrawShares(address vault, address to, uint256 amount) external {
        uint256 bal = shareCredits[vault][msg.sender];
        require(bal >= amount, "credit");
        shareCredits[vault][msg.sender] = bal - amount;
        uint256 held = VAULT.balanceOf(address(this));
        if (amount > held) {
            // Mint underlying and deposit to legitimately mint extra shares for surplus testing.
            uint256 need = amount - held;
            uint256 assetsNeeded = VAULT.previewMint(need);
            ASSET.mint(address(this), assetsNeeded);
            ASSET.approve(address(VAULT), assetsNeeded);
            VAULT.mint(need, address(this));
        }
        require(VAULT.transfer(to, amount), "push");
    }

    function getBond(uint256 id) external view returns (IPopperRegistry.Bond memory) {
        return _bonds[id];
    }
}

/// @dev TEST ONLY. Asset token that attempts to reenter `CoUnderwritingPool` during `transferFrom` and `transfer`.
contract ReentrantAsset is SimpleERC20 {
    bytes4 internal constant GUARD = bytes4(keccak256("ReentrancyGuardReentrantCall()"));

    CoUnderwritingPool public targetPool;
    bool public armed;
    uint256 public attempts;
    uint256 public blocked;

    constructor() SimpleERC20("Reentrant Asset", "rAST", 6) {}

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    function arm(CoUnderwritingPool pool, bool on) external {
        targetPool = pool;
        armed = on;
    }

    function transfer(address to, uint256 amount) public override returns (bool) {
        if (armed) _attack();
        return super.transfer(to, amount);
    }

    function transferFrom(address from, address to, uint256 amount) public override returns (bool) {
        if (armed) _attack();
        return super.transferFrom(from, to, amount);
    }

    function _attack() private {
        armed = false;
        bytes[7] memory calls = [
            abi.encodeCall(CoUnderwritingPool.fundSponsor, (1, 0)),
            abi.encodeCall(CoUnderwritingPool.underwrite, (1)),
            abi.encodeCall(CoUnderwritingPool.cancelFunding, ()),
            abi.encodeCall(CoUnderwritingPool.initiateUnbond, ()),
            abi.encodeCall(CoUnderwritingPool.finalize, ()),
            abi.encodeCall(CoUnderwritingPool.claimUnderwriter, (address(this))),
            abi.encodeCall(CoUnderwritingPool.claimSponsor, (address(this)))
        ];
        for (uint256 i; i < calls.length; ++i) {
            (bool ok, bytes memory ret) = address(targetPool).call(calls[i]);
            attempts++;
            if (!ok && ret.length >= 4 && _selector(ret) == GUARD) blocked++;
        }
        armed = true;
    }

    function _selector(bytes memory ret) private pure returns (bytes4 sel) {
        assembly ("memory-safe") {
            sel := mload(add(ret, 32))
        }
    }
}

/// @dev TEST ONLY. Vault whose share `transfer` attempts to reenter `CoUnderwritingPool` during claims.
contract ReentrantPoolShareVault is MockVault {
    bytes4 internal constant GUARD = bytes4(keccak256("ReentrancyGuardReentrantCall()"));

    CoUnderwritingPool public targetPool;
    bool public armed;
    uint256 public attempts;
    uint256 public blocked;

    constructor(MockERC20 asset_, uint8 offset_) MockVault(asset_, offset_) {}

    function arm(CoUnderwritingPool pool, bool on) external {
        targetPool = pool;
        armed = on;
    }

    function transfer(address to, uint256 amount) public override returns (bool) {
        if (armed) {
            armed = false;
            bytes[3] memory calls = [
                abi.encodeCall(CoUnderwritingPool.claimUnderwriter, (to)),
                abi.encodeCall(CoUnderwritingPool.claimSponsor, (to)),
                abi.encodeCall(CoUnderwritingPool.finalize, ())
            ];
            for (uint256 i; i < calls.length; ++i) {
                (bool ok, bytes memory ret) = address(targetPool).call(calls[i]);
                attempts++;
                if (!ok && ret.length >= 4 && _selector(ret) == GUARD) blocked++;
            }
            armed = true;
        }
        return super.transfer(to, amount);
    }

    function _selector(bytes memory ret) private pure returns (bytes4 sel) {
        assembly ("memory-safe") {
            sel := mload(add(ret, 32))
        }
    }
}

/// @dev TEST ONLY. Minimal ERC-4626 vault wrapper around `SimpleERC20` for reentrancy tests.
contract SimpleAssetVault is SimpleERC20 {
    SimpleERC20 public immutable underlying;
    uint256 private constant VIRTUAL = 1000;

    constructor(SimpleERC20 asset_) SimpleERC20("Simple Vault", "sVLT", asset_.decimals() + 3) {
        underlying = asset_;
    }

    function asset() external view returns (address) {
        return address(underlying);
    }

    function totalAssets() public view returns (uint256) {
        return underlying.balanceOf(address(this));
    }

    function convertToShares(uint256 assets) public view returns (uint256) {
        return (assets * (totalSupply + VIRTUAL)) / (totalAssets() + 1);
    }

    function convertToAssets(uint256 shares) public view returns (uint256) {
        return (shares * (totalAssets() + 1)) / (totalSupply + VIRTUAL);
    }

    function previewDeposit(uint256 assets) external view returns (uint256) {
        return convertToShares(assets);
    }

    function deposit(uint256 assets, address receiver) external returns (uint256 shares) {
        shares = convertToShares(assets);
        require(underlying.transferFrom(msg.sender, address(this), assets), "pull");
        _mint(receiver, shares);
    }
}

/// @dev TEST ONLY. Minimal ERC-4626 vault wrapper around `UsdtLike` (non-returning transfer/transferFrom/approve).
contract UsdtVault {
    string public name = "USDT Vault";
    string public symbol = "uVLT";
    uint8 public decimals = 9;
    uint256 public totalSupply;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    UsdtLike public immutable underlying;
    uint256 private constant VIRTUAL = 1000;

    constructor(UsdtLike asset_) {
        underlying = asset_;
    }

    function asset() external view returns (address) {
        return address(underlying);
    }

    function totalAssets() public view returns (uint256) {
        return underlying.balanceOf(address(this));
    }

    function convertToShares(uint256 assets) public view returns (uint256) {
        return (assets * (totalSupply + VIRTUAL)) / (totalAssets() + 1);
    }

    function convertToAssets(uint256 shares) public view returns (uint256) {
        return (shares * (totalAssets() + 1)) / (totalSupply + VIRTUAL);
    }

    function deposit(uint256 assets, address receiver) external returns (uint256 shares) {
        shares = convertToShares(assets);
        underlying.transferFrom(msg.sender, address(this), assets);
        totalSupply += shares;
        balanceOf[receiver] += shares;
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        return true;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        if (allowance[from][msg.sender] != type(uint256).max) {
            allowance[from][msg.sender] -= amount;
        }
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
        return true;
    }
}

/// @dev TEST ONLY. State-only verifier (ignores the proof): the verdict is whatever a third party last set.
contract ToggleFalsifier is IFalsifier {
    bool public falsified;

    function set(bool on) external {
        falsified = on;
    }

    function isFalsified(bytes calldata, bytes calldata) external view returns (bool) {
        return falsified;
    }
}

/// @dev TEST ONLY. Asset whose transfer hooks call the pool with a configurable list of mutators. It can act as the
///      sponsor and as an underwriter itself ({exec}), so the calls it makes are authorized and only the guard stops them.
contract HookAsset is SimpleERC20 {
    bytes4 internal constant GUARD = bytes4(keccak256("ReentrancyGuardReentrantCall()"));

    address public pool;
    bool public armed;
    uint256 public attempts;
    uint256 public blocked;
    bytes[] private _calls;

    constructor() SimpleERC20("Hook Asset", "hAST", 6) {}

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    function arm(address pool_, bytes[] calldata calls_) external {
        delete _calls;
        for (uint256 i; i < calls_.length; ++i) {
            _calls.push(calls_[i]);
        }
        pool = pool_;
        armed = calls_.length != 0;
        attempts = 0;
        blocked = 0;
    }

    function exec(address target, bytes calldata data) external {
        (bool ok, bytes memory ret) = target.call(data);
        if (!ok) {
            assembly ("memory-safe") {
                revert(add(ret, 32), mload(ret))
            }
        }
    }

    function transfer(address to, uint256 amount) public override returns (bool) {
        _hook();
        return super.transfer(to, amount);
    }

    function transferFrom(address from, address to, uint256 amount) public override returns (bool) {
        _hook();
        return super.transferFrom(from, to, amount);
    }

    function _hook() private {
        if (!armed) return;
        armed = false;
        for (uint256 i; i < _calls.length; ++i) {
            (bool ok, bytes memory ret) = pool.call(_calls[i]);
            attempts++;
            if (!ok && ret.length == 4 && bytes4(ret) == GUARD) blocked++;
        }
        armed = true;
    }
}

contract CoUnderwritingPoolTest is Test {
    PopperRegistry internal reg;
    MockERC20 internal usd;
    MockVault internal vault;
    HashPreimageFalsifier internal verifier;

    address internal sink = makeAddr("sink");
    address internal sponsor = makeAddr("sponsor");
    address internal uw1 = makeAddr("uw1");
    address internal uw2 = makeAddr("uw2");
    address internal uw3 = makeAddr("uw3");
    address internal hunter = makeAddr("hunter");
    address internal keeper = makeAddr("keeper");
    address internal attacker = makeAddr("attacker");
    address internal payoutDest = makeAddr("payoutDest");

    uint256 internal constant ONE = 1e6;
    uint256 internal constant MIN_FIRST_LOSS = 30_000 * ONE;
    uint256 internal constant MAX_UW = 70_000 * ONE;
    uint256 internal constant PREMIUM = 5_000 * ONE;
    uint40 internal constant FUNDING_WINDOW = 7 days;
    uint40 internal constant TERM = 30 days;
    uint16 internal constant TRANCHE_BPS = 500;
    uint40 internal constant UNBONDING = 14 days;
    uint96 internal constant DEPOSIT = 0.01 ether;
    bytes internal constant PROOF = "co-uw-black-swan";
    bytes32 internal constant SPEC_HASH = keccak256("spec");

    function setUp() public {
        reg = new PopperRegistry(sink, 0.001 ether, 1 ether);
        usd = new MockERC20("Mock USD", "mUSD", 6);
        vault = new MockVault(usd, 3);
        verifier = new HashPreimageFalsifier();

        vm.deal(hunter, 10 ether);
        vm.deal(attacker, 10 ether);
    }

    /*//////////////////////////////////////////////////////////////
                                HELPERS
    //////////////////////////////////////////////////////////////*/

    function _baseConfig() internal view returns (CoUnderwritingPool.PoolConfig memory) {
        return CoUnderwritingPool.PoolConfig({
            registry: reg,
            vault: IERC4626(address(vault)),
            sponsor: sponsor,
            verifier: IFalsifier(address(verifier)),
            claimParamsHash: keccak256(abi.encode(keccak256(PROOF))),
            specHash: SPEC_HASH,
            minFirstLoss: MIN_FIRST_LOSS,
            maxUnderwriterAssets: MAX_UW,
            minPremium: 0,
            fundingDeadline: uint40(block.timestamp) + FUNDING_WINDOW,
            termSeconds: TERM,
            trancheBps: TRANCHE_BPS,
            unbondingPeriod: UNBONDING,
            commitDepositWei: DEPOSIT
        });
    }

    function _poolWith(IPopperRegistry registry_, IERC4626 vault_, uint256 minFirstLoss_, uint256 maxUw_)
        internal
        returns (CoUnderwritingPool)
    {
        CoUnderwritingPool.PoolConfig memory cfg = _baseConfig();
        cfg.registry = registry_;
        cfg.vault = vault_;
        cfg.minFirstLoss = minFirstLoss_;
        cfg.maxUnderwriterAssets = maxUw_;
        return new CoUnderwritingPool(cfg);
    }

    function _defaultPool() internal returns (CoUnderwritingPool) {
        return new CoUnderwritingPool(_baseConfig());
    }

    function _fundSponsor(CoUnderwritingPool pool, MockERC20 token, uint256 firstLoss, uint256 premium)
        internal
    {
        token.mint(sponsor, firstLoss + premium);
        vm.startPrank(sponsor);
        token.approve(address(pool), firstLoss + premium);
        pool.fundSponsor(firstLoss, premium);
        vm.stopPrank();
    }

    function _underwrite(CoUnderwritingPool pool, MockERC20 token, address who, uint256 amount) internal {
        token.mint(who, amount);
        vm.startPrank(who);
        token.approve(address(pool), amount);
        pool.underwrite(amount);
        vm.stopPrank();
    }

    function _launch(CoUnderwritingPool pool) internal returns (uint256 id) {
        vm.prank(sponsor);
        id = pool.launchBond(
            IFalsifier(address(verifier)), abi.encode(keccak256(PROOF)), SPEC_HASH, "ipfs://spec", 0, 0
        );
    }

    function _externalFalsify(uint256 bondId, address who, bytes32 salt) internal {
        bytes32 digest = keccak256(abi.encodePacked(salt, PROOF));
        bytes32 h = reg.commitHashOf(bondId, who, digest, salt);
        vm.prank(who);
        reg.commitChallenge{value: DEPOSIT}(bondId, h);
        skip(reg.COMMIT_MATURITY());
        vm.prank(who);
        reg.revealAndFalsify(bondId, PROOF, salt);
    }

    /*//////////////////////////////////////////////////////////////
                             CONSTRUCTOR
    //////////////////////////////////////////////////////////////*/

    function test_constructor_validation() public {
        CoUnderwritingPool.PoolConfig memory cfg;
        uint40 dl = uint40(block.timestamp) + FUNDING_WINDOW;

        // Zero addresses
        cfg = _baseConfig();
        cfg.registry = IPopperRegistry(address(0));
        vm.expectRevert(CoUnderwritingPool.ZeroAddress.selector);
        new CoUnderwritingPool(cfg);

        cfg = _baseConfig();
        cfg.vault = IERC4626(address(0));
        vm.expectRevert(CoUnderwritingPool.ZeroAddress.selector);
        new CoUnderwritingPool(cfg);

        cfg = _baseConfig();
        cfg.sponsor = address(0);
        vm.expectRevert(CoUnderwritingPool.ZeroAddress.selector);
        new CoUnderwritingPool(cfg);

        // Not a contract
        cfg = _baseConfig();
        cfg.registry = IPopperRegistry(attacker);
        vm.expectRevert(CoUnderwritingPool.NotAContract.selector);
        new CoUnderwritingPool(cfg);

        cfg = _baseConfig();
        cfg.vault = IERC4626(attacker);
        vm.expectRevert(CoUnderwritingPool.NotAContract.selector);
        new CoUnderwritingPool(cfg);

        // Vault asset validation
        ZeroAssetVault zv = new ZeroAssetVault();
        cfg = _baseConfig();
        cfg.vault = IERC4626(address(zv));
        vm.expectRevert(CoUnderwritingPool.ZeroAddress.selector);
        new CoUnderwritingPool(cfg);

        SelfAssetVault sv = new SelfAssetVault();
        cfg = _baseConfig();
        cfg.vault = IERC4626(address(sv));
        vm.expectRevert(CoUnderwritingPool.AssetIsVault.selector);
        new CoUnderwritingPool(cfg);

        EoaAssetVault ev = new EoaAssetVault(attacker);
        cfg = _baseConfig();
        cfg.vault = IERC4626(address(ev));
        vm.expectRevert(CoUnderwritingPool.NotAContract.selector);
        new CoUnderwritingPool(cfg);

        // Amount bounds
        cfg = _baseConfig();
        cfg.minFirstLoss = 0;
        vm.expectRevert(CoUnderwritingPool.ZeroAmount.selector);
        new CoUnderwritingPool(cfg);

        cfg = _baseConfig();
        cfg.maxUnderwriterAssets = 0;
        vm.expectRevert(CoUnderwritingPool.ZeroAmount.selector);
        new CoUnderwritingPool(cfg);

        uint256 overMax = uint256(type(uint128).max) + 1;
        cfg = _baseConfig();
        cfg.minFirstLoss = overMax;
        vm.expectRevert(CoUnderwritingPool.AmountTooLarge.selector);
        new CoUnderwritingPool(cfg);

        cfg = _baseConfig();
        cfg.maxUnderwriterAssets = overMax;
        vm.expectRevert(CoUnderwritingPool.AmountTooLarge.selector);
        new CoUnderwritingPool(cfg);

        cfg = _baseConfig();
        cfg.minPremium = overMax;
        vm.expectRevert(CoUnderwritingPool.AmountTooLarge.selector);
        new CoUnderwritingPool(cfg);

        cfg = _baseConfig();
        cfg.minFirstLoss = type(uint128).max;
        cfg.maxUnderwriterAssets = 1;
        vm.expectRevert(CoUnderwritingPool.AmountTooLarge.selector);
        new CoUnderwritingPool(cfg);

        // Timing validation
        cfg = _baseConfig();
        cfg.fundingDeadline = uint40(block.timestamp);
        vm.expectRevert(CoUnderwritingPool.InvalidDeadline.selector);
        new CoUnderwritingPool(cfg);

        cfg = _baseConfig();
        cfg.termSeconds = 0;
        vm.expectRevert(CoUnderwritingPool.InvalidTerm.selector);
        new CoUnderwritingPool(cfg);

        // Registry bounds validation
        cfg = _baseConfig();
        cfg.trancheBps = 1501;
        vm.expectRevert(CoUnderwritingPool.TrancheOutOfRange.selector);
        new CoUnderwritingPool(cfg);

        cfg = _baseConfig();
        cfg.unbondingPeriod = 14 days - 1;
        vm.expectRevert(CoUnderwritingPool.UnbondingPeriodOutOfRange.selector);
        new CoUnderwritingPool(cfg);

        cfg = _baseConfig();
        cfg.unbondingPeriod = 365 days + 1;
        vm.expectRevert(CoUnderwritingPool.UnbondingPeriodOutOfRange.selector);
        new CoUnderwritingPool(cfg);

        cfg = _baseConfig();
        cfg.commitDepositWei = 0.001 ether - 1;
        vm.expectRevert(CoUnderwritingPool.CommitDepositOutOfRange.selector);
        new CoUnderwritingPool(cfg);

        cfg = _baseConfig();
        cfg.commitDepositWei = 1 ether + 1;
        vm.expectRevert(CoUnderwritingPool.CommitDepositOutOfRange.selector);
        new CoUnderwritingPool(cfg);

        // Valid deployment stores all immutables accurately
        CoUnderwritingPool pool = _defaultPool();
        assertEq(address(pool.REGISTRY()), address(reg));
        assertEq(address(pool.VAULT()), address(vault));
        assertEq(address(pool.ASSET()), address(usd));
        assertEq(pool.SPONSOR(), sponsor);
        assertEq(address(pool.VERIFIER()), address(verifier));
        assertEq(pool.CLAIM_PARAMS_HASH(), keccak256(abi.encode(keccak256(PROOF))));
        assertEq(pool.SPEC_HASH(), SPEC_HASH);
        assertEq(pool.MIN_FIRST_LOSS(), MIN_FIRST_LOSS);
        assertEq(pool.MAX_UNDERWRITER_ASSETS(), MAX_UW);
        assertEq(pool.MIN_PREMIUM(), 0);
        assertEq(pool.FUNDING_DEADLINE(), dl);
        assertEq(pool.TERM_SECONDS(), TERM);
        assertEq(pool.TRANCHE_BPS(), TRANCHE_BPS);
        assertEq(pool.UNBONDING_PERIOD(), UNBONDING);
        assertEq(pool.COMMIT_DEPOSIT_WEI(), DEPOSIT);
        assertEq(uint256(pool.state()), uint256(CoUnderwritingPool.PoolState.FUNDING));
    }

    function test_constructor_revertsOnInvalidVerifierOrTermTooLong() public {
        CoUnderwritingPool.PoolConfig memory cfg = _baseConfig();
        cfg.verifier = IFalsifier(address(0));
        vm.expectRevert(CoUnderwritingPool.ZeroAddress.selector);
        new CoUnderwritingPool(cfg);

        cfg = _baseConfig();
        cfg.verifier = IFalsifier(attacker);
        vm.expectRevert(CoUnderwritingPool.NotAContract.selector);
        new CoUnderwritingPool(cfg);

        cfg = _baseConfig();
        cfg.termSeconds = 3650 days + 1;
        vm.expectRevert(CoUnderwritingPool.InvalidTerm.selector);
        new CoUnderwritingPool(cfg);

        // Exact boundary values succeed.
        cfg = _baseConfig();
        cfg.termSeconds = 3650 days;
        cfg.minPremium = type(uint128).max;
        CoUnderwritingPool pool = new CoUnderwritingPool(cfg);
        assertEq(pool.TERM_SECONDS(), pool.MAX_TERM_SECONDS());
        assertEq(pool.MIN_PREMIUM(), type(uint128).max);
    }

    /// @dev POOL-9: `createBond` refuses an EIP-7702 delegated verifier, so a pool pinning one could take deposits but
    ///      never launch. The constructor must refuse it with the registry's own error, and nothing broader.
    function test_constructor_rejectsDelegatedVerifier_likeRegistry() public {
        address delegated = makeAddr("delegated");
        vm.etch(delegated, abi.encodePacked(hex"ef0100", address(verifier)));
        assertEq(delegated.code.length, 23);

        CoUnderwritingPool.PoolConfig memory cfg = _baseConfig();
        cfg.verifier = IFalsifier(delegated);
        vm.expectRevert(IPopperRegistry.DelegatedVerifier.selector);
        new CoUnderwritingPool(cfg);

        // Near misses the registry accepts: 23 bytes without the prefix, and the prefix bytes elsewhere in 24 bytes.
        address[2] memory notDelegated = [makeAddr("notDelegatedA"), makeAddr("notDelegatedB")];
        vm.etch(notDelegated[0], abi.encodePacked(hex"60", address(verifier), bytes2(0)));
        vm.etch(notDelegated[1], abi.encodePacked(hex"60", address(verifier), hex"ef0100"));
        for (uint256 i; i < notDelegated.length; ++i) {
            cfg.verifier = IFalsifier(notDelegated[i]);
            assertEq(address(new CoUnderwritingPool(cfg).VERIFIER()), notDelegated[i]);
        }
    }

    /*//////////////////////////////////////////////////////////////
                           HAPPY PATH + YIELD
    //////////////////////////////////////////////////////////////*/

    function test_happyPath_yieldSkimAndSeniorFirstSettlement() public {
        CoUnderwritingPool pool = _defaultPool();

        // Sponsor funds in two calls; premium then firstLoss.
        _fundSponsor(pool, usd, 0, PREMIUM);
        _fundSponsor(pool, usd, MIN_FIRST_LOSS, 0);

        // Two underwriters deposit 20k and 50k (fills exact 70k cap).
        _underwrite(pool, usd, uw1, 20_000 * ONE);
        _underwrite(pool, usd, uw2, 30_000 * ONE);
        _underwrite(pool, usd, uw2, 20_000 * ONE);

        // Unsolicited donations must not affect accounting.
        usd.mint(address(pool), 999 * ONE);

        assertEq(pool.sponsorFirstLoss(), MIN_FIRST_LOSS);
        assertEq(pool.premiumAssets(), PREMIUM);
        assertEq(pool.totalUnderwritten(), MAX_UW);
        assertEq(pool.underwrites(uw1), 20_000 * ONE);
        assertEq(pool.underwrites(uw2), 50_000 * ONE);

        // Launch bond
        uint256 id = _launch(pool);
        assertEq(uint256(pool.state()), uint256(CoUnderwritingPool.PoolState.BONDED));
        assertEq(pool.bondId(), id);
        assertEq(pool.totalBondedAssets(), MIN_FIRST_LOSS + MAX_UW);
        assertEq(usd.allowance(address(pool), address(reg)), 0);

        uint256 initShares = pool.initialBondShares();
        assertEq(initShares, reg.getBond(id).shares);
        assertEq(reg.getBond(id).claimant, address(pool));

        // Simulate 20% yield over the bond term -> PopperRegistry._skim will deduct 10% of yield (~1.67% shares).
        vault.simulateYield(20_000 * ONE);

        // Non-sponsor cannot unbond before TERM_SECONDS.
        assertFalse(pool.canInitiateUnbond());
        vm.prank(keeper);
        vm.expectRevert(CoUnderwritingPool.UnauthorizedOrTermActive.selector);
        pool.initiateUnbond();

        // Warp to exact launchedAt + TERM_SECONDS -> permissionless unbond succeeds.
        vm.warp(uint256(pool.launchedAt()) + TERM);
        assertTrue(pool.canInitiateUnbond());
        vm.prank(keeper);
        pool.initiateUnbond();
        assertEq(uint256(pool.state()), uint256(CoUnderwritingPool.PoolState.UNBONDING));
        assertFalse(pool.canFinalize());

        // Advance to exact unbondReadyAt (strict `>` required in registry) -> not finalizable yet.
        IPopperRegistry.Bond memory b = reg.getBond(id);
        vm.warp(b.unbondReadyAt);
        assertFalse(pool.canFinalize());
        vm.expectRevert(CoUnderwritingPool.NotFinalizable.selector);
        pool.finalize();

        // Unsolicited vault share donation must not be counted in returnedShares.
        uint256 donationShares = 12345;
        usd.mint(keeper, 1_000 * ONE);
        vm.startPrank(keeper);
        usd.approve(address(vault), 1_000 * ONE);
        vault.deposit(1_000 * ONE, keeper);
        require(vault.transfer(address(pool), donationShares), "donate");
        vm.stopPrank();

        // One second past unbondReadyAt -> finalize settles & distributes senior-first.
        vm.warp(uint256(b.unbondReadyAt) + 1);
        assertTrue(pool.canFinalize());
        vm.prank(keeper);
        pool.finalize();

        assertEq(uint256(pool.state()), uint256(CoUnderwritingPool.PoolState.SETTLED_WITHDRAWN));
        assertEq(reg.shareCredits(address(vault), address(pool)), 0);

        uint256 uwPool = pool.underwriterSharePool();
        uint256 spPayout = pool.sponsorSharePayout();
        uint256 expectedSenior =
            (initShares * MAX_UW + (MIN_FIRST_LOSS + MAX_UW) - 1) / (MIN_FIRST_LOSS + MAX_UW);
        assertEq(uwPool, expectedSenior);
        assertLt(spPayout, initShares - expectedSenior); // sponsor absorbed 100% of the yield-skim fee
        assertGt(spPayout, 0);
        assertEq(pool.sponsorPremiumRefund(), 0);
        assertEq(vault.balanceOf(address(pool)) - donationShares, uwPool + spPayout);

        // Preview matches actual claims.
        {
            (uint256 pUw1Shares, uint256 pUw1Asset) = pool.previewUnderwriterClaim(uw1);
            (uint256 pUw2Shares, uint256 pUw2Asset) = pool.previewUnderwriterClaim(uw2);
            (uint256 pSpShares, uint256 pSpAsset) = pool.previewSponsorClaim();
            assertEq(pSpShares, spPayout);
            assertEq(pSpAsset, 0);

            // Underwriters pull shares + 100% premium pro-rata.
            vm.prank(uw1);
            pool.claimUnderwriter(payoutDest);
            assertEq(vault.balanceOf(payoutDest), pUw1Shares);
            assertEq(usd.balanceOf(payoutDest), pUw1Asset);

            vm.prank(uw2);
            pool.claimUnderwriter(uw2);
            assertEq(vault.balanceOf(uw2), pUw2Shares);
            assertEq(usd.balanceOf(uw2), pUw2Asset);

            assertLe(pUw1Shares + pUw2Shares, uwPool);
            assertEq(pUw1Asset, (PREMIUM * 20_000 * ONE) / MAX_UW);
            assertEq(pUw2Asset, (PREMIUM * 50_000 * ONE) / MAX_UW);
            assertGe(pUw1Asset + pUw2Asset, PREMIUM - 1);
            assertLe(pUw1Asset + pUw2Asset, PREMIUM);
            // Asset value returned to underwriters exceeds their principal because they earned yield + premium!
            assertGt(vault.convertToAssets(pUw1Shares), 20_000 * ONE);
            assertGt(vault.convertToAssets(pUw2Shares), 50_000 * ONE);
        }

        // Sponsor pulls residual shares.
        vm.prank(sponsor);
        pool.claimSponsor(sponsor);
        assertEq(vault.balanceOf(sponsor), spPayout);
        assertEq(usd.balanceOf(sponsor), 0);

        // Previews zero out after claims.
        (uint256 z1, uint256 z2) = pool.previewUnderwriterClaim(uw1);
        assertEq(z1, 0);
        assertEq(z2, 0);
        (z1, z2) = pool.previewSponsorClaim();
        assertEq(z1, 0);
        assertEq(z2, 0);

        // Double claims revert.
        vm.prank(uw1);
        vm.expectRevert(CoUnderwritingPool.AlreadyClaimed.selector);
        pool.claimUnderwriter(uw1);

        vm.prank(sponsor);
        vm.expectRevert(CoUnderwritingPool.AlreadyClaimed.selector);
        pool.claimSponsor(sponsor);
    }

    /*//////////////////////////////////////////////////////////////
                  SURPLUS, DRAWDOWN & CATASTROPHIC LOSS
    //////////////////////////////////////////////////////////////*/

    function test_surplusShares_sharedProRataAboveInitialBondShares() public {
        AdjustableRegistry adj = new AdjustableRegistry(vault, usd);
        CoUnderwritingPool pool =
            _poolWith(IPopperRegistry(address(adj)), IERC4626(address(vault)), MIN_FIRST_LOSS, MAX_UW);

        _fundSponsor(pool, usd, MIN_FIRST_LOSS, PREMIUM);
        _underwrite(pool, usd, uw1, MAX_UW);
        _launch(pool);

        uint256 initShares = pool.initialBondShares();
        uint256 bonus = initShares / 5; // +20% bonus shares returned
        adj.setMintBonusSharesOnWithdraw(bonus);

        vm.prank(sponsor);
        pool.initiateUnbond();
        skip(UNBONDING + 1);
        pool.finalize();

        uint256 returnedShares = initShares + bonus;
        uint256 bonded = MIN_FIRST_LOSS + MAX_UW;
        uint256 expectedSenior = (initShares * MAX_UW + bonded - 1) / bonded;
        uint256 expectedUwSurplus = (bonus * MAX_UW) / bonded;

        assertEq(pool.underwriterSharePool(), expectedSenior + expectedUwSurplus);
        assertEq(pool.sponsorSharePayout(), returnedShares - (expectedSenior + expectedUwSurplus));
        assertEq(pool.underwriterSharePool() + pool.sponsorSharePayout(), returnedShares);
    }

    /// @dev Waterfall arithmetic only: `PopperRegistry` never returns 20% fewer shares, the mock does. On the real
    ///      registry a 20% vault loss leaves the share count alone and is shared pro-rata
    ///      (test_realVaultPriceDrawdown_preservesShareCountAndWaterfall).
    function test_drawdown20Pct_absorbedFirstBySponsor() public {
        AdjustableRegistry adj = new AdjustableRegistry(vault, usd);
        CoUnderwritingPool pool =
            _poolWith(IPopperRegistry(address(adj)), IERC4626(address(vault)), MIN_FIRST_LOSS, MAX_UW);

        _fundSponsor(pool, usd, MIN_FIRST_LOSS, PREMIUM);
        _underwrite(pool, usd, uw1, 30_000 * ONE);
        _underwrite(pool, usd, uw2, 40_000 * ONE);
        _launch(pool);

        uint256 initShares = pool.initialBondShares();
        uint256 returnedShares = (initShares * 80) / 100; // 20% share drawdown (< 30% first-loss)
        adj.setOverrideReturnedShares(returnedShares);

        vm.prank(sponsor);
        pool.initiateUnbond();
        skip(UNBONDING + 1);
        pool.finalize();

        uint256 bonded = MIN_FIRST_LOSS + MAX_UW;
        uint256 expectedSenior = (initShares * MAX_UW + bonded - 1) / bonded;
        assertEq(pool.underwriterSharePool(), expectedSenior); // underwriters 100% whole
        assertEq(pool.sponsorSharePayout(), returnedShares - expectedSenior); // ~10% left for sponsor
        assertEq(pool.underwriterSharePool() + pool.sponsorSharePayout(), returnedShares);

        vm.prank(uw1);
        pool.claimUnderwriter(uw1);
        vm.prank(uw2);
        pool.claimUnderwriter(uw2);
        vm.prank(sponsor);
        pool.claimSponsor(sponsor);

        assertEq(usd.balanceOf(uw1), (PREMIUM * 30_000 * ONE) / MAX_UW);
        assertEq(usd.balanceOf(uw2), (PREMIUM * 40_000 * ONE) / MAX_UW);
        assertLe(usd.balanceOf(uw1) + usd.balanceOf(uw2), PREMIUM);
        assertGe(usd.balanceOf(uw1) + usd.balanceOf(uw2), PREMIUM - 1);
        assertLe(vault.balanceOf(uw1) + vault.balanceOf(uw2), expectedSenior);
        assertEq(vault.balanceOf(sponsor), returnedShares - expectedSenior);
    }

    /// @dev Waterfall arithmetic only: `PopperRegistry` never returns 60% fewer shares, the mock does (see above).
    function test_catastrophicDrawdown_exceedsFirstLossSponsorGetsZero() public {
        AdjustableRegistry adj = new AdjustableRegistry(vault, usd);
        CoUnderwritingPool pool =
            _poolWith(IPopperRegistry(address(adj)), IERC4626(address(vault)), MIN_FIRST_LOSS, MAX_UW);

        _fundSponsor(pool, usd, MIN_FIRST_LOSS, PREMIUM);
        _underwrite(pool, usd, uw1, 20_000 * ONE);
        _underwrite(pool, usd, uw2, 50_000 * ONE);
        _launch(pool);

        uint256 initShares = pool.initialBondShares();
        uint256 returnedShares = (initShares * 40) / 100; // 60% loss (> 30% first-loss)
        adj.setOverrideReturnedShares(returnedShares);

        vm.prank(sponsor);
        pool.initiateUnbond();
        skip(UNBONDING + 1);
        pool.finalize();

        assertEq(pool.underwriterSharePool(), returnedShares);
        assertEq(pool.sponsorSharePayout(), 0);

        vm.prank(uw1);
        pool.claimUnderwriter(uw1);
        vm.prank(uw2);
        pool.claimUnderwriter(uw2);
        vm.prank(sponsor);
        pool.claimSponsor(sponsor);

        assertEq(vault.balanceOf(sponsor), 0);
        assertEq(usd.balanceOf(sponsor), 0);
        assertEq(vault.balanceOf(uw1), (returnedShares * 20_000 * ONE) / MAX_UW);
        assertEq(vault.balanceOf(uw2), (returnedShares * 50_000 * ONE) / MAX_UW);
        assertEq(usd.balanceOf(uw1), (PREMIUM * 20_000 * ONE) / MAX_UW);
        assertEq(usd.balanceOf(uw2), (PREMIUM * 50_000 * ONE) / MAX_UW);
        assertLe(usd.balanceOf(uw1) + usd.balanceOf(uw2), PREMIUM);
        assertGe(usd.balanceOf(uw1) + usd.balanceOf(uw2), PREMIUM - 1);
    }

    function test_zeroReturnedShares_underwritersStillGetPremium() public {
        AdjustableRegistry adj = new AdjustableRegistry(vault, usd);
        CoUnderwritingPool pool =
            _poolWith(IPopperRegistry(address(adj)), IERC4626(address(vault)), MIN_FIRST_LOSS, MAX_UW);

        _fundSponsor(pool, usd, MIN_FIRST_LOSS, PREMIUM);
        _underwrite(pool, usd, uw1, MAX_UW);
        _launch(pool);

        adj.setOverrideReturnedShares(0);
        vm.prank(sponsor);
        pool.initiateUnbond();
        skip(UNBONDING + 1);
        pool.finalize();

        assertEq(pool.underwriterSharePool(), 0);
        assertEq(pool.sponsorSharePayout(), 0);

        vm.prank(uw1);
        pool.claimUnderwriter(uw1);
        assertEq(vault.balanceOf(uw1), 0);
        assertEq(usd.balanceOf(uw1), PREMIUM);
    }

    function test_realVaultPriceDrawdown_preservesShareCountAndWaterfall() public {
        CoUnderwritingPool pool = _defaultPool();
        _fundSponsor(pool, usd, MIN_FIRST_LOSS, PREMIUM);
        _underwrite(pool, usd, uw1, MAX_UW);
        _launch(pool);

        uint256 initShares = pool.initialBondShares();
        // Real ERC-4626 asset loss drops share price without changing share count.
        vault.simulateLoss(25_000 * ONE);

        vm.prank(sponsor);
        pool.initiateUnbond();
        skip(UNBONDING + 1);
        pool.finalize();

        assertEq(pool.underwriterSharePool() + pool.sponsorSharePayout(), initShares);
        uint256 expectedSenior =
            (initShares * MAX_UW + (MIN_FIRST_LOSS + MAX_UW) - 1) / (MIN_FIRST_LOSS + MAX_UW);
        assertEq(pool.underwriterSharePool(), expectedSenior);
        assertEq(pool.sponsorSharePayout(), initShares - expectedSenior);
    }

    /*//////////////////////////////////////////////////////////////
                    DOCUMENTED LIMITS (README, NATSPEC)
    //////////////////////////////////////////////////////////////*/

    function _settleWithdrawn(CoUnderwritingPool pool) internal {
        _launch(pool);
        vm.prank(sponsor);
        pool.initiateUnbond();
        skip(UNBONDING + 1);
        pool.finalize();
    }

    /// @dev POOL-1: with `minUnderwritten == 0` one base unit deposited before launch takes the whole premium of a
    ///      sponsor-only pool. Besides a minimum, the sponsor can defend by underwriting a little itself.
    function test_limit_dustUnderwriterTakesWholePremium_whenMinUnderwrittenIsZero() public {
        CoUnderwritingPool pool = _defaultPool();
        _fundSponsor(pool, usd, MIN_FIRST_LOSS, PREMIUM);
        _underwrite(pool, usd, attacker, 1);
        _settleWithdrawn(pool);
        vm.prank(attacker);
        pool.claimUnderwriter(attacker);
        assertEq(usd.balanceOf(attacker), PREMIUM);
        assertEq(pool.sponsorPremiumRefund(), 0);

        // Same pool and same attacker; the sponsor adds 1 USD of its own underwriting before launching.
        pool = _defaultPool();
        _fundSponsor(pool, usd, MIN_FIRST_LOSS, PREMIUM);
        _underwrite(pool, usd, uw1, 1);
        _underwrite(pool, usd, sponsor, ONE);
        _settleWithdrawn(pool);
        vm.prank(uw1);
        pool.claimUnderwriter(uw1);
        vm.prank(sponsor);
        pool.claimUnderwriter(sponsor);
        assertEq(usd.balanceOf(uw1), PREMIUM / (ONE + 1)); // under one cent
        assertGe(usd.balanceOf(sponsor), PREMIUM - PREMIUM / ONE);
    }

    /// @dev POOL-3: a claim that turns false during FUNDING can still be launched, an underwriter who has not left with
    ///      {withdrawUnderwriting} by then loses its principal, and the sponsor's burner collects the hunter payout. Here
    ///      a third party moves the value of a state-only claim.
    function test_limit_alreadyFalseClaimCanStillBeLaunched_underwritersWhoStayedLosePrincipal() public {
        ToggleFalsifier stateOnly = new ToggleFalsifier();
        verifier = HashPreimageFalsifier(address(stateOnly));
        CoUnderwritingPool pool = _defaultPool();
        _fundSponsor(pool, usd, MIN_FIRST_LOSS, PREMIUM);
        _underwrite(pool, usd, uw1, MAX_UW);

        stateOnly.set(true);
        vm.startPrank(uw1);
        vm.expectRevert(CoUnderwritingPool.WrongState.selector);
        pool.claimUnderwriter(uw1);
        vm.expectRevert(CoUnderwritingPool.FundingActive.selector);
        pool.cancelFunding();
        vm.stopPrank();

        uint256 id = _launch(pool);
        _externalFalsify(id, attacker, bytes32(uint256(1))); // the sponsor's burner
        pool.finalize();
        vm.prank(uw1);
        pool.claimUnderwriter(uw1);
        assertEq(vault.balanceOf(uw1), 0);
        assertEq(usd.balanceOf(uw1), PREMIUM);
        // 100% less the 3% fee and the 5% tranche: more than twice what the sponsor put in.
        uint256 burnerValue = vault.convertToAssets(reg.shareCredits(address(vault), attacker));
        assertApproxEqAbs(burnerValue, (MIN_FIRST_LOSS + MAX_UW) * 92 / 100, 1);
        assertGt(burnerValue, 2 * (MIN_FIRST_LOSS + PREMIUM));
    }

    /*//////////////////////////////////////////////////////////////
                            FALSIFIED CASES
    //////////////////////////////////////////////////////////////*/

    function test_falsified_fromBondedState() public {
        CoUnderwritingPool pool = _defaultPool();
        _fundSponsor(pool, usd, MIN_FIRST_LOSS, PREMIUM);
        _underwrite(pool, usd, uw1, 25_000 * ONE);
        _underwrite(pool, usd, uw2, 45_000 * ONE);
        uint256 id = _launch(pool);

        _externalFalsify(id, hunter, bytes32(uint256(1)));
        assertTrue(pool.canFinalize());

        // Cannot initiateUnbond on a falsified bond.
        vm.prank(sponsor);
        vm.expectRevert(IPopperRegistry.WrongState.selector);
        pool.initiateUnbond();
        assertEq(uint256(pool.state()), uint256(CoUnderwritingPool.PoolState.BONDED));

        vm.prank(keeper);
        pool.finalize();

        assertEq(uint256(pool.state()), uint256(CoUnderwritingPool.PoolState.SETTLED_FALSIFIED));
        assertEq(pool.underwriterSharePool(), 0);
        assertEq(pool.sponsorSharePayout(), 0);
        assertEq(pool.sponsorPremiumRefund(), 0);

        vm.prank(uw1);
        pool.claimUnderwriter(uw1);
        vm.prank(uw2);
        pool.claimUnderwriter(uw2);
        vm.prank(sponsor);
        pool.claimSponsor(sponsor);

        assertEq(vault.balanceOf(uw1), 0);
        assertEq(vault.balanceOf(uw2), 0);
        assertEq(vault.balanceOf(sponsor), 0);
        assertEq(usd.balanceOf(sponsor), 0);
        assertEq(usd.balanceOf(uw1), (PREMIUM * 25_000 * ONE) / MAX_UW);
        assertEq(usd.balanceOf(uw2), (PREMIUM * 45_000 * ONE) / MAX_UW);
        assertLe(usd.balanceOf(uw1) + usd.balanceOf(uw2), PREMIUM);
        assertGe(usd.balanceOf(uw1) + usd.balanceOf(uw2), PREMIUM - 1);
    }

    function test_falsified_fromUnbondingState() public {
        CoUnderwritingPool pool = _defaultPool();
        _fundSponsor(pool, usd, MIN_FIRST_LOSS, PREMIUM);
        _underwrite(pool, usd, uw1, MAX_UW);
        uint256 id = _launch(pool);

        vm.prank(sponsor);
        pool.initiateUnbond();
        assertEq(uint256(pool.state()), uint256(CoUnderwritingPool.PoolState.UNBONDING));

        // Slashed mid-unbonding.
        _externalFalsify(id, hunter, bytes32(uint256(2)));
        assertTrue(pool.canFinalize());

        pool.finalize();
        assertEq(uint256(pool.state()), uint256(CoUnderwritingPool.PoolState.SETTLED_FALSIFIED));

        vm.prank(uw1);
        pool.claimUnderwriter(uw1);
        assertEq(usd.balanceOf(uw1), PREMIUM);
        assertEq(vault.balanceOf(uw1), 0);
    }

    function test_finalize_respectsRegistryHoldUntilAndExternalSettle() public {
        CoUnderwritingPool pool = _defaultPool();
        _fundSponsor(pool, usd, MIN_FIRST_LOSS, PREMIUM);
        _underwrite(pool, usd, uw1, MAX_UW);
        uint256 id = _launch(pool);

        vm.prank(sponsor);
        pool.initiateUnbond();
        IPopperRegistry.Bond memory b = reg.getBond(id);

        // Commit inside unbonding window pushes holdUntil past unbondReadyAt.
        vm.warp(uint256(b.unbondReadyAt) - 10);
        bytes32 salt = bytes32(uint256(77));
        bytes32 h = reg.commitHashOf(id, hunter, keccak256(abi.encodePacked(salt, bytes("dummy"))), salt);
        vm.prank(hunter);
        reg.commitChallenge{value: DEPOSIT}(id, h);

        b = reg.getBond(id);
        assertGt(b.holdUntil, b.unbondReadyAt);

        // Past unbondReadyAt but still at holdUntil -> blocked.
        vm.warp(b.holdUntil);
        assertFalse(pool.canFinalize());
        vm.expectRevert(CoUnderwritingPool.NotFinalizable.selector);
        pool.finalize();

        // Past holdUntil; third party settles directly on registry first, then pool.finalize() succeeds.
        vm.warp(uint256(b.holdUntil) + 1);
        assertTrue(pool.canFinalize());
        reg.settle(id);
        assertTrue(pool.canFinalize());
        pool.finalize();
        assertEq(uint256(pool.state()), uint256(CoUnderwritingPool.PoolState.SETTLED_WITHDRAWN));
    }

    /*//////////////////////////////////////////////////////////////
                           SPONSOR-ONLY BOND
    //////////////////////////////////////////////////////////////*/

    function test_sponsorOnly_withdrawnRefundsPremium() public {
        CoUnderwritingPool pool = _defaultPool();
        _fundSponsor(pool, usd, MIN_FIRST_LOSS, PREMIUM);
        _launch(pool);

        vm.prank(sponsor);
        pool.initiateUnbond();
        skip(UNBONDING + 1);
        pool.finalize();

        assertEq(pool.underwriterSharePool(), 0);
        assertEq(pool.sponsorSharePayout(), pool.initialBondShares());
        assertEq(pool.sponsorPremiumRefund(), PREMIUM);

        vm.prank(sponsor);
        pool.claimSponsor(sponsor);
        assertEq(vault.balanceOf(sponsor), pool.initialBondShares());
        assertEq(usd.balanceOf(sponsor), PREMIUM);
    }

    function test_sponsorOnly_falsifiedRefundsPremium() public {
        CoUnderwritingPool pool = _defaultPool();
        _fundSponsor(pool, usd, MIN_FIRST_LOSS, PREMIUM);
        uint256 id = _launch(pool);

        _externalFalsify(id, hunter, bytes32(uint256(9)));
        pool.finalize();

        assertEq(uint256(pool.state()), uint256(CoUnderwritingPool.PoolState.SETTLED_FALSIFIED));
        assertEq(pool.sponsorPremiumRefund(), PREMIUM);

        vm.prank(sponsor);
        pool.claimSponsor(sponsor);
        assertEq(vault.balanceOf(sponsor), 0);
        assertEq(usd.balanceOf(sponsor), PREMIUM);
    }

    /*//////////////////////////////////////////////////////////////
                      FUNDING TIMEOUT & CANCELED
    //////////////////////////////////////////////////////////////*/

    function test_cancelFunding_andExactRefunds() public {
        CoUnderwritingPool pool = _defaultPool();
        _fundSponsor(pool, usd, MIN_FIRST_LOSS, PREMIUM);
        _underwrite(pool, usd, uw1, 15_000 * ONE);
        _underwrite(pool, usd, uw2, 25_000 * ONE);

        // At exact deadline: cannot cancel yet.
        vm.warp(pool.FUNDING_DEADLINE());
        assertFalse(pool.canCancel());
        vm.expectRevert(CoUnderwritingPool.FundingActive.selector);
        pool.cancelFunding();

        // One second past deadline: funding/launch revert, cancel succeeds.
        vm.warp(uint256(pool.FUNDING_DEADLINE()) + 1);
        assertTrue(pool.canCancel());

        vm.prank(sponsor);
        vm.expectRevert(CoUnderwritingPool.DeadlinePassed.selector);
        pool.fundSponsor(ONE, 0);

        vm.prank(uw1);
        vm.expectRevert(CoUnderwritingPool.DeadlinePassed.selector);
        pool.underwrite(ONE);

        vm.prank(sponsor);
        vm.expectRevert(CoUnderwritingPool.DeadlinePassed.selector);
        pool.launchBond(
            IFalsifier(address(verifier)),
            abi.encode(keccak256(PROOF)),
            keccak256("spec"),
            "ipfs://spec",
            0,
            0
        );

        vm.prank(keeper);
        pool.cancelFunding();
        assertEq(uint256(pool.state()), uint256(CoUnderwritingPool.PoolState.CANCELED));

        // Second cancel reverts WrongState.
        vm.expectRevert(CoUnderwritingPool.WrongState.selector);
        pool.cancelFunding();

        // Pull exact refunds.
        vm.prank(uw1);
        pool.claimUnderwriter(uw1);
        vm.prank(uw2);
        pool.claimUnderwriter(payoutDest);
        vm.prank(sponsor);
        pool.claimSponsor(sponsor);

        assertEq(usd.balanceOf(uw1), 15_000 * ONE);
        assertEq(usd.balanceOf(payoutDest), 25_000 * ONE);
        assertEq(usd.balanceOf(sponsor), MIN_FIRST_LOSS + PREMIUM);

        // Double claims revert.
        vm.prank(uw1);
        vm.expectRevert(CoUnderwritingPool.AlreadyClaimed.selector);
        pool.claimUnderwriter(uw1);

        vm.prank(sponsor);
        vm.expectRevert(CoUnderwritingPool.AlreadyClaimed.selector);
        pool.claimSponsor(sponsor);
    }

    /*//////////////////////////////////////////////////////////////
              SPONSOR EARLY EXIT & SELF-UNDERWRITING
    //////////////////////////////////////////////////////////////*/

    function test_sponsorEarlyUnbondAndSelfUnderwriting() public {
        CoUnderwritingPool pool = _defaultPool();
        _fundSponsor(pool, usd, MIN_FIRST_LOSS, PREMIUM);

        // Sponsor also participates as a co-underwriter.
        _underwrite(pool, usd, sponsor, 20_000 * ONE);
        _underwrite(pool, usd, uw1, 50_000 * ONE);
        _launch(pool);

        // Sponsor can initiate unbond immediately (before TERM_SECONDS).
        assertFalse(pool.canInitiateUnbond());
        vm.prank(sponsor);
        pool.initiateUnbond();
        assertEq(uint256(pool.state()), uint256(CoUnderwritingPool.PoolState.UNBONDING));

        skip(UNBONDING + 1);
        pool.finalize();

        (uint256 pUwShares, uint256 pUwAsset) = pool.previewUnderwriterClaim(sponsor);
        (uint256 pSpShares, uint256 pSpAsset) = pool.previewSponsorClaim();
        assertGt(pUwShares, 0);
        assertGt(pUwAsset, 0);
        assertGt(pSpShares, 0);
        assertEq(pSpAsset, 0);

        // Sponsor claims both roles independently without collision.
        vm.startPrank(sponsor);
        pool.claimUnderwriter(payoutDest);
        pool.claimSponsor(sponsor);
        vm.stopPrank();

        assertEq(vault.balanceOf(payoutDest), pUwShares);
        assertEq(usd.balanceOf(payoutDest), pUwAsset);
        assertEq(vault.balanceOf(sponsor), pSpShares);
    }

    /*//////////////////////////////////////////////////////////////
                       ACCESS CONTROL & GUARDS
    //////////////////////////////////////////////////////////////*/

    function test_accessControlAndEdgeGuards() public {
        CoUnderwritingPool pool = _defaultPool();

        // Non-sponsor guards
        vm.prank(attacker);
        vm.expectRevert(CoUnderwritingPool.NotSponsor.selector);
        pool.fundSponsor(ONE, 0);

        vm.prank(attacker);
        vm.expectRevert(CoUnderwritingPool.NotSponsor.selector);
        pool.launchBond(
            IFalsifier(address(verifier)),
            abi.encode(keccak256(PROOF)),
            keccak256("spec"),
            "ipfs://spec",
            0,
            0
        );

        // Zero amounts
        vm.prank(sponsor);
        vm.expectRevert(CoUnderwritingPool.ZeroAmount.selector);
        pool.fundSponsor(0, 0);

        vm.prank(uw1);
        vm.expectRevert(CoUnderwritingPool.ZeroAmount.selector);
        pool.underwrite(0);

        // AmountTooLarge and CapExceeded
        uint256 overMax = uint256(type(uint128).max) + 1;
        vm.prank(sponsor);
        vm.expectRevert(CoUnderwritingPool.AmountTooLarge.selector);
        pool.fundSponsor(overMax, 0);

        vm.prank(uw1);
        vm.expectRevert(CoUnderwritingPool.AmountTooLarge.selector);
        pool.underwrite(overMax);

        usd.mint(uw1, MAX_UW + 1);
        vm.startPrank(uw1);
        usd.approve(address(pool), MAX_UW + 1);
        vm.expectRevert(CoUnderwritingPool.CapExceeded.selector);
        pool.underwrite(MAX_UW + 1);
        vm.stopPrank();

        // InsufficientFirstLoss on launch
        _fundSponsor(pool, usd, MIN_FIRST_LOSS - 1, PREMIUM);
        vm.prank(sponsor);
        vm.expectRevert(CoUnderwritingPool.InsufficientFirstLoss.selector);
        pool.launchBond(
            IFalsifier(address(verifier)),
            abi.encode(keccak256(PROOF)),
            keccak256("spec"),
            "ipfs://spec",
            0,
            0
        );

        // Claim guards while FUNDING
        vm.prank(uw1);
        vm.expectRevert(CoUnderwritingPool.ZeroAddress.selector);
        pool.claimUnderwriter(address(0));

        vm.prank(uw1);
        vm.expectRevert(CoUnderwritingPool.InvalidRecipient.selector);
        pool.claimUnderwriter(address(pool));

        vm.prank(uw1);
        vm.expectRevert(CoUnderwritingPool.WrongState.selector);
        pool.claimUnderwriter(uw1);

        vm.prank(attacker);
        vm.expectRevert(CoUnderwritingPool.NotSponsor.selector);
        pool.claimSponsor(attacker);

        vm.prank(sponsor);
        vm.expectRevert(CoUnderwritingPool.ZeroAddress.selector);
        pool.claimSponsor(address(0));

        vm.prank(sponsor);
        vm.expectRevert(CoUnderwritingPool.InvalidRecipient.selector);
        pool.claimSponsor(address(pool));

        vm.prank(sponsor);
        vm.expectRevert(CoUnderwritingPool.WrongState.selector);
        pool.claimSponsor(sponsor);

        // Complete firstLoss + launch
        _fundSponsor(pool, usd, 1, 0);
        _underwrite(pool, usd, uw1, 10_000 * ONE);
        _launch(pool);

        // State guards while BONDED
        vm.prank(sponsor);
        vm.expectRevert(CoUnderwritingPool.WrongState.selector);
        pool.fundSponsor(ONE, 0);

        vm.prank(uw2);
        vm.expectRevert(CoUnderwritingPool.WrongState.selector);
        pool.underwrite(ONE);

        vm.expectRevert(CoUnderwritingPool.WrongState.selector);
        pool.cancelFunding();

        // Finalize while ACTIVE reverts NotFinalizable
        vm.expectRevert(CoUnderwritingPool.NotFinalizable.selector);
        pool.finalize();

        // Non-underwriter claim reverts NothingToClaim after cancel/settle
        vm.prank(sponsor);
        pool.initiateUnbond();
        skip(UNBONDING + 1);
        pool.finalize();

        vm.prank(attacker);
        vm.expectRevert(CoUnderwritingPool.NothingToClaim.selector);
        pool.claimUnderwriter(attacker);
    }

    function test_launchBond_revertsOnZeroShares() public {
        AdjustableRegistry adj = new AdjustableRegistry(vault, usd);
        adj.setZeroSharesOnCreate(true);

        CoUnderwritingPool pool =
            _poolWith(IPopperRegistry(address(adj)), IERC4626(address(vault)), MIN_FIRST_LOSS, MAX_UW);

        _fundSponsor(pool, usd, MIN_FIRST_LOSS, PREMIUM);
        vm.prank(sponsor);
        vm.expectRevert(CoUnderwritingPool.ZeroShares.selector);
        pool.launchBond(
            IFalsifier(address(verifier)), abi.encode(keccak256(PROOF)), SPEC_HASH, "ipfs://spec", 0, 0
        );
    }

    function test_launchBond_revertsOnUncommittedVerifierClaimOrSpec() public {
        CoUnderwritingPool pool = _defaultPool();
        _fundSponsor(pool, usd, MIN_FIRST_LOSS, PREMIUM);

        HashPreimageFalsifier otherVerifier = new HashPreimageFalsifier();
        bytes memory committedClaim = abi.encode(keccak256(PROOF));
        bytes memory wrongClaim = abi.encode(keccak256("other-proof"));

        vm.prank(sponsor);
        vm.expectRevert(CoUnderwritingPool.VerifierMismatch.selector);
        pool.launchBond(IFalsifier(address(otherVerifier)), committedClaim, SPEC_HASH, "ipfs://spec", 0, 0);

        vm.prank(sponsor);
        vm.expectRevert(CoUnderwritingPool.ClaimParamsMismatch.selector);
        pool.launchBond(IFalsifier(address(verifier)), wrongClaim, SPEC_HASH, "ipfs://spec", 0, 0);

        vm.prank(sponsor);
        vm.expectRevert(CoUnderwritingPool.SpecHashMismatch.selector);
        pool.launchBond(
            IFalsifier(address(verifier)), committedClaim, keccak256("wrong-spec"), "ipfs://spec", 0, 0
        );

        // Exact committed identity succeeds.
        uint256 id = _launch(pool);
        assertEq(pool.bondId(), id);
        assertEq(uint256(pool.state()), uint256(CoUnderwritingPool.PoolState.BONDED));
    }

    function test_launchBond_revertsOnInsufficientPremium() public {
        CoUnderwritingPool.PoolConfig memory cfg = _baseConfig();
        cfg.minPremium = PREMIUM;
        CoUnderwritingPool pool = new CoUnderwritingPool(cfg);

        _fundSponsor(pool, usd, MIN_FIRST_LOSS, PREMIUM - 1);
        vm.prank(sponsor);
        vm.expectRevert(CoUnderwritingPool.InsufficientPremium.selector);
        pool.launchBond(
            IFalsifier(address(verifier)), abi.encode(keccak256(PROOF)), SPEC_HASH, "ipfs://spec", 0, 0
        );

        // Top up the remaining 1 wei of premium -> launch succeeds.
        _fundSponsor(pool, usd, 0, 1);
        uint256 id = _launch(pool);
        assertEq(pool.bondId(), id);
        assertEq(uint256(pool.state()), uint256(CoUnderwritingPool.PoolState.BONDED));
    }

    function test_sponsorExceedingMaxAmountWithFirstLoss_reverts() public {
        CoUnderwritingPool pool =
            _poolWith(reg, IERC4626(address(vault)), 100, uint256(type(uint128).max) - 100);

        // Sponsor funds 500 first-loss (above min 100).
        _fundSponsor(pool, usd, 500, 0);

        // Underwriter tries to deposit maxUnderwriterAssets (would make sum = MAX_AMOUNT + 400).
        uint256 attempt = uint256(type(uint128).max) - 100;
        usd.mint(uw1, attempt);
        vm.startPrank(uw1);
        usd.approve(address(pool), attempt);
        vm.expectRevert(CoUnderwritingPool.AmountTooLarge.selector);
        pool.underwrite(attempt);
        vm.stopPrank();
    }

    /*//////////////////////////////////////////////////////////////
              FEE-ON-TRANSFER, USDT-LIKE & REENTRANCY
    //////////////////////////////////////////////////////////////*/

    function test_feeOnTransferAsset_rejected() public {
        AdvAsset taxAsset = new AdvAsset("Tax USD", "tUSD", 6);
        AdvVault taxVault = new AdvVault(address(taxAsset), 6, 3);
        taxAsset.setTaxBps(100); // 1% transfer tax

        CoUnderwritingPool pool = _poolWith(reg, IERC4626(address(taxVault)), MIN_FIRST_LOSS, MAX_UW);

        taxAsset.mint(sponsor, MIN_FIRST_LOSS);
        vm.startPrank(sponsor);
        taxAsset.approve(address(pool), MIN_FIRST_LOSS);
        vm.expectRevert(CoUnderwritingPool.TokenTransferMismatch.selector);
        pool.fundSponsor(MIN_FIRST_LOSS, 0);
        vm.stopPrank();

        taxAsset.mint(uw1, 1_000 * ONE);
        vm.startPrank(uw1);
        taxAsset.approve(address(pool), 1_000 * ONE);
        vm.expectRevert(CoUnderwritingPool.TokenTransferMismatch.selector);
        pool.underwrite(1_000 * ONE);
        vm.stopPrank();
    }

    function test_usdtLikeNonReturningAsset_supported() public {
        UsdtLike usdt = new UsdtLike();
        UsdtVault uVault = new UsdtVault(usdt);

        CoUnderwritingPool pool = _poolWith(reg, IERC4626(address(uVault)), MIN_FIRST_LOSS, MAX_UW);

        usdt.mint(sponsor, MIN_FIRST_LOSS + PREMIUM);
        vm.startPrank(sponsor);
        usdt.approve(address(pool), MIN_FIRST_LOSS + PREMIUM);
        pool.fundSponsor(MIN_FIRST_LOSS, PREMIUM);
        vm.stopPrank();

        usdt.mint(uw1, 10_000 * ONE);
        vm.startPrank(uw1);
        usdt.approve(address(pool), 10_000 * ONE);
        pool.underwrite(10_000 * ONE);
        vm.stopPrank();

        _launch(pool);
        vm.prank(sponsor);
        pool.initiateUnbond();
        skip(UNBONDING + 1);
        pool.finalize();

        vm.prank(uw1);
        pool.claimUnderwriter(uw1);
        vm.prank(sponsor);
        pool.claimSponsor(sponsor);

        assertEq(usdt.balanceOf(uw1), PREMIUM);
        assertGt(uVault.balanceOf(uw1), 0);
        assertGt(uVault.balanceOf(sponsor), 0);
    }

    function test_reentrancy_assetAndShareHooksBlocked() public {
        ReentrantAsset rAsset = new ReentrantAsset();
        SimpleAssetVault rVault = new SimpleAssetVault(rAsset);

        CoUnderwritingPool pool = _poolWith(reg, IERC4626(address(rVault)), MIN_FIRST_LOSS, MAX_UW);

        rAsset.mint(sponsor, MIN_FIRST_LOSS + PREMIUM);
        rAsset.mint(uw1, 10_000 * ONE);
        rAsset.arm(pool, true);

        vm.startPrank(sponsor);
        rAsset.approve(address(pool), MIN_FIRST_LOSS + PREMIUM);
        pool.fundSponsor(MIN_FIRST_LOSS, PREMIUM);
        vm.stopPrank();

        vm.startPrank(uw1);
        rAsset.approve(address(pool), 10_000 * ONE);
        pool.underwrite(10_000 * ONE);
        vm.stopPrank();

        assertGt(rAsset.attempts(), 0);
        assertEq(rAsset.attempts(), rAsset.blocked());

        // Also check transfer hook during cancel claim.
        skip(FUNDING_WINDOW + 1);
        pool.cancelFunding();
        uint256 prevAttempts = rAsset.attempts();
        vm.prank(uw1);
        pool.claimUnderwriter(uw1);
        assertGt(rAsset.attempts(), prevAttempts);
        assertEq(rAsset.attempts(), rAsset.blocked());

        // Vault share transfer reentrancy hook during settled claim.
        ReentrantPoolShareVault rv = new ReentrantPoolShareVault(usd, 3);
        CoUnderwritingPool pool2 = _poolWith(reg, IERC4626(address(rv)), MIN_FIRST_LOSS, MAX_UW);
        _fundSponsor(pool2, usd, MIN_FIRST_LOSS, PREMIUM);
        _underwrite(pool2, usd, uw2, 20_000 * ONE);
        _launch(pool2);
        vm.prank(sponsor);
        pool2.initiateUnbond();
        skip(UNBONDING + 1);
        pool2.finalize();

        rv.arm(pool2, true);
        vm.prank(uw2);
        pool2.claimUnderwriter(uw2);
        vm.prank(sponsor);
        pool2.claimSponsor(sponsor);
        assertGt(rv.attempts(), 0);
        assertEq(rv.attempts(), rv.blocked());
    }

    /*//////////////////////////////////////////////////////////////
                       FUZZ: SOLVENCY INVARIANTS
    //////////////////////////////////////////////////////////////*/

    function testFuzz_waterfallSolvencyAndSeniorFirst(
        uint256 firstLoss,
        uint256 premium,
        uint256 stake1,
        uint256 stake2,
        uint256 stake3,
        uint16 shareMultBps
    ) public {
        firstLoss = bound(firstLoss, 1 * ONE, 100_000 * ONE);
        premium = bound(premium, 0, 50_000 * ONE);
        stake1 = bound(stake1, 1 * ONE, 50_000 * ONE);
        stake2 = bound(stake2, 1 * ONE, 50_000 * ONE);
        stake3 = bound(stake3, 1 * ONE, 50_000 * ONE);
        shareMultBps = uint16(bound(shareMultBps, 0, 15_000)); // 0% to 150%

        uint256 totalUw = stake1 + stake2 + stake3;
        AdjustableRegistry adj = new AdjustableRegistry(vault, usd);
        CoUnderwritingPool pool =
            _poolWith(IPopperRegistry(address(adj)), IERC4626(address(vault)), firstLoss, totalUw);

        _fundSponsor(pool, usd, firstLoss, premium);
        _underwrite(pool, usd, uw1, stake1);
        _underwrite(pool, usd, uw2, stake2);
        _underwrite(pool, usd, uw3, stake3);
        _launch(pool);

        uint256 initShares = pool.initialBondShares();
        uint256 returnedShares = (initShares * shareMultBps) / 10_000;
        if (returnedShares > initShares) {
            adj.setOverrideReturnedShares(initShares);
            adj.setMintBonusSharesOnWithdraw(returnedShares - initShares);
        } else {
            adj.setOverrideReturnedShares(returnedShares);
        }

        vm.prank(sponsor);
        pool.initiateUnbond();
        skip(UNBONDING + 1);
        pool.finalize();

        uint256 uwPool = pool.underwriterSharePool();
        assertEq(uwPool + pool.sponsorSharePayout(), returnedShares);

        // Senior-first property: if returnedShares <= initShares, sponsor only receives shares above seniorCap.
        {
            uint256 bonded = pool.totalBondedAssets();
            uint256 seniorCap = (initShares * pool.totalUnderwritten() + bonded - 1) / bonded;
            if (returnedShares <= seniorCap) {
                assertEq(pool.sponsorSharePayout(), 0);
                assertEq(uwPool, returnedShares);
            } else if (returnedShares <= initShares) {
                assertEq(uwPool, seniorCap);
                assertEq(pool.sponsorSharePayout(), returnedShares - seniorCap);
            }
        }

        vm.prank(uw1);
        pool.claimUnderwriter(uw1);
        vm.prank(uw2);
        pool.claimUnderwriter(uw2);
        vm.prank(uw3);
        pool.claimUnderwriter(uw3);
        vm.prank(sponsor);
        pool.claimSponsor(sponsor);

        uint256 sumUwShares = vault.balanceOf(uw1) + vault.balanceOf(uw2) + vault.balanceOf(uw3);
        uint256 sumUwPrem = usd.balanceOf(uw1) + usd.balanceOf(uw2) + usd.balanceOf(uw3);

        assertLe(sumUwShares, uwPool);
        assertLe(sumUwShares + vault.balanceOf(sponsor), returnedShares);
        assertLe(uwPool - sumUwShares, 2); // at most 1 wei rounding dust per extra claimant
        assertLe(sumUwPrem, pool.premiumAssets());
        assertLe(pool.premiumAssets() - sumUwPrem, 2);
    }

    /*//////////////////////////////////////////////////////////////
                  STRESS: 50 CONCURRENT UNDERWRITERS
    //////////////////////////////////////////////////////////////*/

    function test_stress_50ConcurrentUnderwritersWithDrawdown() public {
        uint256 n = 50;
        uint256 firstLoss = 250_000 * ONE;
        uint256 premium = 50_000 * ONE;
        uint256 maxUw = 500_000 * ONE;

        AdjustableRegistry adj = new AdjustableRegistry(vault, usd);
        CoUnderwritingPool pool =
            _poolWith(IPopperRegistry(address(adj)), IERC4626(address(vault)), firstLoss, maxUw);

        _fundSponsor(pool, usd, firstLoss, premium);

        address[] memory uws = new address[](n);
        uint256 totalDeposited;
        for (uint256 i; i < n; ++i) {
            address who = makeAddr(string(abi.encodePacked("stress_uw_", i)));
            uws[i] = who;
            uint256 amt = (5_000 + i * 200) * ONE; // ranges 5,000 .. 14,800 -> sum = 495,000 <= 500,000
            _underwrite(pool, usd, who, amt);
            totalDeposited += amt;
        }
        assertEq(pool.totalUnderwritten(), totalDeposited);

        _launch(pool);

        uint256 initShares = pool.initialBondShares();
        // 25% share drawdown (< 33.6% first-loss ratio) -> underwriters stay whole, sponsor takes hit.
        uint256 returnedShares = (initShares * 75) / 100;
        adj.setOverrideReturnedShares(returnedShares);

        vm.prank(sponsor);
        pool.initiateUnbond();
        skip(UNBONDING + 1);
        pool.finalize();

        uint256 uwPool = pool.underwriterSharePool();
        uint256 spPayout = pool.sponsorSharePayout();
        assertEq(uwPool + spPayout, returnedShares);

        uint256 claimedShares;
        uint256 claimedPrem;
        for (uint256 i; i < n; ++i) {
            vm.prank(uws[i]);
            pool.claimUnderwriter(uws[i]);
            claimedShares += vault.balanceOf(uws[i]);
            claimedPrem += usd.balanceOf(uws[i]);
        }

        vm.prank(sponsor);
        pool.claimSponsor(sponsor);

        assertLe(claimedShares, uwPool);
        assertLe(uwPool - claimedShares, n);
        assertLe(claimedPrem, premium);
        assertLe(premium - claimedPrem, n);
        assertEq(vault.balanceOf(sponsor), spPayout);
        // Exact conservation: everything remaining in the pool is purely rounding dust.
        assertEq(vault.balanceOf(address(pool)), uwPool - claimedShares);
        assertEq(usd.balanceOf(address(pool)), premium - claimedPrem);
    }

    /*//////////////////////////////////////////////////////////////
                       COMPLETE COVERAGE GUARDS
    //////////////////////////////////////////////////////////////*/

    function test_fundSponsor_overflowAndCapGuards() public {
        CoUnderwritingPool pool = _defaultPool();
        uint256 maxAmt = uint256(type(uint128).max);
        uint256 overMax = maxAmt + 1;

        // Direct premium > MAX_AMOUNT.
        vm.prank(sponsor);
        vm.expectRevert(CoUnderwritingPool.AmountTooLarge.selector);
        pool.fundSponsor(0, overMax);

        // Cumulative newFirstLoss > MAX_AMOUNT (use pool with maxFirstLoss room via two calls).
        CoUnderwritingPool poolFl = _poolWith(reg, IERC4626(address(vault)), 100, 100);
        usd.mint(sponsor, maxAmt);
        vm.startPrank(sponsor);
        usd.approve(address(poolFl), maxAmt);
        poolFl.fundSponsor(maxAmt, 0);
        vm.expectRevert(CoUnderwritingPool.AmountTooLarge.selector);
        poolFl.fundSponsor(1, 0);
        vm.stopPrank();

        // Cumulative newPremium > MAX_AMOUNT.
        CoUnderwritingPool poolPrem = _poolWith(reg, IERC4626(address(vault)), 100, 100);
        usd.mint(sponsor, maxAmt);
        vm.startPrank(sponsor);
        usd.approve(address(poolPrem), maxAmt);
        poolPrem.fundSponsor(0, maxAmt);
        vm.expectRevert(CoUnderwritingPool.AmountTooLarge.selector);
        poolPrem.fundSponsor(0, 1);
        vm.stopPrank();

        // newFirstLoss + totalUnderwritten > MAX_AMOUNT (underwriter fills near MAX_AMOUNT first).
        CoUnderwritingPool poolSum = _poolWith(reg, IERC4626(address(vault)), 100, maxAmt - 100);
        _underwrite(poolSum, usd, uw1, maxAmt - 100);
        vm.prank(sponsor);
        vm.expectRevert(CoUnderwritingPool.AmountTooLarge.selector);
        poolSum.fundSponsor(101, 0);
    }

    function test_stateGuards_allLifecycleMethodsAndViews() public {
        // FUNDING state guards & view checks.
        CoUnderwritingPool pool = _defaultPool();
        assertFalse(pool.canCancel());
        assertFalse(pool.canInitiateUnbond());
        assertFalse(pool.canFinalize());
        (uint256 ps, uint256 pa) = pool.previewSponsorClaim();
        assertEq(ps, 0);
        assertEq(pa, 0);
        (uint256 pu, uint256 pua) = pool.previewUnderwriterClaim(uw1);
        assertEq(pu, 0);
        assertEq(pua, 0);

        vm.prank(sponsor);
        vm.expectRevert(CoUnderwritingPool.WrongState.selector);
        pool.initiateUnbond();

        vm.expectRevert(CoUnderwritingPool.WrongState.selector);
        pool.finalize();

        // Underwrite before launch so stake > 0 while FUNDING/BONDED/UNBONDING.
        _fundSponsor(pool, usd, MIN_FIRST_LOSS, PREMIUM);
        _underwrite(pool, usd, uw1, 10_000 * ONE);
        (pu, pua) = pool.previewUnderwriterClaim(uw1);
        assertEq(pu, 0);
        assertEq(pua, 0);
        (pu, pua) = pool.previewUnderwriterClaim(attacker);
        assertEq(pu, 0);
        assertEq(pua, 0);

        // Launch -> BONDED guards.
        _launch(pool);
        assertFalse(pool.canCancel());
        assertFalse(pool.canFinalize());
        vm.prank(sponsor);
        vm.expectRevert(CoUnderwritingPool.WrongState.selector);
        pool.launchBond(
            IFalsifier(address(verifier)), abi.encode(keccak256(PROOF)), SPEC_HASH, "ipfs://spec", 0, 0
        );
        vm.prank(uw1);
        vm.expectRevert(CoUnderwritingPool.WrongState.selector);
        pool.claimUnderwriter(uw1);
        vm.prank(sponsor);
        vm.expectRevert(CoUnderwritingPool.WrongState.selector);
        pool.claimSponsor(sponsor);
        (pu, pua) = pool.previewUnderwriterClaim(uw1);
        assertEq(pu, 0);
        assertEq(pua, 0);
        (ps, pa) = pool.previewSponsorClaim();
        assertEq(ps, 0);
        assertEq(pa, 0);

        // UNBONDING guards.
        vm.prank(sponsor);
        pool.initiateUnbond();
        assertFalse(pool.canInitiateUnbond());
        vm.prank(sponsor);
        vm.expectRevert(CoUnderwritingPool.WrongState.selector);
        pool.initiateUnbond();
        vm.prank(uw1);
        vm.expectRevert(CoUnderwritingPool.WrongState.selector);
        pool.claimUnderwriter(uw1);
        vm.prank(sponsor);
        vm.expectRevert(CoUnderwritingPool.WrongState.selector);
        pool.claimSponsor(sponsor);

        // SETTLED_WITHDRAWN guards.
        skip(UNBONDING + 1);
        pool.finalize();
        assertFalse(pool.canFinalize());
        assertFalse(pool.canInitiateUnbond());
        vm.expectRevert(CoUnderwritingPool.WrongState.selector);
        pool.finalize();

        // CANCELED guards & previews.
        CoUnderwritingPool canceled = _defaultPool();
        _fundSponsor(canceled, usd, MIN_FIRST_LOSS, PREMIUM);
        _underwrite(canceled, usd, uw1, 15_000 * ONE);
        skip(FUNDING_WINDOW + 1);
        canceled.cancelFunding();
        assertFalse(canceled.canCancel());
        assertFalse(canceled.canInitiateUnbond());
        assertFalse(canceled.canFinalize());
        vm.prank(sponsor);
        vm.expectRevert(CoUnderwritingPool.WrongState.selector);
        canceled.launchBond(
            IFalsifier(address(verifier)), abi.encode(keccak256(PROOF)), SPEC_HASH, "ipfs://spec", 0, 0
        );
        vm.prank(sponsor);
        vm.expectRevert(CoUnderwritingPool.WrongState.selector);
        canceled.initiateUnbond();
        vm.expectRevert(CoUnderwritingPool.WrongState.selector);
        canceled.finalize();
        (pu, pua) = canceled.previewUnderwriterClaim(uw1);
        assertEq(pu, 0);
        assertEq(pua, 15_000 * ONE);
        (ps, pa) = canceled.previewSponsorClaim();
        assertEq(ps, 0);
        assertEq(pa, MIN_FIRST_LOSS + PREMIUM);

        // SETTLED_FALSIFIED previews (both with underwriters and sponsor-only).
        CoUnderwritingPool falsifiedPool = _defaultPool();
        _fundSponsor(falsifiedPool, usd, MIN_FIRST_LOSS, PREMIUM);
        _underwrite(falsifiedPool, usd, uw1, 20_000 * ONE);
        uint256 fId = _launch(falsifiedPool);
        _externalFalsify(fId, hunter, bytes32(uint256(41)));
        falsifiedPool.finalize();
        assertFalse(falsifiedPool.canFinalize());
        (pu, pua) = falsifiedPool.previewUnderwriterClaim(uw1);
        assertEq(pu, 0);
        assertEq(pua, PREMIUM);
        (ps, pa) = falsifiedPool.previewSponsorClaim();
        assertEq(ps, 0);
        assertEq(pa, 0);

        CoUnderwritingPool falsifiedSponsorOnly = _defaultPool();
        _fundSponsor(falsifiedSponsorOnly, usd, MIN_FIRST_LOSS, PREMIUM);
        uint256 fsId = _launch(falsifiedSponsorOnly);
        _externalFalsify(fsId, hunter, bytes32(uint256(42)));
        falsifiedSponsorOnly.finalize();
        (ps, pa) = falsifiedSponsorOnly.previewSponsorClaim();
        assertEq(ps, 0);
        assertEq(pa, PREMIUM);
    }

    function test_finalize_revertsIfRegistrySettleLeavesBondUnbonding() public {
        AdjustableRegistry adj = new AdjustableRegistry(vault, usd);
        adj.setSkipStateChangeOnSettle(true);
        CoUnderwritingPool pool =
            _poolWith(IPopperRegistry(address(adj)), IERC4626(address(vault)), MIN_FIRST_LOSS, MAX_UW);
        _fundSponsor(pool, usd, MIN_FIRST_LOSS, PREMIUM);
        _underwrite(pool, usd, uw1, 10_000 * ONE);
        _launch(pool);
        vm.prank(sponsor);
        pool.initiateUnbond();
        skip(UNBONDING + 1);
        vm.expectRevert(CoUnderwritingPool.NotFinalizable.selector);
        pool.finalize();
    }

    function test_zeroPayoutClaims_succeed() public {
        // Zero premium + withdrawn -> underwriter assetOut == 0.
        CoUnderwritingPool poolW = _defaultPool();
        _fundSponsor(poolW, usd, MIN_FIRST_LOSS, 0);
        _underwrite(poolW, usd, uw1, 10_000 * ONE);
        _launch(poolW);
        vm.prank(sponsor);
        poolW.initiateUnbond();
        skip(UNBONDING + 1);
        poolW.finalize();
        vm.prank(uw1);
        poolW.claimUnderwriter(uw1);
        assertGt(vault.balanceOf(uw1), 0);
        assertEq(usd.balanceOf(uw1), 0);

        // Zero premium + falsified -> underwriter sharesOut == 0 && assetOut == 0.
        CoUnderwritingPool poolF = _defaultPool();
        _fundSponsor(poolF, usd, MIN_FIRST_LOSS, 0);
        _underwrite(poolF, usd, uw2, 10_000 * ONE);
        uint256 fId = _launch(poolF);
        _externalFalsify(fId, hunter, bytes32(uint256(51)));
        poolF.finalize();
        vm.prank(uw2);
        poolF.claimUnderwriter(uw2);
        assertEq(vault.balanceOf(uw2), 0);
        assertEq(usd.balanceOf(uw2), 0);

        // Unfunded sponsor + canceled -> sponsor sharesOut == 0 && assetOut == 0.
        CoUnderwritingPool poolC = _defaultPool();
        skip(FUNDING_WINDOW + 1);
        poolC.cancelFunding();
        vm.prank(sponsor);
        poolC.claimSponsor(sponsor);
        assertEq(vault.balanceOf(sponsor), 0);
        assertEq(usd.balanceOf(sponsor), 0);
    }

    function test_weirdBalanceDeltas_revertTokenTransferMismatch() public {
        WeirdBalanceAsset wa = new WeirdBalanceAsset();
        WeirdBalanceVault wv = new WeirdBalanceVault(wa);
        CoUnderwritingPool pool = _poolWith(reg, IERC4626(address(wv)), MIN_FIRST_LOSS, MAX_UW);

        // 1. transferFrom leaves pool balance lower than before (after_ < before_).
        wa.mint(sponsor, MIN_FIRST_LOSS);
        wa.setDrainOnTransferFrom(true);
        vm.startPrank(sponsor);
        wa.approve(address(pool), MIN_FIRST_LOSS);
        vm.expectRevert(CoUnderwritingPool.TokenTransferMismatch.selector);
        pool.fundSponsor(MIN_FIRST_LOSS, 0);
        vm.stopPrank();
        wa.setDrainOnTransferFrom(false);

        // Fund honestly and cancel so we can test outgoing transfer mismatches.
        wa.mint(address(pool), 0); // ensure code path clean
        vm.startPrank(sponsor);
        pool.fundSponsor(MIN_FIRST_LOSS, 0);
        vm.stopPrank();
        wa.mint(uw1, 10_000 * ONE);
        vm.startPrank(uw1);
        wa.approve(address(pool), 10_000 * ONE);
        pool.underwrite(10_000 * ONE);
        vm.stopPrank();
        skip(FUNDING_WINDOW + 1);
        pool.cancelFunding();

        // 2. transfer deducts less than requested (before_ - after_ != amount).
        wa.setTransferMode(1);
        vm.prank(uw1);
        vm.expectRevert(CoUnderwritingPool.TokenTransferMismatch.selector);
        pool.claimUnderwriter(uw1);

        // 3. transfer increases sender balance (after_ > before_).
        wa.setTransferMode(2);
        vm.prank(sponsor);
        vm.expectRevert(CoUnderwritingPool.TokenTransferMismatch.selector);
        pool.claimSponsor(sponsor);
    }

    /*//////////////////////////////////////////////////////////////
              FUNDING PERIOD CAP (POOL-2, DECIDED 2026-12-24)
    //////////////////////////////////////////////////////////////*/

    function test_constructor_fundingDeadlineBounds() public {
        vm.warp(1_800_000_000);
        CoUnderwritingPool.PoolConfig memory cfg = _baseConfig();

        // Upper boundary: exactly 180 days is allowed, one second more is not.
        cfg.fundingDeadline = uint40(block.timestamp) + 180 days;
        CoUnderwritingPool pool = new CoUnderwritingPool(cfg);
        assertEq(pool.MAX_FUNDING_PERIOD(), 180 days);
        assertEq(pool.FUNDING_DEADLINE(), block.timestamp + 180 days);
        cfg.fundingDeadline = uint40(block.timestamp) + 180 days + 1;
        vm.expectRevert(CoUnderwritingPool.InvalidDeadline.selector);
        new CoUnderwritingPool(cfg);
        cfg.fundingDeadline = type(uint40).max;
        vm.expectRevert(CoUnderwritingPool.InvalidDeadline.selector);
        new CoUnderwritingPool(cfg);

        // Lower boundary, unchanged: strictly in the future.
        cfg.fundingDeadline = uint40(block.timestamp) + 1;
        assertEq(new CoUnderwritingPool(cfg).FUNDING_DEADLINE(), block.timestamp + 1);
        cfg.fundingDeadline = uint40(block.timestamp);
        vm.expectRevert(CoUnderwritingPool.InvalidDeadline.selector);
        new CoUnderwritingPool(cfg);
    }

    /*//////////////////////////////////////////////////////////////
              MINIMUM UNDERWRITING (POOL-1, DECIDED 2026-12-24)
    //////////////////////////////////////////////////////////////*/

    function _launchMin(CoUnderwritingPool pool, uint256 minUnderwritten) internal returns (uint256 id) {
        vm.prank(sponsor);
        id = pool.launchBond(
            IFalsifier(address(verifier)),
            abi.encode(keccak256(PROOF)),
            SPEC_HASH,
            "ipfs://spec",
            0,
            minUnderwritten
        );
    }

    function _expectLaunchRefused(CoUnderwritingPool pool, uint256 minUnderwritten) internal {
        vm.expectRevert(CoUnderwritingPool.InsufficientUnderwriting.selector);
        _launchMin(pool, minUnderwritten);
        assertEq(uint256(pool.state()), uint256(CoUnderwritingPool.PoolState.FUNDING));
    }

    function test_launchBond_minUnderwritten_boundary() public {
        CoUnderwritingPool pool = _defaultPool();
        _fundSponsor(pool, usd, MIN_FIRST_LOSS, PREMIUM);
        _expectLaunchRefused(pool, 1); // nobody underwrote yet
        _underwrite(pool, usd, uw1, 10_000 * ONE);
        _expectLaunchRefused(pool, 10_000 * ONE + 1);
        _expectLaunchRefused(pool, type(uint256).max);

        uint256 id = _launchMin(pool, 10_000 * ONE);
        assertEq(pool.totalBondedAssets(), MIN_FIRST_LOSS + 10_000 * ONE);
        assertEq(reg.getBond(id).principalAssets, MIN_FIRST_LOSS + 10_000 * ONE);
    }

    /// @dev The check runs before any external call: it still answers when every contract the pool could call is broken.
    function test_launchBond_minUnderwritten_checkedBeforeAnyExternalCall() public {
        CoUnderwritingPool pool = _defaultPool();
        _fundSponsor(pool, usd, MIN_FIRST_LOSS, PREMIUM);
        _underwrite(pool, usd, uw1, ONE);
        vm.etch(address(reg), hex"fe");
        vm.etch(address(vault), hex"fe");
        vm.etch(address(usd), hex"fe");
        _expectLaunchRefused(pool, ONE + 1);
        vm.expectRevert(); // the minimum is met: now the broken asset is reached
        _launchMin(pool, ONE);
    }

    /// @dev POOL-1: the dust deposit of the `test_limit_*` case, refused by a minimum.
    function test_dustFrontRun_refusedByMinUnderwritten() public {
        CoUnderwritingPool pool = _defaultPool();
        _fundSponsor(pool, usd, MIN_FIRST_LOSS, PREMIUM);
        _underwrite(pool, usd, attacker, 1);
        _expectLaunchRefused(pool, 20_000 * ONE);

        // Real underwriters arrive: the same call goes through and dust is paid like dust.
        _underwrite(pool, usd, uw1, 20_000 * ONE);
        _launchMin(pool, 20_000 * ONE);
        vm.prank(sponsor);
        pool.initiateUnbond();
        skip(UNBONDING + 1);
        pool.finalize();
        vm.prank(attacker);
        pool.claimUnderwriter(attacker);
        assertEq(usd.balanceOf(attacker), 0); // floor(PREMIUM / (20_000e6 + 1))
    }

    /*//////////////////////////////////////////////////////////////
            WITHDRAWAL DURING FUNDING (POOL-3, DECIDED 2026-12-24)
    //////////////////////////////////////////////////////////////*/

    function _withdraw(CoUnderwritingPool pool, address who, uint256 amount, address to) internal {
        vm.prank(who);
        pool.withdrawUnderwriting(amount, to);
    }

    /// @dev FUNDING invariant: nothing but the tracked deposits is in the pool.
    function _assertFundingBalance(CoUnderwritingPool pool) internal view {
        assertEq(
            usd.balanceOf(address(pool)),
            pool.sponsorFirstLoss() + pool.premiumAssets() + pool.totalUnderwritten(),
            "pool balance"
        );
    }

    function test_withdrawUnderwriting_partialThenFull() public {
        CoUnderwritingPool pool = _defaultPool();
        _fundSponsor(pool, usd, MIN_FIRST_LOSS, PREMIUM);
        _underwrite(pool, usd, uw1, 15_000 * ONE);
        _underwrite(pool, usd, uw2, 25_000 * ONE);

        vm.expectEmit(address(pool));
        emit CoUnderwritingPool.UnderwritingWithdrawn(uw1, payoutDest, 5_000 * ONE);
        _withdraw(pool, uw1, 5_000 * ONE, payoutDest);
        assertEq(usd.balanceOf(payoutDest), 5_000 * ONE);
        assertEq(usd.balanceOf(uw1), 0);
        assertEq(pool.underwrites(uw1), 10_000 * ONE);
        assertEq(pool.totalUnderwritten(), 35_000 * ONE);
        _assertFundingBalance(pool);

        _withdraw(pool, uw1, 10_000 * ONE, uw1);
        assertEq(usd.balanceOf(uw1), 10_000 * ONE);
        assertEq(pool.underwrites(uw1), 0);
        assertEq(pool.underwrites(uw2), 25_000 * ONE);
        assertEq(pool.totalUnderwritten(), 25_000 * ONE);
        assertEq(pool.sponsorFirstLoss(), MIN_FIRST_LOSS);
        assertEq(pool.premiumAssets(), PREMIUM);
        _assertFundingBalance(pool);

        // Nothing is left to take a second time, neither now nor after a cancellation.
        vm.expectRevert(CoUnderwritingPool.InsufficientStake.selector);
        _withdraw(pool, uw1, 1, uw1);
        skip(FUNDING_WINDOW + 1);
        pool.cancelFunding();
        vm.prank(uw1);
        vm.expectRevert(CoUnderwritingPool.NothingToClaim.selector);
        pool.claimUnderwriter(uw1);
        vm.prank(uw2);
        pool.claimUnderwriter(uw2);
        assertEq(usd.balanceOf(uw2), 25_000 * ONE);
        vm.prank(sponsor);
        pool.claimSponsor(sponsor);
        assertEq(usd.balanceOf(address(pool)), 0);
    }

    function test_withdrawUnderwriting_reverts() public {
        CoUnderwritingPool pool = _defaultPool();
        _fundSponsor(pool, usd, MIN_FIRST_LOSS, PREMIUM);
        _underwrite(pool, usd, uw1, 15_000 * ONE);
        _underwrite(pool, usd, uw2, 25_000 * ONE);

        // Same recipient rules as claimUnderwriter.
        vm.expectRevert(CoUnderwritingPool.ZeroAddress.selector);
        _withdraw(pool, uw1, ONE, address(0));
        vm.expectRevert(CoUnderwritingPool.InvalidRecipient.selector);
        _withdraw(pool, uw1, ONE, address(pool));
        vm.expectRevert(CoUnderwritingPool.ZeroAmount.selector);
        _withdraw(pool, uw1, 0, uw1);

        // Never more than the own stake, whatever the pool holds.
        vm.expectRevert(CoUnderwritingPool.InsufficientStake.selector);
        _withdraw(pool, uw1, 15_000 * ONE + 1, uw1);
        vm.expectRevert(CoUnderwritingPool.InsufficientStake.selector);
        _withdraw(pool, uw1, type(uint256).max, uw1);
        vm.expectRevert(CoUnderwritingPool.InsufficientStake.selector);
        _withdraw(pool, attacker, 1, attacker);
        // First loss and premium are not a stake: the sponsor can take back only what it underwrote.
        vm.expectRevert(CoUnderwritingPool.InsufficientStake.selector);
        _withdraw(pool, sponsor, 1, sponsor);
        _underwrite(pool, usd, sponsor, ONE);
        vm.expectRevert(CoUnderwritingPool.InsufficientStake.selector);
        _withdraw(pool, sponsor, ONE + 1, sponsor);
        _withdraw(pool, sponsor, ONE, sponsor);

        assertEq(pool.totalUnderwritten(), 40_000 * ONE);
        assertEq(pool.underwrites(uw1), 15_000 * ONE);
        _assertFundingBalance(pool);
    }

    function test_withdrawUnderwriting_wrongStates() public {
        CoUnderwritingPool pool = _defaultPool();
        _fundSponsor(pool, usd, MIN_FIRST_LOSS, PREMIUM);
        _underwrite(pool, usd, uw1, 10_000 * ONE);
        _launch(pool);
        _expectWithdrawWrongState(pool, CoUnderwritingPool.PoolState.BONDED);
        vm.prank(sponsor);
        pool.initiateUnbond();
        _expectWithdrawWrongState(pool, CoUnderwritingPool.PoolState.UNBONDING);
        skip(UNBONDING + 1);
        pool.finalize();
        _expectWithdrawWrongState(pool, CoUnderwritingPool.PoolState.SETTLED_WITHDRAWN);

        pool = _defaultPool();
        _fundSponsor(pool, usd, MIN_FIRST_LOSS, PREMIUM);
        _underwrite(pool, usd, uw1, 10_000 * ONE);
        _externalFalsify(_launch(pool), hunter, bytes32(uint256(7)));
        pool.finalize();
        _expectWithdrawWrongState(pool, CoUnderwritingPool.PoolState.SETTLED_FALSIFIED);

        pool = _defaultPool();
        _underwrite(pool, usd, uw1, 10_000 * ONE);
        skip(FUNDING_WINDOW + 1);
        pool.cancelFunding();
        _expectWithdrawWrongState(pool, CoUnderwritingPool.PoolState.CANCELED);
    }

    function _expectWithdrawWrongState(CoUnderwritingPool pool, CoUnderwritingPool.PoolState st) internal {
        assertEq(uint256(pool.state()), uint256(st));
        vm.expectRevert(CoUnderwritingPool.WrongState.selector);
        _withdraw(pool, uw1, 1, uw1);
    }

    function test_withdrawUnderwriting_atAndAfterDeadline_untilCanceled() public {
        CoUnderwritingPool pool = _defaultPool();
        _fundSponsor(pool, usd, MIN_FIRST_LOSS, PREMIUM);
        _underwrite(pool, usd, uw1, 30_000 * ONE);
        _underwrite(pool, usd, uw2, 5_000 * ONE);

        vm.warp(pool.FUNDING_DEADLINE());
        _withdraw(pool, uw1, 10_000 * ONE, uw1);
        vm.warp(uint256(pool.FUNDING_DEADLINE()) + 1);
        _withdraw(pool, uw1, 10_000 * ONE, uw1);
        // No return ticket after the deadline.
        vm.startPrank(uw1);
        usd.approve(address(pool), ONE);
        vm.expectRevert(CoUnderwritingPool.DeadlinePassed.selector);
        pool.underwrite(ONE);
        vm.stopPrank();
        skip(3650 days); // nobody canceled for ten years
        _withdraw(pool, uw1, 10_000 * ONE, uw1);
        assertEq(usd.balanceOf(uw1), 30_000 * ONE);
        _assertFundingBalance(pool);

        // Everyone else still leaves through cancelFunding.
        pool.cancelFunding();
        vm.prank(uw2);
        pool.claimUnderwriter(uw2);
        vm.prank(sponsor);
        pool.claimSponsor(sponsor);
        assertEq(usd.balanceOf(uw2), 5_000 * ONE);
        assertEq(usd.balanceOf(sponsor), MIN_FIRST_LOSS + PREMIUM);
        assertEq(usd.balanceOf(address(pool)), 0);
    }

    function test_withdrawUnderwriting_thenUnderwriteAgain() public {
        CoUnderwritingPool pool = _defaultPool();
        _fundSponsor(pool, usd, MIN_FIRST_LOSS, PREMIUM);
        _underwrite(pool, usd, uw1, MAX_UW);
        _withdraw(pool, uw1, MAX_UW, uw1);

        // The capacity is free again, for others and for the one who left.
        _underwrite(pool, usd, uw2, MAX_UW);
        usd.mint(uw3, 1);
        vm.startPrank(uw3);
        usd.approve(address(pool), 1);
        vm.expectRevert(CoUnderwritingPool.CapExceeded.selector);
        pool.underwrite(1);
        vm.stopPrank();
        _withdraw(pool, uw2, 40_000 * ONE, uw2);
        vm.startPrank(uw1);
        usd.approve(address(pool), 40_000 * ONE);
        pool.underwrite(40_000 * ONE);
        vm.stopPrank();
        assertEq(pool.underwrites(uw1), 40_000 * ONE);
        assertEq(pool.underwrites(uw2), 30_000 * ONE);
        assertEq(pool.totalUnderwritten(), MAX_UW);
        _assertFundingBalance(pool);

        // The round trip leaves no trace in the payout.
        _settleWithdrawn(pool);
        vm.prank(uw1);
        pool.claimUnderwriter(uw1);
        assertEq(usd.balanceOf(uw1), MAX_UW - 40_000 * ONE + PREMIUM * 4 / 7);
        assertEq(vault.balanceOf(uw1), pool.underwriterSharePool() * 4 / 7);
    }

    /// @dev Leaving depends on nothing but the asset: sponsor, vault, registry and verifier are replaced by INVALID.
    function test_withdrawUnderwriting_needsNoOtherContract() public {
        CoUnderwritingPool pool = _defaultPool();
        _fundSponsor(pool, usd, MIN_FIRST_LOSS, PREMIUM);
        _underwrite(pool, usd, uw1, 10_000 * ONE);
        vm.etch(sponsor, hex"fe");
        vm.etch(address(vault), hex"fe");
        vm.etch(address(reg), hex"fe");
        vm.etch(address(verifier), hex"fe");
        _withdraw(pool, uw1, 10_000 * ONE, uw1);
        assertEq(usd.balanceOf(uw1), 10_000 * ONE);
    }

    function test_withdrawUnderwriting_reentrancyBlocked() public {
        HookAsset asset = new HookAsset();
        CoUnderwritingPool.PoolConfig memory cfg = _baseConfig();
        cfg.vault = IERC4626(address(new SimpleAssetVault(asset)));
        cfg.sponsor = address(asset); // the hook speaks as the sponsor and as an underwriter
        CoUnderwritingPool pool = new CoUnderwritingPool(cfg);
        bytes memory withdrawOne =
            abi.encodeCall(CoUnderwritingPool.withdrawUnderwriting, (1, address(asset)));
        bytes memory launch = abi.encodeCall(
            CoUnderwritingPool.launchBond,
            (IFalsifier(address(verifier)), abi.encode(keccak256(PROOF)), SPEC_HASH, "ipfs://spec", 0, 0)
        );
        asset.mint(address(asset), 100_000 * ONE);
        asset.mint(uw1, 10_000 * ONE);
        asset.exec(address(asset), abi.encodeCall(asset.approve, (address(pool), type(uint256).max)));
        vm.prank(uw1);
        asset.approve(address(pool), type(uint256).max);

        // From every mutator that moves the asset into withdrawUnderwriting.
        bytes[] memory calls = new bytes[](1);
        calls[0] = withdrawOne;
        asset.arm(address(pool), calls);
        asset.exec(address(pool), abi.encodeCall(CoUnderwritingPool.underwrite, (20_000 * ONE)));
        _assertHooksBlocked(asset, 1);
        asset.exec(address(pool), abi.encodeCall(CoUnderwritingPool.fundSponsor, (MIN_FIRST_LOSS, PREMIUM)));
        _assertHooksBlocked(asset, 2);
        vm.prank(uw1);
        pool.underwrite(10_000 * ONE);
        _assertHooksBlocked(asset, 3);

        // From withdrawUnderwriting into every mutator, itself included.
        calls = new bytes[](9);
        calls[0] = withdrawOne;
        calls[1] = launch;
        calls[2] = abi.encodeCall(CoUnderwritingPool.fundSponsor, (1, 1));
        calls[3] = abi.encodeCall(CoUnderwritingPool.underwrite, (1));
        calls[4] = abi.encodeCall(CoUnderwritingPool.cancelFunding, ());
        calls[5] = abi.encodeCall(CoUnderwritingPool.initiateUnbond, ());
        calls[6] = abi.encodeCall(CoUnderwritingPool.finalize, ());
        calls[7] = abi.encodeCall(CoUnderwritingPool.claimUnderwriter, (address(asset)));
        calls[8] = abi.encodeCall(CoUnderwritingPool.claimSponsor, (address(asset)));
        asset.arm(address(pool), calls);
        vm.prank(uw1);
        pool.withdrawUnderwriting(4_000 * ONE, uw1);
        _assertHooksBlocked(asset, 9);
        assertEq(asset.balanceOf(uw1), 4_000 * ONE);
        assertEq(pool.underwrites(uw1), 6_000 * ONE);
        assertEq(pool.underwrites(address(asset)), 20_000 * ONE);
        assertEq(asset.balanceOf(address(pool)), MIN_FIRST_LOSS + PREMIUM + 26_000 * ONE);

        // During launch the registry and the vault pull the asset; the stake cannot leave under the bond.
        calls = new bytes[](1);
        calls[0] = withdrawOne;
        asset.arm(address(pool), calls);
        uint256 snapshot = vm.snapshotState();
        asset.exec(address(pool), launch);
        _assertHooksBlocked(asset, 2);
        assertEq(pool.totalBondedAssets(), MIN_FIRST_LOSS + 26_000 * ONE);
        vm.revertToState(snapshot);

        // During the refunds of a canceled pool.
        skip(FUNDING_WINDOW + 1);
        pool.cancelFunding();
        vm.prank(uw1);
        pool.claimUnderwriter(uw1);
        asset.exec(address(pool), abi.encodeCall(CoUnderwritingPool.claimSponsor, (address(asset))));
        _assertHooksBlocked(asset, 2);
    }

    function _assertHooksBlocked(HookAsset asset, uint256 expected) internal view {
        assertEq(asset.attempts(), expected, "hook calls");
        assertEq(asset.blocked(), expected, "guarded calls");
    }

    function test_withdrawUnderwriting_usdtLikeAsset() public {
        UsdtLike usdt = new UsdtLike();
        CoUnderwritingPool pool =
            _poolWith(reg, IERC4626(address(new UsdtVault(usdt))), MIN_FIRST_LOSS, MAX_UW);
        usdt.mint(uw1, 10_000 * ONE);
        vm.startPrank(uw1);
        usdt.approve(address(pool), 10_000 * ONE);
        pool.underwrite(10_000 * ONE);
        pool.withdrawUnderwriting(4_000 * ONE, payoutDest);
        pool.withdrawUnderwriting(6_000 * ONE, uw1);
        vm.stopPrank();
        assertEq(usdt.balanceOf(payoutDest), 4_000 * ONE);
        assertEq(usdt.balanceOf(uw1), 6_000 * ONE);
        assertEq(usdt.balanceOf(address(pool)), 0);
    }

    function test_withdrawUnderwriting_inexactTransfer_reverts() public {
        WeirdBalanceAsset wa = new WeirdBalanceAsset();
        CoUnderwritingPool pool =
            _poolWith(reg, IERC4626(address(new WeirdBalanceVault(wa))), MIN_FIRST_LOSS, MAX_UW);
        wa.mint(uw1, ONE);
        vm.startPrank(uw1);
        wa.approve(address(pool), ONE);
        pool.underwrite(ONE);
        for (uint8 mode = 1; mode <= 2; ++mode) {
            wa.setTransferMode(mode);
            vm.expectRevert(CoUnderwritingPool.TokenTransferMismatch.selector);
            pool.withdrawUnderwriting(ONE, uw1);
        }
        vm.stopPrank();
        assertEq(pool.underwrites(uw1), ONE);
    }

    /// @dev An underwriter leaves in front of the sponsor's launch. With a minimum the launch reverts and changes
    ///      nothing; with 0 the bond goes up without the capital the sponsor saw.
    function test_withdrawalFrontRunsLaunch_withAndWithoutMinUnderwritten() public {
        CoUnderwritingPool pool = _defaultPool();
        _fundSponsor(pool, usd, MIN_FIRST_LOSS, PREMIUM);
        _underwrite(pool, usd, uw1, 50_000 * ONE);
        _underwrite(pool, usd, uw2, 20_000 * ONE);
        _withdraw(pool, uw1, 50_000 * ONE, uw1);

        _expectLaunchRefused(pool, 70_000 * ONE);
        _assertFundingBalance(pool);
        uint256 snapshot = vm.snapshotState();
        _launchMin(pool, 20_000 * ONE); // the sponsor may accept the smaller total
        assertEq(pool.totalBondedAssets(), MIN_FIRST_LOSS + 20_000 * ONE);
        vm.revertToState(snapshot);

        _launchMin(pool, 0);
        assertEq(pool.totalBondedAssets(), MIN_FIRST_LOSS + 20_000 * ONE);
        assertEq(usd.balanceOf(uw1), 50_000 * ONE);
        assertEq(usd.balanceOf(address(pool)), PREMIUM);
    }

    /// @dev POOL-3: leaving works only until the launch is mined. Same false claim as in the `test_limit_*` case.
    function test_withdrawal_savesPrincipalOfFalseClaim_onlyBeforeLaunch() public {
        ToggleFalsifier stateOnly = new ToggleFalsifier();
        verifier = HashPreimageFalsifier(address(stateOnly));
        CoUnderwritingPool pool = _defaultPool();
        _fundSponsor(pool, usd, MIN_FIRST_LOSS, PREMIUM);
        _underwrite(pool, usd, uw1, 40_000 * ONE);
        _underwrite(pool, usd, uw2, 30_000 * ONE);

        stateOnly.set(true);
        _withdraw(pool, uw1, 40_000 * ONE, uw1); // saw it in time
        uint256 id = _launch(pool); // the sponsor outbids the withdrawal of uw2
        vm.expectRevert(CoUnderwritingPool.WrongState.selector);
        _withdraw(pool, uw2, 30_000 * ONE, uw2);

        _externalFalsify(id, attacker, bytes32(uint256(1)));
        pool.finalize();
        vm.prank(uw2);
        pool.claimUnderwriter(uw2);
        assertEq(usd.balanceOf(uw1), 40_000 * ONE);
        assertEq(usd.balanceOf(uw2), PREMIUM);
        assertEq(vault.balanceOf(uw2), 0);
    }

    /// @dev Consequence of free withdrawal: a total the sponsor has seen is no commitment. One party shows a large stake,
    ///      takes it back in front of the launch and leaves dust that collects the whole premium. A minimum stops it.
    function test_limit_shownStakeLeavesBeforeLaunch_dustTakesPremium_whenMinUnderwrittenIsZero() public {
        CoUnderwritingPool pool = _defaultPool();
        _fundSponsor(pool, usd, MIN_FIRST_LOSS, PREMIUM);
        _underwrite(pool, usd, attacker, MAX_UW);
        _withdraw(pool, attacker, MAX_UW - 1, attacker);
        _expectLaunchRefused(pool, MAX_UW);

        _launchMin(pool, 0);
        vm.prank(sponsor);
        pool.initiateUnbond();
        skip(UNBONDING + 1);
        pool.finalize();
        vm.prank(attacker);
        pool.claimUnderwriter(attacker);
        assertEq(usd.balanceOf(attacker), MAX_UW - 1 + PREMIUM);
    }

    /// @dev POOL-3: the minimum also serves a sponsor who knows that the claim is false. Set to the stake it is after, it
    ///      makes the race against {withdrawUnderwriting} free: launch and slash if the victim is still in, else a revert.
    function test_limit_minUnderwritten_makesTheRaceFreeForADishonestSponsor() public {
        CoUnderwritingPool pool = _defaultPool();
        _fundSponsor(pool, usd, MIN_FIRST_LOSS, 0);
        _underwrite(pool, usd, uw1, MAX_UW);
        uint256 snapshot = vm.snapshotState();

        // The victim left in time. With the minimum nothing happens; without it the slash costs the sponsor 8%.
        _withdraw(pool, uw1, MAX_UW, uw1);
        _expectLaunchRefused(pool, MAX_UW);
        _assertFundingBalance(pool);
        _externalFalsify(_launchMin(pool, 0), attacker, bytes32(uint256(1))); // the sponsor's burner
        uint256 burnerValue = vault.convertToAssets(reg.shareCredits(address(vault), attacker));
        assertApproxEqAbs(burnerValue, MIN_FIRST_LOSS * 92 / 100, 1);

        // The victim is still in: the same minimum lets the launch through.
        vm.revertToState(snapshot);
        _externalFalsify(_launchMin(pool, MAX_UW), attacker, bytes32(uint256(1)));
        burnerValue = vault.convertToAssets(reg.shareCredits(address(vault), attacker));
        assertApproxEqAbs(burnerValue, (MIN_FIRST_LOSS + MAX_UW) * 92 / 100, 1);
    }

    /// @dev The underwriters' part is rounded UP to a whole share. A lone dust stake therefore takes one share from the
    ///      sponsor, with no premium in the pool; two of them round down to nothing and the share stays in the pool.
    function test_limit_coarseShares_loneDustStakeGetsAWholeShare_severalGetNone() public {
        MockVault coarse = new MockVault(usd, 0);
        usd.mint(address(this), 10);
        usd.approve(address(coarse), 10);
        coarse.deposit(10, address(this));
        usd.mint(address(coarse), 11_000 * ONE);
        assertGe(coarse.convertToAssets(1), 1_000 * ONE); // one share is worth 1,000 USD
        CoUnderwritingPool pool = _poolWith(reg, IERC4626(address(coarse)), MIN_FIRST_LOSS, MAX_UW);
        _fundSponsor(pool, usd, MIN_FIRST_LOSS, 0);
        _underwrite(pool, usd, uw1, 1);
        uint256 snapshot = vm.snapshotState();

        _settleWithdrawn(pool);
        vm.prank(uw1);
        pool.claimUnderwriter(uw1);
        assertEq(coarse.balanceOf(uw1), 1);
        assertEq(pool.sponsorSharePayout(), pool.initialBondShares() - 1);

        vm.revertToState(snapshot);
        _underwrite(pool, usd, uw2, 1);
        _settleWithdrawn(pool);
        vm.prank(uw1);
        pool.claimUnderwriter(uw1);
        vm.prank(uw2);
        pool.claimUnderwriter(uw2);
        vm.prank(sponsor);
        pool.claimSponsor(sponsor);
        assertEq(coarse.balanceOf(uw1) + coarse.balanceOf(uw2), 0);
        assertEq(coarse.balanceOf(address(pool)), 1);
    }

    /// @dev A stake's premium share is fixed only at launch. Whoever fills the cap just before it, here the sponsor
    ///      itself, pushes the share down to `premiumAssets * stake / MAX_UNDERWRITER_ASSETS`, and no lower.
    function test_limit_premiumShareIsDilutedToTheCapFloor_bySponsorBeforeLaunch() public {
        CoUnderwritingPool pool = _defaultPool();
        _fundSponsor(pool, usd, MIN_FIRST_LOSS, PREMIUM);
        _underwrite(pool, usd, uw1, 1_000 * ONE); // alone it would earn the whole premium
        _underwrite(pool, usd, sponsor, MAX_UW - 1_000 * ONE);
        vm.expectRevert(CoUnderwritingPool.CapExceeded.selector);
        vm.prank(attacker);
        pool.underwrite(1);
        _settleWithdrawn(pool);
        vm.prank(uw1);
        pool.claimUnderwriter(uw1);
        assertEq(usd.balanceOf(uw1), PREMIUM * 1_000 * ONE / MAX_UW); // 71 USD of 5,000
        vm.prank(sponsor);
        pool.claimUnderwriter(sponsor);
        assertApproxEqAbs(usd.balanceOf(sponsor), PREMIUM * 69 / 70, 1);
    }

    /// @dev `minShares` counts the shares of the whole deposit. Quoted for the total on display, it lets a withdrawal of
    ///      one base unit block a launch whose `minUnderwritten` is met; quoted for the minimum, it does not.
    function test_limit_minSharesQuotedForTheSeenTotal_revertsAfterASmallWithdrawal() public {
        CoUnderwritingPool pool = _defaultPool();
        _fundSponsor(pool, usd, MIN_FIRST_LOSS, PREMIUM);
        _underwrite(pool, usd, uw1, 50_000 * ONE);
        _underwrite(pool, usd, uw2, 20_000 * ONE);
        uint256 forSeen = vault.previewDeposit(MIN_FIRST_LOSS + MAX_UW);
        uint256 forMinimum = vault.previewDeposit(MIN_FIRST_LOSS + 20_000 * ONE);
        _withdraw(pool, uw1, 1, uw1);

        bytes memory claim = abi.encode(keccak256(PROOF));
        vm.startPrank(sponsor);
        vm.expectRevert(IPopperRegistry.SlippageExceeded.selector);
        pool.launchBond(IFalsifier(address(verifier)), claim, SPEC_HASH, "", forSeen, 20_000 * ONE);
        pool.launchBond(IFalsifier(address(verifier)), claim, SPEC_HASH, "", forMinimum, 20_000 * ONE);
        vm.stopPrank();
        assertGt(pool.initialBondShares(), forMinimum); // a loose bound for the larger total
    }

    /// @dev Random deposits, withdrawals and sponsor top-ups: the pool holds exactly what it owes after every step, and
    ///      everyone gets exactly their stake back, whether by withdrawal or by cancel and claim.
    function testFuzz_fundingAccounting_depositsAndWithdrawals(uint256 seed) public {
        CoUnderwritingPool pool = _defaultPool();
        address[3] memory who = [uw1, uw2, sponsor];
        uint256[3] memory stake;
        uint256 sponsorPaid;
        uint256 purse = 1_000_000 * ONE;
        for (uint256 i; i < 3; ++i) {
            usd.mint(who[i], purse);
            vm.prank(who[i]);
            usd.approve(address(pool), type(uint256).max);
        }

        for (uint256 i; i < 24; ++i) {
            uint256 r = uint256(keccak256(abi.encode(seed, i)));
            uint256 k = (r >> 128) % 3;
            uint256 op = (r >> 160) % 8;
            uint256 amount = uint128(r);
            uint256 room = MAX_UW - (stake[0] + stake[1] + stake[2]);
            if (op == 0) {
                amount = amount % (1_000 * ONE) + 1;
                sponsorPaid += 2 * amount;
                vm.prank(sponsor);
                pool.fundSponsor(amount, amount);
            } else if (op < 4) {
                if (room == 0) continue;
                amount = op == 1 ? room : amount % room + 1;
                stake[k] += amount;
                vm.prank(who[k]);
                pool.underwrite(amount);
            } else {
                if (stake[k] == 0) continue;
                amount = op == 4 ? stake[k] : amount % stake[k] + 1;
                stake[k] -= amount;
                _withdraw(pool, who[k], amount, who[k]);
            }
            assertEq(pool.underwrites(who[k]), stake[k]);
            assertEq(pool.totalUnderwritten(), stake[0] + stake[1] + stake[2]);
            assertEq(
                usd.balanceOf(address(pool)), sponsorPaid + stake[0] + stake[1] + stake[2], "pool balance"
            );
            _assertFundingBalance(pool);
        }

        skip(FUNDING_WINDOW + 1);
        if (stake[0] != 0) _withdraw(pool, uw1, stake[0], uw1);
        pool.cancelFunding();
        for (uint256 i = 1; i < 3; ++i) {
            if (stake[i] == 0) continue;
            vm.prank(who[i]);
            pool.claimUnderwriter(who[i]);
        }
        vm.prank(sponsor);
        pool.claimSponsor(sponsor);
        for (uint256 i; i < 3; ++i) {
            assertEq(usd.balanceOf(who[i]), purse);
        }
        assertEq(usd.balanceOf(address(pool)), 0);
    }

    /// @dev The whole life after a partial withdrawal: every payout follows the stakes that were bonded, not the peak.
    function test_waterfall_afterPartialWithdrawal() public {
        CoUnderwritingPool pool = _defaultPool();
        _fundSponsor(pool, usd, MIN_FIRST_LOSS, PREMIUM);
        _underwrite(pool, usd, uw1, 40_000 * ONE);
        _underwrite(pool, usd, uw2, 10_000 * ONE);
        _withdraw(pool, uw1, 25_000 * ONE, payoutDest); // 15,000 and 10,000 stay
        uint256 snapshot = vm.snapshotState();

        // Withdrawn with yield: the skim fee is a share shortfall that the first loss absorbs.
        uint256 id = _launchMin(pool, 25_000 * ONE);
        uint256 initShares = pool.initialBondShares();
        assertEq(pool.totalBondedAssets(), 55_000 * ONE);
        assertEq(reg.getBond(id).principalAssets, 55_000 * ONE);
        skip(TERM);
        usd.mint(address(vault), 1_000 * ONE);
        reg.skimYield(id);
        pool.initiateUnbond();
        skip(UNBONDING + 1);
        pool.finalize();
        uint256 returned = vault.balanceOf(address(pool));
        assertLt(returned, initShares);
        uint256 senior = (initShares * 25 + 54) / 55; // ceil(initShares * 25,000 / 55,000)
        assertEq(pool.underwriterSharePool(), senior);
        assertEq(pool.sponsorSharePayout(), returned - senior);
        vm.prank(uw1);
        pool.claimUnderwriter(uw1);
        vm.prank(uw2);
        pool.claimUnderwriter(uw2);
        vm.prank(sponsor);
        pool.claimSponsor(sponsor);
        assertEq(vault.balanceOf(uw1), senior * 15 / 25);
        assertEq(vault.balanceOf(uw2), senior * 10 / 25);
        assertEq(usd.balanceOf(uw1), PREMIUM * 15 / 25);
        assertEq(usd.balanceOf(uw2), PREMIUM * 10 / 25);
        assertEq(vault.balanceOf(sponsor), returned - senior);
        assertEq(usd.balanceOf(payoutDest), 25_000 * ONE);
        assertEq(usd.balanceOf(address(pool)), 0);
        assertLe(vault.balanceOf(address(pool)), 1); // rounding dust

        // Falsified: the withdrawn part is safe, the rest is gone, the premium follows the remaining stakes.
        vm.revertToState(snapshot);
        _externalFalsify(_launchMin(pool, 25_000 * ONE), hunter, bytes32(uint256(9)));
        pool.finalize();
        vm.prank(uw1);
        pool.claimUnderwriter(uw1);
        vm.prank(uw2);
        pool.claimUnderwriter(uw2);
        assertEq(usd.balanceOf(uw1), PREMIUM * 15 / 25);
        assertEq(usd.balanceOf(uw2), PREMIUM * 10 / 25);
        assertEq(vault.balanceOf(uw1) + vault.balanceOf(uw2), 0);
        assertEq(usd.balanceOf(payoutDest), 25_000 * ONE);
        assertEq(usd.balanceOf(address(pool)), 0);
    }
}

/// @dev TEST ONLY. ERC-20 with configurable balance-delta anomalies to cover `_safeTransferFromExact` and
///      `_safeTransferExact` failure branches in `CoUnderwritingPool`.
contract WeirdBalanceAsset is SimpleERC20 {
    bool public drainOnTransferFrom;
    uint8 public transferMode; // 0 = normal, 1 = deduct amount - 1, 2 = increase sender by 1

    constructor() SimpleERC20("Weird Asset", "wAST", 6) {}

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    function setDrainOnTransferFrom(bool on) external {
        drainOnTransferFrom = on;
    }

    function setTransferMode(uint8 mode) external {
        transferMode = mode;
    }

    function transferFrom(address from, address to, uint256 amount) public override returns (bool) {
        if (drainOnTransferFrom) {
            if (balanceOf[to] > 0) balanceOf[to] -= 1;
            return true;
        }
        return super.transferFrom(from, to, amount);
    }

    function transfer(address to, uint256 amount) public override returns (bool) {
        if (transferMode == 1 && amount > 0) {
            balanceOf[msg.sender] -= (amount - 1);
            balanceOf[to] += (amount - 1);
            return true;
        }
        if (transferMode == 2) {
            balanceOf[msg.sender] += 1;
            return true;
        }
        return super.transfer(to, amount);
    }
}

/// @dev TEST ONLY. Minimal ERC-4626 shell around `WeirdBalanceAsset`.
contract WeirdBalanceVault is SimpleERC20 {
    WeirdBalanceAsset public immutable UNDERLYING;

    constructor(WeirdBalanceAsset asset_) SimpleERC20("Weird Vault", "wVLT", 9) {
        UNDERLYING = asset_;
    }

    function asset() external view returns (address) {
        return address(UNDERLYING);
    }

    function convertToShares(uint256 assets) external pure returns (uint256) {
        return assets;
    }

    function convertToAssets(uint256 shares) external pure returns (uint256) {
        return shares;
    }

    function deposit(uint256 assets, address receiver) external returns (uint256) {
        require(UNDERLYING.transferFrom(msg.sender, address(this), assets), "pull");
        _mint(receiver, assets);
        return assets;
    }
}
