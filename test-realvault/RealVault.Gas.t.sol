// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC4626} from "@openzeppelin/contracts/interfaces/IERC4626.sol";
import {IPopperRegistry} from "../src/interfaces/IPopperRegistry.sol";
import {RealVaultBase, StdAsset, UsdtAsset, Offset0, Offset6} from "./RealVaultBase.sol";

/// @dev TEST ONLY (realvault profile, Cancun). Measures what the registry's `VAULT_VIEW_GAS` (500,000) cap is up
///      against on a real OpenZeppelin ERC-4626 vault, cold (account and storage first touched) and warm, and what
///      the registry entry points that call those views cost end to end. Numbers are logged (run with `-vv`) and
///      bounded loosely: a real OZ vault must use a small fraction of the cap. View figures are gas used inside the
///      callee frame; the caller adds the CALL itself (about 2,600 for a cold vault).
abstract contract RealVaultGas is RealVaultBase {
    /// @dev A tenth of the cap: ample headroom for a vault with a few more storage reads or one more hop.
    uint256 internal constant VIEW_BUDGET = 50_000;

    function _viewGas(address target, bytes memory data, bool cold) internal returns (uint256) {
        if (cold) {
            vm.cool(target);
            vm.cool(address(asset));
        }
        (bool ok, bytes memory ret) = target.staticcall(data);
        assertTrue(ok, "view reverted");
        assertEq(ret.length, 32);
        return vm.lastCallGas().gasTotalUsed;
    }

    function _txGas() internal view returns (uint256) {
        return vm.lastCallGas().gasTotalUsed;
    }

    function test_gas_vaultViews_coldAndWarm_wellUnderTheCap() public {
        _seed(rv, POOL);
        uint256 id = _create(rv, STAKE);
        uint256 shares = reg.getBond(id).shares;
        address v = address(rv);
        bytes memory dAsset = abi.encodeCall(IERC4626.asset, ());
        bytes memory dToAssets = abi.encodeCall(IERC4626.convertToAssets, (shares));
        bytes memory dToShares = abi.encodeCall(IERC4626.convertToShares, (STAKE / 10));
        bytes memory dPreview = abi.encodeCall(IERC4626.previewWithdraw, (STAKE));

        uint256 gAssetCold = _viewGas(v, dAsset, true);
        uint256 gToAssetsCold = _viewGas(v, dToAssets, true);
        uint256 gToSharesCold = _viewGas(v, dToShares, true);
        uint256 gPreviewCold = _viewGas(v, dPreview, true);
        uint256 gToAssetsWarm = _viewGas(v, dToAssets, false);
        uint256 gToSharesWarm = _viewGas(v, dToShares, false);
        uint256 gPreviewWarm = _viewGas(v, dPreview, false);

        emit log_named_uint("VAULT_VIEW_GAS cap", reg.VAULT_VIEW_GAS());
        emit log_named_uint("asset()              cold", gAssetCold);
        emit log_named_uint("convertToAssets      cold", gToAssetsCold);
        emit log_named_uint("convertToShares      cold", gToSharesCold);
        emit log_named_uint("previewWithdraw      cold", gPreviewCold);
        emit log_named_uint("convertToAssets      warm", gToAssetsWarm);
        emit log_named_uint("convertToShares      warm", gToSharesWarm);
        emit log_named_uint("previewWithdraw      warm", gPreviewWarm);

        assertLt(gAssetCold, VIEW_BUDGET);
        assertLt(gToAssetsCold, VIEW_BUDGET);
        assertLt(gToSharesCold, VIEW_BUDGET);
        assertLt(gPreviewCold, VIEW_BUDGET);
        assertLe(gToAssetsWarm, gToAssetsCold);
        assertLt(gToAssetsCold * 10, reg.VAULT_VIEW_GAS(), "at least a 10x margin to the cap");
    }

    function test_gas_registryEntryPoints_onARealVault() public {
        _seed(rv, POOL);

        IPopperRegistry.CreateParams memory p = _bondParams(rv, STAKE);
        _fundAndApprove(claimant, address(reg), STAKE);
        vm.prank(claimant);
        uint256 id = reg.createBond(p);
        uint256 gCreate = _txGas();

        (bool ok,) = address(reg).staticcall(abi.encodeCall(reg.slashableAssets, (id)));
        assertTrue(ok);
        uint256 gSlashable = _txGas();

        skip(30 days);
        _donate(address(rv), 20_000 * ONE);
        reg.skimYield(id);
        uint256 gSkim = _txGas();

        skip(30 days);
        _donate(address(rv), 20_000 * ONE);
        vm.prank(claimant);
        reg.harvestYield(id);
        uint256 gHarvest = _txGas();

        _fundAndApprove(other, address(reg), 10_000 * ONE);
        vm.prank(other);
        reg.topUp(id, 10_000 * ONE, 0);
        uint256 gTopUp = _txGas();

        vm.prank(claimant);
        reg.initiateUnbond(id);
        skip(14 days + 1);
        reg.settle(id);
        uint256 gSettle = _txGas();

        // Slash on a second bond: reveal gas (no vault call) and the pull.
        uint256 id2 = _create(rv, STAKE);
        falsify(id2, hunter, PROOF, bytes32(uint256(9))); // Base helper: commit, mature, reveal (last call = reveal)
        uint256 gReveal = _txGas();

        uint256 credit = reg.shareCredits(address(rv), hunter);
        vm.prank(hunter);
        reg.withdrawShares(address(rv), hunter, credit);
        uint256 gWithdraw = _txGas();

        reg.sweepFees(address(rv));
        uint256 gSweep = _txGas();

        emit log_named_uint("createBond (deposit)      ", gCreate);
        emit log_named_uint("slashableAssets (view)    ", gSlashable);
        emit log_named_uint("skimYield (fee paid)      ", gSkim);
        emit log_named_uint("harvestYield              ", gHarvest);
        emit log_named_uint("topUp (skim + deposit)    ", gTopUp);
        emit log_named_uint("settle                    ", gSettle);
        emit log_named_uint("revealAndFalsify (no vault)", gReveal);
        emit log_named_uint("withdrawShares            ", gWithdraw);
        emit log_named_uint("sweepFees                 ", gSweep);

        // Regression tripwires at about 2x today's measurements (createBond is dominated by ~20 fresh storage slots).
        assertLt(gCreate, 800_000);
        assertLt(gSlashable, 20_000);
        assertLt(gSkim, 100_000);
        assertLt(gHarvest, 120_000);
        assertLt(gTopUp, 250_000);
        assertLt(gSettle, 50_000);
        assertLt(gReveal, 200_000);
    }
}

contract RealVaultGas_StdAsset_Offset0 is RealVaultGas, StdAsset, Offset0 {}

contract RealVaultGas_StdAsset_Offset6 is RealVaultGas, StdAsset, Offset6 {}

contract RealVaultGas_UsdtAsset_Offset0 is RealVaultGas, UsdtAsset, Offset0 {}
