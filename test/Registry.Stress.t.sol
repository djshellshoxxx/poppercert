// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {IERC4626} from "@openzeppelin/contracts/interfaces/IERC4626.sol";
import {AdvBase} from "./mocks/adv/AdvHelpers.sol";
import {MockERC20} from "./mocks/MockERC20.sol";
import {MockVault} from "./mocks/MockVault.sol";
import {IPopperRegistry} from "../src/interfaces/IPopperRegistry.sol";
import {IFalsifier} from "../src/interfaces/IFalsifier.sol";
import {CanaryPreimageFalsifier} from "../src/falsifiers/CanaryPreimageFalsifier.sol";

/// @notice High-concurrency, multi-vault, commit-queue flood, and 10-year rate-cap oscillation stress tests for
///         {PopperRegistry}.
contract RegistryStressTest is AdvBase {
    CanaryPreimageFalsifier internal canary;

    struct VaultCtx {
        MockERC20 token;
        MockVault vault;
        uint256 unit;
        uint256 unsolicitedShares;
    }

    struct OpenCommit {
        uint256 bondId;
        address hunter;
        bytes32 commitHash;
        uint96 deposit;
        bool open;
    }

    struct MultiVaultState {
        VaultCtx[3] vs;
        address[6] claimants;
        address[6] hunters;
        address[] actors;
        uint256[18] bondIds;
        uint256[18] bondVaultIdx;
        uint256 createdCount;
        OpenCommit[] commits;
        uint256 commitCount;
    }

    function setUp() public override {
        super.setUp();
        canary = new CanaryPreimageFalsifier();
    }

    // ==================================================================
    // 1. Multi-vault stress: 3 vaults x 18 interleaved bonds
    // ==================================================================

    function test_stress_multiVault_18InterleavedBonds() public {
        MultiVaultState memory st;
        // 3 independent vaults with different underlying decimals, virtual-share offsets, and yield/loss profiles.
        st.vs[0] = _deployVault("Mock USDC", "mUSDC", 6, 3);
        st.vs[1] = _deployVault("Mock WBTC", "mWBTC", 8, 0); // offset 0
        st.vs[2] = _deployVault("Mock DAI", "mDAI", 18, 6);

        st.actors = new address[](15);
        st.commits = new OpenCommit[](12);
        for (uint256 i; i < 6; ++i) {
            st.claimants[i] = makeAddr(string.concat("stress-claimant-", vm.toString(i)));
            st.hunters[i] = makeAddr(string.concat("stress-hunter-", vm.toString(i)));
            vm.deal(st.claimants[i], 20 ether);
            vm.deal(st.hunters[i], 20 ether);
            st.actors[i] = st.claimants[i];
            st.actors[6 + i] = st.hunters[i];
        }
        st.actors[12] = sink;
        st.actors[13] = BURN;
        st.actors[14] = other;

        // Phase 1: create bonds 1..9 interleaved across vaults 0, 1, 2 (at initial 1:1 share price).
        for (uint256 i; i < 9; ++i) {
            uint256 vi = i % 3;
            st.bondVaultIdx[i] = vi;
            st.bondIds[i] =
                _createCanaryBond(st.vs[vi], st.claimants[i % 6], i, (i + 2) * 10_000 * st.vs[vi].unit);
            st.createdCount = i + 1;
            _assertMultiVaultSolvency(st);
        }

        // Phase 2: 30 days pass; vaults accrue different yields; create bonds 10..18 at appreciated share prices.
        skip(30 days);
        st.vs[0].vault.simulateYield(st.vs[0].vault.totalAssets() * 5 / 100); // +5%
        st.vs[1].vault.simulateYield(st.vs[1].vault.totalAssets() * 12 / 100); // +12%
        st.vs[2].vault.simulateYield(st.vs[2].vault.totalAssets() * 20 / 100); // +20%

        for (uint256 i = 9; i < 18; ++i) {
            uint256 vi = i % 3;
            st.bondVaultIdx[i] = vi;
            st.bondIds[i] =
                _createCanaryBond(st.vs[vi], st.claimants[i % 6], i, (i + 3) * 5_000 * st.vs[vi].unit);
            st.createdCount = i + 1;
            _assertMultiVaultSolvency(st);
        }

        // Phase 3: top-ups across all 3 vaults (alternating claimant and third-party `other`).
        for (uint256 i; i < 9; ++i) {
            uint256 vi = st.bondVaultIdx[i];
            address payer = i % 2 == 0 ? st.claimants[i % 6] : other;
            uint256 addAmt = 2_500 * st.vs[vi].unit;
            st.vs[vi].token.mint(payer, addAmt);
            vm.startPrank(payer);
            st.vs[vi].token.approve(address(reg), addAmt);
            reg.topUp(st.bondIds[i], addAmt, 1);
            vm.stopPrank();
            _assertMultiVaultSolvency(st);
        }

        // Phase 4: 45 days pass; v0 +8% yield, v1 -15% drawdown, v2 +25% yield -> skim all 18 bonds.
        skip(45 days);
        st.vs[0].vault.simulateYield(st.vs[0].vault.totalAssets() * 8 / 100);
        st.vs[1].vault.simulateLoss(st.vs[1].vault.totalAssets() * 15 / 100);
        st.vs[2].vault.simulateYield(st.vs[2].vault.totalAssets() * 25 / 100);

        uint256 v1SinkBefore = reg.shareCredits(address(st.vs[1].vault), sink);
        for (uint256 i; i < 18; ++i) {
            reg.skimYield(st.bondIds[i]);
            _assertMultiVaultSolvency(st);
        }
        assertEq(
            reg.shareCredits(address(st.vs[1].vault), sink),
            v1SinkBefore,
            "v1 drawdown must not charge yield fees"
        );
        assertGt(reg.shareCredits(address(st.vs[0].vault), sink), 0, "v0 yield skimmed to FEE_SINK");
        assertGt(reg.shareCredits(address(st.vs[2].vault), sink), 0, "v2 yield skimmed to FEE_SINK");

        // Phase 5: harvestYield on 6 ACTIVE bonds across v0 & v2 (verifying principal remains backed).
        uint256[6] memory harvestIdx = [uint256(0), 2, 3, 5, 12, 14];
        for (uint256 k; k < harvestIdx.length; ++k) {
            uint256 idx = harvestIdx[k];
            uint256 id = st.bondIds[idx];
            IPopperRegistry.Bond memory bBefore = reg.getBond(id);
            vm.prank(bBefore.claimant);
            uint256 harvested = reg.harvestYield(id);
            assertGt(harvested, 0, "harvested shares");
            IPopperRegistry.Bond memory bAfter = reg.getBond(id);
            assertGe(
                st.vs[st.bondVaultIdx[idx]].vault.convertToAssets(bAfter.shares),
                bAfter.principalAssets,
                "principal stays backed after harvest"
            );
            _assertMultiVaultSolvency(st);
        }

        // Phase 6: initiateUnbond on 6 bonds (indices 6..11, 2 per vault) + competing commits on ACTIVE & UNBONDING.
        for (uint256 i = 6; i < 12; ++i) {
            vm.prank(reg.getBond(st.bondIds[i]).claimant);
            reg.initiateUnbond(st.bondIds[i]);
        }
        _assertMultiVaultSolvency(st);

        // Post 2 competing commits on each of 6 slash targets: 3 ACTIVE (0, 1, 2) + 3 UNBONDING (6, 7, 8).
        uint256[6] memory slashIdx = [uint256(0), 1, 2, 6, 7, 8];
        for (uint256 k; k < 6; ++k) {
            uint256 idx = slashIdx[k];
            uint256 id = st.bondIds[idx];
            uint96 dep = reg.getBond(id).commitDepositWei;

            address winH = st.hunters[k];
            address loseH = st.hunters[(k + 1) % 6];
            bytes32 hWin = commit(id, winH, _secretFor(idx), bytes32(uint256(0xA000 + k)));
            st.commits[st.commitCount++] =
                OpenCommit({bondId: id, hunter: winH, commitHash: hWin, deposit: dep, open: true});
            bytes32 hLose = commit(id, loseH, bytes("wrong-secret"), bytes32(uint256(0xB000 + k)));
            st.commits[st.commitCount++] =
                OpenCommit({bondId: id, hunter: loseH, commitHash: hLose, deposit: dep, open: true});

            _assertMultiVaultSolvency(st);
        }

        // Phase 7: mature & falsify those 6 bonds, then resolve all 6 competing runner-up commits.
        skip(reg.COMMIT_MATURITY());
        for (uint256 k; k < 6; ++k) {
            uint256 idx = slashIdx[k];
            uint256 id = st.bondIds[idx];
            reveal(id, st.hunters[k], _secretFor(idx), bytes32(uint256(0xA000 + k)));
            st.commits[k * 2].open = false;
            assertState(id, IPopperRegistry.BondState.FALSIFIED);
            assertEq(reg.getBond(id).shares, 0, "slashed bond shares zeroed");

            OpenCommit memory cLose = st.commits[k * 2 + 1];
            uint256 creditBefore = reg.ethCredits(cLose.hunter);
            vm.prank(other);
            reg.resolveCommit(cLose.bondId, cLose.hunter, cLose.commitHash);
            st.commits[k * 2 + 1].open = false;
            assertEq(reg.ethCredits(cLose.hunter), creditBefore + cLose.deposit, "competing commit refunded");

            _assertMultiVaultSolvency(st);
        }

        // Phase 8: unsolicited direct share donation into registry on Vault 0 -> strict `>=` solvency holds.
        uint256 donationAssets = 100 * st.vs[0].unit;
        st.vs[0].token.mint(other, donationAssets);
        vm.startPrank(other);
        st.vs[0].token.approve(address(st.vs[0].vault), donationAssets);
        st.vs[0].unsolicitedShares = st.vs[0].vault.deposit(donationAssets, address(reg));
        vm.stopPrank();
        _assertMultiVaultSolvency(st);

        // Phase 9: more yield/drawdown + skims + permissionless fee sweeps + partial/full withdrawals.
        skip(30 days);
        st.vs[0].vault.simulateYield(st.vs[0].vault.totalAssets() * 6 / 100);
        st.vs[1].vault.simulateYield(st.vs[1].vault.totalAssets() * 25 / 100);
        st.vs[2].vault.simulateLoss(st.vs[2].vault.totalAssets() * 10 / 100);

        for (uint256 i; i < 18; ++i) {
            IPopperRegistry.BondState bState = stateOf(st.bondIds[i]);
            if (bState == IPopperRegistry.BondState.ACTIVE || bState == IPopperRegistry.BondState.UNBONDING) {
                reg.skimYield(st.bondIds[i]);
            }
        }
        for (uint256 vi; vi < 3; ++vi) {
            if (reg.shareCredits(address(st.vs[vi].vault), sink) > 0) {
                vm.prank(other);
                reg.sweepFees(address(st.vs[vi].vault));
                assertEq(reg.shareCredits(address(st.vs[vi].vault), sink), 0);
            }
        }
        _assertMultiVaultSolvency(st);

        // Partial + full pull withdrawals by hunters across all 3 vaults.
        for (uint256 i; i < 6; ++i) {
            uint256 ethBal = reg.ethCredits(st.hunters[i]);
            if (ethBal > 0) {
                vm.prank(st.hunters[i]);
                reg.withdrawEth(st.hunters[i], ethBal);
            }
            for (uint256 vi; vi < 3; ++vi) {
                address vAddr = address(st.vs[vi].vault);
                uint256 hCred = reg.shareCredits(vAddr, st.hunters[i]);
                if (hCred > 1) {
                    vm.startPrank(st.hunters[i]);
                    reg.withdrawShares(vAddr, st.hunters[i], hCred / 2);
                    reg.withdrawShares(vAddr, st.hunters[i], hCred - hCred / 2);
                    vm.stopPrank();
                } else if (hCred == 1) {
                    vm.prank(st.hunters[i]);
                    reg.withdrawShares(vAddr, st.hunters[i], 1);
                }
            }
        }
        _assertMultiVaultSolvency(st);

        // Phase 10: settle remaining UNBONDING bonds (indices 9, 10, 11), unbond & settle all remaining ACTIVE bonds.
        skip(91 days);
        for (uint256 i = 9; i < 12; ++i) {
            vm.prank(other);
            reg.settle(st.bondIds[i]);
            assertState(st.bondIds[i], IPopperRegistry.BondState.WITHDRAWN);
        }
        for (uint256 i; i < 18; ++i) {
            if (stateOf(st.bondIds[i]) == IPopperRegistry.BondState.ACTIVE) {
                vm.prank(reg.getBond(st.bondIds[i]).claimant);
                reg.initiateUnbond(st.bondIds[i]);
            }
        }
        skip(366 days);
        for (uint256 i; i < 18; ++i) {
            if (stateOf(st.bondIds[i]) == IPopperRegistry.BondState.UNBONDING) {
                vm.prank(other);
                reg.settle(st.bondIds[i]);
                assertState(st.bondIds[i], IPopperRegistry.BondState.WITHDRAWN);
            }
        }
        _assertMultiVaultSolvency(st);

        // Drain all remaining non-burn share credits and sweep final fees.
        for (uint256 vi; vi < 3; ++vi) {
            address vAddr = address(st.vs[vi].vault);
            if (reg.shareCredits(vAddr, sink) > 0) reg.sweepFees(vAddr);
            for (uint256 i; i < 6; ++i) {
                uint256 cCred = reg.shareCredits(vAddr, st.claimants[i]);
                if (cCred > 0) {
                    vm.prank(st.claimants[i]);
                    reg.withdrawShares(vAddr, st.claimants[i], cCred);
                }
            }
            // Every vault had at least one slashed bond with trancheBps > 0 (bonds 6, 1/7, 2).
            assertGt(reg.shareCredits(vAddr, BURN), 0, "slashed non-zero tranche credited BURN on vault");
            // Only permanently burned tranche shares + unsolicited share donation remain in the registry.
            assertEq(
                st.vs[vi].vault.balanceOf(address(reg)),
                reg.shareCredits(vAddr, BURN) + st.vs[vi].unsolicitedShares,
                "final registry vault balance == burn credits + unsolicited donation"
            );
        }
        assertEq(address(reg).balance, 0, "all ETH deposits cleanly withdrawn");
    }

    // ==================================================================
    // 2. Commit-queue flood stress: 60 concurrent hunters
    // ==================================================================

    function test_stress_commitQueueFlood_60Hunters_mixedLifecycle_slashAndResolve() public {
        bytes memory secret = "flood-canary-secret-high-entropy-value";
        IPopperRegistry.CreateParams memory p = paramsFor(address(vault), address(canary), PRINCIPAL);
        p.claimParams = abi.encode(keccak256(secret));
        p.unbondingPeriod = 14 days;
        p.trancheBps = 1000;
        p.commitDepositWei = uint96(0.02 ether);
        uint256 id = createFor(address(usd), p);
        uint96 dep = p.commitDepositWei;

        address[60] memory hs;
        bytes32[60] memory hashes;
        bytes32[60] memory salts;
        for (uint256 i; i < 60; ++i) {
            hs[i] = makeAddr(string.concat("flood-hunter-", vm.toString(i)));
            vm.deal(hs[i], 1 ether);
            salts[i] = keccak256(abi.encode("flood-salt", i));
        }

        // Batch 1 (0..14): commit while ACTIVE (7 valid, 8 invalid). Will expire BEFORE eventual slash -> FORFEIT.
        for (uint256 i; i < 15; ++i) {
            bytes memory proof = i % 2 == 0 ? secret : bytes("invalid-batch-1");
            hashes[i] = commit(id, hs[i], proof, salts[i]);
        }
        assertTrue(reg.isChallenged(id));
        assertEq(address(reg).balance, 15 * uint256(dep));

        // Prove an invalid commit from Batch 1 reverts NotFalsified without mutating state.
        skip(reg.COMMIT_MATURITY());
        revealExpectRevert(
            IPopperRegistry.NotFalsified.selector, id, hs[1], bytes("invalid-batch-1"), salts[1]
        );
        assertEq(reg.getCommit(hs[1], hashes[1]).deposit, dep);

        // Advance past Batch 1's reveal window, then claimant starts unbonding.
        skip(2 days);
        vm.prank(claimant);
        reg.initiateUnbond(id);
        uint40 unbondReadyAt = reg.getBond(id).unbondReadyAt;

        // Batch 2 (15..29): commit early while UNBONDING (before unbondReadyAt, expires before unbondReadyAt -> FORFEIT).
        skip(3 days);
        for (uint256 i = 15; i < 30; ++i) {
            bytes memory proof = i % 2 == 1 ? secret : bytes("invalid-batch-2");
            hashes[i] = commit(id, hs[i], proof, salts[i]);
        }
        assertEq(address(reg).balance, 30 * uint256(dep));

        // Batch 3 (30..44): commit while UNBONDING 1 hour BEFORE unbondReadyAt -> extends holdUntil past unbondReadyAt!
        vm.warp(uint256(unbondReadyAt) - 1 hours);
        for (uint256 i = 30; i < 45; ++i) {
            bytes memory proof = i % 2 == 1 ? secret : bytes("invalid-batch-3"); // idx 35 is valid (our winner)
            hashes[i] = commit(id, hs[i], proof, salts[i]);
        }
        uint40 holdAfterBatch3 = reg.getBond(id).holdUntil;
        assertEq(
            holdAfterBatch3,
            uint40(uint256(unbondReadyAt) - 1 hours + reg.COMMIT_MATURITY() + reg.REVEAL_WINDOW()),
            "Batch 3 pre-readyAt commits must set holdUntil"
        );
        assertEq(address(reg).balance, 45 * uint256(dep));

        // At unbondReadyAt + 1, settle is blocked by holdUntil.
        vm.warp(uint256(unbondReadyAt) + 1);
        vm.expectRevert(IPopperRegistry.NotYetWithdrawable.selector);
        reg.settle(id);

        // Batch 4 (45..59): commit while UNBONDING AFTER unbondReadyAt (during holdback). Must NOT extend holdUntil (D16).
        vm.warp(uint256(unbondReadyAt) + 2 hours);
        for (uint256 i = 45; i < 60; ++i) {
            bytes memory proof = i % 2 == 0 ? secret : bytes("invalid-batch-4");
            hashes[i] = commit(id, hs[i], proof, salts[i]);
        }
        assertEq(
            reg.getBond(id).holdUntil, holdAfterBatch3, "post-readyAt commits must not extend holdUntil (D16)"
        );
        assertEq(address(reg).balance, 60 * uint256(dep));

        // Warp so both Batch 3 and Batch 4 are mature and within their reveal windows.
        vm.warp(uint256(unbondReadyAt) + 3 hours);

        // Invalid Batch 4 reveal fails closed without consuming the commit.
        revealExpectRevert(
            IPopperRegistry.NotFalsified.selector, id, hs[45], bytes("invalid-batch-4"), salts[45]
        );

        // Winner (Hunter 35 from Batch 3) reveals and falsifies the bond!
        uint256 winner = 35;
        uint256 sharesBeforeSlash = reg.getBond(id).shares;
        reveal(id, hs[winner], secret, salts[winner]);
        assertState(id, IPopperRegistry.BondState.FALSIFIED);
        assertEq(reg.ethCredits(hs[winner]), dep, "winner deposit credited immediately");
        _assertExactSlashShares(id, hs[winner], sharesBeforeSlash, p.trancheBps);

        // Another valid mature hunter (Hunter 46 from Batch 4) can no longer reveal.
        revealExpectRevert(IPopperRegistry.NotSlashable.selector, id, hs[46], secret, salts[46]);

        // Resolve all 59 remaining commits and verify exact refund vs forfeit rules.
        uint256 expectedRefunded;
        uint256 expectedForfeited;
        for (uint256 i; i < 60; ++i) {
            if (i == winner) {
                assertEq(reg.getCommit(hs[i], hashes[i]).committedAt, 0, "winner commit cleared");
                continue;
            }
            uint256 burnBefore = reg.ethCredits(BURN);
            uint256 hunterBefore = reg.ethCredits(hs[i]);
            vm.prank(other);
            reg.resolveCommit(id, hs[i], hashes[i]);
            assertEq(reg.getCommit(hs[i], hashes[i]).committedAt, 0, "resolved commit cleared");

            if (i < 30) {
                // Batches 1 & 2 expired before closedAt -> FORFEIT to BURN_ADDRESS.
                assertEq(reg.ethCredits(BURN), burnBefore + dep, "expired commit forfeited to burn");
                assertEq(reg.ethCredits(hs[i]), hunterBefore, "expired hunter gets no refund");
                ++expectedForfeited;
            } else {
                // Batches 3 & 4 had closedAt <= deadline -> REFUND (regardless of valid vs invalid proof).
                assertEq(reg.ethCredits(hs[i]), hunterBefore + dep, "in-window commit refunded");
                assertEq(reg.ethCredits(BURN), burnBefore, "in-window commit not burned");
                ++expectedRefunded;
            }
        }

        assertEq(expectedForfeited, 30, "30 expired commits forfeited");
        assertEq(expectedRefunded, 29, "29 in-window commits refunded");

        // Exact ETH solvency: address(reg).balance == sum(ethCredits) across all 60 hunters + BURN.
        uint256 sumCredits = reg.ethCredits(BURN);
        assertEq(sumCredits, 30 * uint256(dep), "burn address credited exact 30 forfeited deposits");
        for (uint256 i; i < 60; ++i) {
            sumCredits += reg.ethCredits(hs[i]);
        }
        assertEq(sumCredits, 60 * uint256(dep), "total ethCredits == 60 deposits");
        assertEq(address(reg).balance, sumCredits, "registry ETH balance == sum(ethCredits)");

        // All 30 credited hunters (winner + 29 refunded) withdraw their ETH cleanly.
        for (uint256 i = 30; i < 60; ++i) {
            uint256 balBefore = hs[i].balance;
            vm.prank(hs[i]);
            reg.withdrawEth(hs[i], dep);
            assertEq(hs[i].balance, balBefore + dep);
            assertEq(reg.ethCredits(hs[i]), 0);
        }
        assertEq(address(reg).balance, reg.ethCredits(BURN), "only burned ETH remains in registry");
    }

    function test_stress_commitQueueFlood_60Hunters_activeSlashAll59Refunded() public {
        bytes memory secret = "active-flood-secret-high-entropy";
        IPopperRegistry.CreateParams memory p = paramsFor(address(vault), address(canary), PRINCIPAL);
        p.claimParams = abi.encode(keccak256(secret));
        p.commitDepositWei = uint96(0.01 ether);
        uint256 id = createFor(address(usd), p);
        uint96 dep = p.commitDepositWei;

        address[60] memory hs;
        bytes32[60] memory hashes;
        bytes32[60] memory salts;
        for (uint256 i; i < 60; ++i) {
            hs[i] = makeAddr(string.concat("active-flood-", vm.toString(i)));
            vm.deal(hs[i], 1 ether);
            salts[i] = keccak256(abi.encode("active-salt", i));
            bytes memory proof = i % 2 == 0 ? secret : bytes("bad-proof");
            hashes[i] = commit(id, hs[i], proof, salts[i]);
            skip(30); // stagger 30s apart (total span ~30 min, all overlap in 24h reveal window)
        }

        // Hunter 0 reveals while ACTIVE (every other commit still has closedAt <= deadline).
        uint256 sharesBeforeSlash = reg.getBond(id).shares;
        reveal(id, hs[0], secret, salts[0]);
        assertState(id, IPopperRegistry.BondState.FALSIFIED);
        _assertExactSlashShares(id, hs[0], sharesBeforeSlash, p.trancheBps);

        // Resolve remaining 59 -> every single one refunds, 0 burned.
        for (uint256 i = 1; i < 60; ++i) {
            vm.prank(other);
            reg.resolveCommit(id, hs[i], hashes[i]);
            assertEq(reg.ethCredits(hs[i]), dep);
        }
        assertEq(reg.ethCredits(BURN), 0, "no commit forfeited when slashed inside all windows");
        assertEq(address(reg).balance, 60 * uint256(dep));

        for (uint256 i; i < 60; ++i) {
            vm.prank(hs[i]);
            reg.withdrawEth(hs[i], dep);
        }
        assertEq(address(reg).balance, 0);
    }

    function test_stress_commitQueueFlood_60ExpiredOnUnslashedBond_forfeitToBurn() public {
        bytes memory secret = "unslashed-flood-secret-high-entropy";
        IPopperRegistry.CreateParams memory p = paramsFor(address(vault), address(canary), PRINCIPAL);
        p.claimParams = abi.encode(keccak256(secret));
        p.commitDepositWei = uint96(0.015 ether);
        uint256 id = createFor(address(usd), p);
        uint96 dep = p.commitDepositWei;
        uint256 sharesBefore = reg.getBond(id).shares;

        address[60] memory hs;
        bytes32[60] memory hashes;
        for (uint256 i; i < 60; ++i) {
            hs[i] = makeAddr(string.concat("expired-flood-", vm.toString(i)));
            vm.deal(hs[i], 1 ether);
            bytes32 salt = keccak256(abi.encode("expired-salt", i));
            bytes memory proof = i % 2 == 0 ? secret : bytes("unslashed-bad");
            hashes[i] = commit(id, hs[i], proof, salt);
            skip(15); // stagger across 15 minutes
        }
        assertEq(address(reg).balance, 60 * uint256(dep));

        // While the last commit is still live, resolving it must revert CommitStillLive.
        vm.expectRevert(IPopperRegistry.CommitStillLive.selector);
        reg.resolveCommit(id, hs[59], hashes[59]);

        // Advance 1 second past the latest reveal deadline -> all 60 forfeit to BURN_ADDRESS.
        skip(reg.COMMIT_MATURITY() + reg.REVEAL_WINDOW() + 1);
        for (uint256 i; i < 60; ++i) {
            vm.prank(other);
            reg.resolveCommit(id, hs[i], hashes[i]);
            assertEq(reg.getCommit(hs[i], hashes[i]).committedAt, 0);
            assertEq(reg.ethCredits(hs[i]), 0, "expired hunter gets nothing");
        }

        assertEq(reg.ethCredits(sink), 0, "FEE_SINK does not profit from forfeits (D10)");
        assertEq(reg.ethCredits(claimant), 0, "claimant does not profit from forfeits (D10)");
        assertEq(reg.ethCredits(BURN), 60 * uint256(dep), "all 60 expired deposits forfeited to BURN_ADDRESS");
        assertEq(address(reg).balance, reg.ethCredits(BURN), "exact ETH balance == BURN credit");
        assertState(id, IPopperRegistry.BondState.ACTIVE);
        assertEq(reg.getBond(id).shares, sharesBefore, "unslashed bond shares untouched");
    }

    // ==================================================================
    // 3. Multi-year rate-cap & harvest oscillation stress (10+ years)
    // ==================================================================

    function test_stress_tenYear_rateCapAndHarvestOscillation() public {
        uint256 id = createBond(PRINCIPAL);
        uint256 startTs = block.timestamp;
        uint256 expectedScd;
        uint256 lastScdTs = block.timestamp;
        uint256 lastPrincipal = reg.getBond(id).principalAssets;

        // 20 oscillation cycles (~10.1 years total):
        //   - Upswing: alternate 90-day and 150-day gaps (testing exact clamp and >90-day clamping) + +50% spike,
        //     rate-capped skim, and periodic harvest.
        //   - Drawdown: 60-day gap + -30% drop, zero-fee skim, drawdown harvest guard, and periodic top-up.
        for (uint256 c; c < 20; ++c) {
            uint256 upDt = c % 2 == 0 ? 90 days : 150 days;
            skip(upDt);
            expectedScd += lastPrincipal * (block.timestamp - lastScdTs);
            lastScdTs = block.timestamp;
            _tenYearUpswingStep(id, c % 3 != 2, expectedScd);

            skip(60 days);
            expectedScd += lastPrincipal * (block.timestamp - lastScdTs);
            lastScdTs = block.timestamp;
            lastPrincipal = _tenYearDrawdownStep(id, c % 2 == 0, expectedScd);
        }

        // Verify elapsed timeline is > 10 years (20 cycles * (120 avg + 60) = 3,600 days; add 100 days to clear 10y).
        skip(100 days);
        expectedScd += lastPrincipal * (block.timestamp - lastScdTs);
        assertGe(block.timestamp - startTs, 10 * uint256(365 days), "timeline covers >= 10 years");
        assertEq(reg.survivalCapitalSeconds(id), expectedScd, "exact 10-year SCD");

        // Clean exit after 10+ years: unbond -> settle -> sweepFees -> withdrawShares -> 0 balance left.
        vm.prank(claimant);
        reg.initiateUnbond(id);
        skip(reg.getBond(id).unbondingPeriod + 1);
        reg.settle(id);
        assertState(id, IPopperRegistry.BondState.WITHDRAWN);
        assertEq(reg.survivalCapitalSeconds(id), expectedScd, "SCD frozen once unbonding");

        if (reg.shareCredits(address(vault), sink) > 0) reg.sweepFees(address(vault));
        uint256 claimantCred = reg.shareCredits(address(vault), claimant);
        assertGt(claimantCred, 0);
        vm.prank(claimant);
        reg.withdrawShares(address(vault), claimant, claimantCred);
        assertEq(vault.balanceOf(address(reg)), 0, "all shares cleanly exited after 10-year run");
    }

    /// @dev High-magnitude 10-year oscillation on an 18-decimal asset starting at 1e27 (1B tokens) with +60% spikes
    ///      and -25% drawdowns (net compounding growth) so the 90-day rate cap is actively triggered across multiple
    ///      years while exercising high-scale 18-dec values up to `<= MAX_AMOUNT` with zero overflow.
    function test_stress_tenYear_highScale18DecimalsNoOverflow() public {
        MockERC20 dai = new MockERC20("HighScale DAI", "hDAI", 18);
        MockVault daiVault = new MockVault(dai, 3);
        uint256 initial = 1_000_000_000e18; // 1e27 assets -> 1e30 shares (well within uint128 max ~3.4e38)

        IPopperRegistry.CreateParams memory p = paramsFor(address(daiVault), address(verifier), initial);
        p.claimParams = claimParams();
        uint256 id = createFor(address(dai), p);
        uint256 maxAmount = reg.MAX_AMOUNT();
        uint256 rateCapHits;

        for (uint256 y; y < 10; ++y) {
            // +60% spike after 180 days (clamped to MAX_SKIM_ELAPSED = 90 days -> ~24.66% cap) -> skim -> harvest.
            skip(180 days);
            daiVault.simulateYield(daiVault.totalAssets() * 60 / 100);
            IPopperRegistry.Bond memory bBefore = reg.getBond(id);
            uint256 curBefore = daiVault.convertToAssets(bBefore.shares);
            uint256 cap90 = Math.mulDiv(
                bBefore.baselineAssets,
                uint256(reg.MAX_YIELD_BPS_PER_YEAR()) * uint256(reg.MAX_SKIM_ELAPSED()),
                10_000 * uint256(365 days)
            );
            if (curBefore > bBefore.baselineAssets + cap90) ++rateCapHits;

            reg.skimYield(id);
            IPopperRegistry.Bond memory b = reg.getBond(id);
            assertGe(b.baselineAssets, bBefore.baselineAssets, "high-scale HWM monotonic");
            assertLe(b.shares, maxAmount);
            assertLe(b.principalAssets, maxAmount);
            assertLe(b.baselineAssets, maxAmount);

            // Harvest on alternating years so unrecognised excess + principal scale up across the 10-year run.
            if (y % 2 == 0 && b.baselineAssets > b.principalAssets) {
                vm.prank(claimant);
                reg.harvestYield(id);
                b = reg.getBond(id);
                assertGe(daiVault.convertToAssets(b.shares), b.principalAssets, "high-scale principal intact");
            }

            // -25% drawdown after 185 days -> skim (HWM stays monotonic).
            skip(185 days);
            daiVault.simulateLoss(daiVault.totalAssets() * 25 / 100);
            uint256 baseBefore = reg.getBond(id).baselineAssets;
            reg.skimYield(id);
            b = reg.getBond(id);
            assertGe(b.baselineAssets, baseBefore);
            assertLe(b.shares, maxAmount);
            assertLe(b.principalAssets, maxAmount);
            assertLe(b.baselineAssets, maxAmount);
        }

        // Confirm the 90-day rate cap actively clamped yield recognition across multiple years (not just years 0-1).
        assertGe(rateCapHits, 8, "90-day rate cap must trigger across most years of the 10-year run");

        // Exact 10-year SCD = initial * 10 * 365 days (~3.15e35), fits comfortably in uint256 without overflow.
        uint256 expectedScd = reg.getBond(id).principalAssets * (10 * 365 days);
        assertEq(reg.survivalCapitalSeconds(id), expectedScd);
        assertEq(
            daiVault.balanceOf(address(reg)),
            reg.getBond(id).shares + reg.shareCredits(address(daiVault), claimant)
                + reg.shareCredits(address(daiVault), sink),
            "high-scale vault share solvency"
        );
    }

    // ==================================================================
    // Helpers
    // ==================================================================

    function _assertExactSlashShares(uint256 id, address winner, uint256 sharesBeforeSlash, uint16 trancheBps)
        internal
        view
    {
        assertEq(reg.getBond(id).shares, 0, "slashed bond shares zeroed");
        uint256 feeShares = Math.mulDiv(sharesBeforeSlash, reg.SLASH_FEE_BPS(), 10_000);
        uint256 trancheShares = Math.mulDiv(sharesBeforeSlash, trancheBps, 10_000);
        uint256 hunterShares = sharesBeforeSlash - feeShares - trancheShares;
        assertEq(reg.shareCredits(address(vault), winner), hunterShares, "exact hunter slash shares");
        assertEq(reg.shareCredits(address(vault), sink), feeShares, "exact FEE_SINK slash shares");
        assertEq(reg.shareCredits(address(vault), BURN), trancheShares, "exact BURN tranche shares");
        assertEq(
            vault.balanceOf(address(reg)),
            hunterShares + feeShares + trancheShares,
            "vault balance == sum(shareCredits)"
        );
    }

    function _tenYearUpswingStep(uint256 id, bool doHarvest, uint256 expectedScd) internal {
        vault.simulateYield(vault.totalAssets() / 2); // +50% spike

        uint256 baseAfter;
        uint256 principalAfter;
        {
            IPopperRegistry.Bond memory bBefore = reg.getBond(id);
            uint256 sinkBefore = reg.shareCredits(address(vault), sink);
            uint256 effectiveDt = block.timestamp - bBefore.lastSkimAt;
            if (effectiveDt > reg.MAX_SKIM_ELAPSED()) effectiveDt = reg.MAX_SKIM_ELAPSED();
            uint256 maxRecognised = Math.mulDiv(
                bBefore.baselineAssets,
                uint256(reg.MAX_YIELD_BPS_PER_YEAR()) * effectiveDt,
                10_000 * uint256(365 days)
            );
            uint256 maxFeeAssets = Math.mulDiv(maxRecognised, reg.YIELD_FEE_BPS(), 10_000);

            reg.skimYield(id);

            IPopperRegistry.Bond memory bAfter = reg.getBond(id);
            uint256 feeShares = reg.shareCredits(address(vault), sink) - sinkBefore;

            // HWM monotonicity on skim + 90-day clamped rate cap + share conservation.
            assertGe(bAfter.baselineAssets, bBefore.baselineAssets, "HWM monotonic on upswing skim");
            assertEq(bBefore.shares - bAfter.shares, feeShares, "fee shares deducted exactly from bond");
            if (feeShares > 0) {
                assertLe(
                    vault.convertToAssets(feeShares),
                    maxFeeAssets + 1,
                    "skim fee bounded by 90-day clamped rate cap"
                );
            }
            uint256 maxAmount = reg.MAX_AMOUNT();
            assertLe(bAfter.shares, maxAmount);
            assertLe(bAfter.principalAssets, maxAmount);
            assertLe(bAfter.baselineAssets, maxAmount);
            assertEq(reg.survivalCapitalSeconds(id), expectedScd, "exact SCD on upswing");

            baseAfter = bAfter.baselineAssets;
            principalAfter = bAfter.principalAssets;
        }

        if (doHarvest && baseAfter > principalAfter) {
            uint256 claimantBefore = reg.shareCredits(address(vault), claimant);
            vm.prank(claimant);
            uint256 harvested = reg.harvestYield(id);
            assertGt(harvested, 0, "harvest yields shares on recognised spike");
            assertEq(reg.shareCredits(address(vault), claimant), claimantBefore + harvested);

            IPopperRegistry.Bond memory bHarv = reg.getBond(id);
            assertEq(bHarv.principalAssets, principalAfter, "harvest never alters principal");
            assertGe(
                vault.convertToAssets(bHarv.shares),
                bHarv.principalAssets,
                "principal integrity preserved after harvest"
            );
            assertLe(bHarv.baselineAssets, baseAfter, "baseline reduced by harvested value");
        }

        assertEq(
            vault.balanceOf(address(reg)),
            reg.getBond(id).shares + reg.shareCredits(address(vault), claimant)
                + reg.shareCredits(address(vault), sink),
            "vault share solvency after upswing"
        );
    }

    function _tenYearDrawdownStep(uint256 id, bool doTopUp, uint256 expectedScd)
        internal
        returns (uint256 newPrincipal)
    {
        uint256 maxAmount = reg.MAX_AMOUNT();
        vault.simulateLoss(vault.totalAssets() * 30 / 100); // -30% drawdown

        IPopperRegistry.Bond memory bBefore = reg.getBond(id);
        uint256 sinkBefore = reg.shareCredits(address(vault), sink);
        reg.skimYield(id);
        IPopperRegistry.Bond memory bAfter = reg.getBond(id);

        // HWM monotonicity on drawdown skim (no downward reset, zero fee taken when below mark).
        assertGe(bAfter.baselineAssets, bBefore.baselineAssets, "HWM monotonic on drawdown skim");
        if (vault.convertToAssets(bBefore.shares) <= bBefore.baselineAssets) {
            assertEq(bAfter.shares, bBefore.shares, "no fee shares taken during drawdown");
            assertEq(reg.shareCredits(address(vault), sink), sinkBefore, "zero fee credited during drawdown");
        }

        // Principal integrity: if underwater relative to principal, harvestYield MUST revert NothingToHarvest.
        if (vault.convertToAssets(bAfter.shares) <= bAfter.principalAssets) {
            vm.expectRevert(IPopperRegistry.NothingToHarvest.selector);
            vm.prank(claimant);
            reg.harvestYield(id);
        }

        newPrincipal = bAfter.principalAssets;
        if (doTopUp) {
            uint256 addAmt = 100_000 * ONE;
            usd.mint(claimant, addAmt);
            vm.startPrank(claimant);
            usd.approve(address(reg), addAmt);
            IPopperRegistry.Bond memory bPreTop = reg.getBond(id);
            uint256 received = reg.topUp(id, addAmt, 1);
            vm.stopPrank();

            uint256 realised = vault.convertToAssets(received);
            IPopperRegistry.Bond memory bPostTop = reg.getBond(id);
            assertEq(bPostTop.principalAssets, bPreTop.principalAssets + realised, "principal += realised");
            assertGe(bPostTop.baselineAssets, bPreTop.baselineAssets + realised, "HWM >= old + realised");
            assertLe(bPostTop.shares, maxAmount);
            assertLe(bPostTop.principalAssets, maxAmount);
            assertLe(bPostTop.baselineAssets, maxAmount);
            newPrincipal = bPostTop.principalAssets;
        }

        assertEq(reg.survivalCapitalSeconds(id), expectedScd, "exact SCD after drawdown/topUp");
        assertEq(
            vault.balanceOf(address(reg)),
            reg.getBond(id).shares + reg.shareCredits(address(vault), claimant)
                + reg.shareCredits(address(vault), sink),
            "vault share solvency after drawdown"
        );
    }

    function _deployVault(string memory name, string memory sym, uint8 dec, uint8 offset)
        internal
        returns (VaultCtx memory v)
    {
        v.token = new MockERC20(name, sym, dec);
        v.vault = new MockVault(v.token, offset);
        v.unit = 10 ** uint256(dec);
    }

    function _secretFor(uint256 idx) internal pure returns (bytes memory) {
        return abi.encodePacked("multi-vault-canary-secret-", idx);
    }

    function _createCanaryBond(VaultCtx memory v, address who, uint256 idx, uint256 assets)
        internal
        returns (uint256 id)
    {
        uint16[4] memory tranches = [uint16(0), 500, 1000, 1500];
        uint40[4] memory unbonds = [uint40(14 days), 30 days, 60 days, 90 days];
        uint96[4] memory deps = [uint96(0.001 ether), 0.01 ether, 0.05 ether, 0.25 ether];

        IPopperRegistry.CreateParams memory p = IPopperRegistry.CreateParams({
            vault: IERC4626(address(v.vault)),
            verifier: IFalsifier(address(canary)),
            claimParams: abi.encode(keccak256(_secretFor(idx))),
            specHash: keccak256(abi.encode("spec", idx)),
            uri: "ipfs://stress",
            unbondingPeriod: unbonds[idx % 4],
            trancheBps: tranches[idx % 4],
            commitDepositWei: deps[idx % 4],
            assets: assets,
            minShares: 1
        });

        v.token.mint(who, assets);
        vm.startPrank(who);
        v.token.approve(address(reg), assets);
        id = reg.createBond(p);
        vm.stopPrank();
    }

    /// @dev Verifies exact per-vault share solvency (`vault.balanceOf(reg) >= sum(bond.shares) + sum(shareCredits)`,
    ///      exact up to `unsolicitedShares`) and exact ETH solvency (`reg.balance == liveDeposits + sum(ethCredits)`).
    function _assertMultiVaultSolvency(MultiVaultState memory st) internal view {
        for (uint256 vi; vi < 3; ++vi) {
            uint256 sumBondShares;
            for (uint256 i; i < st.createdCount; ++i) {
                if (st.bondVaultIdx[i] == vi) {
                    IPopperRegistry.Bond memory b = reg.getBond(st.bondIds[i]);
                    if (
                        b.state == IPopperRegistry.BondState.FALSIFIED
                            || b.state == IPopperRegistry.BondState.WITHDRAWN
                    ) {
                        assertEq(b.shares, 0, "closed bond must hold 0 shares");
                    }
                    sumBondShares += b.shares;
                }
            }
            uint256 sumCredits;
            address vAddr = address(st.vs[vi].vault);
            for (uint256 a; a < st.actors.length; ++a) {
                sumCredits += reg.shareCredits(vAddr, st.actors[a]);
            }
            uint256 bal = st.vs[vi].vault.balanceOf(address(reg));
            assertGe(bal, sumBondShares + sumCredits, "vault share solvency (>=)");
            assertEq(
                bal, sumBondShares + sumCredits + st.vs[vi].unsolicitedShares, "exact vault share accounting"
            );
        }

        uint256 sumLiveDeposits;
        for (uint256 c; c < st.commitCount; ++c) {
            if (st.commits[c].open) sumLiveDeposits += st.commits[c].deposit;
        }
        uint256 sumEthCredits;
        for (uint256 a; a < st.actors.length; ++a) {
            sumEthCredits += reg.ethCredits(st.actors[a]);
        }
        assertEq(address(reg).balance, sumLiveDeposits + sumEthCredits, "exact ETH solvency");
    }
}
