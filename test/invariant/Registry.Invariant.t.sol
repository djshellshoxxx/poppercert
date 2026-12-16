// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {StdInvariant} from "forge-std/StdInvariant.sol";
import {PopperRegistry} from "../../src/PopperRegistry.sol";
import {IPopperRegistry} from "../../src/interfaces/IPopperRegistry.sol";
import {MockERC20} from "../mocks/MockERC20.sol";
import {MockVault} from "../mocks/MockVault.sol";
import {ToggleVault} from "../mocks/inv/ToggleVault.sol";
import {HashPreimageFalsifier} from "../mocks/MockFalsifiers.sol";
import {Ghost, IVaultLike} from "./Ghost.sol";
import {PopperHandler} from "./Handler.sol";

/// @dev Stateful invariants for `PopperRegistry` (design sections 5, 7, 8, 11, 11c).
///
///      The handler drives random sequences of every public action, with a hostile-vault toggle, a breakable
///      verifier, boundary-seeking time warps and donations. After every call the invariants below compare the
///      registry with (a) raw balances and (b) the independent reference model kept in `Ghost`.
///
///      I1  share solvency per token           I2  ETH solvency (equality up to donations)
///      I3  fee: per-call spec model, cumulative <= 10% of recognised yield, never touches principal
///      I4  SCD equals the ghost integral, frozen once the bond left ACTIVE
///      I5  terminal finality                  I6  every stored amount <= 2^128-1
///      I7  settle liveness, also against a hostile vault
///      I8  holdUntil bound (exact: latest commit made while UNBONDING and before unbondReadyAt)
///      I9  credits only reach {claimant, hunter, FEE_SINK, burn}, and exactly the amounts the oracle says
///      + every outcome the handler predicted (including exact revert reasons) matched.
contract RegistryInvariantTest is StdInvariant, Test {
    uint256 internal constant MIN_DEP = 0.001 ether;
    uint256 internal constant MAX_DEP = 1 ether;

    PopperRegistry internal reg;
    MockERC20 internal usd;
    ToggleVault internal vaultA;
    MockVault internal vaultB;
    HashPreimageFalsifier internal v0;
    HashPreimageFalsifier internal v1;
    PopperHandler internal h;

    address internal sink = makeAddr("sink");
    address internal other = makeAddr("other");
    address[3] internal claimants;
    address[3] internal hunters;

    function setUp() public {
        vm.warp(1_800_000_000);
        reg = new PopperRegistry(sink, MIN_DEP, MAX_DEP);
        usd = new MockERC20("Mock USD", "mUSD", 6);
        vaultA = new ToggleVault(usd, 3);
        vaultB = new MockVault(usd, 0);
        v0 = new HashPreimageFalsifier();
        v1 = new HashPreimageFalsifier();
        for (uint256 i; i < 3; ++i) {
            claimants[i] = makeAddr(string.concat("claimant", vm.toString(i)));
            hunters[i] = makeAddr(string.concat("hunter", vm.toString(i)));
        }
        h = new PopperHandler(reg, usd, vaultA, vaultB, v0, v1, sink, claimants, hunters, other);

        bytes4[] memory sel = new bytes4[](13);
        sel[0] = PopperHandler.createBond.selector;
        sel[1] = PopperHandler.topUp.selector;
        sel[2] = PopperHandler.skimYield.selector;
        sel[3] = PopperHandler.harvestYield.selector;
        sel[4] = PopperHandler.initiateUnbond.selector;
        sel[5] = PopperHandler.settle.selector;
        sel[6] = PopperHandler.commitChallenge.selector;
        sel[7] = PopperHandler.revealAndFalsify.selector;
        sel[8] = PopperHandler.resolveCommit.selector;
        sel[9] = PopperHandler.payout.selector;
        sel[10] = PopperHandler.vaultMove.selector;
        sel[11] = PopperHandler.warp.selector;
        sel[12] = PopperHandler.faults.selector;
        targetContract(address(h));
        targetSelector(FuzzSelector({addr: address(h), selectors: sel}));

        excludeContract(address(reg));
        excludeContract(address(usd));
        excludeContract(address(vaultA));
        excludeContract(address(vaultB));
        excludeContract(address(v0));
        excludeContract(address(v1));
    }

    /*//////////////////////////////////////////////////////////////
                              INVARIANT ENTRIES
    //////////////////////////////////////////////////////////////*/

    /// @dev Every action's own prediction (success / exact revert reason / delivered amounts) held.
    function invariant_oraclesAgreeWithRegistry() public view {
        assertEq(h.violations(), 0, h.firstViolation());
    }

    /// @dev I1 + I9 (shares).
    function invariant_I1_I9_shareSolvencyAndCreditRecipients() public view {
        _checkShares();
    }

    /// @dev I2 + I9 (ETH).
    function invariant_I2_I9_ethSolvencyAndCreditRecipients() public view {
        _checkEth();
    }

    /// @dev I3 + I6: bookkeeping equals the reference model; fee bounds; principal never touched; amounts <= 2^128-1.
    function invariant_I3_I6_feesPrincipalAndAmountBounds() public view {
        _checkBonds();
    }

    /// @dev I4: SCD equals the ghost integral of principal over ACTIVE time and is frozen afterwards.
    function invariant_I4_scdMatchesGhostIntegral() public view {
        _checkScd();
    }

    /// @dev I5 + I8 + state machine: terminal finality, immutable fields, hold bound.
    function invariant_I5_I8_lifecycleFinalityAndHoldBound() public view {
        _checkLifecycle();
    }

    /// @dev I7: every UNBONDING bond past max(unbondReadyAt, holdUntil) can be settled, whatever the vault does.
    function invariant_I7_settleLiveness() public {
        _checkLiveness();
    }

    /*//////////////////////////////////////////////////////////////
                                   CHECKS
    //////////////////////////////////////////////////////////////*/

    function _bondCount() internal view returns (uint256) {
        return h.bondCountG();
    }

    function _checkShares() internal view {
        address[2] memory vs = h.vaults();
        address[9] memory acc = h.knownAccounts();
        uint256 n = _bondCount();
        for (uint256 k; k < 2; ++k) {
            address v = vs[k];
            uint256 sumBonds;
            for (uint256 i; i < n; ++i) {
                IPopperRegistry.Bond memory b = reg.getBond(h.bondIdAt(i));
                if (address(b.vault) == v) sumBonds += b.shares;
            }
            uint256 sumCredits;
            for (uint256 j; j < acc.length; ++j) {
                uint256 c = reg.shareCredits(v, acc[j]);
                assertEq(c, h.gCredit(v, acc[j]), "I9: share credit != oracle (wrong recipient or amount)");
                sumCredits += c;
            }
            uint256 bal = IVaultLike(v).balanceOf(address(reg));
            assertGe(bal, sumBonds + sumCredits, "I1: registry holds fewer shares than it owes");
            assertEq(
                bal,
                sumBonds + sumCredits + h.sharesDonated(v),
                "I9: shares unaccounted for (credited to an unknown account or lost)"
            );
            assertEq(reg.shareCredits(v, other), 0, "I9: credit reached the bystander");

            // per-bond fee ghosts: everything the sink was ever credited is explained by skim fees (summed per bond)
            // plus slash fees; what is still owed plus what was pulled out equals it
            uint256 skimFees;
            for (uint256 i; i < n; ++i) {
                Ghost.BondGhost memory gb = h.bondGhost(h.bondIdAt(i));
                if (gb.vault == v) skimFees += gb.feeShares;
            }
            assertEq(
                reg.shareCredits(v, sink) + h.sinkOut(v),
                skimFees + h.slashFeeShares(v),
                "I3/I9: sink credit != sum of per-bond fee shares + slash fees - withdrawn"
            );
        }
    }

    function _checkEth() internal view {
        address[9] memory acc = h.knownAccounts();
        uint256 liveDeposits;
        uint256 nc = h.commitCount();
        for (uint256 i; i < nc; ++i) {
            Ghost.CommitRec memory r = h.commitAt(i);
            IPopperRegistry.Commit memory c = reg.getCommit(r.hunter, r.hash);
            // a (hunter, hash) key can be committed again after it was resolved, so a dead record only has to agree
            // with the registry when no newer live record shares its key
            if (r.live) assertTrue(c.committedAt != 0, "live commit missing from the registry");
            else assertEq(c.committedAt != 0, h.isLiveKey(r.hunter, r.hash), "commit liveness != oracle");
            if (r.live) {
                assertEq(c.deposit, r.deposit, "stored deposit != msg.value");
                assertEq(c.bondId, r.bondId);
                assertEq(c.committedAt, r.committedAt);
                liveDeposits += c.deposit;
            }
        }
        uint256 credits;
        for (uint256 j; j < acc.length; ++j) {
            uint256 c = reg.ethCredits(acc[j]);
            assertEq(c, h.gEth(acc[j]), "I9: ETH credit != oracle (wrong recipient or amount)");
            credits += c;
        }
        uint256 bal = address(reg).balance;
        assertGe(bal, liveDeposits + credits, "I2: registry owes more ETH than it holds");
        assertEq(bal, liveDeposits + credits + h.ethDonated(), "I2: ETH unaccounted for");
        assertEq(h.ethIn(), liveDeposits + h.ethCreditedGhost(), "deposits in != live + credited");
        assertEq(h.ethCreditedGhost(), credits + h.ethOut(), "credited != pending + withdrawn");
        assertEq(reg.ethCredits(other), 0, "I9: ETH credit reached the bystander");
    }

    function _checkBonds() internal view {
        uint256 n = _bondCount();
        assertEq(reg.bondCount(), n, "bondCount");
        for (uint256 i; i < n; ++i) {
            uint256 id = h.bondIdAt(i);
            IPopperRegistry.Bond memory b = reg.getBond(id);
            Ghost.BondGhost memory gb = h.bondGhost(id);
            address v = gb.vault;

            // I6
            assertLe(b.shares, type(uint128).max, "I6: shares > 2^128-1");
            assertLe(b.principalAssets, type(uint128).max, "I6: principal > 2^128-1");
            assertLe(b.baselineAssets, type(uint128).max, "I6: baseline > 2^128-1");

            // bookkeeping equals the reference model (deposit, skim, harvest, settle, slash)
            assertEq(b.shares, gb.shares, "bond shares != model");
            assertEq(b.principalAssets, gb.principal, "principal != model");
            assertEq(b.baselineAssets, gb.baseline, "baseline != model");
            assertEq(b.lastSkimAt, gb.lastSkimAt, "lastSkimAt != model");

            // I3: cumulative fee <= 10% of recognised yield (floor per charge, so no extra dust allowance)
            assertLe(gb.feeAssets, gb.yieldY / 10, "I3: cumulative fee > 10% of recognised yield");
            if (!h.yieldEver(v)) {
                // never any yield: only deposit-rounding dust may exist, so no fee beyond one unit per deposit
                assertLe(gb.feeAssets, gb.deposits, "I3: fee charged on a vault that never earned");
            }
            if (b.state == IPopperRegistry.BondState.ACTIVE || b.state == IPopperRegistry.BondState.UNBONDING)
            {
                assertGe(b.baselineAssets, b.principalAssets, "I3: fee mark below principal");
                if (!gb.drawdown && !h.isHostile(v)) {
                    // never touches principal: while the share price never fell, shares are worth >= principal
                    assertGe(
                        IVaultLike(v).convertToAssets(b.shares),
                        b.principalAssets,
                        "I3: fee/harvest dug into principal without any drawdown"
                    );
                    assertGe(b.shares, IVaultLike(v).previewWithdraw(b.principalAssets), "I3: reserve broken");
                }
            }
        }
    }

    function _checkScd() internal view {
        uint256 n = _bondCount();
        for (uint256 i; i < n; ++i) {
            uint256 id = h.bondIdAt(i);
            IPopperRegistry.Bond memory b = reg.getBond(id);
            Ghost.BondGhost memory gb = h.bondGhost(id);
            uint256 bound_ = gb.scdAcc + (gb.state == 1 ? gb.principal * (block.timestamp - gb.scdAt) : 0);
            uint256 scd = reg.survivalCapitalSeconds(id);
            assertLe(scd, bound_, "I4: SCD above the ghost bound sum(principal_i * dt_i)");
            assertEq(scd, bound_, "I4: SCD != ghost integral");
            if (gb.state != 1) {
                assertEq(b.scdAccum, gb.scdAcc, "I4: SCD moved after leaving ACTIVE");
                assertEq(scd, gb.scdAcc, "I4: SCD not frozen after leaving ACTIVE");
            }
        }
    }

    function _checkLifecycle() internal view {
        uint256 n = _bondCount();
        for (uint256 i; i < n; ++i) {
            uint256 id = h.bondIdAt(i);
            IPopperRegistry.Bond memory b = reg.getBond(id);
            Ghost.BondGhost memory gb = h.bondGhost(id);
            assertEq(uint8(b.state), gb.state, "state != model (illegal transition)");
            assertEq(b.closedAt, gb.closedAt, "closedAt != model");
            assertEq(b.unbondReadyAt, gb.unbondReadyAt, "unbondReadyAt != model");
            assertEq(
                keccak256(
                    abi.encode(
                        b.claimant,
                        address(b.vault),
                        address(b.verifier),
                        b.asset,
                        b.unbondingPeriod,
                        b.trancheBps,
                        b.commitDepositWei,
                        b.verifierCodehash,
                        b.specHash,
                        b.claimParams
                    )
                ),
                gb.immHash,
                "immutable bond field changed"
            );

            // I5 terminal finality
            if (
                b.state == IPopperRegistry.BondState.FALSIFIED
                    || b.state == IPopperRegistry.BondState.WITHDRAWN
            ) {
                assertEq(b.shares, 0, "I5: terminal bond still holds shares");
                assertTrue(gb.terminalHash != bytes32(0), "terminal state not observed by the handler");
                assertEq(keccak256(abi.encode(b)), gb.terminalHash, "I5: terminal bond changed after closing");
            }

            // I8: holdUntil is exactly the latest reveal deadline of a commit made while UNBONDING and strictly
            // before unbondReadyAt; hence never more than MATURITY + REVEAL_WINDOW past max(unbondReadyAt, that commit)
            assertEq(b.holdUntil, h.expectedHold(id), "I8: holdUntil != latest pre-ready commit deadline");
            uint256 cap = (b.unbondReadyAt > gb.holdCommitAt ? b.unbondReadyAt : gb.holdCommitAt) + 10 minutes
                + 24 hours;
            assertLe(b.holdUntil, cap, "I8: holdUntil beyond MATURITY + REVEAL_WINDOW of its anchor");
            assertEq(b.challengeDeadline, gb.maxDeadline, "challengeDeadline != latest commit deadline");
            bool live =
                b.state == IPopperRegistry.BondState.ACTIVE || b.state == IPopperRegistry.BondState.UNBONDING;
            assertEq(reg.isChallenged(id), live && block.timestamp <= gb.maxDeadline, "isChallenged");
        }
    }

    function _checkLiveness() internal {
        uint256 n = _bondCount();
        for (uint256 i; i < n; ++i) {
            uint256 id = h.bondIdAt(i);
            IPopperRegistry.Bond memory b = reg.getBond(id);
            if (
                b.state == IPopperRegistry.BondState.UNBONDING && block.timestamp > b.unbondReadyAt
                    && block.timestamp > b.holdUntil
            ) {
                uint256 snap = vm.snapshotState();
                bool ok = true;
                // generous explicit gas: only InsufficientGas may legitimately stop a settle, and it cannot here
                try reg.settle{gas: 8_000_000}(id) {}
                catch {
                    ok = false;
                }
                if (ok) {
                    assertEq(
                        uint8(reg.getBond(id).state),
                        uint8(IPopperRegistry.BondState.WITHDRAWN),
                        "settle no-op"
                    );
                    assertEq(reg.getBond(id).shares, 0);
                }
                vm.revertToState(snap);
                assertTrue(ok, "I7: settle() reverted for an eligible bond");
            }
        }
    }

    /*//////////////////////////////////////////////////////////////
                  DETERMINISTIC CAMPAIGN (coverage + CI smoke)
    //////////////////////////////////////////////////////////////*/

    function _checkAll() internal {
        assertEq(h.violations(), 0, h.firstViolation());
        _checkShares();
        _checkEth();
        _checkBonds();
        _checkScd();
        _checkLifecycle();
        _checkLiveness();
    }

    /// @dev Calls a handler action with deterministic pseudo-random arguments.
    function _drive(uint256 seed, uint256 steps) internal {
        bytes4[13] memory sels = [
            PopperHandler.createBond.selector,
            PopperHandler.topUp.selector,
            PopperHandler.skimYield.selector,
            PopperHandler.harvestYield.selector,
            PopperHandler.initiateUnbond.selector,
            PopperHandler.settle.selector,
            PopperHandler.commitChallenge.selector,
            PopperHandler.revealAndFalsify.selector,
            PopperHandler.resolveCommit.selector,
            PopperHandler.payout.selector,
            PopperHandler.vaultMove.selector,
            PopperHandler.warp.selector,
            PopperHandler.faults.selector
        ];
        for (uint256 i; i < steps; ++i) {
            uint256 r = uint256(keccak256(abi.encode(seed, i)));
            bytes4 s = sels[r % sels.length];
            uint256 a = uint256(keccak256(abi.encode(r, 1)));
            bytes memory data = s == PopperHandler.warp.selector
                ? abi.encodeWithSelector(s, a)
                : abi.encodeWithSelector(s, a, uint256(keccak256(abi.encode(r, 2))));
            (bool ok,) = address(h).call(data);
            assertTrue(ok, "handler action reverted");
            _checkAll();
        }
    }

    function _log() internal {
        emit log_string("coverage:");
        for (uint256 i; i < h.hitNamesLength(); ++i) {
            bytes32 nm = h.hitName(i);
            emit log_named_uint(string(abi.encodePacked(nm)), h.hits(nm));
        }
    }

    /// @dev Regression guard against handler rot: the path must have been *successfully* executed.
    function _need(string memory name) internal view {
        assertGt(h.hits(bytes32(bytes(name))), 0, string.concat("campaign never reached: ", name));
    }

    // Steps are bounded by the 1.07e9 gas limit of a single test (each step re-checks every invariant).
    function test_campaign_a() public {
        _drive(0xC0FFEE, 130);
        _log();
        _need("createBond");
        _need("topUp");
        _need("initiateUnbond");
        _need("settle");
        _need("settleHostile");
        _need("commitValid");
    }

    function test_campaign_b() public {
        _drive(0xBADC0DE, 130);
        _log();
        _need("skimCharged");
        _need("harvestYield");
        _need("commitHold");
        _need("resolveBurn");
    }

    function test_campaign_c() public {
        _drive(0xFEED1, 130);
        _log();
        _need("createBond");
        _need("reveal");
        _need("revealHostile");
        _need("withdrawEth");
    }

    function test_campaign_d() public {
        _drive(0xD00D, 130);
        _log();
        _need("harvestYield");
        _need("resolveBurn");
        _need("settleHostile");
        _need("withdrawEth");
        _need("commitJunk");
    }

    function test_campaign_e() public {
        _drive(0xACE7, 130);
        _log();
        _need("reveal");
        _need("revealAtDeadline");
        _need("revealBroken");
        _need("resolveRefund");
    }
}
