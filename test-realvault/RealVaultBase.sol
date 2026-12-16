// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IERC4626} from "@openzeppelin/contracts/interfaces/IERC4626.sol";
import {Base} from "../test/Base.t.sol";
import {IPopperRegistry} from "../src/interfaces/IPopperRegistry.sol";
import {MockERC20} from "../test/mocks/MockERC20.sol";
import {UsdtLike, OzVault0, OzVault6} from "./RealVaults.sol";

interface IMintable {
    function mint(address to, uint256 amount) external;
}

/// @dev TEST ONLY (realvault profile, Cancun). Shared fixture: the registry from {Base} (same constructor, same
///      verifier, same actors) over a REAL OpenZeppelin ERC-4626 vault. The vault's asset is either a standard
///      ERC-20 or the USDT-shaped no-return token, and the vault's decimals offset is 0 or 6, chosen by the concrete
///      suite. {Base}'s own `usd` / `vault` mocks are left idle; only {Base.params}, {Base.falsify} and its
///      constants are reused.
abstract contract RealVaultBase is Base {
    using SafeERC20 for IERC20;

    uint256 internal constant POOL = 5_000_000 * ONE; // third-party liquidity already sitting in the vault
    uint256 internal constant STAKE = 1_000_000 * ONE; // the claimant's bond

    IERC20 internal asset;
    IERC4626 internal rv;

    function _deployAsset() internal virtual returns (IERC20);
    function _deployVault(IERC20 asset_) internal virtual returns (IERC4626);

    function setUp() public virtual override {
        super.setUp();
        asset = _deployAsset();
        rv = _deployVault(asset);
    }

    function _mint(address to, uint256 amount) internal {
        IMintable(address(asset)).mint(to, amount);
    }

    /// @dev Fund `who` and approve `spender` exactly `amount` (forceApprove copes with the no-return token).
    function _fundAndApprove(address who, address spender, uint256 amount) internal {
        _mint(who, amount);
        vm.prank(who);
        asset.forceApprove(spender, amount);
    }

    function _bondParams(IERC4626 v, uint256 assets)
        internal
        view
        returns (IPopperRegistry.CreateParams memory p)
    {
        p = params(assets);
        p.vault = v;
    }

    function _create(IERC4626 v, uint256 assets) internal returns (uint256 id) {
        return _create(_bondParams(v, assets));
    }

    function _create(IPopperRegistry.CreateParams memory p) internal returns (uint256 id) {
        _fundAndApprove(claimant, address(reg), p.assets);
        vm.prank(claimant);
        id = reg.createBond(p);
    }

    /// @dev A third party puts liquidity into the vault (so it is not empty and the share price is 1).
    function _seed(IERC4626 v, uint256 assets) internal {
        _fundAndApprove(other, address(v), assets);
        vm.prank(other);
        v.deposit(assets, other);
    }

    /// @dev Vault yield, the way a real vault earns it: assets simply appear in the vault.
    function _donate(address v, uint256 amount) internal {
        _mint(v, amount);
    }

    /// @dev The vault loses assets (bad debt, a haircut): they leave without any shares being burned.
    function _lose(address v, uint256 amount) internal {
        vm.prank(v);
        asset.safeTransfer(address(0xdead), amount);
    }

    function _topUp(uint256 id, address payer, uint256 assets, uint256 minShares) internal returns (uint256) {
        _fundAndApprove(payer, address(reg), assets);
        vm.prank(payer);
        return reg.topUp(id, assets, minShares);
    }

    /// @dev Registry's share balance must always equal live bond shares plus every credit it owes.
    function _assertShareLedger(uint256 id, address v) internal view {
        uint256 owed = reg.getBond(id).shares + reg.shareCredits(v, claimant) + reg.shareCredits(v, sink)
            + reg.shareCredits(v, hunter) + reg.shareCredits(v, reg.BURN_ADDRESS());
        assertEq(IERC20(v).balanceOf(address(reg)), owed, "share ledger != registry share balance");
    }
}

/// @dev Asset variants. Both expose `mint`.
abstract contract StdAsset is RealVaultBase {
    function _deployAsset() internal virtual override returns (IERC20) {
        return IERC20(address(new MockERC20("Real USD", "rUSD", 6)));
    }
}

abstract contract UsdtAsset is RealVaultBase {
    function _deployAsset() internal virtual override returns (IERC20) {
        return IERC20(address(new UsdtLike()));
    }
}

/// @dev Vault variants (decimals offset).
abstract contract Offset0 is RealVaultBase {
    function _deployVault(IERC20 asset_) internal virtual override returns (IERC4626) {
        return IERC4626(address(new OzVault0(asset_)));
    }
}

abstract contract Offset6 is RealVaultBase {
    function _deployVault(IERC20 asset_) internal virtual override returns (IERC4626) {
        return IERC4626(address(new OzVault6(asset_)));
    }
}
