// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ERC4626} from "@openzeppelin/contracts/token/ERC20/extensions/ERC4626.sol";
import {IERC4626} from "@openzeppelin/contracts/interfaces/IERC4626.sol";
import {IPopperRegistry} from "../src/interfaces/IPopperRegistry.sol";
import {RealVaultBase, StdAsset, UsdtAsset, Offset0, Offset6} from "./RealVaultBase.sol";
import {QuirkVault} from "./RealVaults.sol";

/*//////////////////////////////////////////////////////////////
        SHARE-PRICE DONATION ("INFLATION") ATTEMPTS, OFFSET 0 vs 6
//////////////////////////////////////////////////////////////*/

/// @dev The classic first-depositor attack against the registry's own deposit: the attacker is the first depositor
///      of an empty real OZ vault (1 wei), donates assets straight to the vault to inflate the share price, and the
///      claimant's `createBond` / `topUp` then rounds down. Defences exercised: the registry books realised value and
///      reverts above 1% + 1 wei of entry loss (D22), and the vault's decimals offset makes the attack uneconomic.
abstract contract RealVaultInflation is RealVaultBase {
    address internal attacker = makeAddr("attacker");

    function _prime(uint256 donation) internal returns (uint256 attackerShares) {
        _fundAndApprove(attacker, address(rv), 1);
        vm.prank(attacker);
        attackerShares = rv.deposit(1, attacker);
        _donate(address(rv), donation);
    }

    function _tryCreate(uint256 assets) internal returns (bool ok, bytes4 sel, uint256 id) {
        IPopperRegistry.CreateParams memory p = _bondParams(rv, assets);
        _fundAndApprove(claimant, address(reg), assets);
        vm.prank(claimant);
        (bool s, bytes memory ret) = address(reg).call(abi.encodeCall(reg.createBond, (p)));
        if (s) return (true, bytes4(0), abi.decode(ret, (uint256)));
        return (false, bytes4(ret), 0);
    }

    /// @dev Attacker exits and compares with what was put in (1 wei plus the donation).
    function _attackerPnL(uint256 attackerShares, uint256 donation) internal returns (int256) {
        vm.prank(attacker);
        uint256 out = rv.redeem(attackerShares, attacker, attacker);
        return int256(out) - int256(donation + 1);
    }

    /// @dev Donation drawn on a log scale (0..3x the victim's deposit, shifted down 0..23 bits) so both the refused
    ///      and the accepted branch are exercised heavily.
    function _donationFor(uint96 seed, uint8 shift, uint256 assets) internal pure returns (uint256) {
        return (uint256(seed) % (assets * 3 + 1)) >> (shift % 24);
    }

    /// @dev Whatever the offset, a createBond that succeeds never books more than it was worth and never loses more
    ///      than the D22 tolerance, and the attacker never profits (beyond a couple of wei of rounding).
    function testFuzz_donationAttack_createBond_victimBoundedAttackerNeverProfits(
        uint96 seed,
        uint8 shift,
        uint96 assets
    ) public {
        assets = uint96(bound(assets, 1e6, 1e13));
        uint256 donation = _donationFor(seed, shift, assets);
        uint256 attackerShares = _prime(donation);

        (bool ok, bytes4 sel, uint256 id) = _tryCreate(assets);
        if (ok) {
            IPopperRegistry.Bond memory b = reg.getBond(id);
            assertLe(b.principalAssets, assets);
            assertGe(b.principalAssets + assets / 100 + 1, assets, "entry loss within 1% + 1 wei");
            assertEq(b.principalAssets, rv.convertToAssets(b.shares));
        } else {
            assertTrue(
                sel == IPopperRegistry.DepositLossTooHigh.selector
                    || sel == IPopperRegistry.SlippageExceeded.selector,
                "an inflated vault is refused for entry loss or zero shares"
            );
        }
        assertLe(_attackerPnL(attackerShares, donation), 2, "donation attack must not profit the attacker");
    }

    /// @dev The same attack against `topUp` of an existing bond.
    function testFuzz_donationAttack_topUp_victimBoundedAttackerNeverProfits(
        uint96 seed,
        uint8 shift,
        uint96 assets
    ) public {
        assets = uint96(bound(assets, 10, 1e13)); // small top-ups are where a moved price can bite
        uint256 donation = _donationFor(seed, shift, STAKE); // sized against the existing vault, not the top-up
        uint256 id = _readyBondFirst();
        uint256 attackerShares = _prime(donation);

        IPopperRegistry.Bond memory b0 = reg.getBond(id);
        _fundAndApprove(claimant, address(reg), assets);
        vm.prank(claimant);
        try reg.topUp(id, assets, 0) returns (uint256 received) {
            IPopperRegistry.Bond memory b1 = reg.getBond(id);
            uint256 value = rv.convertToAssets(received);
            assertLe(value, assets);
            assertGe(value + assets / 100 + 1, assets, "entry loss within 1% + 1 wei");
            assertEq(b1.principalAssets, b0.principalAssets + value);
        } catch (bytes memory err) {
            bytes4 sel = bytes4(err);
            assertTrue(
                sel == IPopperRegistry.DepositLossTooHigh.selector
                    || sel == IPopperRegistry.SlippageExceeded.selector
            );
        }
        assertLe(_attackerPnL(attackerShares, donation), 2);
    }

    /// @dev Bond created first (empty vault, only the bond's own deposit), then the attacker tries to move the price.
    function _readyBondFirst() internal returns (uint256 id) {
        id = _create(rv, STAKE);
    }

    /// @dev A price spike made by a direct donation cannot hollow the bond: recognised yield is rate-capped (D21), the
    ///      harvest pays only recognised yield, and what stays always covers principal.
    function test_donationSpike_harvestBoundedByRateCap_principalStaysCovered() public {
        _seed(rv, POOL);
        uint256 id = _create(rv, STAKE);
        skip(1 days);
        _donate(address(rv), 10 * (POOL + STAKE)); // 10x the whole vault, in one transaction

        vm.prank(claimant);
        reg.harvestYield(id);
        IPopperRegistry.Bond memory b = reg.getBond(id);
        // 1 day at <= 100%/yr of 1,000,000: at most ~2,740 recognised, 10% of that to the sink, the rest harvestable.
        uint256 cap = (STAKE * 1 days) / 365 days;
        assertLe(
            reg.shareCredits(address(rv), sink), rv.convertToShares(cap / 10) + 1, "fee bounded by the cap"
        );
        assertLe(
            rv.convertToAssets(reg.shareCredits(address(rv), claimant)), cap, "harvest bounded by the cap"
        );
        assertGe(rv.convertToAssets(b.shares), b.principalAssets, "principal still covered");
        assertGt(rv.convertToAssets(b.shares), 10 * STAKE, "the unrecognised spike stays inside the bond");
        _assertShareLedger(id, address(rv));
    }
}

contract RealVaultInflation_Offset0 is RealVaultInflation, StdAsset, Offset0 {
    /// @dev Offset 0, attacker donates as much as the victim deposits: the victim would lose ~1/3, so the registry
    ///      refuses the bond instead of booking a loss.
    function test_offset0_classicAttack_isRefusedAtCreate() public {
        uint256 attackerShares = _prime(STAKE);
        assertEq(attackerShares, 1);
        (bool ok, bytes4 sel,) = _tryCreate(STAKE);
        assertFalse(ok);
        assertEq(sel, IPopperRegistry.DepositLossTooHigh.selector);
        // Nothing was deposited anywhere: the claimant still has every asset and the vault is untouched.
        assertEq(asset.balanceOf(claimant), STAKE);
        assertEq(rv.totalSupply(), 1);
        assertEq(reg.bondCount(), 0);
    }

    /// @dev Offset 0, tiny donation: a plain bond is fine and rounds by a wei or two at most.
    function test_offset0_smallDonation_bondStillCreatesWithTinyLoss() public {
        _prime(5);
        (bool ok,, uint256 id) = _tryCreate(STAKE);
        assertTrue(ok);
        assertLe(STAKE - reg.getBond(id).principalAssets, 6);
    }
}

contract RealVaultInflation_Offset6 is RealVaultInflation, StdAsset, Offset6 {
    /// @dev Offset 6: the same donation barely hurts the victim and costs the attacker about half of it.
    function test_offset6_sameAttack_victimUnhurt_attackerLoses() public {
        uint256 attackerShares = _prime(STAKE);
        assertEq(attackerShares, 1e6, "1 wei of assets mints 1e6 shares at offset 6");
        (bool ok,, uint256 id) = _tryCreate(STAKE);
        assertTrue(ok);
        uint256 loss = STAKE - reg.getBond(id).principalAssets;
        assertLe(loss, STAKE / 1_000_000, "victim loss under 1 ppm");
        int256 pnl = _attackerPnL(attackerShares, STAKE);
        emit log_named_uint("victim loss (wei)", loss);
        emit log_named_int("attacker pnl (wei)", pnl);
        assertLt(pnl, -int256(STAKE) / 3, "attacker loses at least a third of the donation");
    }
}

/*//////////////////////////////////////////////////////////////
          D22 DEPOSIT-LOSS TOLERANCE, EXACT WEI ON A REAL VAULT
//////////////////////////////////////////////////////////////*/

/// @dev Exact-boundary states on an offset-0 OZ vault. The vault is built so that
///      (totalAssets + 1) / (totalSupply + 1) = 1.01 (loses 1 wei on a 99 deposit: tolerated, `99/100 + 1` = 1) and
///      = 2.5 (loses 2 wei: rejected).
contract RealVaultDepositLossTolerance is StdAsset, Offset0 {
    function _shape(uint256 supplyAssets, uint256 donation) internal {
        _seed(rv, supplyAssets); // totalSupply = totalAssets = supplyAssets
        _donate(address(rv), donation);
    }

    function test_depositLoss_oneWeiIsTolerated_bookedAtRealisedValue() public {
        _shape(99, 1); // (100 + 1) / (99 + 1) = 1.01
        uint256 id = _create(rv, 99);
        IPopperRegistry.Bond memory b = reg.getBond(id);
        assertEq(b.shares, 98, "floor(99 / 1.01)");
        assertEq(b.principalAssets, 98, "booked at what the shares are worth, not the 99 paid");
        assertEq(rv.convertToAssets(b.shares), 98);
    }

    function test_depositLoss_twoWeiIsRejected() public {
        _shape(99, 150); // (249 + 1) / (99 + 1) = 2.5
        IPopperRegistry.CreateParams memory p = _bondParams(rv, 99);
        _fundAndApprove(claimant, address(reg), 99);
        vm.prank(claimant);
        vm.expectRevert(IPopperRegistry.DepositLossTooHigh.selector);
        reg.createBond(p);
    }

    function test_depositLoss_zeroShares_isSlippageNotAFreeDeposit() public {
        _shape(99, 1_000); // price ~ 10: a 5 wei deposit mints 0 shares
        IPopperRegistry.CreateParams memory p = _bondParams(rv, 5);
        _fundAndApprove(claimant, address(reg), 5);
        vm.prank(claimant);
        vm.expectRevert(IPopperRegistry.SlippageExceeded.selector);
        reg.createBond(p);
    }
}

/*//////////////////////////////////////////////////////////////
                  ENTRY FEE VAULT (>1% MUST BE REFUSED)
//////////////////////////////////////////////////////////////*/

abstract contract RealVaultEntryFee is RealVaultBase {
    address internal feeRecipient = makeAddr("feeRecipient");
    QuirkVault internal qv;

    function _deployVault(IERC20 asset_) internal virtual override returns (IERC4626) {
        qv = new QuirkVault(asset_, feeRecipient);
        return IERC4626(address(qv));
    }

    function _tryCreate(uint256 assets) internal returns (bool ok, bytes4 sel, uint256 id) {
        IPopperRegistry.CreateParams memory p = _bondParams(rv, assets);
        _fundAndApprove(claimant, address(reg), assets);
        vm.prank(claimant);
        (bool s, bytes memory ret) = address(reg).call(abi.encodeCall(reg.createBond, (p)));
        if (s) return (true, bytes4(0), abi.decode(ret, (uint256)));
        return (false, bytes4(ret), 0);
    }

    function test_entryFee_halfPercent_accepted_principalNetOfFee() public {
        _seed(rv, POOL);
        qv.setEntryFeeBps(50);
        uint256 id = _create(rv, STAKE);
        IPopperRegistry.Bond memory b = reg.getBond(id);
        assertEq(b.principalAssets, STAKE - (STAKE * 50) / 10_000, "booked net of the vault's fee");
        assertEq(b.principalAssets, rv.convertToAssets(b.shares));
        assertEq(
            asset.balanceOf(feeRecipient), (STAKE * 50) / 10_000, "fee left the vault, as a real vault would"
        );
        _assertShareLedger(id, address(rv));
    }

    function test_entryFee_exactlyOnePercent_isTheLastAccepted() public {
        _seed(rv, POOL);
        qv.setEntryFeeBps(100);
        (bool ok,, uint256 id) = _tryCreate(STAKE);
        assertTrue(ok, "1.00% is inside the tolerance");
        assertEq(reg.getBond(id).principalAssets, STAKE - STAKE / 100);
    }

    function test_entryFee_justOverOnePercent_refused() public {
        _seed(rv, POOL);
        qv.setEntryFeeBps(101);
        (bool ok, bytes4 sel,) = _tryCreate(STAKE);
        assertFalse(ok);
        assertEq(sel, IPopperRegistry.DepositLossTooHigh.selector);
        assertEq(asset.balanceOf(claimant), STAKE, "revert returns every asset");
        assertEq(asset.balanceOf(address(reg)), 0);
        assertEq(asset.allowance(address(reg), address(rv)), 0);
    }

    function test_entryFee_fivePercent_refused_atCreateAndTopUp() public {
        _seed(rv, POOL);
        uint256 id = _create(rv, STAKE); // fee is zero when the bond opens
        qv.setEntryFeeBps(500); // the vault later starts charging an entry fee

        _fundAndApprove(other, address(reg), 10_000 * ONE);
        vm.prank(other);
        vm.expectRevert(IPopperRegistry.DepositLossTooHigh.selector);
        reg.topUp(id, 10_000 * ONE, 0);

        // The bond itself is unaffected: skim, unbond and settle never deposit.
        skip(30 days);
        _donate(address(rv), 20_000 * ONE);
        reg.skimYield(id);
        vm.prank(claimant);
        reg.initiateUnbond(id);
        skip(14 days + 1);
        reg.settle(id);
        assertGt(reg.shareCredits(address(rv), claimant), 0);
        _assertShareLedger(id, address(rv));
    }
}

contract RealVaultEntryFee_StdAsset is RealVaultEntryFee, StdAsset {}

contract RealVaultEntryFee_UsdtAsset is RealVaultEntryFee, UsdtAsset {}

/*//////////////////////////////////////////////////////////////
        maxDeposit / maxWithdraw / maxRedeem ON A REAL ERC-4626
//////////////////////////////////////////////////////////////*/

abstract contract RealVaultLimits is RealVaultBase {
    bytes32 internal constant SALT = bytes32(uint256(0xBEEF));
    QuirkVault internal qv;

    function _deployVault(IERC20 asset_) internal virtual override returns (IERC4626) {
        qv = new QuirkVault(asset_, makeAddr("feeRecipient"));
        return IERC4626(address(qv));
    }

    /// @dev Plain OZ answers: unlimited deposits, withdrawals worth exactly the redeemable shares.
    function test_defaultMaxViews_matchTheStandard() public {
        _seed(rv, POOL);
        uint256 id = _create(rv, STAKE);
        assertEq(rv.maxDeposit(address(reg)), type(uint256).max);
        assertEq(rv.maxMint(address(reg)), type(uint256).max);
        assertEq(rv.maxRedeem(other), rv.balanceOf(other));
        assertEq(rv.maxWithdraw(other), rv.previewRedeem(rv.balanceOf(other)));
        assertEq(id, 1);
    }

    function test_depositCapacity_exactFitIsAccepted_overflowRevertsWithTheVaultsOwnError() public {
        _seed(rv, POOL);
        qv.setDepositRoom(STAKE);
        uint256 id = _create(rv, STAKE); // exactly the room left
        assertEq(qv.depositRoom(), 0);

        _fundAndApprove(other, address(reg), 1_000 * ONE);
        vm.prank(other);
        vm.expectRevert(
            abi.encodeWithSelector(ERC4626.ERC4626ExceededMaxDeposit.selector, address(reg), 1_000 * ONE, 0)
        );
        reg.topUp(id, 1_000 * ONE, 0);

        // A full vault only blocks new deposits; the bond keeps working and its owner can exit.
        skip(30 days);
        _donate(address(rv), 20_000 * ONE);
        reg.skimYield(id);
        vm.prank(claimant);
        reg.harvestYield(id);
        vm.prank(claimant);
        reg.initiateUnbond(id);
        skip(14 days + 1);
        reg.settle(id);
        assertEq(uint8(reg.getBond(id).state), uint8(IPopperRegistry.BondState.WITHDRAWN));
        _assertShareLedger(id, address(rv));
    }

    function test_pausedVault_blocksNewBonds_notExistingOnes() public {
        _seed(rv, POOL);
        uint256 id = _create(rv, STAKE);
        qv.setPaused(true);
        assertEq(qv.maxDeposit(address(reg)), 0);

        IPopperRegistry.CreateParams memory p = _bondParams(rv, STAKE);
        _fundAndApprove(claimant, address(reg), STAKE);
        vm.prank(claimant);
        vm.expectRevert(
            abi.encodeWithSelector(ERC4626.ERC4626ExceededMaxDeposit.selector, address(reg), STAKE, 0)
        );
        reg.createBond(p);

        // The existing bond can still be falsified and paid out in shares while deposits are paused.
        falsify(id, hunter, PROOF, SALT);
        uint256 credit = reg.shareCredits(address(rv), hunter);
        assertGt(credit, 0);
        vm.prank(hunter);
        reg.withdrawShares(address(rv), hunter, credit);
        assertEq(rv.balanceOf(hunter), credit);
    }

    /// @dev The registry's exit is a share transfer, never a vault withdrawal: a vault that cannot honour redemptions
    ///      right now (assets lent out, queue) does not delay or block settle, slash or the credit pull.
    function test_redeemLimit_doesNotBlockSettlementOrSharePull() public {
        _seed(rv, POOL);
        uint256 id = _create(rv, STAKE);
        qv.setRedeemLimit(0); // the vault cannot redeem anything for anyone

        vm.prank(claimant);
        reg.initiateUnbond(id);
        skip(14 days + 1);
        reg.settle(id);
        uint256 credit = reg.shareCredits(address(rv), claimant);
        assertGt(credit, 0);
        vm.prank(claimant);
        reg.withdrawShares(address(rv), claimant, credit);
        assertEq(rv.balanceOf(claimant), credit, "claimant holds the real vault shares");

        assertEq(rv.maxWithdraw(claimant), 0);
        vm.prank(claimant);
        vm.expectRevert(
            abi.encodeWithSelector(ERC4626.ERC4626ExceededMaxRedeem.selector, claimant, credit, 0)
        );
        rv.redeem(credit, claimant, claimant);

        qv.setRedeemLimit(credit / 4); // liquidity trickles back
        assertEq(rv.maxRedeem(claimant), credit / 4);
        vm.prank(claimant);
        uint256 out = rv.redeem(credit / 4, claimant, claimant);
        assertEq(asset.balanceOf(claimant), out);
        assertGt(out, 0);
    }
}

contract RealVaultLimits_StdAsset is RealVaultLimits, StdAsset {}

contract RealVaultLimits_UsdtAsset is RealVaultLimits, UsdtAsset {}
