// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {IERC4626} from "@openzeppelin/contracts/interfaces/IERC4626.sol";
import {PopperRegistry} from "../../src/PopperRegistry.sol";
import {IPopperRegistry} from "../../src/interfaces/IPopperRegistry.sol";
import {IFalsifier} from "../../src/interfaces/IFalsifier.sol";
import {MockERC20} from "../mocks/MockERC20.sol";
import {MockVault} from "../mocks/MockVault.sol";
import {ToggleVault} from "../mocks/inv/ToggleVault.sol";
import {HashPreimageFalsifier} from "../mocks/MockFalsifiers.sol";
import {Ghost, IVaultLike} from "./Ghost.sol";

/// @dev Stateful-campaign driver. Bounded actors (3 claimants, 3 hunters, 1 other), two honest-or-hostile vaults,
///      two verifiers. Each action
///        1. computes from its OWN reference model (Ghost) what the registry must do, including the exact revert
///           reason when it must fail,
///        2. performs the call inside try/catch (an action never reverts, so every call is a data point),
///        3. records a violation if the outcome differs, and
///        4. advances the reference model from oracle values.
///      The invariant contract then compares registry state against the model after every call.
contract PopperHandler is Ghost {
    constructor(
        PopperRegistry reg_,
        MockERC20 usd_,
        ToggleVault vaultA_,
        MockVault vaultB_,
        HashPreimageFalsifier v0,
        HashPreimageFalsifier v1,
        address sink_,
        address[3] memory claimants_,
        address[3] memory hunters_,
        address other_
    ) {
        reg = reg_;
        usd = usd_;
        vaultA = vaultA_;
        vaultB = vaultB_;
        verifiers[0] = v0;
        verifiers[1] = v1;
        sink = sink_;
        claimants = claimants_;
        hunters = hunters_;
        other = other_;
    }

    /*//////////////////////////////////////////////////////////////
                                 HELPERS
    //////////////////////////////////////////////////////////////*/

    function _h(uint256 s, uint256 n) internal pure returns (uint256) {
        return uint256(keccak256(abi.encode(s, n)));
    }

    function _sel(bytes memory e) internal pure returns (bytes4) {
        return bytes4(e);
    }

    function _proofOf(uint256 id) internal pure returns (bytes memory) {
        return abi.encodePacked("black swan #", id);
    }

    /// @dev mustOk: the call has to succeed. mustSel != 0: it has to fail with exactly that error. Otherwise the
    ///      outcome is free (slippage / dust rounding) but a failure must be one of `allowed1/allowed2/allowed3`.
    function _expect(
        string memory what,
        bool ok,
        bytes memory err,
        bool mustOk,
        bytes4 mustSel,
        bytes4 allowed1,
        bytes4 allowed2,
        bytes4 allowed3
    ) internal {
        if (ok) {
            if (mustSel != bytes4(0)) _fail(string.concat(what, ": succeeded but must revert"));
            return;
        }
        bytes4 s = _sel(err);
        if (mustOk) {
            _fail(string.concat(what, ": reverted but must succeed"));
        } else if (mustSel != bytes4(0)) {
            if (s != mustSel) _fail(string.concat(what, ": wrong revert reason"));
        } else if (s != allowed1 && s != allowed2 && s != allowed3) {
            _fail(string.concat(what, ": unexpected revert reason"));
        }
    }

    function _vault(address v) internal pure returns (IVaultLike) {
        return IVaultLike(v);
    }

    function _actor(address[3] storage arr, uint256 s) internal view returns (address) {
        return arr[s % 3];
    }

    function _pickBond(uint256 s) internal view returns (bool, uint256) {
        uint256 n = bondIds.length;
        if (n == 0) return (false, 0);
        return (true, bondIds[s % n]);
    }

    /// @dev kind: 1 live, 2 ACTIVE, 3 UNBONDING, 4 ACTIVE with recognised yield. 85% of the time the first bond
    ///      (from a random start) of that kind is returned if there is one, so deep states are reached often; the
    ///      rest of the time (and when none matches) any bond is returned, so error paths are exercised too.
    function _pickBondKind(uint256 s, uint8 kind) internal view returns (bool, uint256) {
        uint256 n = bondIds.length;
        if (n == 0) return (false, 0);
        if (_h(s, 99) % 100 < 85) {
            for (uint256 i; i < n; ++i) {
                uint256 id = bondIds[(s % n + i) % n];
                BondGhost storage b = g[id];
                bool match_ = kind == 1
                    ? _live(b.state)
                    : (kind == 2
                            ? b.state == ST_ACTIVE
                            : (kind == 3
                                    ? b.state == ST_UNBONDING
                                    : (b.state == ST_ACTIVE && b.baseline > b.principal)));
                if (match_) return (true, id);
            }
        }
        return (true, bondIds[s % n]);
    }

    function _live(uint8 st) internal pure returns (bool) {
        return st == ST_ACTIVE || st == ST_UNBONDING;
    }

    /// @dev Randomly moves time by a little (and sometimes a lot) so that actions interleave with windows.
    function _tick(uint256 s) internal {
        uint256 k = s % 8;
        if (k == 0) vm.warp(block.timestamp + _h(s, 1) % 3 days);
        else if (k == 1) vm.warp(block.timestamp + _h(s, 1) % 3 hours);
        else if (k == 2) vm.warp(block.timestamp + _h(s, 1) % 20 minutes);
    }

    function _amount(uint256 s) internal pure returns (uint256) {
        uint256 cls = s % 10;
        uint256 r = _h(s, 3);
        uint256 e = cls < 7 ? 6 + r % 7 : (cls < 9 ? r % 31 : 34 + r % 6); // 1e6..1e12 | 1..1e30 | 1e34..1e39
        uint256 lo = 10 ** e;
        return lo + (_h(s, 4) % (9 * lo));
    }

    function _accrueG(BondGhost storage b) internal {
        if (b.state == ST_ACTIVE) {
            b.scdAcc += b.principal * (block.timestamp - b.scdAt);
            b.scdAt = block.timestamp;
        }
    }

    /// @dev Called at the end of every action: records observations that cannot be re-derived later.
    function _after() internal {
        uint256 n = bondIds.length;
        for (uint256 i; i < n; ++i) {
            uint256 id = bondIds[i];
            BondGhost storage b = g[id];
            uint256 scd = reg.survivalCapitalSeconds(id);
            if (scd < b.scdLast) _fail("SCD decreased");
            b.scdLast = scd;
            if ((b.state == ST_FALSIFIED || b.state == ST_WITHDRAWN) && b.terminalHash == 0) {
                b.terminalHash = keccak256(abi.encode(reg.getBond(id)));
            }
        }
    }

    /*//////////////////////////////////////////////////////////////
                         SKIM / HARVEST REFERENCE MODEL
    //////////////////////////////////////////////////////////////*/

    struct Skim {
        bool fails; // registry's `_skim` returns false (vault view failed, or mark would exceed 2^128-1)
        bool charged;
        uint256 y;
        uint256 feeAssets;
        uint256 feeShares;
    }

    /// @dev Design section 7 "Skim" restated.
    function _modelSkim(uint256 id) internal view returns (Skim memory s) {
        BondGhost storage b = g[id];
        if (isHostile(b.vault)) {
            s.fails = true;
            return s;
        }
        IVaultLike v = _vault(b.vault);
        uint256 cur = v.convertToAssets(b.shares);
        if (cur <= b.baseline) return s;
        uint256 cap =
            Math.mulDiv(b.baseline, MAX_YIELD_BPS_PER_YEAR * (block.timestamp - b.lastSkimAt), BPS * YEAR);
        uint256 y = Math.min(cur - b.baseline, cap);
        uint256 feeAssets = Math.mulDiv(y, YIELD_FEE_BPS, BPS);
        if (feeAssets == 0) return s;
        uint256 feeShares = v.convertToShares(feeAssets);
        if (feeShares == 0 || feeShares >= b.shares) return s;
        if (b.baseline + y - feeAssets > MAX_AMOUNT) {
            s.fails = true;
            return s;
        }
        return Skim({fails: false, charged: true, y: y, feeAssets: feeAssets, feeShares: feeShares});
    }

    function _applySkim(uint256 id, Skim memory s) internal {
        if (!s.charged) return;
        BondGhost storage b = g[id];
        b.shares -= s.feeShares;
        b.baseline = b.baseline + s.y - s.feeAssets;
        b.lastSkimAt = block.timestamp;
        gCredit[b.vault][sink] += s.feeShares;
        b.feeShares += s.feeShares;
        b.feeAssets += s.feeAssets;
        b.yieldY += s.y;
    }

    struct Harvest {
        bool nothing; // NothingToHarvest
        uint256 h;
        uint256 newBase;
    }

    /// @dev Design section 7 "Harvest" restated, on top of an already-modelled skim.
    function _modelHarvest(uint256 id, Skim memory sk) internal view returns (Harvest memory r) {
        BondGhost storage b = g[id];
        uint256 base = sk.charged ? b.baseline + sk.y - sk.feeAssets : b.baseline;
        uint256 shares = sk.charged ? b.shares - sk.feeShares : b.shares;
        if (base <= b.principal) {
            r.nothing = true;
            return r;
        }
        IVaultLike v = _vault(b.vault);
        uint256 reserved = v.previewWithdraw(b.principal);
        if (shares <= reserved) {
            r.nothing = true;
            return r;
        }
        r.h = Math.min(v.convertToShares(base - b.principal), shares - reserved);
        if (r.h == 0) {
            r.nothing = true;
            return r;
        }
        uint256 hv = v.convertToAssets(r.h);
        r.newBase = hv >= base ? 0 : base - hv;
    }

    /*//////////////////////////////////////////////////////////////
                               BOND ACTIONS
    //////////////////////////////////////////////////////////////*/

    function createBond(uint256 s1, uint256 s2) external {
        _createBond(s1, s2);
        _after();
    }

    function _params(uint256 s2, uint256 id, address vault, uint8 vi, uint256 amount)
        internal
        view
        returns (IPopperRegistry.CreateParams memory p)
    {
        p.vault = IERC4626(vault);
        p.verifier = IFalsifier(address(verifiers[vi]));
        p.claimParams = abi.encode(keccak256(_proofOf(id)));
        p.specHash = keccak256("spec");
        uint256 r = _h(s2, 6);
        if (r % 8 == 0) p.unbondingPeriod = 14 days;
        else if (r % 8 == 1) p.unbondingPeriod = 365 days;
        else if (r % 3 == 0) p.unbondingPeriod = uint40(14 days + (r >> 8) % 351 days);
        else p.unbondingPeriod = uint40(14 days + (r >> 8) % 20 days);
        uint256 t = _h(s2, 7);
        p.trancheBps = t % 4 == 0 ? 0 : (t % 4 == 1 ? 1500 : uint16((t >> 8) % 1501));
        uint256 lo = reg.MIN_COMMIT_DEPOSIT();
        p.commitDepositWei = uint96(lo + (_h(s2, 8) % (reg.MAX_COMMIT_DEPOSIT() - lo + 1)));
        p.assets = amount;
    }

    function _createBond(uint256 s1, uint256 s2) internal {
        if (bondIds.length >= MAX_BONDS) return;
        _tick(s2);
        address who = _actor(claimants, s1);
        address vault = (s1 >> 8) % 2 == 0 ? address(vaultA) : address(vaultB);
        uint256 amount = _amount(_h(s1, 5));
        uint256 id = reg.bondCount() + 1;
        uint8 vi = verifierBroken ? 0 : uint8((s1 >> 16) % 2);
        IPopperRegistry.CreateParams memory p = _params(s2, id, vault, vi, amount);

        usd.mint(who, amount);
        uint256 balBefore = _vault(vault).balanceOf(address(reg));
        bool ok;
        bytes memory err;
        vm.startPrank(who);
        usd.approve(address(reg), amount);
        try reg.createBond(p) returns (uint256 newId) {
            ok = true;
            _check(newId == id, "bond ids are not sequential");
        } catch (bytes memory e) {
            err = e;
        }
        vm.stopPrank();

        bytes4 must;
        if (amount > MAX_AMOUNT) must = IPopperRegistry.AmountTooLarge.selector;
        else if (isHostile(vault)) must = IPopperRegistry.VaultCallFailed.selector;
        _expect(
            "createBond",
            ok,
            err,
            false,
            must,
            IPopperRegistry.SlippageExceeded.selector,
            IPopperRegistry.DepositLossTooHigh.selector,
            IPopperRegistry.AmountTooLarge.selector
        );
        if (!ok) return;

        uint256 received = _vault(vault).balanceOf(address(reg)) - balBefore;
        _record(id, who, vi, p, received);
        _hit("createBond");
    }

    function _record(
        uint256 id,
        address who,
        uint8 vi,
        IPopperRegistry.CreateParams memory p,
        uint256 received
    ) internal {
        address vault = address(p.vault);
        bondIds.push(id);
        BondGhost storage b = g[id];
        b.claimant = who;
        b.vault = vault;
        b.verifierIdx = vi;
        b.deposit = p.commitDepositWei;
        b.tranche = p.trancheBps;
        b.unbondingPeriod = p.unbondingPeriod;
        b.immHash = keccak256(
            abi.encode(
                who,
                vault,
                address(p.verifier),
                address(usd),
                p.unbondingPeriod,
                p.trancheBps,
                p.commitDepositWei,
                address(p.verifier).codehash,
                p.specHash,
                p.claimParams
            )
        );
        uint256 value = _vault(vault).convertToAssets(received); // booked at realised value (D22)
        b.shares = received;
        b.principal = value;
        b.baseline = value;
        b.lastSkimAt = block.timestamp;
        b.state = ST_ACTIVE;
        b.scdAt = block.timestamp;
        b.deposits = 1;
    }

    function topUp(uint256 s1, uint256 s2) external {
        _topUp(s1, s2);
        _after();
    }

    function _topUp(uint256 s1, uint256 s2) internal {
        (bool has, uint256 id) = _pickBondKind(s1, 2);
        if (!has) return _createBond(s1, s2); // nothing to act on yet: bootstrap a bond
        _tick(s2);
        BondGhost storage b = g[id];
        address payer = (s2 >> 8) % 3 == 0 ? other : b.claimant;
        uint256 amount = _amount(_h(s2, 9));
        IVaultLike v = _vault(b.vault);

        // oracle: error order of `topUp` is state, amount, skim
        bytes4 must;
        Skim memory sk;
        if (b.state != ST_ACTIVE) {
            must = IPopperRegistry.WrongState.selector;
        } else if (amount > MAX_AMOUNT) {
            must = IPopperRegistry.AmountTooLarge.selector;
        } else {
            sk = _modelSkim(id);
            if (sk.fails) must = IPopperRegistry.VaultCallFailed.selector;
        }

        usd.mint(payer, amount);
        uint256 balBefore = v.balanceOf(address(reg));
        bool ok;
        bytes memory err;
        uint256 received;
        vm.startPrank(payer);
        usd.approve(address(reg), amount);
        try reg.topUp(id, amount, 0) returns (uint256 r) {
            ok = true;
            received = r;
        } catch (bytes memory e) {
            err = e;
        }
        vm.stopPrank();

        _expect(
            "topUp",
            ok,
            err,
            false,
            must,
            IPopperRegistry.SlippageExceeded.selector,
            IPopperRegistry.DepositLossTooHigh.selector,
            IPopperRegistry.AmountTooLarge.selector
        );
        if (!ok) return;

        _check(v.balanceOf(address(reg)) - balBefore == received, "topUp return != measured share delta");
        _accrueG(b); // D17: accrue on the old principal first
        _applySkim(id, sk);
        uint256 value = v.convertToAssets(received);
        b.shares += received;
        b.principal += value;
        b.baseline += value;
        b.deposits++;
        _hit("topUp");
    }

    function skimYield(uint256 s1, uint256 s2) external {
        _skimYield(s1, s2);
        _after();
    }

    function _skimYield(uint256 s1, uint256 s2) internal {
        (bool has, uint256 id) = _pickBondKind(s1, 1);
        if (!has) return _createBond(s1, s2); // nothing to act on yet: bootstrap a bond
        _tick(s2);
        BondGhost storage b = g[id];

        bytes4 must;
        Skim memory sk;
        if (!_live(b.state)) {
            must = IPopperRegistry.WrongState.selector;
        } else {
            sk = _modelSkim(id);
            if (sk.fails) must = IPopperRegistry.VaultCallFailed.selector;
        }

        bool ok;
        bytes memory err;
        address caller = (s2 >> 8) % 2 == 0 ? other : b.claimant;
        vm.prank(caller);
        try reg.skimYield(id) {
            ok = true;
        } catch (bytes memory e) {
            err = e;
        }
        _expect("skimYield", ok, err, must == bytes4(0), must, 0, 0, 0);
        if (!ok) return;

        _applySkim(id, sk);
        if (sk.charged) _hit("skimCharged");
        _hit("skimYield");

        // a second skim in the same block must change nothing (G4: yield is never charged twice)
        bytes32 snap = _stateHash(id);
        reg.skimYield(id);
        reg.skimYield(id);
        _check(snap == _stateHash(id), "repeated skim in the same block changed state");
    }

    function _stateHash(uint256 id) internal view returns (bytes32) {
        BondGhost storage b = g[id];
        return keccak256(
            abi.encode(
                reg.getBond(id),
                reg.shareCredits(b.vault, sink),
                reg.shareCredits(b.vault, b.claimant),
                reg.shareCredits(b.vault, BURN)
            )
        );
    }

    function harvestYield(uint256 s1, uint256 s2) external {
        _harvestYield(s1, s2);
        _after();
    }

    function _harvestYield(uint256 s1, uint256 s2) internal {
        (bool has, uint256 id) = _pickBondKind(s1, (s2 >> 20) % 2 == 0 ? 4 : 2);
        if (!has) return _createBond(s1, s2); // nothing to act on yet: bootstrap a bond
        _tick(s2);
        BondGhost storage b = g[id];
        address caller = (s2 >> 8) % 5 == 0 ? other : b.claimant;

        // oracle: error order is state, caller, skim, nothing-to-harvest
        bytes4 must;
        Skim memory sk;
        Harvest memory hv;
        if (b.state != ST_ACTIVE) {
            must = IPopperRegistry.WrongState.selector;
        } else if (caller != b.claimant) {
            must = IPopperRegistry.NotClaimant.selector;
        } else {
            sk = _modelSkim(id);
            if (sk.fails) {
                must = IPopperRegistry.VaultCallFailed.selector;
            } else {
                hv = _modelHarvest(id, sk);
                if (hv.nothing) must = IPopperRegistry.NothingToHarvest.selector;
            }
        }

        bool ok;
        bytes memory err;
        uint256 got;
        vm.prank(caller);
        try reg.harvestYield(id) returns (uint256 r) {
            ok = true;
            got = r;
        } catch (bytes memory e) {
            err = e;
        }
        _expect("harvestYield", ok, err, must == bytes4(0), must, 0, 0, 0);
        if (!ok) return;

        _check(got == hv.h, "harvested shares != min(shares(recognised), shares - reserve)");
        _applySkim(id, sk);
        b.shares -= hv.h;
        b.baseline = hv.newBase;
        gCredit[b.vault][b.claimant] += hv.h;
        _hit("harvestYield");
    }

    function initiateUnbond(uint256 s1, uint256 s2) external {
        _initiateUnbond(s1, s2);
        _after();
    }

    function _initiateUnbond(uint256 s1, uint256 s2) internal {
        (bool has, uint256 id) = _pickBondKind(s1, 2);
        if (!has) return _createBond(s1, s2); // nothing to act on yet: bootstrap a bond
        _tick(s2);
        BondGhost storage b = g[id];
        address caller = (s2 >> 8) % 6 == 0 ? other : b.claimant;

        bytes4 must;
        if (b.state != ST_ACTIVE) must = IPopperRegistry.WrongState.selector;
        else if (caller != b.claimant) must = IPopperRegistry.NotClaimant.selector;

        bool ok;
        bytes memory err;
        vm.prank(caller);
        try reg.initiateUnbond(id) {
            ok = true;
        } catch (bytes memory e) {
            err = e;
        }
        _expect("initiateUnbond", ok, err, must == bytes4(0), must, 0, 0, 0);
        if (!ok) return;

        _accrueG(b); // freezes the SCD integral
        b.state = ST_UNBONDING;
        b.unbondReadyAt = block.timestamp + b.unbondingPeriod;
        _hit("initiateUnbond");
    }

    /// @dev mode 0: as is; 1: warp to exactly max(unbondReadyAt, holdUntil) (must revert); 2: that + 1 (must succeed).
    function settle(uint256 s1, uint256 s2) external {
        _settle(s1, s2);
        _after();
    }

    function _settle(uint256 s1, uint256 s2) internal {
        (bool has, uint256 id) = _pickBondKind(s1, 3);
        if (!has) return _createBond(s1, s2); // nothing to act on yet: bootstrap a bond
        BondGhost storage b = g[id];
        uint256 mode = s2 % 4;
        if (b.state == ST_UNBONDING && mode != 0) {
            uint256 edge = Math.max(b.unbondReadyAt, expectedHold(id));
            uint256 target = mode == 1 ? edge : edge + 1;
            if (target > block.timestamp) vm.warp(target);
        } else {
            _tick(s2 >> 4);
        }

        bytes4 must;
        bool eligible = b.state == ST_UNBONDING && block.timestamp > b.unbondReadyAt
            && block.timestamp > expectedHold(id);
        if (b.state != ST_UNBONDING) must = IPopperRegistry.WrongState.selector;
        else if (!eligible) must = IPopperRegistry.NotYetWithdrawable.selector;

        Skim memory sk;
        if (eligible) sk = _modelSkim(id); // tolerant: `fails` simply means no fee

        bool ok;
        bytes memory err;
        vm.prank(_h(s2, 11) % 2 == 0 ? other : b.claimant);
        try reg.settle(id) {
            ok = true;
        } catch (bytes memory e) {
            err = e;
        }
        _expect("settle", ok, err, must == bytes4(0), must, 0, 0, 0);
        if (!ok) return;
        if (!eligible) return; // already flagged

        if (!sk.fails) _applySkim(id, sk);
        gCredit[b.vault][b.claimant] += b.shares;
        b.shares = 0;
        b.state = ST_WITHDRAWN;
        b.closedAt = block.timestamp;
        _hit("settle");
        if (isHostile(b.vault)) _hit("settleHostile");
    }

    /*//////////////////////////////////////////////////////////////
                            COMMIT / REVEAL / RESOLVE
    //////////////////////////////////////////////////////////////*/

    function commitChallenge(uint256 s1, uint256 s2) external {
        _commitChallenge(s1, s2);
        _after();
    }

    function _commitChallenge(uint256 s1, uint256 s2) internal {
        (bool has, uint256 id) = _pickBondKind(s1, 1);
        if (!has) return _createBond(s1, s2);
        if (commits.length >= MAX_COMMITS) return;
        BondGhost storage b = g[id];

        // boundary timing around the end of unbonding (D16): readyAt-1 extends the hold, readyAt does not
        uint256 tm = (s2 >> 40) % 4;
        if (b.state == ST_UNBONDING && tm != 0 && b.unbondReadyAt > block.timestamp + 1) {
            vm.warp(tm == 1 ? b.unbondReadyAt - 1 : b.unbondReadyAt);
        } else {
            _tick(s2 >> 48);
        }

        address hunter = _actor(hunters, s1 >> 8);
        bool valid = (s2 >> 8) % 8 != 0;
        bytes32 salt = bytes32(valid ? (s2 >> 16) % 6 : s2);
        bytes32 hash = valid
            ? reg.commitHashOf(id, hunter, keccak256(_proofOf(id)), salt)
            : keccak256(abi.encode("junk", s2));
        uint256 value = (s2 >> 12) % 16 == 0 ? uint256(b.deposit) + 1 : b.deposit;
        bytes32 key = keccak256(abi.encode(hunter, hash));

        // oracle: error order is state, deposit, verifier code, duplicate
        bytes4 must;
        if (!_live(b.state)) must = IPopperRegistry.NotSlashable.selector;
        else if (value != b.deposit) must = IPopperRegistry.WrongDeposit.selector;
        else if (b.verifierIdx == 1 && verifierBroken) must = IPopperRegistry.VerifierCodeChanged.selector;
        else if (liveKey[key]) must = IPopperRegistry.CommitExists.selector;

        vm.deal(hunter, hunter.balance + value);
        bool ok;
        bytes memory err;
        vm.prank(hunter);
        try reg.commitChallenge{value: value}(id, hash) {
            ok = true;
        } catch (bytes memory e) {
            err = e;
        }
        _expect("commitChallenge", ok, err, must == bytes4(0), must, 0, 0, 0);
        if (!ok) return;

        liveKey[key] = true;
        commits.push(
            CommitRec({
                bondId: id,
                hunter: hunter,
                hash: hash,
                salt: salt,
                valid: valid,
                live: true,
                deposit: b.deposit,
                committedAt: block.timestamp
            })
        );
        ethIn += b.deposit;
        uint256 deadline = block.timestamp + MATURITY + REVEAL_WINDOW;
        if (deadline > b.maxDeadline) b.maxDeadline = deadline;
        if (b.state == ST_UNBONDING && block.timestamp < b.unbondReadyAt) {
            b.holdCommitAt = block.timestamp;
            _hit("commitHold");
        }
        if (valid) _hit("commitValid");
        else _hit("commitJunk");
    }

    /// @dev mode 0 now; 1 warp to maturity; 2 warp to the deadline (inclusive: must work); 3 warp to deadline + 1
    ///      (must be closed).
    function revealAndFalsify(uint256 s1, uint256 s2) external {
        _reveal(s1, s2);
        _after();
    }

    function _pickCommit(uint256 s, bool validOnly) internal view returns (bool, uint256) {
        uint256 n = commits.length;
        if (!validOnly && _h(s, 98) % 2 == 0) {
            // prefer a commit whose bond already closed (refund path) when one exists
            for (uint256 i; i < n; ++i) {
                uint256 idx = (s % n + i) % n;
                CommitRec storage c = commits[idx];
                uint8 st = g[c.bondId].state;
                if (c.live && (st == ST_FALSIFIED || st == ST_WITHDRAWN)) return (true, idx);
            }
        }
        if (validOnly && verifierBroken && _h(s, 95) % 100 < 50) {
            // after the verifier's code changed, steer reveals at pre-existing commits on it (VerifierCodeChanged path)
            for (uint256 i; i < n; ++i) {
                uint256 idx = (s % n + i) % n;
                CommitRec storage c = commits[idx];
                if (
                    c.live && c.valid && g[c.bondId].verifierIdx == 1 && _live(g[c.bondId].state)
                        && block.timestamp <= c.committedAt + MATURITY + REVEAL_WINDOW
                ) return (true, idx);
            }
        }
        if (validOnly && _h(s, 96) % 100 < 80) {
            // prefer a commit that can still be revealed: bond slashable and window not yet closed
            for (uint256 i; i < n; ++i) {
                uint256 idx = (s % n + i) % n;
                CommitRec storage c = commits[idx];
                if (
                    c.live && c.valid && _live(g[c.bondId].state)
                        && block.timestamp <= c.committedAt + MATURITY + REVEAL_WINDOW
                ) return (true, idx);
            }
        }
        for (uint256 i; i < n; ++i) {
            uint256 idx = (s % n + i) % n;
            CommitRec storage c = commits[idx];
            if (c.live && (!validOnly || c.valid)) return (true, idx);
        }
        return (false, 0);
    }

    function _reveal(uint256 s1, uint256 s2) internal {
        (bool has, uint256 idx) = _pickCommit(s1, true);
        if (!has) return;
        CommitRec storage c = commits[idx];
        BondGhost storage b = g[c.bondId];
        uint256 matures = c.committedAt + MATURITY;
        uint256 deadline = matures + REVEAL_WINDOW;

        uint256 mode = s2 % 5;
        if (mode == 1 && block.timestamp < matures) vm.warp(matures);
        else if (mode == 2 && block.timestamp < deadline) vm.warp(deadline);
        else if (mode == 3 && block.timestamp <= deadline) vm.warp(deadline + 1);
        else if (mode == 4 && block.timestamp < matures) vm.warp(matures + (_h(s2, 12) % REVEAL_WINDOW));

        // the verifier's code changes between commit and reveal (a quarter of the time it can)
        if (
            b.verifierIdx == 1 && !verifierBroken && _h(s2, 17) % 3 == 0 && _live(b.state)
                && block.timestamp >= matures && block.timestamp <= deadline
        ) _breakVerifier();

        // oracle: error order is state, commit, maturity, window, verifier code
        bytes4 must;
        if (!_live(b.state)) must = IPopperRegistry.NotSlashable.selector;
        else if (block.timestamp < matures) must = IPopperRegistry.CommitNotMature.selector;
        else if (block.timestamp > deadline) must = IPopperRegistry.RevealWindowClosed.selector;
        else if (b.verifierIdx == 1 && verifierBroken) must = IPopperRegistry.VerifierCodeChanged.selector;

        bool ok;
        bytes memory err;
        {
            bytes memory proof = _proofOf(c.bondId);
            vm.prank(c.hunter);
            try reg.revealAndFalsify(c.bondId, proof, c.salt) {
                ok = true;
            } catch (bytes memory e) {
                err = e;
            }
        }
        _expect("revealAndFalsify", ok, err, must == bytes4(0), must, 0, 0, 0);
        if (!ok) {
            if (must == IPopperRegistry.VerifierCodeChanged.selector) {
                _hit("revealBroken");
                if (_h(s2, 20) % 2 == 0) _restoreVerifier(); // the commit survived the revert; a retry must now work
            }
            return;
        }

        _accrueG(b);
        uint256 s = b.shares;
        uint256 fee = s * SLASH_FEE_BPS / BPS;
        uint256 tr = s * b.tranche / BPS;
        gCredit[b.vault][sink] += fee;
        slashFeeShares[b.vault] += fee;
        if (tr != 0) gCredit[b.vault][BURN] += tr;
        gCredit[b.vault][c.hunter] += s - fee - tr;
        gEth[c.hunter] += c.deposit;
        ethCreditedGhost += c.deposit;
        b.shares = 0;
        b.state = ST_FALSIFIED;
        b.closedAt = block.timestamp;
        c.live = false;
        liveKey[keccak256(abi.encode(c.hunter, c.hash))] = false;
        _hit("reveal");
        if (isHostile(b.vault)) _hit("revealHostile");
        if (block.timestamp == deadline) _hit("revealAtDeadline");
        if (block.timestamp == matures) _hit("revealAtMaturity");
    }

    function resolveCommit(uint256 s1, uint256 s2) external {
        _resolve(s1, s2);
        _after();
    }

    function _resolve(uint256 s1, uint256 s2) internal {
        (bool has, uint256 idx) = _pickCommit(s1, false);
        if (!has) return;
        CommitRec storage c = commits[idx];
        BondGhost storage b = g[c.bondId];
        uint256 deadline = c.committedAt + MATURITY + REVEAL_WINDOW;
        if (s2 % 3 == 0 && block.timestamp <= deadline) vm.warp(deadline + (s2 >> 4) % 2); // boundary
        else _tick(s2 >> 8);

        if (b.verifierIdx == 1 && !verifierBroken && _h(s2, 18) % 5 == 0) _breakVerifier();

        // oracle (design section 8): refund / burn / still live
        bool closedInWindow = (b.state == ST_FALSIFIED || b.state == ST_WITHDRAWN) && b.closedAt <= deadline;
        bool broken = b.verifierIdx == 1 && verifierBroken;
        bytes4 must;
        bool refund = closedInWindow || broken;
        if (!refund && block.timestamp <= deadline) must = IPopperRegistry.CommitStillLive.selector;

        bool ok;
        bytes memory err;
        vm.prank(_h(s2, 13) % 2 == 0 ? other : c.hunter);
        try reg.resolveCommit(c.bondId, c.hunter, c.hash) {
            ok = true;
        } catch (bytes memory e) {
            err = e;
        }
        _expect("resolveCommit", ok, err, must == bytes4(0), must, 0, 0, 0);
        if (!ok) return;

        if (refund) {
            gEth[c.hunter] += c.deposit;
            _hit("resolveRefund");
        } else {
            gEth[BURN] += c.deposit;
            _hit("resolveBurn");
        }
        ethCreditedGhost += c.deposit;
        c.live = false;
        liveKey[keccak256(abi.encode(c.hunter, c.hash))] = false;
    }

    /*//////////////////////////////////////////////////////////////
                                 WITHDRAWALS
    //////////////////////////////////////////////////////////////*/

    function _accountAt(uint256 k) internal view returns (address) {
        k = k % 8; // never the burn address: nobody controls it
        if (k < 3) return claimants[k];
        if (k < 6) return hunters[k - 3];
        return k == 6 ? other : sink;
    }

    function _account(uint256 s) internal view returns (address) {
        return _accountAt(s);
    }

    /// @dev Mostly an account that actually has a credit (so withdrawals move value), sometimes any account.
    function _accountWithCredit(uint256 s, address vault, bool eth) internal view returns (address) {
        if (_h(s, 97) % 100 < 85) {
            for (uint256 i; i < 8; ++i) {
                address a = _accountAt(s % 8 + i);
                if ((eth ? gEth[a] : gCredit[vault][a]) != 0) return a;
            }
        }
        return _accountAt(s);
    }

    function _withdrawShares(uint256 s1, uint256 s2) internal {
        _tick(s2 >> 8);
        address vault = (s1 >> 8) % 2 == 0 ? address(vaultA) : address(vaultB);
        address who = _accountWithCredit(s1, vault, false);
        address to = (s2 >> 16) % 16 == 0 ? address(0) : _account(s2 >> 20);
        uint256 credit = gCredit[vault][who];
        uint256 mode = s2 % 6;
        uint256 amount = mode == 0 ? credit + 1 : (mode == 1 ? credit : _h(s2, 14) % (credit + 1));

        bytes4 must;
        if (to == address(0)) must = IPopperRegistry.ZeroAddress.selector;
        else if (amount > credit) must = IPopperRegistry.InsufficientCredit.selector;

        uint256 toBefore = to == address(0) ? 0 : _vault(vault).balanceOf(to);
        bool ok;
        bytes memory err;
        vm.prank(who);
        try reg.withdrawShares(vault, to, amount) {
            ok = true;
        } catch (bytes memory e) {
            err = e;
        }
        _expect("withdrawShares", ok, err, must == bytes4(0), must, 0, 0, 0);
        if (!ok) return;

        _check(_vault(vault).balanceOf(to) - toBefore == amount, "withdrawShares did not deliver `amount`");
        gCredit[vault][who] -= amount;
        if (who == sink) sinkOut[vault] += amount;
        _hit("withdrawShares");
    }

    function _withdrawEth(uint256 s1, uint256 s2) internal {
        _tick(s2 >> 8);
        address who = _accountWithCredit(s1, address(0), true);
        address to = (s2 >> 16) % 16 == 0 ? address(0) : _account(s2 >> 20);
        uint256 credit = gEth[who];
        uint256 mode = s2 % 6;
        uint256 amount = mode == 0 ? credit + 1 : (mode == 1 ? credit : _h(s2, 15) % (credit + 1));

        bytes4 must;
        if (to == address(0)) must = IPopperRegistry.ZeroAddress.selector;
        else if (amount > credit) must = IPopperRegistry.InsufficientCredit.selector;

        uint256 toBefore = to.balance;
        bool ok;
        bytes memory err;
        vm.prank(who);
        try reg.withdrawEth(to, amount) {
            ok = true;
        } catch (bytes memory e) {
            err = e;
        }
        _expect("withdrawEth", ok, err, must == bytes4(0), must, 0, 0, 0);
        if (!ok) return;

        _check(to.balance - toBefore == amount, "withdrawEth did not deliver `amount`");
        gEth[who] -= amount;
        ethOut += amount;
        if (amount != 0) _hit("withdrawEth");
    }

    function _sweepFees(uint256 s1) internal {
        address vault = s1 % 2 == 0 ? address(vaultA) : address(vaultB);
        uint256 credit = gCredit[vault][sink];
        bytes4 must = credit == 0 ? IPopperRegistry.ZeroAmount.selector : bytes4(0);
        uint256 before_ = _vault(vault).balanceOf(sink);
        bool ok;
        bytes memory err;
        vm.prank(_h(s1, 16) % 2 == 0 ? other : sink);
        try reg.sweepFees(vault) {
            ok = true;
        } catch (bytes memory e) {
            err = e;
        }
        _expect("sweepFees", ok, err, must == bytes4(0), must, 0, 0, 0);
        if (ok) {
            _check(
                _vault(vault).balanceOf(sink) - before_ == credit,
                "sweepFees did not deliver the whole credit"
            );
            gCredit[vault][sink] = 0;
            sinkOut[vault] += credit;
            _hit("sweepFees");
        }
    }

    function _sweepEth(uint256 s1) internal {
        uint256 credit = gEth[sink];
        bytes4 must = credit == 0 ? IPopperRegistry.ZeroAmount.selector : bytes4(0);
        uint256 before_ = sink.balance;
        bool ok;
        bytes memory err;
        vm.prank(_h(s1, 17) % 2 == 0 ? other : sink);
        try reg.sweepEth() {
            ok = true;
        } catch (bytes memory e) {
            err = e;
        }
        _expect("sweepEth", ok, err, must == bytes4(0), must, 0, 0, 0);
        if (ok) {
            _check(sink.balance - before_ == credit, "sweepEth did not deliver the whole credit");
            gEth[sink] = 0;
            ethOut += credit;
            _hit("sweepEth");
        }
    }

    /// @dev Pull payments: withdrawShares / withdrawEth / sweepFees / sweepEth (one selector, four actions).
    function payout(uint256 s1, uint256 s2) external {
        uint256 k = s1 % 8;
        if (k < 3) _withdrawShares(s1 >> 3, s2);
        else if (k < 5) _withdrawEth(s1 >> 3, s2);
        else if (k < 7) _sweepFees(s2);
        else _sweepEth(s2);
        _after();
    }

    /*//////////////////////////////////////////////////////////////
                        ENVIRONMENT: VAULTS, TIME, FAULTS
    //////////////////////////////////////////////////////////////*/

    /// @dev Share-price moves: yield (rate-capped / spiky) or drawdown.
    function vaultMove(uint256 s1, uint256 s2) external {
        if ((s1 >> 8) % 3 == 0) _loss(s1, s2);
        else _yield(s1, s2);
        _after();
    }

    function _yield(uint256 s1, uint256 s2) internal {
        address vault = s1 % 2 == 0 ? address(vaultA) : address(vaultB);
        IVaultLike v = _vault(vault);
        uint256 ta = v.totalAssets();
        uint256 amt;
        uint256 k = s2 % 4;
        if (ta == 0 || k == 0) amt = 1 + _h(s2, 18) % 1e9; // small
        else if (k == 1) amt = ta * (1 + _h(s2, 18) % 5) / 100; // 1-5% (realistic)
        else if (k == 2) amt = ta * (1 + _h(s2, 18) % 100) / 100; // up to +100% (rate cap binds)
        else amt = ta * (1 + _h(s2, 18) % 5); // spike up to +500%
        v.simulateYield(amt);
        yieldEver[vault] = true;
        _hit("yield");
    }

    function _loss(uint256 s1, uint256 s2) internal {
        address vault = s1 % 2 == 0 ? address(vaultA) : address(vaultB);
        IVaultLike v = _vault(vault);
        uint256 ta = v.totalAssets();
        if (ta == 0) return;
        uint256 amt = ta * (1 + _h(s2, 19) % 90) / 100;
        if (amt == 0) return;
        v.simulateLoss(amt);
        lossEver[vault] = true;
        for (uint256 i; i < bondIds.length; ++i) {
            if (g[bondIds[i]].vault == vault) g[bondIds[i]].drawdown = true;
        }
        _hit("loss");
    }

    function warp(uint256 s) external {
        uint256 k = s % 10;
        uint256 dt;
        if (k < 4) dt = _h(s, 20) % 1 hours;
        else if (k < 7) dt = _h(s, 20) % 3 days;
        else dt = _h(s, 20) % 30 days;
        vm.warp(block.timestamp + dt);
        _hit("warp");
        _after();
    }

    bytes internal verifierCode; // verifiers[1]'s original runtime code

    function _breakVerifier() internal {
        if (verifierBroken) return;
        if (verifierCode.length == 0) verifierCode = address(verifiers[1]).code;
        vm.etch(address(verifiers[1]), hex"fe");
        verifierBroken = true;
        _hit("breakVerifier");
    }

    function _restoreVerifier() internal {
        if (!verifierBroken) return;
        vm.etch(address(verifiers[1]), verifierCode);
        verifierBroken = false;
        _hit("restoreVerifier");
    }

    function _hasLiveCommitOnVerifier1() internal view returns (bool) {
        uint256 n = commits.length;
        for (uint256 i; i < n; ++i) {
            CommitRec storage c = commits[i];
            if (c.live && c.valid && g[c.bondId].verifierIdx == 1 && _live(g[c.bondId].state)) return true;
        }
        return false;
    }

    /// @dev Faults and noise (one selector): toggles the hostile mode of vaultA (0 honest; 1 revert; 2 burn gas;
    ///      3 bad length; 4 return bomb), replacement (and later restoration) of verifier[1]'s code (what a metamorphic verifier
    ///      would do), ETH and share donations to the registry.
    function faults(uint256 s1, uint256 s2) external {
        uint256 k = s1 % 10;
        if (k < 5) {
            uint256 m = s2 % 7;
            vaultA.setMode(m < 3 ? 0 : uint8(m - 2)); // honest 3/7 of the time
            if (m >= 3) _hit("hostileOn");
        } else if (k == 5) {
            // a metamorphic verifier: its code is swapped out (VerifierCodeChanged paths) and later swapped back.
            // Break preferably while a pre-existing valid commit on it is waiting to be revealed.
            if (verifierBroken) {
                if (s2 % 3 == 0) _restoreVerifier();
            } else if (_hasLiveCommitOnVerifier1() ? s2 % 2 == 0 : s2 % 12 == 0) {
                _breakVerifier();
            }
        } else if (k < 8) {
            uint256 amt = 1 + s2 % 1 ether;
            vm.deal(address(reg), address(reg).balance + amt);
            ethDonated += amt;
        } else {
            address vault = s2 % 2 == 0 ? address(vaultA) : address(vaultB);
            uint256 amt = 1 + (s2 >> 8) % 1e9;
            usd.mint(address(this), amt);
            usd.approve(vault, amt);
            uint256 got = _vault(vault).deposit(amt, address(this));
            _vault(vault).transfer(address(reg), got);
            sharesDonated[vault] += got;
        }
    }
}
