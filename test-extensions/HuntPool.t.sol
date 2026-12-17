// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC4626} from "@openzeppelin/contracts/interfaces/IERC4626.sol";

import {PopperRegistry} from "../src/PopperRegistry.sol";
import {IPopperRegistry} from "../src/interfaces/IPopperRegistry.sol";
import {IFalsifier} from "../src/interfaces/IFalsifier.sol";
import {HuntPool} from "../extensions/HuntPool.sol";

import {MockERC20} from "../test/mocks/MockERC20.sol";
import {SimpleERC20} from "../test/mocks/SimpleERC20.sol";
import {MockVault} from "../test/mocks/MockVault.sol";
import {HashPreimageFalsifier} from "../test/mocks/MockFalsifiers.sol";
import {AdvAsset} from "../test/mocks/adv/AdvAsset.sol";
import {AdvVault} from "../test/mocks/adv/AdvVault.sol";
import {UsdtLike, FalseReturnToken} from "../test/mocks/adv/TokenQuirks.sol";

/// @dev TEST ONLY. Bounty token that attempts to reenter `HuntPool` during `transferFrom` and `transfer`.
contract ReentrantBountyToken is SimpleERC20 {
    bytes4 internal constant GUARD = bytes4(keccak256("ReentrancyGuardReentrantCall()"));

    HuntPool public targetPool;
    bool public armed;
    uint256 public attempts;
    uint256 public blocked;

    constructor() SimpleERC20("Reentrant Bounty", "rBNT", 6) {}

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    function arm(HuntPool pool, bool on) external {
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
        bytes[8] memory calls = [
            abi.encodeCall(HuntPool.pledge, (1)),
            abi.encodeCall(HuntPool.commitChallenge, (bytes32(uint256(1)))),
            abi.encodeCall(HuntPool.revealAndFalsify, (bytes("x"), bytes32(uint256(1)))),
            abi.encodeCall(HuntPool.resolveCommit, (bytes32(uint256(1)))),
            abi.encodeCall(HuntPool.claimBounty, (address(this))),
            abi.encodeCall(HuntPool.claimRegistryShares, (address(this), 1)),
            abi.encodeCall(HuntPool.withdrawEth, (address(this), 1)),
            abi.encodeCall(HuntPool.refundPledge, (address(this)))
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

/// @dev TEST ONLY. ETH receiver that attempts to reenter `HuntPool` from `receive()`.
contract ReentrantEthReceiver {
    bytes4 internal constant GUARD = bytes4(keccak256("ReentrancyGuardReentrantCall()"));

    HuntPool public targetPool;
    bool public armed;
    uint256 public attempts;
    uint256 public blocked;

    function arm(HuntPool pool, bool on) external {
        targetPool = pool;
        armed = on;
    }

    receive() external payable {
        if (!armed) return;
        armed = false;
        bytes[4] memory calls = [
            abi.encodeCall(HuntPool.withdrawEth, (address(this), 1)),
            abi.encodeCall(HuntPool.claimBounty, (address(this))),
            abi.encodeCall(HuntPool.claimRegistryShares, (address(this), 1)),
            abi.encodeCall(HuntPool.refundPledge, (address(this)))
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

/// @dev TEST ONLY. Vault whose share `transfer` attempts to reenter `HuntPool` during `claimRegistryShares`.
contract ReentrantShareVault is MockVault {
    bytes4 internal constant GUARD = bytes4(keccak256("ReentrancyGuardReentrantCall()"));

    HuntPool public targetPool;
    bool public armed;
    uint256 public attempts;
    uint256 public blocked;

    constructor(MockERC20 asset_, uint8 offset_) MockVault(asset_, offset_) {}

    function arm(HuntPool pool, bool on) external {
        targetPool = pool;
        armed = on;
    }

    function transfer(address to, uint256 amount) public override returns (bool) {
        if (armed) {
            armed = false;
            bytes[2] memory calls = [
                abi.encodeCall(HuntPool.claimRegistryShares, (to, 1)),
                abi.encodeCall(HuntPool.claimBounty, (to))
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

/// @dev TEST ONLY. Registry mock with zero timing constants to exercise constructor `InvalidTiming` guard.
contract ZeroTimingRegistry {
    function COMMIT_MATURITY() external pure returns (uint40) {
        return 0;
    }

    function REVEAL_WINDOW() external pure returns (uint40) {
        return 24 hours;
    }
}

contract HuntPoolTest is Test {
    PopperRegistry internal reg;
    MockERC20 internal usd;
    MockERC20 internal bounty;
    MockVault internal vault;
    HashPreimageFalsifier internal verifier;

    address internal claimant = makeAddr("claimant");
    address internal sink = makeAddr("sink");
    address internal pledger1 = makeAddr("pledger1");
    address internal pledger2 = makeAddr("pledger2");
    address internal pledger3 = makeAddr("pledger3");
    address internal hunter1 = makeAddr("hunter1");
    address internal hunter2 = makeAddr("hunter2");
    address internal hunter3 = makeAddr("hunter3");
    address internal attacker = makeAddr("attacker");
    address internal payoutDest = makeAddr("payoutDest");

    uint256 internal constant ONE = 1e6;
    uint256 internal constant PRINCIPAL = 100_000 * ONE;
    uint96 internal constant DEPOSIT = 0.01 ether;
    uint40 internal constant DURATION = 7 days;
    bytes internal constant PROOF = "syndicate-black-swan";

    function setUp() public {
        reg = new PopperRegistry(sink, 0.001 ether, 1 ether);
        usd = new MockERC20("Mock USD", "mUSD", 6);
        bounty = new MockERC20("Bounty USD", "bUSD", 6);
        vault = new MockVault(usd, 3);
        verifier = new HashPreimageFalsifier();

        vm.deal(claimant, 10 ether);
        vm.deal(hunter1, 10 ether);
        vm.deal(hunter2, 10 ether);
        vm.deal(hunter3, 10 ether);
        vm.deal(attacker, 10 ether);
    }

    /*//////////////////////////////////////////////////////////////
                                HELPERS
    //////////////////////////////////////////////////////////////*/

    function _createBond(IERC4626 v, uint16 trancheBps) internal returns (uint256 id) {
        usd.mint(claimant, PRINCIPAL);
        vm.startPrank(claimant);
        usd.approve(address(reg), PRINCIPAL);
        id = reg.createBond(
            IPopperRegistry.CreateParams({
                vault: v,
                verifier: IFalsifier(address(verifier)),
                claimParams: abi.encode(keccak256(PROOF)),
                specHash: keccak256("spec"),
                uri: "ipfs://spec",
                unbondingPeriod: 14 days,
                trancheBps: trancheBps,
                commitDepositWei: DEPOSIT,
                assets: PRINCIPAL,
                minShares: 0
            })
        );
        vm.stopPrank();
    }

    function _defaultPool(uint256 bondId) internal returns (HuntPool) {
        return new HuntPool(reg, bondId, IERC20(address(bounty)), uint40(block.timestamp) + DURATION);
    }

    function _pledge(HuntPool pool, MockERC20 token, address who, uint256 amount) internal {
        token.mint(who, amount);
        vm.startPrank(who);
        token.approve(address(pool), amount);
        pool.pledge(amount);
        vm.stopPrank();
    }

    function _digest(bytes memory proof, bytes32 salt) internal pure returns (bytes32) {
        return keccak256(abi.encodePacked(salt, proof));
    }

    function _poolCommit(HuntPool pool, address who, bytes memory proof, bytes32 salt)
        internal
        returns (bytes32 h)
    {
        h = pool.commitHashFor(_digest(proof, salt), salt);
        vm.prank(who);
        pool.commitChallenge{value: DEPOSIT}(h);
    }

    function _externalFalsify(uint256 bondId, address who, bytes32 salt) internal {
        bytes32 h = reg.commitHashOf(bondId, who, _digest(PROOF, salt), salt);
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
        uint256 id = _createBond(IERC4626(address(vault)), 0);
        uint40 dl = uint40(block.timestamp) + DURATION;

        vm.expectRevert(HuntPool.ZeroAddress.selector);
        new HuntPool(IPopperRegistry(address(0)), id, IERC20(address(bounty)), dl);

        vm.expectRevert(HuntPool.ZeroAddress.selector);
        new HuntPool(reg, id, IERC20(address(0)), dl);

        vm.expectRevert(HuntPool.NotAContract.selector);
        new HuntPool(IPopperRegistry(attacker), id, IERC20(address(bounty)), dl);

        vm.expectRevert(HuntPool.NotAContract.selector);
        new HuntPool(reg, id, IERC20(attacker), dl);

        vm.expectRevert(HuntPool.InvalidDeadline.selector);
        new HuntPool(reg, id, IERC20(address(bounty)), uint40(block.timestamp));

        vm.expectRevert(HuntPool.InvalidDeadline.selector);
        new HuntPool(reg, id, IERC20(address(bounty)), type(uint40).max);

        ZeroTimingRegistry badReg = new ZeroTimingRegistry();
        vm.expectRevert(HuntPool.InvalidTiming.selector);
        new HuntPool(IPopperRegistry(address(badReg)), id, IERC20(address(bounty)), dl);

        // NONE bond
        vm.expectRevert(HuntPool.BondNotOpen.selector);
        new HuntPool(reg, 999, IERC20(address(bounty)), dl);

        // UNBONDING bond IS allowed (the "dinner bell" use case)
        vm.prank(claimant);
        reg.initiateUnbond(id);
        HuntPool unbondPool = new HuntPool(reg, id, IERC20(address(bounty)), dl);
        assertEq(unbondPool.BOND_VAULT(), address(vault));
        assertEq(unbondPool.COMMIT_MATURITY(), reg.COMMIT_MATURITY());
        assertEq(unbondPool.REVEAL_WINDOW(), reg.REVEAL_WINDOW());

        // WITHDRAWN bond reverts
        skip(14 days + 1);
        reg.settle(id);
        vm.expectRevert(HuntPool.BondNotOpen.selector);
        new HuntPool(reg, id, IERC20(address(bounty)), uint40(block.timestamp) + DURATION);

        // FALSIFIED bond reverts
        uint256 id2 = _createBond(IERC4626(address(vault)), 0);
        _externalFalsify(id2, hunter1, bytes32(uint256(1)));
        vm.expectRevert(HuntPool.BondNotOpen.selector);
        new HuntPool(reg, id2, IERC20(address(bounty)), uint40(block.timestamp) + DURATION);
    }

    /*//////////////////////////////////////////////////////////////
                       FULL SYNDICATE LIFECYCLE
    //////////////////////////////////////////////////////////////*/

    function test_lifecycle_pledgeCommitRevealAndPullClaims() public {
        uint256 id = _createBond(IERC4626(address(vault)), 500); // 5% burn tranche + 3% fee -> 92% hunter
        uint256 bondShares = reg.getBond(id).shares;
        HuntPool pool = _defaultPool(id);

        _pledge(pool, bounty, pledger1, 5_000 * ONE);
        _pledge(pool, bounty, pledger1, 2_500 * ONE);
        _pledge(pool, bounty, pledger2, 12_500 * ONE);
        // Unsolicited direct donation must not corrupt accounting.
        bounty.mint(address(pool), 777 * ONE);

        assertEq(pool.pledges(pledger1), 7_500 * ONE);
        assertEq(pool.pledges(pledger2), 12_500 * ONE);
        assertEq(pool.totalPledged(), 20_000 * ONE);
        assertFalse(pool.canRefund());

        bytes32 salt = bytes32(uint256(12345));
        bytes32 h = _poolCommit(pool, hunter1, PROOF, salt);
        assertEq(pool.commitOwner(h), hunter1);
        assertEq(pool.getPoolCommit(h).deposit, DEPOSIT);

        skip(reg.COMMIT_MATURITY());
        vm.prank(hunter1);
        pool.revealAndFalsify(PROOF, salt);

        uint256 feeShares = (bondShares * 300) / 10_000;
        uint256 trancheShares = (bondShares * 500) / 10_000;
        uint256 expectedHunterShares = bondShares - feeShares - trancheShares;

        assertEq(pool.winner(), hunter1);
        assertEq(pool.commitOwner(h), address(0));
        assertEq(pool.poolRegistryShares(), expectedHunterShares);
        assertEq(pool.ethCredits(hunter1), DEPOSIT);
        assertEq(pool.totalEthAccounted(), DEPOSIT);
        assertFalse(pool.canRefund());

        // Post-win guards: no more pledges, commits, reveals, or refunds.
        bounty.mint(pledger3, ONE);
        vm.startPrank(pledger3);
        bounty.approve(address(pool), ONE);
        vm.expectRevert(HuntPool.AlreadyWon.selector);
        pool.pledge(ONE);
        vm.stopPrank();

        vm.prank(hunter2);
        vm.expectRevert(HuntPool.AlreadyWon.selector);
        pool.commitChallenge{value: DEPOSIT}(bytes32(uint256(999)));

        vm.prank(hunter1);
        vm.expectRevert(HuntPool.AlreadyWon.selector);
        pool.revealAndFalsify(PROOF, salt);

        vm.prank(pledger1);
        vm.expectRevert(HuntPool.RefundNotAvailable.selector);
        pool.refundPledge(pledger1);

        // Non-winner cannot claim bounty or shares.
        vm.prank(attacker);
        vm.expectRevert(HuntPool.NotWinner.selector);
        pool.claimBounty(attacker);

        vm.prank(attacker);
        vm.expectRevert(HuntPool.NotWinner.selector);
        pool.claimRegistryShares(attacker, 1);

        // Winner pulls side-bounty once (L-2: totalPledged zeroes to reflect live unclaimed liability).
        vm.prank(hunter1);
        pool.claimBounty(payoutDest);
        assertTrue(pool.bountyClaimed());
        assertEq(pool.totalPledged(), 0);
        assertEq(pool.pendingCommitDeposits(), 0);
        assertEq(bounty.balanceOf(payoutDest), 20_000 * ONE);
        assertEq(bounty.balanceOf(address(pool)), 777 * ONE); // donation untouched

        vm.prank(hunter1);
        vm.expectRevert(HuntPool.BountyAlreadyClaimed.selector);
        pool.claimBounty(payoutDest);

        // Winner pulls registry shares in partial chunks.
        uint256 part1 = expectedHunterShares / 3;
        uint256 part2 = expectedHunterShares - part1;
        vm.startPrank(hunter1);
        pool.claimRegistryShares(payoutDest, part1);
        assertEq(vault.balanceOf(payoutDest), part1);
        assertEq(pool.poolRegistryShares(), part2);

        vm.expectRevert(HuntPool.InsufficientCredit.selector);
        pool.claimRegistryShares(payoutDest, part2 + 1);

        pool.claimRegistryShares(payoutDest, part2);
        assertEq(vault.balanceOf(payoutDest), expectedHunterShares);
        assertEq(pool.poolRegistryShares(), 0);
        vm.stopPrank();

        // Winner pulls ETH deposit refund in two chunks.
        uint256 destEthBefore = payoutDest.balance;
        vm.startPrank(hunter1);
        pool.withdrawEth(payoutDest, DEPOSIT / 2);
        vm.expectRevert(HuntPool.InsufficientCredit.selector);
        pool.withdrawEth(payoutDest, DEPOSIT / 2 + 1);
        pool.withdrawEth(payoutDest, DEPOSIT - DEPOSIT / 2);
        vm.stopPrank();
        assertEq(payoutDest.balance - destEthBefore, DEPOSIT);
        assertEq(pool.ethCredits(hunter1), 0);
        assertEq(pool.totalEthAccounted(), 0);
        assertEq(reg.ethCredits(address(pool)), 0);
    }

    /*//////////////////////////////////////////////////////////////
                  ANTI-FRONT-RUNNING & COMMIT OWNERSHIP
    //////////////////////////////////////////////////////////////*/

    function test_antiFrontRun_andCommitGuards() public {
        uint256 id = _createBond(IERC4626(address(vault)), 0);
        HuntPool pool = _defaultPool(id);
        _pledge(pool, bounty, pledger1, 10_000 * ONE);

        bytes32 salt = bytes32(uint256(55));
        bytes32 h = _poolCommit(pool, hunter1, PROOF, salt);

        // Duplicate commitHash through pool reverts.
        vm.prank(attacker);
        vm.expectRevert(HuntPool.CommitExists.selector);
        pool.commitChallenge{value: DEPOSIT}(h);

        // Premature reveal reverts in registry and preserves commit state.
        vm.prank(hunter1);
        vm.expectRevert(IPopperRegistry.CommitNotMature.selector);
        pool.revealAndFalsify(PROOF, salt);
        assertEq(pool.commitOwner(h), hunter1);
        assertEq(pool.winner(), address(0));

        skip(reg.COMMIT_MATURITY());

        // Mempool thief trying to call pool.revealAndFalsify with hunter1's (proof, salt) reverts.
        vm.prank(attacker);
        vm.expectRevert(HuntPool.NotCommitOwner.selector);
        pool.revealAndFalsify(PROOF, salt);

        // Mempool thief trying to call reg.revealAndFalsify directly reverts.
        vm.prank(attacker);
        vm.expectRevert(IPopperRegistry.NoSuchCommit.selector);
        reg.revealAndFalsify(id, PROOF, salt);

        // Unknown proof/salt reverts NoSuchCommit.
        vm.prank(hunter1);
        vm.expectRevert(HuntPool.NoSuchCommit.selector);
        pool.revealAndFalsify("wrong-proof", salt);

        // Invalid proof committed by attacker fails in verifier and leaves winner unset.
        bytes memory badProof = "white-swan";
        bytes32 badSalt = bytes32(uint256(66));
        bytes32 badH = _poolCommit(pool, attacker, badProof, badSalt);
        skip(reg.COMMIT_MATURITY());
        vm.prank(attacker);
        vm.expectRevert(IPopperRegistry.NotFalsified.selector);
        pool.revealAndFalsify(badProof, badSalt);
        assertEq(pool.commitOwner(badH), attacker);
        assertEq(pool.winner(), address(0));

        // Legitimate hunter still succeeds cleanly.
        vm.prank(hunter1);
        pool.revealAndFalsify(PROOF, salt);
        assertEq(pool.winner(), hunter1);
    }

    /*//////////////////////////////////////////////////////////////
                    HOLDBACK ANTI-RUG PROTECTION
    //////////////////////////////////////////////////////////////*/

    function test_holdback_commitBeforeDeadlineBlocksRefundAndWinsAfterDeadline() public {
        uint256 id = _createBond(IERC4626(address(vault)), 0);
        HuntPool pool = _defaultPool(id);
        _pledge(pool, bounty, pledger1, 50_000 * ONE);

        // Warp to 1 second before DEADLINE and commit.
        vm.warp(pool.DEADLINE() - 1);
        bytes32 salt = bytes32(uint256(88));
        _poolCommit(pool, hunter1, PROOF, salt);
        uint40 expectedHold = uint40(block.timestamp) + reg.COMMIT_MATURITY() + reg.REVEAL_WINDOW();
        assertEq(pool.holdUntil(), expectedHold);

        // Past DEADLINE: new pledges and commits revert, AND pledgers CANNOT rug/refund while holdUntil is live.
        vm.warp(pool.DEADLINE() + 1);
        bounty.mint(pledger2, ONE);
        vm.startPrank(pledger2);
        bounty.approve(address(pool), ONE);
        vm.expectRevert(HuntPool.DeadlinePassed.selector);
        pool.pledge(ONE);
        vm.stopPrank();

        vm.prank(hunter2);
        vm.expectRevert(HuntPool.DeadlinePassed.selector);
        pool.commitChallenge{value: DEPOSIT}(bytes32(uint256(1)));

        assertFalse(pool.canRefund());
        vm.prank(pledger1);
        vm.expectRevert(HuntPool.RefundNotAvailable.selector);
        pool.refundPledge(pledger1);

        // Even at exact last second `holdUntil`, refund is STILL blocked and reveal STILL wins!
        vm.warp(expectedHold);
        assertFalse(pool.canRefund());
        vm.prank(pledger1);
        vm.expectRevert(HuntPool.RefundNotAvailable.selector);
        pool.refundPledge(pledger1);

        vm.prank(hunter1);
        pool.revealAndFalsify(PROOF, salt);
        assertEq(pool.winner(), hunter1);

        vm.prank(hunter1);
        pool.claimBounty(hunter1);
        assertEq(bounty.balanceOf(hunter1), 50_000 * ONE);
    }

    function test_holdback_commitAtExactDeadlineExpiresAndAllowsRefund() public {
        uint256 id = _createBond(IERC4626(address(vault)), 0);
        HuntPool pool = _defaultPool(id);
        _pledge(pool, bounty, pledger1, 8_000 * ONE);
        _pledge(pool, bounty, pledger2, 12_000 * ONE);

        // Commit at exact DEADLINE.
        vm.warp(pool.DEADLINE());
        bytes32 h = _poolCommit(pool, hunter1, PROOF, bytes32(uint256(91)));
        uint40 hold = pool.holdUntil();
        assertEq(hold, pool.DEADLINE() + reg.COMMIT_MATURITY() + reg.REVEAL_WINDOW());

        // Still locked at exact `holdUntil`.
        vm.warp(hold);
        assertFalse(pool.canRefund());
        vm.prank(pledger1);
        vm.expectRevert(HuntPool.RefundNotAvailable.selector);
        pool.refundPledge(pledger1);

        // One second past `holdUntil`: pledgers recover 100%, unrevealed commit forfeits deposit to BURN_ADDRESS.
        vm.warp(hold + 1);
        assertTrue(pool.canRefund());

        vm.prank(pledger1);
        pool.refundPledge(pledger1);
        vm.prank(pledger2);
        pool.refundPledge(pledger2);
        assertEq(bounty.balanceOf(pledger1), 8_000 * ONE);
        assertEq(bounty.balanceOf(pledger2), 12_000 * ONE);
        assertEq(pool.totalPledged(), 0);

        // Second refund reverts NothingToRefund.
        vm.prank(pledger1);
        vm.expectRevert(HuntPool.NothingToRefund.selector);
        pool.refundPledge(pledger1);

        // Permissionless commit resolution forfeits expired commit deposit.
        pool.resolveCommit(h);
        assertEq(pool.commitOwner(h), address(0));
        assertEq(pool.ethCredits(hunter1), 0);
        assertEq(reg.ethCredits(reg.BURN_ADDRESS()), DEPOSIT);
    }

    function test_timeout_noCommitsUnlocksRefundImmediatelyAfterDeadline() public {
        uint256 id = _createBond(IERC4626(address(vault)), 0);
        HuntPool pool = _defaultPool(id);
        _pledge(pool, bounty, pledger1, 4_000 * ONE);

        vm.warp(pool.DEADLINE());
        assertFalse(pool.canRefund());

        vm.warp(pool.DEADLINE() + 1);
        assertTrue(pool.canRefund());

        vm.prank(pledger1);
        pool.refundPledge(pledger1);
        assertEq(bounty.balanceOf(pledger1), 4_000 * ONE);
    }

    /*//////////////////////////////////////////////////////////////
              EXTERNAL CLOSE, CONCURRENT COMMITS, BYPASS
    //////////////////////////////////////////////////////////////*/

    function test_externalSlash_refundsPledgersAndPoolCommittersImmediately() public {
        uint256 id = _createBond(IERC4626(address(vault)), 0);
        HuntPool pool = _defaultPool(id);
        _pledge(pool, bounty, pledger1, 10_000 * ONE);
        _pledge(pool, bounty, pledger2, 20_000 * ONE);

        bytes32 h1 = _poolCommit(pool, hunter1, PROOF, bytes32(uint256(11)));
        bytes32 h2 = _poolCommit(pool, hunter2, PROOF, bytes32(uint256(22)));

        // External hunter falsifies the bond directly on PopperRegistry BEFORE DEADLINE.
        _externalFalsify(id, hunter3, bytes32(uint256(33)));
        assertLt(block.timestamp, pool.DEADLINE());
        assertLt(block.timestamp, pool.holdUntil());
        assertTrue(pool.canRefund());

        // New pledges must revert because bond is closed.
        bounty.mint(pledger3, ONE);
        vm.startPrank(pledger3);
        bounty.approve(address(pool), ONE);
        vm.expectRevert(HuntPool.BondNotOpen.selector);
        pool.pledge(ONE);
        vm.stopPrank();

        // Both pledgers recover 100% immediately.
        vm.prank(pledger1);
        pool.refundPledge(pledger1);
        vm.prank(pledger2);
        pool.refundPledge(pledger2);
        assertEq(bounty.balanceOf(pledger1), 10_000 * ONE);
        assertEq(bounty.balanceOf(pledger2), 20_000 * ONE);

        // Both pool committers recover 100% of their ETH deposits via resolveCommit + withdrawEth.
        pool.resolveCommit(h1);
        pool.resolveCommit(h2);
        assertEq(pool.ethCredits(hunter1), DEPOSIT);
        assertEq(pool.ethCredits(hunter2), DEPOSIT);

        uint256 b1 = hunter1.balance;
        uint256 b2 = hunter2.balance;
        vm.prank(hunter1);
        pool.withdrawEth(hunter1, DEPOSIT);
        vm.prank(hunter2);
        pool.withdrawEth(hunter2, DEPOSIT);
        assertEq(hunter1.balance - b1, DEPOSIT);
        assertEq(hunter2.balance - b2, DEPOSIT);
        assertEq(pool.totalEthAccounted(), 0);
        assertEq(reg.ethCredits(address(pool)), 0);
    }

    function test_bondWithdrawn_refundsPledgersAndCommitters() public {
        uint256 id = _createBond(IERC4626(address(vault)), 0);
        vm.prank(claimant);
        reg.initiateUnbond(id);

        // Pool deadline extends past unbondReadyAt.
        HuntPool pool = new HuntPool(reg, id, IERC20(address(bounty)), uint40(block.timestamp) + 30 days);
        _pledge(pool, bounty, pledger1, 15_000 * ONE);

        // Hunter commits inside unbond window -> PopperRegistry sets bond.holdUntil.
        vm.warp(block.timestamp + 13 days + 12 hours);
        bytes32 h1 = _poolCommit(pool, hunter1, PROOF, bytes32(uint256(1)));

        // Commit expires without reveal; bond settles to WITHDRAWN.
        skip(reg.COMMIT_MATURITY() + reg.REVEAL_WINDOW() + 1);
        reg.settle(id);
        assertTrue(pool.canRefund());

        // Pledger gets 100% refund immediately (still before pool DEADLINE).
        assertLt(block.timestamp, pool.DEADLINE());
        vm.prank(pledger1);
        pool.refundPledge(pledger1);
        assertEq(bounty.balanceOf(pledger1), 15_000 * ONE);

        // Expired commit before bond closed -> forfeited cleanly.
        pool.resolveCommit(h1);
        assertEq(pool.ethCredits(hunter1), 0);
    }

    function test_concurrentCommits_threeHuntersMiddleWinsOthersRefunded() public {
        uint256 id = _createBond(IERC4626(address(vault)), 0);
        uint256 bondShares = reg.getBond(id).shares;
        HuntPool pool = _defaultPool(id);
        _pledge(pool, bounty, pledger1, 30_000 * ONE);

        bytes32 h1 = _poolCommit(pool, hunter1, PROOF, bytes32(uint256(101)));
        bytes32 h2 = _poolCommit(pool, hunter2, PROOF, bytes32(uint256(202)));
        bytes32 h3 = _poolCommit(pool, hunter3, PROOF, bytes32(uint256(303)));

        // Also test hunter2 posting a second commit and recovering BOTH deposits.
        bytes32 h2b = _poolCommit(pool, hunter2, PROOF, bytes32(uint256(203)));

        skip(reg.COMMIT_MATURITY());

        // Hunter 2 wins!
        vm.prank(hunter2);
        pool.revealAndFalsify(PROOF, bytes32(uint256(202)));
        assertEq(pool.winner(), hunter2);
        assertEq(pool.commitOwner(h2), address(0));

        // Permissionless resolution of h1, h3, and h2b.
        vm.prank(attacker);
        pool.resolveCommit(h1);
        vm.prank(attacker);
        pool.resolveCommit(h3);
        vm.prank(attacker);
        pool.resolveCommit(h2b);

        assertEq(pool.ethCredits(hunter1), DEPOSIT);
        assertEq(pool.ethCredits(hunter2), 2 * DEPOSIT);
        assertEq(pool.ethCredits(hunter3), DEPOSIT);
        assertEq(pool.totalEthAccounted(), 4 * DEPOSIT);

        uint256 bal1 = hunter1.balance;
        uint256 bal2 = hunter2.balance;
        uint256 bal3 = hunter3.balance;

        vm.prank(hunter1);
        pool.withdrawEth(hunter1, DEPOSIT);
        vm.prank(hunter2);
        pool.withdrawEth(hunter2, 2 * DEPOSIT);
        vm.prank(hunter3);
        pool.withdrawEth(hunter3, DEPOSIT);

        assertEq(hunter1.balance - bal1, DEPOSIT);
        assertEq(hunter2.balance - bal2, 2 * DEPOSIT);
        assertEq(hunter3.balance - bal3, DEPOSIT);
        assertEq(pool.totalEthAccounted(), 0);
        assertEq(reg.ethCredits(address(pool)), 0);

        // Hunter 2 pulls bounty and registry shares.
        uint256 expectedShares = bondShares - (bondShares * 300) / 10_000;
        vm.startPrank(hunter2);
        pool.claimBounty(hunter2);
        pool.claimRegistryShares(hunter2, expectedShares);
        vm.stopPrank();
        assertEq(bounty.balanceOf(hunter2), 30_000 * ONE);
        assertEq(vault.balanceOf(hunter2), expectedShares);
    }

    /// @dev Regression: a third party calling `REGISTRY.resolveCommit` directly on `PopperRegistry` must NEVER
    ///      trap ETH or corrupt accounting inside `HuntPool.resolveCommit`.
    function test_externalRegistryResolveCommit_reconcilesRefundAndForfeitSafely() public {
        uint256 id = _createBond(IERC4626(address(vault)), 0);
        HuntPool pool = _defaultPool(id);

        // Commit 1 expires and will be forfeited directly on PopperRegistry.
        bytes32 hExpired = _poolCommit(pool, hunter1, PROOF, bytes32(uint256(1)));
        skip(reg.COMMIT_MATURITY() + reg.REVEAL_WINDOW() + 1);
        reg.resolveCommit(id, address(pool), hExpired);

        // Commit 2 and Commit 3 are posted; bond then closes externally inside their window.
        bytes32 hRefundExternal = _poolCommit(pool, hunter2, PROOF, bytes32(uint256(2)));
        bytes32 hRefundPool = _poolCommit(pool, hunter3, PROOF, bytes32(uint256(3)));
        _externalFalsify(id, attacker, bytes32(uint256(9)));

        // Third party resolves hRefundExternal directly on PopperRegistry BEFORE HuntPool sees it!
        reg.resolveCommit(id, address(pool), hRefundExternal);
        assertEq(reg.ethCredits(address(pool)), DEPOSIT);

        // Resolve hRefundPool normally through HuntPool FIRST (tests delta isolation!).
        pool.resolveCommit(hRefundPool);
        assertEq(pool.ethCredits(hunter3), DEPOSIT);
        assertEq(pool.totalEthAccounted(), DEPOSIT);
        assertEq(reg.ethCredits(address(pool)), 2 * DEPOSIT);

        // Now reconcile hExpired (forfeited externally -> 0 credit) and hRefundExternal (refunded externally -> DEPOSIT).
        pool.resolveCommit(hExpired);
        assertEq(pool.ethCredits(hunter1), 0);

        pool.resolveCommit(hRefundExternal);
        assertEq(pool.ethCredits(hunter2), DEPOSIT);
        assertEq(pool.totalEthAccounted(), 2 * DEPOSIT);

        // Both hunter2 and hunter3 withdraw 100% cleanly.
        uint256 b2 = hunter2.balance;
        uint256 b3 = hunter3.balance;
        vm.prank(hunter2);
        pool.withdrawEth(hunter2, DEPOSIT);
        vm.prank(hunter3);
        pool.withdrawEth(hunter3, DEPOSIT);
        assertEq(hunter2.balance - b2, DEPOSIT);
        assertEq(hunter3.balance - b3, DEPOSIT);
        assertEq(pool.totalEthAccounted(), 0);
        assertEq(reg.ethCredits(address(pool)), 0);
    }

    function test_verifierCodeChanged_refundsCommitBothPaths() public {
        uint256 id = _createBond(IERC4626(address(vault)), 0);
        HuntPool pool = _defaultPool(id);

        bytes32 h1 = _poolCommit(pool, hunter1, PROOF, bytes32(uint256(1)));
        bytes32 h2 = _poolCommit(pool, hunter2, PROOF, bytes32(uint256(2)));

        // Break verifier bytecode.
        vm.etch(address(verifier), hex"6000");

        // Resolve h1 directly on registry, then reconcile through pool; resolve h2 directly through pool.
        reg.resolveCommit(id, address(pool), h1);
        pool.resolveCommit(h1);
        pool.resolveCommit(h2);

        assertEq(pool.ethCredits(hunter1), DEPOSIT);
        assertEq(pool.ethCredits(hunter2), DEPOSIT);

        uint256 b1 = hunter1.balance;
        uint256 b2 = hunter2.balance;
        vm.prank(hunter1);
        pool.withdrawEth(hunter1, DEPOSIT);
        vm.prank(hunter2);
        pool.withdrawEth(hunter2, DEPOSIT);
        assertEq(hunter1.balance - b1, DEPOSIT);
        assertEq(hunter2.balance - b2, DEPOSIT);
        assertEq(pool.pendingCommitDeposits(), 0);
    }

    /// @dev Regression (H-1): an attacker whose earlier commit expired and was forfeited externally on PopperRegistry
    ///      MUST NOT be able to steal a later committer's externally-refunded ETH deposit if the verifier subsequently
    ///      breaks (`vm.etch` / Shanghai `SELFDESTRUCT`).
    function test_h1_expiredExternalForfeitCannotStealVictimDepositOnVerifierBreak() public {
        uint256 id = _createBond(IERC4626(address(vault)), 0);
        HuntPool pool = _defaultPool(id);

        // 1. Attacker posts h1 and lets it expire; third party forfeits h1 directly on PopperRegistry.
        bytes32 h1 = _poolCommit(pool, attacker, PROOF, bytes32(uint256(1)));
        skip(reg.COMMIT_MATURITY() + reg.REVEAL_WINDOW() + 1);
        reg.resolveCommit(id, address(pool), h1);
        assertEq(reg.ethCredits(address(pool)), 0);
        assertEq(reg.ethCredits(reg.BURN_ADDRESS()), DEPOSIT);

        // 2. Victim (hunter2) posts live commit h2.
        bytes32 h2 = _poolCommit(pool, hunter2, PROOF, bytes32(uint256(2)));
        assertEq(pool.pendingCommitDeposits(), 2 * DEPOSIT);

        // 3. Verifier breaks while h2 is live; attacker resolves h2 directly on PopperRegistry.
        vm.etch(address(verifier), hex"6000");
        reg.resolveCommit(id, address(pool), h2);
        assertEq(reg.ethCredits(address(pool)), DEPOSIT);

        // 4. Attacker calls pool.resolveCommit(h1) trying to steal h2's unallocated ETH -> MUST receive 0!
        vm.prank(attacker);
        pool.resolveCommit(h1);
        assertEq(pool.ethCredits(attacker), 0);
        assertEq(pool.totalEthAccounted(), 0);
        assertEq(pool.pendingCommitDeposits(), DEPOSIT);

        vm.prank(attacker);
        vm.expectRevert(HuntPool.InsufficientCredit.selector);
        pool.withdrawEth(attacker, DEPOSIT);

        // 5. Victim resolves h2 (even AFTER h2's deadline has passed!) and recovers 100% of DEPOSIT.
        skip(reg.COMMIT_MATURITY() + reg.REVEAL_WINDOW() + 1);
        pool.resolveCommit(h2);
        assertEq(pool.ethCredits(hunter2), DEPOSIT);
        assertEq(pool.pendingCommitDeposits(), 0);

        uint256 h2BalBefore = hunter2.balance;
        vm.prank(hunter2);
        pool.withdrawEth(hunter2, DEPOSIT);
        assertEq(hunter2.balance - h2BalBefore, DEPOSIT);
        assertEq(pool.totalEthAccounted(), 0);
        assertEq(reg.ethCredits(address(pool)), 0);
    }

    /// @dev Regression (H-1): when ALL pending commits were genuinely refunded externally after `verifierBroken`,
    ///      every committer still recovers 100% even if they call `pool.resolveCommit` after their commit deadlines.
    function test_h1_postDeadlineExternalVerifierBreakRefundsAllCoveredCommits() public {
        uint256 id = _createBond(IERC4626(address(vault)), 0);
        HuntPool pool = _defaultPool(id);

        bytes32 h1 = _poolCommit(pool, hunter1, PROOF, bytes32(uint256(10)));
        bytes32 h2 = _poolCommit(pool, hunter2, PROOF, bytes32(uint256(20)));
        assertEq(pool.pendingCommitDeposits(), 2 * DEPOSIT);

        // Verifier breaks while both commits are live; both are refunded externally on PopperRegistry.
        vm.etch(address(verifier), hex"6000");
        reg.resolveCommit(id, address(pool), h1);
        reg.resolveCommit(id, address(pool), h2);
        assertEq(reg.ethCredits(address(pool)), 2 * DEPOSIT);

        // Advance strictly past both commit deadlines before calling pool.resolveCommit.
        skip(reg.COMMIT_MATURITY() + reg.REVEAL_WINDOW() + 1);

        pool.resolveCommit(h1);
        pool.resolveCommit(h2);
        assertEq(pool.pendingCommitDeposits(), 0);
        assertEq(pool.ethCredits(hunter1), DEPOSIT);
        assertEq(pool.ethCredits(hunter2), DEPOSIT);

        uint256 b1 = hunter1.balance;
        uint256 b2 = hunter2.balance;
        vm.prank(hunter1);
        pool.withdrawEth(hunter1, DEPOSIT);
        vm.prank(hunter2);
        pool.withdrawEth(hunter2, DEPOSIT);
        assertEq(hunter1.balance - b1, DEPOSIT);
        assertEq(hunter2.balance - b2, DEPOSIT);
        assertEq(pool.totalEthAccounted(), 0);
        assertEq(reg.ethCredits(address(pool)), 0);
    }

    /// @dev Regression (M-1): broken verifier reverts `constructor` and `pledge()` with `VerifierCodeChanged`,
    ///      and unlocks `canRefund()` / `refundPledge()` strictly after `holdUntil` without waiting for `DEADLINE`.
    function test_m1_brokenVerifier_blocksConstructorAndPledgeAndUnlocksRefundAfterHoldUntil() public {
        uint256 id = _createBond(IERC4626(address(vault)), 0);
        HuntPool poolWithCommit = _defaultPool(id);
        HuntPool poolNoCommit = _defaultPool(id);

        _pledge(poolWithCommit, bounty, pledger1, 10_000 * ONE);
        _pledge(poolNoCommit, bounty, pledger2, 5_000 * ONE);

        // Post one commit on poolWithCommit (holdUntil = now + 24h10m << DEADLINE = now + 7d).
        _poolCommit(poolWithCommit, hunter1, PROOF, bytes32(uint256(7)));
        uint40 hold = poolWithCommit.holdUntil();
        assertLt(hold + 1, poolWithCommit.DEADLINE());

        // Break verifier bytecode.
        vm.etch(address(verifier), hex"6000");

        // 1. Deploying a new HuntPool against a broken-verifier bond reverts VerifierCodeChanged.
        vm.expectRevert(HuntPool.VerifierCodeChanged.selector);
        new HuntPool(reg, id, IERC20(address(bounty)), uint40(block.timestamp) + DURATION);

        // 2. Pledging into an existing pool reverts VerifierCodeChanged.
        bounty.mint(pledger3, ONE);
        vm.startPrank(pledger3);
        bounty.approve(address(poolNoCommit), ONE);
        vm.expectRevert(HuntPool.VerifierCodeChanged.selector);
        poolNoCommit.pledge(ONE);
        vm.stopPrank();

        // 3. Pool with no commits (holdUntil == 0) unlocks refund immediately, well before DEADLINE.
        assertLt(block.timestamp, poolNoCommit.DEADLINE());
        assertTrue(poolNoCommit.canRefund());
        vm.prank(pledger2);
        poolNoCommit.refundPledge(pledger2);
        assertEq(bounty.balanceOf(pledger2), 5_000 * ONE);
        assertEq(poolNoCommit.totalPledged(), 0);

        // 4. Pool with a commit respects holdUntil, then unlocks immediately at holdUntil + 1 (< DEADLINE).
        vm.warp(hold);
        assertFalse(poolWithCommit.canRefund());
        vm.prank(pledger1);
        vm.expectRevert(HuntPool.RefundNotAvailable.selector);
        poolWithCommit.refundPledge(pledger1);

        vm.warp(hold + 1);
        assertLt(block.timestamp, poolWithCommit.DEADLINE());
        assertTrue(poolWithCommit.canRefund());
        vm.prank(pledger1);
        poolWithCommit.refundPledge(pledger1);
        assertEq(bounty.balanceOf(pledger1), 10_000 * ONE);
        assertEq(poolWithCommit.totalPledged(), 0);
    }

    /*//////////////////////////////////////////////////////////////
                  ADVERSARIAL TOKENS, VAULTS & REENTRANCY
    //////////////////////////////////////////////////////////////*/

    function test_feeOnTransferBountyToken_reverts() public {
        uint256 id = _createBond(IERC4626(address(vault)), 0);
        AdvAsset taxToken = new AdvAsset("Tax USD", "tUSD", 6);
        taxToken.setTaxBps(100); // 1% fee-on-transfer
        HuntPool pool = new HuntPool(reg, id, IERC20(address(taxToken)), uint40(block.timestamp) + DURATION);

        taxToken.mint(pledger1, 10_000 * ONE);
        vm.startPrank(pledger1);
        taxToken.approve(address(pool), 10_000 * ONE);
        vm.expectRevert(HuntPool.TokenTransferMismatch.selector);
        pool.pledge(10_000 * ONE);
        vm.stopPrank();

        // Outbound sender-extra-tax / rebasing bounty token reverts TokenTransferMismatch on refundPledge.
        AdvVault weirdBounty = new AdvVault(address(usd), 6, 3);
        usd.mint(pledger1, 10_000 * ONE);
        vm.startPrank(pledger1);
        usd.approve(address(weirdBounty), 10_000 * ONE);
        uint256 s = weirdBounty.deposit(10_000 * ONE, pledger1);
        HuntPool pool2 =
            new HuntPool(reg, id, IERC20(address(weirdBounty)), uint40(block.timestamp) + DURATION);
        weirdBounty.approve(address(pool2), s);
        pool2.pledge(s);
        vm.stopPrank();

        // Extra balance on pool2 so senderExtraBps does not revert on underflow, hitting exact balance-diff check.
        usd.mint(pledger2, 10_000 * ONE);
        vm.startPrank(pledger2);
        usd.approve(address(weirdBounty), 10_000 * ONE);
        weirdBounty.deposit(10_000 * ONE, address(pool2));
        vm.stopPrank();

        vm.warp(pool2.DEADLINE() + 1);
        weirdBounty.setShareTokenQuirks(50, 0, 0, address(0)); // senderExtraBps = 50
        vm.prank(pledger1);
        vm.expectRevert(HuntPool.TokenTransferMismatch.selector);
        pool2.refundPledge(pledger1);
    }

    function test_reentrantBountyToken_blockedOnPledgeClaimAndRefund() public {
        uint256 id = _createBond(IERC4626(address(vault)), 0);
        ReentrantBountyToken rToken = new ReentrantBountyToken();
        HuntPool pool = new HuntPool(reg, id, IERC20(address(rToken)), uint40(block.timestamp) + DURATION);

        rToken.mint(pledger1, 20_000 * ONE);
        rToken.arm(pool, true);

        // Reentry during pledge.
        vm.startPrank(pledger1);
        rToken.approve(address(pool), 20_000 * ONE);
        pool.pledge(10_000 * ONE);
        vm.stopPrank();
        assertEq(rToken.attempts(), 8);
        assertEq(rToken.blocked(), 8);

        // Win and test reentry during claimBounty.
        bytes32 salt = bytes32(uint256(77));
        _poolCommit(pool, hunter1, PROOF, salt);
        skip(reg.COMMIT_MATURITY());
        vm.prank(hunter1);
        pool.revealAndFalsify(PROOF, salt);

        vm.prank(hunter1);
        pool.claimBounty(hunter1);
        assertEq(rToken.attempts(), 16);
        assertEq(rToken.blocked(), 16);

        // Separate pool: test reentry during refundPledge.
        uint256 id2 = _createBond(IERC4626(address(vault)), 0);
        HuntPool pool2 = new HuntPool(reg, id2, IERC20(address(rToken)), uint40(block.timestamp) + DURATION);
        rToken.arm(pool2, false);
        vm.startPrank(pledger1);
        rToken.approve(address(pool2), 10_000 * ONE);
        pool2.pledge(10_000 * ONE);
        vm.stopPrank();

        vm.warp(pool2.DEADLINE() + 1);
        rToken.arm(pool2, true);
        uint256 prevAttempts = rToken.attempts();
        uint256 prevBlocked = rToken.blocked();
        vm.prank(pledger1);
        pool2.refundPledge(pledger1);
        assertEq(rToken.attempts() - prevAttempts, 8);
        assertEq(rToken.blocked() - prevBlocked, 8);
    }

    function test_reentrantEthReceiver_andShareVault_blocked() public {
        ReentrantShareVault rVault = new ReentrantShareVault(usd, 3);
        uint256 id = _createBond(IERC4626(address(rVault)), 0);
        HuntPool pool = _defaultPool(id);
        _pledge(pool, bounty, pledger1, 5_000 * ONE);

        bytes32 salt = bytes32(uint256(5));
        _poolCommit(pool, hunter1, PROOF, salt);
        skip(reg.COMMIT_MATURITY());
        vm.prank(hunter1);
        pool.revealAndFalsify(PROOF, salt);

        // Reentry via ETH receiver on withdrawEth.
        ReentrantEthReceiver ethRx = new ReentrantEthReceiver();
        ethRx.arm(pool, true);
        vm.prank(hunter1);
        pool.withdrawEth(address(ethRx), DEPOSIT);
        assertEq(ethRx.attempts(), 4);
        assertEq(ethRx.blocked(), 4);
        assertEq(address(ethRx).balance, DEPOSIT);

        // Reentry via share vault transfer on claimRegistryShares.
        rVault.arm(pool, true);
        uint256 shares = pool.poolRegistryShares();
        vm.prank(hunter1);
        pool.claimRegistryShares(payoutDest, shares);
        assertEq(rVault.attempts(), 2);
        assertEq(rVault.blocked(), 2);
        assertEq(rVault.balanceOf(payoutDest), shares);
    }

    /// @dev Core G2 preservation: a hostile vault share token that blocks transfers to `pool` or `hunter1`
    ///      must NEVER prevent `pool.revealAndFalsify` from slashing the bond or claiming bounty/ETH.
    function test_hostileVaultShareToken_doesNotBlockSlash() public {
        AdvVault advVault = new AdvVault(address(usd), 6, 3);
        uint256 id = _createBond(IERC4626(address(advVault)), 0);
        HuntPool pool = _defaultPool(id);
        _pledge(pool, bounty, pledger1, 25_000 * ONE);

        // Vault share token blocklists hunter1 (and tries to grief transfers).
        advVault.setShareTokenQuirks(0, 0, 0, hunter1);

        bytes32 salt = bytes32(uint256(123));
        _poolCommit(pool, hunter1, PROOF, salt);
        skip(reg.COMMIT_MATURITY());

        // Reveal succeeds with ZERO vault share transfers!
        vm.prank(hunter1);
        pool.revealAndFalsify(PROOF, salt);
        assertEq(pool.winner(), hunter1);
        assertEq(uint8(reg.getBond(id).state), uint8(IPopperRegistry.BondState.FALSIFIED));

        // Hunter1 can still claim bounty + ETH immediately, AND route shares to unblocked `payoutDest`!
        uint256 wonShares = pool.poolRegistryShares();
        vm.startPrank(hunter1);
        pool.claimBounty(hunter1);
        pool.withdrawEth(hunter1, DEPOSIT);
        vm.expectRevert(bytes("blocked")); // hunter1 is blocklisted on advVault
        pool.claimRegistryShares(hunter1, wonShares);
        pool.claimRegistryShares(payoutDest, wonShares);
        vm.stopPrank();

        assertEq(bounty.balanceOf(hunter1), 25_000 * ONE);
        assertGt(advVault.balanceOf(payoutDest), 0);
    }

    function test_tokenQuirks_usdtLikeAndFalseReturnAndVaultAsBountyToken() public {
        uint256 id = _createBond(IERC4626(address(vault)), 0);

        // 1. USDT-like non-returning bounty token works end-to-end.
        UsdtLike usdt = new UsdtLike();
        HuntPool usdtPool = new HuntPool(reg, id, IERC20(address(usdt)), uint40(block.timestamp) + DURATION);
        usdt.mint(pledger1, 10_000 * ONE);
        vm.startPrank(pledger1);
        usdt.approve(address(usdtPool), 10_000 * ONE);
        usdtPool.pledge(10_000 * ONE);
        vm.stopPrank();
        vm.warp(usdtPool.DEADLINE() + 1);
        vm.prank(pledger1);
        usdtPool.refundPledge(pledger1);
        assertEq(usdt.balanceOf(pledger1), 10_000 * ONE);

        // 2. FalseReturnToken reverts cleanly via SafeERC20.
        FalseReturnToken badTok = new FalseReturnToken();
        badTok.mint(pledger1, 1000 * ONE);
        badTok.setRefuse(true, false);
        HuntPool badPool = new HuntPool(reg, id, IERC20(address(badTok)), uint40(block.timestamp) + DURATION);
        vm.startPrank(pledger1);
        badTok.approve(address(badPool), 1000 * ONE);
        vm.expectRevert();
        badPool.pledge(1000 * ONE);
        vm.stopPrank();

        // 3. Bounty token == BOND_VAULT (vault share token) keeps bounty & registry credits cleanly isolated.
        usd.mint(pledger1, 5_000 * ONE);
        vm.startPrank(pledger1);
        usd.approve(address(vault), 5_000 * ONE);
        uint256 pledgerShares = vault.deposit(5_000 * ONE, pledger1);
        HuntPool shareBountyPool =
            new HuntPool(reg, id, IERC20(address(vault)), uint40(block.timestamp) + DURATION);
        vault.approve(address(shareBountyPool), pledgerShares);
        shareBountyPool.pledge(pledgerShares);
        vm.stopPrank();

        bytes32 salt = bytes32(uint256(777));
        _poolCommit(shareBountyPool, hunter1, PROOF, salt);
        skip(reg.COMMIT_MATURITY());
        vm.prank(hunter1);
        shareBountyPool.revealAndFalsify(PROOF, salt);

        uint256 regShares = shareBountyPool.poolRegistryShares();
        vm.startPrank(hunter1);
        // Self-recipient blocked so winner cannot accidentally trap shares inside the pool.
        vm.expectRevert(HuntPool.InvalidRecipient.selector);
        shareBountyPool.claimRegistryShares(address(shareBountyPool), regShares);
        shareBountyPool.claimBounty(payoutDest);
        shareBountyPool.claimRegistryShares(payoutDest, regShares);
        vm.stopPrank();

        assertEq(vault.balanceOf(payoutDest), pledgerShares + regShares);
        assertEq(vault.balanceOf(address(shareBountyPool)), 0);
    }

    function test_inputValidation_boundsAndZeroAndSelfRecipient() public {
        uint256 id = _createBond(IERC4626(address(vault)), 0);
        HuntPool pool = _defaultPool(id);

        vm.prank(pledger1);
        vm.expectRevert(HuntPool.ZeroAmount.selector);
        pool.pledge(0);

        vm.prank(pledger1);
        vm.expectRevert(HuntPool.AmountTooLarge.selector);
        pool.pledge(uint256(type(uint128).max) + 1);

        // Commit with msg.value > uint96.max reverts AmountTooLarge before narrowing cast.
        vm.deal(hunter1, uint256(type(uint96).max) + 2 ether);
        vm.prank(hunter1);
        vm.expectRevert(HuntPool.AmountTooLarge.selector);
        pool.commitChallenge{value: uint256(type(uint96).max) + 1}(bytes32(uint256(1)));

        // Resolve non-existent commit reverts NoSuchCommit.
        vm.expectRevert(HuntPool.NoSuchCommit.selector);
        pool.resolveCommit(bytes32(uint256(404)));

        // Win with 0 pledged bounty: claimBounty reverts ZeroAmount, shares & ETH still pull cleanly.
        bytes32 salt = bytes32(uint256(19));
        _poolCommit(pool, hunter1, PROOF, salt);
        skip(reg.COMMIT_MATURITY());
        vm.prank(hunter1);
        pool.revealAndFalsify(PROOF, salt);

        vm.startPrank(hunter1);
        vm.expectRevert(HuntPool.ZeroAddress.selector);
        pool.claimBounty(address(0));
        vm.expectRevert(HuntPool.InvalidRecipient.selector);
        pool.claimBounty(address(pool));
        vm.expectRevert(HuntPool.ZeroAmount.selector);
        pool.claimBounty(payoutDest);

        vm.expectRevert(HuntPool.ZeroAddress.selector);
        pool.claimRegistryShares(address(0), 1);
        vm.expectRevert(HuntPool.ZeroAmount.selector);
        pool.claimRegistryShares(payoutDest, 0);

        vm.expectRevert(HuntPool.ZeroAddress.selector);
        pool.withdrawEth(address(0), 1);
        vm.expectRevert(HuntPool.InvalidRecipient.selector);
        pool.withdrawEth(address(pool), 1);
        vm.expectRevert(HuntPool.ZeroAmount.selector);
        pool.withdrawEth(payoutDest, 0);
        vm.stopPrank();

        vm.prank(pledger1);
        vm.expectRevert(HuntPool.ZeroAddress.selector);
        pool.refundPledge(address(0));
        vm.prank(pledger1);
        vm.expectRevert(HuntPool.InvalidRecipient.selector);
        pool.refundPledge(address(pool));
    }

    /*//////////////////////////////////////////////////////////////
                          FUZZ SOLVENCY TEST
    //////////////////////////////////////////////////////////////*/

    struct FuzzCtx {
        uint256 id;
        uint256 bondShares;
        HuntPool pool;
        uint64 p1Amt;
        uint64 p2Amt;
        uint64 p3Amt;
        bytes32 h1;
        bytes32 h2;
        bytes32 salt2;
        bool externalResolveFirst;
    }

    function _refundAllAndCheck(HuntPool pool, uint64 p1Amt, uint64 p2Amt, uint64 p3Amt) internal {
        vm.prank(pledger1);
        pool.refundPledge(pledger1);
        vm.prank(pledger2);
        pool.refundPledge(pledger2);
        if (p3Amt > 0) {
            vm.prank(pledger3);
            pool.refundPledge(pledger3);
        }
        assertEq(bounty.balanceOf(pledger1), p1Amt);
        assertEq(bounty.balanceOf(pledger2), p2Amt);
        assertEq(bounty.balanceOf(pledger3), p3Amt);
        assertEq(pool.totalPledged(), 0);
        assertEq(bounty.balanceOf(address(pool)), 0);
    }

    function _fuzzOutcomeWin(FuzzCtx memory ctx) internal {
        skip(reg.COMMIT_MATURITY());
        vm.prank(hunter2);
        ctx.pool.revealAndFalsify(PROOF, ctx.salt2);

        assertEq(ctx.pool.winner(), hunter2);
        assertFalse(ctx.pool.canRefund());
        assertLe(ctx.pool.totalEthAccounted(), reg.ethCredits(address(ctx.pool)));

        if (ctx.externalResolveFirst) {
            reg.resolveCommit(ctx.id, address(ctx.pool), ctx.h1);
        }
        ctx.pool.resolveCommit(ctx.h1);
        assertLe(ctx.pool.totalEthAccounted(), reg.ethCredits(address(ctx.pool)));

        uint256 sumPledges = uint256(ctx.p1Amt) + uint256(ctx.p2Amt) + uint256(ctx.p3Amt);
        uint256 expectedShares =
            ctx.bondShares - (ctx.bondShares * 300) / 10_000 - (ctx.bondShares * 250) / 10_000;
        uint256 h2EthBefore = hunter2.balance;
        vm.startPrank(hunter2);
        ctx.pool.claimBounty(hunter2);
        ctx.pool.claimRegistryShares(hunter2, expectedShares);
        ctx.pool.withdrawEth(hunter2, DEPOSIT);
        vm.stopPrank();

        assertEq(bounty.balanceOf(hunter2), sumPledges);
        assertEq(ctx.pool.totalPledged(), 0);
        assertEq(bounty.balanceOf(address(ctx.pool)), 0);
        assertEq(vault.balanceOf(hunter2), expectedShares);
        assertEq(hunter2.balance - h2EthBefore, DEPOSIT);

        uint256 h1Credit = ctx.pool.ethCredits(hunter1);
        if (h1Credit > 0) {
            uint256 h1EthBefore = hunter1.balance;
            vm.prank(hunter1);
            ctx.pool.withdrawEth(hunter1, h1Credit);
            assertEq(hunter1.balance - h1EthBefore, DEPOSIT);
        }
        assertEq(ctx.pool.pendingCommitDeposits(), 0);
        assertEq(ctx.pool.totalEthAccounted(), 0);
        assertEq(reg.ethCredits(address(ctx.pool)), 0);
    }

    function _fuzzOutcomeExternalSlash(FuzzCtx memory ctx) internal {
        _externalFalsify(ctx.id, hunter3, bytes32(uint256(777)));
        assertTrue(ctx.pool.canRefund());
        _refundAllAndCheck(ctx.pool, ctx.p1Amt, ctx.p2Amt, ctx.p3Amt);

        if (ctx.externalResolveFirst) {
            reg.resolveCommit(ctx.id, address(ctx.pool), ctx.h1);
            reg.resolveCommit(ctx.id, address(ctx.pool), ctx.h2);
        }
        ctx.pool.resolveCommit(ctx.h1);
        ctx.pool.resolveCommit(ctx.h2);
        assertLe(ctx.pool.totalEthAccounted(), reg.ethCredits(address(ctx.pool)));

        uint256 c1 = ctx.pool.ethCredits(hunter1);
        if (c1 > 0) {
            vm.prank(hunter1);
            ctx.pool.withdrawEth(hunter1, c1);
        }
        uint256 c2 = ctx.pool.ethCredits(hunter2);
        if (c2 > 0) {
            vm.prank(hunter2);
            ctx.pool.withdrawEth(hunter2, c2);
        }
        assertEq(ctx.pool.pendingCommitDeposits(), 0);
        assertEq(ctx.pool.totalEthAccounted(), 0);
        assertEq(reg.ethCredits(address(ctx.pool)), 0);
    }

    function _fuzzOutcomeTimeout(FuzzCtx memory ctx) internal {
        uint40 hold = ctx.pool.holdUntil();
        uint40 dl = ctx.pool.DEADLINE();
        uint40 unlockAt = hold > dl ? hold : dl;
        vm.warp(unlockAt);
        assertFalse(ctx.pool.canRefund());

        vm.warp(unlockAt + 1);
        assertTrue(ctx.pool.canRefund());
        _refundAllAndCheck(ctx.pool, ctx.p1Amt, ctx.p2Amt, ctx.p3Amt);

        if (ctx.externalResolveFirst) {
            reg.resolveCommit(ctx.id, address(ctx.pool), ctx.h1);
            reg.resolveCommit(ctx.id, address(ctx.pool), ctx.h2);
        }
        ctx.pool.resolveCommit(ctx.h1);
        ctx.pool.resolveCommit(ctx.h2);

        assertEq(ctx.pool.pendingCommitDeposits(), 0);
        assertEq(ctx.pool.ethCredits(hunter1), 0);
        assertEq(ctx.pool.ethCredits(hunter2), 0);
        assertEq(ctx.pool.totalEthAccounted(), 0);
        assertEq(reg.ethCredits(address(ctx.pool)), 0);
        assertEq(reg.ethCredits(reg.BURN_ADDRESS()), 2 * DEPOSIT);
    }

    function testFuzz_solvency_pledgeCommitWinOrRefund(
        uint64 p1Amt,
        uint64 p2Amt,
        uint64 p3Amt,
        uint24 commitDelay1,
        uint24 commitDelay2,
        uint8 outcome,
        bool externalResolveFirst
    ) public {
        FuzzCtx memory ctx;
        ctx.p1Amt = uint64(bound(p1Amt, 1, 1e12));
        ctx.p2Amt = uint64(bound(p2Amt, 1, 1e12));
        ctx.p3Amt = uint64(bound(p3Amt, 0, 1e12));
        ctx.externalResolveFirst = externalResolveFirst;

        commitDelay1 = uint24(bound(commitDelay1, 0, DURATION));
        commitDelay2 = uint24(bound(commitDelay2, commitDelay1, DURATION));

        ctx.id = _createBond(IERC4626(address(vault)), 250);
        ctx.bondShares = reg.getBond(ctx.id).shares;
        ctx.pool = _defaultPool(ctx.id);
        uint256 startTs = block.timestamp;

        _pledge(ctx.pool, bounty, pledger1, ctx.p1Amt);
        _pledge(ctx.pool, bounty, pledger2, ctx.p2Amt);
        if (ctx.p3Amt > 0) _pledge(ctx.pool, bounty, pledger3, ctx.p3Amt);

        uint256 sumPledges = uint256(ctx.p1Amt) + uint256(ctx.p2Amt) + uint256(ctx.p3Amt);
        assertEq(ctx.pool.totalPledged(), sumPledges);
        assertEq(bounty.balanceOf(address(ctx.pool)), sumPledges);

        vm.warp(startTs + commitDelay1);
        ctx.h1 = _poolCommit(ctx.pool, hunter1, PROOF, keccak256(abi.encode("s1", commitDelay1, outcome)));

        vm.warp(startTs + commitDelay2);
        ctx.salt2 = keccak256(abi.encode("s2", commitDelay2, outcome));
        ctx.h2 = _poolCommit(ctx.pool, hunter2, PROOF, ctx.salt2);

        uint8 mode = outcome % 3;
        if (mode == 0) _fuzzOutcomeWin(ctx);
        else if (mode == 1) _fuzzOutcomeExternalSlash(ctx);
        else _fuzzOutcomeTimeout(ctx);
    }
}
