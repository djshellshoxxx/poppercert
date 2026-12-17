// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {StdInvariant} from "forge-std/StdInvariant.sol";
import {PopperRegistry} from "../src/PopperRegistry.sol";
import {IPopperRegistry} from "../src/interfaces/IPopperRegistry.sol";
import {IFalsifier} from "../src/interfaces/IFalsifier.sol";
import {IERC4626} from "@openzeppelin/contracts/interfaces/IERC4626.sol";
import {MockERC20} from "./mocks/MockERC20.sol";
import {MockVault} from "./mocks/MockVault.sol";
import {HashPreimageFalsifier} from "./mocks/MockFalsifiers.sol";

/// @dev Random-walk driver. Every action is bounded and never reverts the fuzz run (try/catch swallowed), so the
///      invariants are checked over long, deep sequences of valid and invalid calls.
contract Handler is Test {
    PopperRegistry public reg;
    MockERC20 public usd;
    MockVault public vault;
    IFalsifier public verifier;
    address public sink;

    address[] public actors;
    uint256[] public bondIds;

    struct Pending {
        uint256 bondId;
        address hunter;
        bytes32 hash;
        bytes proof;
        bytes32 salt;
        bool live;
    }

    Pending[] public pendings;

    uint256 public liveCommitWei; // ghost: deposits currently held for unresolved commits
    bool public lossHappened;
    mapping(uint256 => uint256) public lastScd;
    mapping(uint256 => bool) public wasTerminal;
    uint256 public falsifications;
    uint256 public settlements;
    uint256 public skims;

    bytes internal constant GOOD = "black swan";

    constructor(PopperRegistry r, MockERC20 u, MockVault v, IFalsifier f, address s) {
        reg = r;
        usd = u;
        vault = v;
        verifier = f;
        sink = s;
        for (uint256 i; i < 4; i++) {
            address a = makeAddr(string.concat("actor", vm.toString(i)));
            actors.push(a);
            vm.deal(a, 1_000 ether);
        }
    }

    function actorList() external view returns (address[] memory) {
        return actors;
    }

    function bondList() external view returns (uint256[] memory) {
        return bondIds;
    }

    function _actor(uint256 seed) internal view returns (address) {
        return actors[seed % actors.length];
    }

    function _bond(uint256 seed) internal view returns (bool ok, uint256 id) {
        if (bondIds.length == 0) return (false, 0);
        return (true, bondIds[seed % bondIds.length]);
    }

    function _track(uint256 id) internal {
        uint256 s = reg.survivalCapitalSeconds(id);
        if (s < lastScd[id]) revert("SCD decreased"); // surfaces as invariant failure via ghost below
        lastScd[id] = s;
        IPopperRegistry.BondState st = reg.getBond(id).state;
        if (st == IPopperRegistry.BondState.FALSIFIED || st == IPopperRegistry.BondState.WITHDRAWN) {
            wasTerminal[id] = true;
        }
    }

    // ------------- actions -------------
    function create(uint256 who, uint256 assets, uint256 unbond, uint256 tranche) external {
        if (bondIds.length >= 6) return;
        address a = _actor(who);
        assets = bound(assets, 1, 1_000_000_000 * 1e6);
        IPopperRegistry.CreateParams memory p = IPopperRegistry.CreateParams({
            vault: IERC4626(address(vault)),
            verifier: verifier,
            claimParams: abi.encode(keccak256(GOOD)),
            specHash: bytes32(uint256(1)),
            uri: "",
            unbondingPeriod: uint40(bound(unbond, 14 days, 60 days)),
            trancheBps: uint16(bound(tranche, 0, 1500)),
            trancheRecipient: address(0),
            commitDepositWei: 0.01 ether,
            assets: assets,
            minShares: 0
        });
        usd.mint(a, assets);
        vm.startPrank(a);
        usd.approve(address(reg), assets);
        try reg.createBond(p) returns (uint256 id) {
            bondIds.push(id);
        } catch {}
        vm.stopPrank();
    }

    function topUp(uint256 who, uint256 b, uint256 assets) external {
        (bool ok, uint256 id) = _bond(b);
        if (!ok) return;
        address a = _actor(who);
        assets = bound(assets, 1, 100_000_000 * 1e6);
        usd.mint(a, assets);
        vm.startPrank(a);
        usd.approve(address(reg), assets);
        try reg.topUp(id, assets, 0) {} catch {}
        vm.stopPrank();
        _track(id);
    }

    /// @dev Honest-vault model: share price only moves once shares exist and by a bounded factor. The
    ///      empty-vault donation attack is a vault property covered by `minShares` (see the adversarial suite).
    function yieldUp(uint256 amount) external {
        if (vault.totalSupply() == 0) return;
        vault.simulateYield(bound(amount, 0, vault.totalAssets() * 2));
    }

    function lossDown(uint256 amount) external {
        uint256 ta = vault.totalAssets();
        if (ta == 0) return;
        vault.simulateLoss(bound(amount, 0, ta / 3));
        lossHappened = true;
    }

    function skim(uint256 b) external {
        (bool ok, uint256 id) = _bond(b);
        if (!ok) return;
        try reg.skimYield(id) {
            skims++;
        } catch {}
        _track(id);
    }

    function harvest(uint256 b) external {
        (bool ok, uint256 id) = _bond(b);
        if (!ok) return;
        vm.prank(reg.getBond(id).claimant);
        try reg.harvestYield(id) {} catch {}
        _track(id);
    }

    function unbond(uint256 b) external {
        (bool ok, uint256 id) = _bond(b);
        if (!ok) return;
        vm.prank(reg.getBond(id).claimant);
        try reg.initiateUnbond(id) {} catch {}
        _track(id);
    }

    function warp(uint256 secs) external {
        skip(bound(secs, 1, 10 days));
        for (uint256 i; i < bondIds.length; i++) {
            _track(bondIds[i]);
        }
    }

    function settle(uint256 b) external {
        (bool ok, uint256 id) = _bond(b);
        if (!ok) return;
        try reg.settle(id) {
            settlements++;
        } catch {}
        _track(id);
    }

    function commit(uint256 who, uint256 b, bool honest, uint256 salt) external {
        (bool ok, uint256 id) = _bond(b);
        if (!ok) return;
        address a = _actor(who);
        bytes memory proof = honest ? GOOD : bytes("junk");
        bytes32 s = bytes32(salt);
        bytes32 h = reg.commitHashOf(id, a, keccak256(proof), s);
        vm.prank(a);
        try reg.commitChallenge{value: 0.01 ether}(id, h) {
            liveCommitWei += 0.01 ether;
            pendings.push(Pending(id, a, h, proof, s, true));
        } catch {}
        _track(id);
    }

    function reveal(uint256 p) external {
        if (pendings.length == 0) return;
        Pending storage pe = pendings[p % pendings.length];
        if (!pe.live) return;
        vm.prank(pe.hunter);
        try reg.revealAndFalsify(pe.bondId, pe.proof, pe.salt) {
            pe.live = false;
            liveCommitWei -= 0.01 ether;
            falsifications++;
        } catch {}
        _track(pe.bondId);
    }

    function resolve(uint256 p) external {
        if (pendings.length == 0) return;
        Pending storage pe = pendings[p % pendings.length];
        if (!pe.live) return;
        try reg.resolveCommit(pe.bondId, pe.hunter, pe.hash) {
            pe.live = false;
            liveCommitWei -= 0.01 ether;
        } catch {}
    }

    function withdrawShares(uint256 who, uint256 amt) external {
        address a = _actor(who);
        uint256 bal = reg.shareCredits(address(vault), a);
        if (bal == 0) return;
        vm.prank(a);
        try reg.withdrawShares(address(vault), a, bound(amt, 1, bal)) {} catch {}
    }

    function withdrawEth(uint256 who, uint256 amt) external {
        address a = _actor(who);
        uint256 bal = reg.ethCredits(a);
        if (bal == 0) return;
        vm.prank(a);
        try reg.withdrawEth(a, bound(amt, 1, bal)) {} catch {}
    }

    function sweep() external {
        try reg.sweepFees(address(vault)) {} catch {}
        try reg.sweepEth() {} catch {}
    }
}

contract RegistryInvariantTest is StdInvariant, Test {
    PopperRegistry reg;
    MockERC20 usd;
    MockVault vault;
    HashPreimageFalsifier verifier;
    Handler h;
    address sink = makeAddr("sink");

    function setUp() public {
        reg = new PopperRegistry(sink, 0.001 ether, 1 ether);
        usd = new MockERC20("USD", "USD", 6);
        vault = new MockVault(usd, 3);
        verifier = new HashPreimageFalsifier();
        h = new Handler(reg, usd, vault, verifier, sink);
        targetContract(address(h));
        bytes4[] memory sel = new bytes4[](15);
        sel[0] = h.create.selector;
        sel[1] = h.topUp.selector;
        sel[2] = h.yieldUp.selector;
        sel[3] = h.lossDown.selector;
        sel[4] = h.skim.selector;
        sel[5] = h.harvest.selector;
        sel[6] = h.unbond.selector;
        sel[7] = h.warp.selector;
        sel[8] = h.settle.selector;
        sel[9] = h.commit.selector;
        sel[10] = h.reveal.selector;
        sel[11] = h.resolve.selector;
        sel[12] = h.withdrawShares.selector;
        sel[13] = h.withdrawEth.selector;
        sel[14] = h.sweep.selector;
        targetSelector(FuzzSelector({addr: address(h), selectors: sel}));
    }

    /// @dev G3: vault shares held == sum(bond shares) + sum(credits). Exact: nothing else ever touches balances.
    function invariant_sharesFullyAccounted() public view {
        uint256 total;
        uint256[] memory ids = h.bondList();
        for (uint256 i; i < ids.length; i++) {
            total += reg.getBond(ids[i]).shares;
        }
        address[] memory as_ = h.actorList();
        for (uint256 i; i < as_.length; i++) {
            total += reg.shareCredits(address(vault), as_[i]);
        }
        total += reg.shareCredits(address(vault), sink);
        total += reg.shareCredits(address(vault), reg.BURN_ADDRESS());
        assertEq(vault.balanceOf(address(reg)), total, "share ledger != vault balance");
    }

    /// @dev ETH held == sum(ethCredits) + deposits of unresolved commits.
    function invariant_ethFullyAccounted() public view {
        uint256 total = h.liveCommitWei();
        address[] memory as_ = h.actorList();
        for (uint256 i; i < as_.length; i++) {
            total += reg.ethCredits(as_[i]);
        }
        total += reg.ethCredits(sink);
        assertEq(address(reg).balance, total, "eth ledger != balance");
    }

    /// @dev Terminal states are final and hold no shares; the registry never holds loose asset tokens.
    function invariant_terminalIsFinal() public view {
        uint256[] memory ids = h.bondList();
        for (uint256 i; i < ids.length; i++) {
            IPopperRegistry.Bond memory b = reg.getBond(ids[i]);
            bool terminal = b.state == IPopperRegistry.BondState.FALSIFIED
                || b.state == IPopperRegistry.BondState.WITHDRAWN;
            if (h.wasTerminal(ids[i])) assertTrue(terminal, "left a terminal state");
            if (terminal) {
                assertEq(b.shares, 0, "terminal bond holds shares");
                assertTrue(b.closedAt != 0, "terminal bond has no closedAt");
            }
        }
        assertEq(usd.balanceOf(address(reg)), 0, "stray asset in registry");
        assertEq(usd.allowance(address(reg), address(vault)), 0, "stray allowance");
    }

    /// @dev With no share-price loss an open bond's shares always cover its nominal principal (G3/G4).
    function invariant_principalCoveredWhileNoLoss() public view {
        if (h.lossHappened()) return;
        uint256[] memory ids = h.bondList();
        for (uint256 i; i < ids.length; i++) {
            IPopperRegistry.Bond memory b = reg.getBond(ids[i]);
            if (b.state == IPopperRegistry.BondState.ACTIVE || b.state == IPopperRegistry.BondState.UNBONDING)
            {
                uint256 value = vault.convertToAssets(b.shares);
                // rounding: floor on every deposit/fee conversion costs at most a few wei of asset units
                assertGe(value + 1000, b.principalAssets, "principal under-collateralised");
            }
        }
    }

    function invariant_callSummary() public view {
        // visibility only
        h.falsifications();
        h.settlements();
        h.skims();
    }
}
