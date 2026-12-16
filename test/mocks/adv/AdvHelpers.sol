// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC4626} from "@openzeppelin/contracts/interfaces/IERC4626.sol";
import {Base} from "../../Base.t.sol";
import {PopperRegistry} from "../../../src/PopperRegistry.sol";
import {IPopperRegistry} from "../../../src/interfaces/IPopperRegistry.sol";
import {IFalsifier} from "../../../src/interfaces/IFalsifier.sol";
import {AdvVault} from "./AdvVault.sol";

interface IToken {
    function mint(address, uint256) external;
    function approve(address, uint256) external returns (bool);
    function balanceOf(address) external view returns (uint256);
}

/// @dev Shared fixture for the Registry.Unit / Boundary / Commit / Adversarial suites. Pure helpers: it declares no
///      tests of its own. `setUp` moves the clock to a realistic timestamp (Foundry starts at 1).
abstract contract AdvBase is Base {
    uint256 internal constant PRINCIPAL = 1_000_000 * ONE; // 1e12 asset units; honest vault mints 1e15 shares
    uint256 internal constant SHARES = PRINCIPAL * 1000; // offset-3 vault: exactly 1000 shares per asset unit
    bytes32 internal constant SALT = bytes32(uint256(0x5a17));
    address internal constant BURN = 0x000000000000000000000000000000000000dEaD;
    uint256 internal constant T0 = 1_700_000_000;

    function setUp() public virtual override {
        super.setUp();
        vm.warp(T0);
    }

    // ------------------------------------------------------------------ params / creation
    function paramsFor(address vault_, address verifier_, uint256 assets)
        internal
        pure
        returns (IPopperRegistry.CreateParams memory p)
    {
        p = IPopperRegistry.CreateParams({
            vault: IERC4626(vault_),
            verifier: IFalsifier(verifier_),
            claimParams: "",
            specHash: keccak256("spec"),
            uri: "ipfs://spec",
            unbondingPeriod: 14 days,
            trancheBps: 0,
            commitDepositWei: uint96(0.01 ether),
            assets: assets,
            minShares: 0
        });
    }

    /// @dev Mint `p.assets` of `token` to the claimant and approve `registry` (no create call).
    function prep(address token, address registry, IPopperRegistry.CreateParams memory p) internal {
        IToken(token).mint(claimant, p.assets);
        vm.prank(claimant);
        IToken(token).approve(registry, p.assets);
    }

    /// @dev Creates a bond on `reg` as the claimant, funding it from `token`.
    function createFor(address token, IPopperRegistry.CreateParams memory p) internal returns (uint256 id) {
        prep(token, address(reg), p);
        vm.prank(claimant);
        id = reg.createBond(p);
    }

    /// @dev Expect `sel` from createBond (selector-exact). Funds/approves first so only the intended check fails.
    function createExpectRevert(bytes4 sel, IPopperRegistry.CreateParams memory p) internal {
        prep(address(usd), address(reg), p);
        vm.expectRevert(sel);
        vm.prank(claimant);
        reg.createBond(p);
    }

    function newAdv(uint8 offset) internal returns (AdvVault v) {
        v = new AdvVault(address(usd), 6, offset);
    }

    /// @dev Params for a hash-preimage claim (default verifier, `claimParams()`), on any vault.
    function hpParams(address vault_, uint256 assets)
        internal
        view
        returns (IPopperRegistry.CreateParams memory p)
    {
        p = paramsFor(vault_, address(verifier), assets);
        p.claimParams = claimParams();
    }

    /// @dev Hash-preimage bond on `v` (honest until a knob is flipped), funded from usd.
    function createAdvBond(AdvVault v, uint256 assets) internal returns (uint256 id) {
        id = createFor(address(usd), hpParams(address(v), assets));
    }

    // ------------------------------------------------------------------ commit / reveal
    /// @dev `who` commits to (proof, salt) on `id` with the bond's exact deposit. Returns the commit hash.
    function commit(uint256 id, address who, bytes memory proof, bytes32 salt) internal returns (bytes32 h) {
        h = reg.commitHashOf(id, who, digestOf(proof, salt), salt); // computed before the prank is armed
        uint96 dep = reg.getBond(id).commitDepositWei;
        vm.prank(who);
        reg.commitChallenge{value: dep}(id, h);
    }

    function reveal(uint256 id, address who, bytes memory proof, bytes32 salt) internal {
        vm.prank(who);
        reg.revealAndFalsify(id, proof, salt);
    }

    function revealExpectRevert(bytes4 sel, uint256 id, address who, bytes memory proof, bytes32 salt)
        internal
    {
        vm.expectRevert(sel);
        vm.prank(who);
        reg.revealAndFalsify(id, proof, salt);
    }

    function matures(bytes32 h, address who) internal view returns (uint256) {
        return uint256(reg.getCommit(who, h).committedAt) + reg.COMMIT_MATURITY();
    }

    // ------------------------------------------------------------------ introspection
    function bond(uint256 id) internal view returns (IPopperRegistry.Bond memory) {
        return reg.getBond(id);
    }

    function stateOf(uint256 id) internal view returns (IPopperRegistry.BondState) {
        return reg.getBond(id).state;
    }

    function assertState(uint256 id, IPopperRegistry.BondState want) internal view {
        assertEq(uint8(stateOf(id)), uint8(want), "bond state");
    }

    /// @dev Everything an attacker could want to see unchanged: bond `id`, the registry's ETH balance and the
    ///      share/ETH credits of every named actor (plus burn and the registry itself) on `vault_`. `bondCount` is
    ///      deliberately excluded; assert it separately.
    function digest(uint256 id, address vault_) internal view returns (bytes32) {
        address[6] memory a = [claimant, hunter, sink, other, BURN, address(reg)];
        uint256[6] memory sc;
        uint256[6] memory ec;
        for (uint256 i; i < 6; ++i) {
            sc[i] = reg.shareCredits(vault_, a[i]);
            ec[i] = reg.ethCredits(a[i]);
        }
        return keccak256(abi.encode(reg.getBond(id), address(reg).balance, sc, ec));
    }

    function newRegistry(address feeSink) internal returns (PopperRegistry r) {
        r = new PopperRegistry(feeSink, MIN_DEP, MAX_DEP);
    }
}
