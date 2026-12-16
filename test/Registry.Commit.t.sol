// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {AdvBase} from "./mocks/adv/AdvHelpers.sol";
import {FailMode} from "./mocks/adv/Misbehave.sol";
import {
    MisbehavingVerifier,
    CallerDependentVerifier,
    OriginGatedVerifier,
    SwitchVerifier,
    ReentrantVerifier,
    GasNeedyVerifier
} from "./mocks/adv/AdvVerifiers.sol";
import {PopperRegistry} from "../src/PopperRegistry.sol";
import {IPopperRegistry} from "../src/interfaces/IPopperRegistry.sol";
import {SafeCalls} from "../src/libraries/SafeCalls.sol";

/// @dev Commit-reveal security: what the hash binds, replay across chains and deployments, who wins a race, what a
///      failed reveal leaves behind, verifier gas starvation, and every hostile verifier behaviour.
contract RegistryCommitTest is AdvBase {
    uint256 internal constant MAT = 10 minutes;
    uint256 internal constant WIN = 24 hours;

    // ================================================================== what the commit hash binds

    function test_hash_bindsHunterBondProofSalt_eachVariationIsNoSuchCommit() public {
        uint256 id1 = createBond(PRINCIPAL);
        uint256 id2 = createBond(PRINCIPAL);
        bytes32 h = commit(id1, hunter, PROOF, SALT);
        skip(MAT);

        // different proof, salt, hunter, bond: each recomputes to a hash that was never committed
        revealExpectRevert(IPopperRegistry.NoSuchCommit.selector, id1, hunter, "some other proof", SALT);
        revealExpectRevert(
            IPopperRegistry.NoSuchCommit.selector, id1, hunter, PROOF, bytes32(uint256(SALT) + 1)
        );
        revealExpectRevert(IPopperRegistry.NoSuchCommit.selector, id1, other, PROOF, SALT);
        revealExpectRevert(IPopperRegistry.NoSuchCommit.selector, id2, hunter, PROOF, SALT);
        assertEq(reg.getCommit(hunter, h).committedAt, T0, "commit untouched by all of that");
        assertState(id1, IPopperRegistry.BondState.ACTIVE);

        // and the hashes themselves differ per field
        bytes32 base = reg.commitHashOf(id1, hunter, digestOf(PROOF, SALT), SALT);
        assertEq(base, h);
        assertTrue(base != reg.commitHashOf(id2, hunter, digestOf(PROOF, SALT), SALT));
        assertTrue(base != reg.commitHashOf(id1, other, digestOf(PROOF, SALT), SALT));
        assertTrue(base != reg.commitHashOf(id1, hunter, digestOf("x", SALT), SALT));
        assertTrue(
            base
                != reg.commitHashOf(
                    id1, hunter, digestOf(PROOF, bytes32(uint256(SALT) ^ 1)), bytes32(uint256(SALT) ^ 1)
                )
        );

        reveal(id1, hunter, PROOF, SALT); // the exact tuple works
        assertState(id1, IPopperRegistry.BondState.FALSIFIED);
    }

    function testFuzz_hash_equalIffAllFieldsEqual(
        uint256 b1,
        uint256 b2,
        address h1,
        address h2,
        bytes32 d1,
        bytes32 d2,
        bytes32 s1,
        bytes32 s2
    ) public view {
        bytes32 x = reg.commitHashOf(b1, h1, d1, s1);
        bytes32 y = reg.commitHashOf(b2, h2, d2, s2);
        bool same = b1 == b2 && h1 == h2 && d1 == d2 && s1 == s2;
        assertEq(x == y, same);
    }

    /// @dev `commitHashOf` sees the proof only through its blinded digest `keccak256(abi.encodePacked(salt, proof))`:
    ///      two (proof, salt) pairs give the same commit hash iff they are the same pair.
    function testFuzz_hash_equalIffProofAndSaltEqual(
        bytes calldata proofA,
        bytes calldata proofB,
        bytes32 saltA,
        bytes32 saltB
    ) public view {
        bool samePair = keccak256(proofA) == keccak256(proofB) && saltA == saltB;
        assertEq(
            reg.commitHashOf(1, hunter, digestOf(proofA, saltA), saltA)
                == reg.commitHashOf(1, hunter, digestOf(proofB, saltB), saltB),
            samePair,
            "commit hash must equal iff (proof, salt) equal"
        );
    }

    /// @dev A commit made for (proof, salt) reveals only with exactly those proof bytes: no suffix, no truncation, and
    ///      no bytes moved between the 32-byte salt and the proof (the salt is also hashed on its own).
    function testFuzz_reveal_needsTheExactProofBytes(bytes calldata proof, bytes32 salt, bytes calldata extra)
        public
    {
        uint256 id = createBond(PRINCIPAL);
        commit(id, hunter, proof, salt);
        skip(MAT);
        if (extra.length != 0) {
            revealExpectRevert(
                IPopperRegistry.NoSuchCommit.selector, id, hunter, bytes.concat(proof, extra), salt
            );
        }
        if (proof.length != 0) {
            revealExpectRevert(
                IPopperRegistry.NoSuchCommit.selector, id, hunter, proof[:proof.length - 1], salt
            );
        }
        revealExpectRevert(
            IPopperRegistry.NoSuchCommit.selector, id, hunter, bytes.concat(salt, proof), bytes32(0)
        );
    }

    /// @dev C1/V1: the pre-fix digest `keccak256(proof)` (and its natural salt-last relatives) no longer opens a
    ///      commit. A commit posted in the old format matures but can never be revealed, by the poster or anyone
    ///      else, and the registry stays untouched; only the deposit's refund-or-burn path (D10) is left to it.
    function test_hash_oldStyleUnblindedDigest_noLongerRevealable() public {
        uint256 id = createBond(PRINCIPAL);
        bytes32[3] memory stale = [
            keccak256(PROOF), // the old digest, which for a hash-preimage claim is the public claimParams word
            keccak256(abi.encodePacked(PROOF, SALT)), // salt-last packing
            keccak256(abi.encode(PROOF, SALT)) // abi.encode instead of packing
        ];
        bytes32[3] memory hs;
        for (uint256 i; i < 3; ++i) {
            bytes32 salt = bytes32(uint256(SALT) + i);
            hs[i] = reg.commitHashOf(id, hunter, stale[i], salt);
            assertTrue(hs[i] != reg.commitHashOf(id, hunter, digestOf(PROOF, salt), salt));
            vm.prank(hunter);
            reg.commitChallenge{value: 0.01 ether}(id, hs[i]);
        }
        assertEq(
            bytes32(abi.decode(reg.getBond(id).claimParams, (bytes32))), stale[0], "old digest was public"
        );
        skip(MAT);
        for (uint256 i; i < 3; ++i) {
            revealExpectRevert(
                IPopperRegistry.NoSuchCommit.selector, id, hunter, PROOF, bytes32(uint256(SALT) + i)
            );
            revealExpectRevert(
                IPopperRegistry.NoSuchCommit.selector, id, other, PROOF, bytes32(uint256(SALT) + i)
            );
        }
        assertState(id, IPopperRegistry.BondState.ACTIVE);
        assertEq(bond(id).shares, SHARES, "nothing moved");

        // the stale commits are plain deposits: burned after their window, exactly like any unrevealed commit
        skip(WIN + 1);
        for (uint256 i; i < 3; ++i) {
            reg.resolveCommit(id, hunter, hs[i]);
        }
        assertEq(reg.ethCredits(BURN), 3 * 0.01 ether);
        assertEq(reg.ethCredits(hunter), 0);
    }

    function testFuzz_reveal_onlyTheExactCommittedTupleReveals(
        bytes calldata proof,
        bytes32 salt,
        bytes32 salt2
    ) public {
        vm.assume(salt != salt2);
        uint256 id = createBond(PRINCIPAL);
        commit(id, hunter, proof, salt);
        skip(MAT);
        revealExpectRevert(IPopperRegistry.NoSuchCommit.selector, id, hunter, proof, salt2);
        revealExpectRevert(IPopperRegistry.NoSuchCommit.selector, id, other, proof, salt);
        // the right tuple gets past the commit lookup (it then fails only on the verifier's verdict)
        if (keccak256(proof) == keccak256(PROOF)) {
            reveal(id, hunter, proof, salt);
        } else {
            revealExpectRevert(IPopperRegistry.NotFalsified.selector, id, hunter, proof, salt);
        }
    }

    function test_hash_hunterCannotRevealAgainstADifferentBondThanCommitted() public {
        uint256 id1 = createBond(PRINCIPAL);
        uint256 id2 = createBond(PRINCIPAL);
        // hunter commits, on bond 1, a hash that was computed for bond 2 (cheaper/other bond, same proof)
        bytes32 hFor2 = reg.commitHashOf(id2, hunter, digestOf(PROOF, SALT), SALT);
        vm.prank(hunter);
        reg.commitChallenge{value: 0.01 ether}(id1, hFor2);
        skip(MAT);
        // reveal on bond 2: the key exists but belongs to bond 1
        revealExpectRevert(IPopperRegistry.NoSuchCommit.selector, id2, hunter, PROOF, SALT);
        // reveal on bond 1: recomputed hash is for bond 1, which was never committed
        revealExpectRevert(IPopperRegistry.NoSuchCommit.selector, id1, hunter, PROOF, SALT);
        assertState(id1, IPopperRegistry.BondState.ACTIVE);
        assertState(id2, IPopperRegistry.BondState.ACTIVE);
        // the mis-filed commit is only good for a refund-or-burn, never for a slash
        vm.expectRevert(IPopperRegistry.NoSuchCommit.selector);
        reg.resolveCommit(id2, hunter, hFor2);
    }

    function test_commit_depositMustMatchTheBondsOwnAmount() public {
        IPopperRegistry.CreateParams memory cp = hpParams(address(vault), PRINCIPAL);
        cp.commitDepositWei = uint96(0.5 ether);
        uint256 rich = createFor(address(usd), cp);
        uint256 cheap = createBond(PRINCIPAL);
        vm.expectRevert(IPopperRegistry.WrongDeposit.selector);
        vm.prank(hunter);
        reg.commitChallenge{value: 0.01 ether}(rich, bytes32(uint256(1)));
        vm.expectRevert(IPopperRegistry.WrongDeposit.selector);
        vm.prank(hunter);
        reg.commitChallenge{value: 0.5 ether}(cheap, bytes32(uint256(1)));
    }

    // ================================================================== copied commit hashes

    function test_copiedHash_isASeparateKey_attackerGainsNothing_hunterStillWins() public {
        uint256 id = createBond(PRINCIPAL);
        bytes32 h = reg.commitHashOf(id, hunter, digestOf(PROOF, SALT), SALT);

        // attacker sees the hunter's pending commit tx and front-runs with the identical hash
        vm.prank(other);
        reg.commitChallenge{value: 0.01 ether}(id, h);
        // the hunter's own commit with the same hash still goes through (no squatting)
        vm.prank(hunter);
        reg.commitChallenge{value: 0.01 ether}(id, h);
        assertEq(reg.getCommit(other, h).committedAt, block.timestamp);
        assertEq(reg.getCommit(hunter, h).committedAt, block.timestamp);
        assertEq(address(reg).balance, 0.02 ether);

        skip(MAT);
        // later the hunter's reveal tx leaks (proof, salt); the attacker replays it from their own account
        revealExpectRevert(IPopperRegistry.NoSuchCommit.selector, id, other, PROOF, SALT);
        // the genuine reveal is unaffected
        reveal(id, hunter, PROOF, SALT);
        assertGt(reg.shareCredits(address(vault), hunter), 0);
        assertEq(reg.shareCredits(address(vault), other), 0);

        // the attacker's copied commit only ever returns their own deposit
        reg.resolveCommit(id, other, h);
        assertEq(reg.ethCredits(other), 0.01 ether);
        assertEq(reg.ethCredits(hunter), 0.01 ether);
    }

    function test_copiedHash_attackerCannotHijackHunterSlashViaFrontRunReveal() public {
        uint256 id = createBond(PRINCIPAL);
        bytes32 h = commit(id, hunter, PROOF, SALT);
        // attacker commits a hash of their OWN tuple using the (publicly visible) proof from the mempool
        // after the hunter's reveal was broadcast. It cannot be mature in time, so the hunter wins the block.
        vm.warp(block.timestamp + MAT);
        bytes32 hAttack = commit(id, other, PROOF, bytes32(uint256(0xbad)));
        revealExpectRevert(
            IPopperRegistry.CommitNotMature.selector, id, other, PROOF, bytes32(uint256(0xbad))
        );
        reveal(id, hunter, PROOF, SALT);
        assertEq(reg.shareCredits(address(vault), other), 0);
        // attacker's late commit is refunded once the bond closed inside its window
        reg.resolveCommit(id, other, hAttack);
        assertEq(reg.ethCredits(other), 0.01 ether);
        assertEq(reg.getCommit(hunter, h).committedAt, 0);
    }

    // ================================================================== cross-chain / cross-deployment replay

    function test_replay_commitHashDiffersAcrossChains_andOldCommitDiesOnForkedChainId() public {
        uint256 id = createBond(PRINCIPAL);
        uint256 chain0 = block.chainid;
        bytes32 h = commit(id, hunter, PROOF, SALT);
        skip(MAT);

        vm.chainId(chain0 + 1);
        assertTrue(reg.commitHashOf(id, hunter, digestOf(PROOF, SALT), SALT) != h, "hash binds chainid");
        // a registry fork on another chain with the same bond/commit state cannot honour the original commit
        revealExpectRevert(IPopperRegistry.NoSuchCommit.selector, id, hunter, PROOF, SALT);

        vm.chainId(chain0);
        assertEq(reg.commitHashOf(id, hunter, digestOf(PROOF, SALT), SALT), h);
        reveal(id, hunter, PROOF, SALT);
        assertState(id, IPopperRegistry.BondState.FALSIFIED);
    }

    function test_replay_commitHashDiffersAcrossDeployments_sameChainSameBondId() public {
        PopperRegistry reg2 = newRegistry(sink); // identical constructor args, different address
        uint256 id = createBond(PRINCIPAL);

        bytes32 h = commit(id, hunter, PROOF, SALT);
        assertTrue(
            reg2.commitHashOf(1, hunter, digestOf(PROOF, SALT), SALT) != h, "hash binds the registry address"
        );

        // an identical bond #1 on the second deployment
        IPopperRegistry.CreateParams memory cp = hpParams(address(vault), PRINCIPAL);
        usd.mint(claimant, PRINCIPAL);
        vm.prank(claimant);
        usd.approve(address(reg2), PRINCIPAL);
        vm.prank(claimant);
        assertEq(reg2.createBond(cp), 1);

        // the hunter replays the SAME commit hash on the second deployment (it accepts any 32 bytes)
        vm.prank(hunter);
        reg2.commitChallenge{value: 0.01 ether}(1, h);
        skip(MAT);
        // ...and cannot reveal it there: reg2 recomputes with its own address
        vm.expectRevert(IPopperRegistry.NoSuchCommit.selector);
        vm.prank(hunter);
        reg2.revealAndFalsify(1, PROOF, SALT);
        assertEq(uint8(reg2.getBond(1).state), uint8(IPopperRegistry.BondState.ACTIVE));
        // original deployment still honours it
        reveal(id, hunter, PROOF, SALT);
    }

    // ================================================================== races: first valid reveal wins

    function test_race_firstValidRevealWins_notFirstCommit() public {
        uint256 id = createBond(PRINCIPAL);
        address early = makeAddr("earlyCommitter");
        vm.deal(early, 1 ether);
        commit(id, early, PROOF, SALT); // first to commit
        skip(1);
        bytes32 hLate = commit(id, hunter, PROOF, SALT); // second to commit
        skip(MAT + 1); // both mature

        reveal(id, hunter, PROOF, SALT); // second committer reveals first -> wins
        uint256 fee = SHARES * 300 / 10_000;
        assertEq(reg.shareCredits(address(vault), hunter), SHARES - fee);
        assertEq(reg.shareCredits(address(vault), early), 0);

        // the earlier committer's valid reveal now reverts: the bond is closed
        revealExpectRevert(IPopperRegistry.NotSlashable.selector, id, early, PROOF, SALT);
        // their deposit comes back (bond closed inside their window)
        bytes32 hEarly = reg.commitHashOf(id, early, digestOf(PROOF, SALT), SALT);
        reg.resolveCommit(id, early, hEarly);
        assertEq(reg.ethCredits(early), 0.01 ether);
        assertEq(reg.ethCredits(hunter), 0.01 ether);
        assertEq(reg.getCommit(hunter, hLate).committedAt, 0);
    }

    function test_race_secondRevealAfterFalsification_NotSlashable_noDoubleDistribution() public {
        uint256 id = createBond(PRINCIPAL);
        commit(id, hunter, PROOF, SALT);
        commit(id, other, PROOF, SALT);
        skip(MAT);
        reveal(id, hunter, PROOF, SALT);
        uint256 hCredit = reg.shareCredits(address(vault), hunter);
        uint256 sinkCredit = reg.shareCredits(address(vault), sink);
        revealExpectRevert(IPopperRegistry.NotSlashable.selector, id, other, PROOF, SALT);
        revealExpectRevert(IPopperRegistry.NotSlashable.selector, id, hunter, PROOF, SALT);
        assertEq(reg.shareCredits(address(vault), hunter), hCredit);
        assertEq(reg.shareCredits(address(vault), sink), sinkCredit);
        assertEq(hCredit + sinkCredit, SHARES, "exactly one distribution of the bond's shares");
    }

    // ================================================================== a failed reveal changes nothing

    function test_invalidProof_revertsLeavesStateAndDepositUntouched_thenForfeitsAfterWindow() public {
        uint256 id = createBond(PRINCIPAL);
        bytes memory bad = "wrong preimage";
        bytes32 h = commit(id, hunter, bad, SALT);
        skip(MAT);
        bytes32 d = digest(id, address(vault));
        IPopperRegistry.Commit memory before_ = reg.getCommit(hunter, h);

        revealExpectRevert(IPopperRegistry.NotFalsified.selector, id, hunter, bad, SALT);

        assertEq(digest(id, address(vault)), d, "bond, ledgers and ETH all unchanged");
        assertEq(reg.bondCount(), 1);
        IPopperRegistry.Commit memory after_ = reg.getCommit(hunter, h);
        assertEq(after_.bondId, before_.bondId);
        assertEq(after_.deposit, before_.deposit);
        assertEq(after_.committedAt, before_.committedAt);
        assertEq(address(reg).balance, 0.01 ether, "deposit still held");

        // the failed attempt can be repeated any number of times inside the window
        revealExpectRevert(IPopperRegistry.NotFalsified.selector, id, hunter, bad, SALT);
        // and nothing prevents the hunter from filing a fresh commit for a real proof
        commit(id, hunter, PROOF, bytes32(uint256(2)));
        skip(MAT);
        reveal(id, hunter, PROOF, bytes32(uint256(2)));
        assertState(id, IPopperRegistry.BondState.FALSIFIED);
        // the garbage commit is refunded because the bond closed inside its window
        reg.resolveCommit(id, hunter, h);
        assertEq(reg.ethCredits(hunter), 0.02 ether);
    }

    function test_invalidProof_commitOfGarbageStaysForfeitableWhenBondSurvivesTheWindow() public {
        uint256 id = createBond(PRINCIPAL);
        bytes memory bad = "wrong preimage";
        bytes32 h = commit(id, hunter, bad, SALT);
        skip(MAT);
        revealExpectRevert(IPopperRegistry.NotFalsified.selector, id, hunter, bad, SALT);
        skip(WIN + 1);
        revealExpectRevert(IPopperRegistry.RevealWindowClosed.selector, id, hunter, bad, SALT);
        reg.resolveCommit(id, hunter, h);
        assertEq(reg.ethCredits(BURN), 0.01 ether);
        assertEq(reg.ethCredits(hunter), 0);
    }

    // ================================================================== verifier gas starvation

    /// @dev One reveal attempt with exactly `g` gas on a fresh copy of the post-maturity state; always reverted.
    function _reveal(uint256 id, uint256 g, bytes memory proof) internal returns (bool ok, bytes memory ret) {
        uint256 snap = vm.snapshotState();
        vm.prank(hunter);
        (ok, ret) = address(reg).call{gas: g}(abi.encodeCall(reg.revealAndFalsify, (id, proof, SALT)));
        vm.revertToState(snap);
    }

    function test_gas_starvedRevealRevertsInsufficientGas_neverNotFalsified() public {
        uint256 id = createBond(PRINCIPAL);
        commit(id, hunter, PROOF, SALT);
        skip(MAT);

        // locate the smallest sufficient gas limit by bisection
        (bool okHi,) = _reveal(id, 1_000_000, PROOF);
        assertTrue(okHi, "setup: ample gas succeeds");
        uint256 lo = 100_000;
        uint256 hi = 1_000_000;
        while (hi - lo > 1) {
            uint256 mid = (lo + hi) / 2;
            (bool okMid,) = _reveal(id, mid, PROOF);
            if (okMid) hi = mid;
            else lo = mid;
        }
        uint256 minGas = hi;
        // floor = 300_000 * 64 / 63 + 10_000 = 314_761; the call itself needs a little more on top
        assertGt(minGas, 314_761, "cannot succeed below the library floor");
        assertLt(minGas, 314_761 + 60_000, "and the overhead above the floor is small");

        // just below, and a spread of lower limits: ALWAYS InsufficientGas (never NotFalsified / VerifierCallFailed)
        uint256[8] memory probes =
            [minGas - 1, minGas - 100, 314_761, 300_000, 250_000, 150_000, 100_000, 70_000];
        for (uint256 i; i < probes.length; ++i) {
            (bool ok, bytes memory ret) = _reveal(id, probes[i], PROOF);
            assertFalse(ok, "must revert");
            assertEq(bytes4(ret), SafeCalls.InsufficientGas.selector, "starvation is InsufficientGas");
        }
        // tiny limits may run out of gas before the check is even reached (empty revert), but never misreport
        uint256[3] memory tiny = [uint256(30_000), 15_000, 5_000];
        for (uint256 i; i < tiny.length; ++i) {
            (bool ok, bytes memory ret) = _reveal(id, tiny[i], PROOF);
            assertFalse(ok);
            assertTrue(
                ret.length == 0 || bytes4(ret) == SafeCalls.InsufficientGas.selector,
                "no verdict-shaped revert"
            );
        }

        // state untouched by the failed attempts: the very same commit still reveals with enough gas
        assertState(id, IPopperRegistry.BondState.ACTIVE);
        (bool okAt,) = _reveal(id, minGas, PROOF);
        assertTrue(okAt);
        reveal(id, hunter, PROOF, SALT);
        assertState(id, IPopperRegistry.BondState.FALSIFIED);
    }

    function test_gas_gasHungryVerifierIsNeverStarvedIntoAFalseNegative() public {
        GasNeedyVerifier needy = new GasNeedyVerifier(290_000); // true only if it really got ~its full 300k
        uint256 id = createFor(address(usd), paramsFor(address(vault), address(needy), PRINCIPAL));
        commit(id, hunter, PROOF, SALT);
        skip(MAT);
        // sweep gas limits through the whole starvation region and above: outcome is InsufficientGas or success
        uint256 successes;
        for (uint256 g = 280_000; g <= 400_000; g += 1_500) {
            (bool ok, bytes memory ret) = _reveal(id, g, PROOF);
            if (ok) {
                ++successes;
            } else {
                assertEq(
                    bytes4(ret),
                    SafeCalls.InsufficientGas.selector,
                    "starved => InsufficientGas, not NotFalsified"
                );
            }
        }
        assertGt(successes, 0, "setup: some limits are sufficient");
        // a generous limit is a true positive, proving the verifier really received >= 290k
        reveal(id, hunter, PROOF, SALT);
        assertState(id, IPopperRegistry.BondState.FALSIFIED);
    }

    function test_gas_retryAfterStarvationInsideWindowSucceeds() public {
        uint256 id = createBond(PRINCIPAL);
        commit(id, hunter, PROOF, SALT);
        skip(MAT);
        vm.prank(hunter);
        (bool ok, bytes memory ret) =
            address(reg).call{gas: 200_000}(abi.encodeCall(reg.revealAndFalsify, (id, PROOF, SALT)));
        assertFalse(ok);
        assertEq(bytes4(ret), SafeCalls.InsufficientGas.selector);
        assertEq(
            reg.getCommit(hunter, reg.commitHashOf(id, hunter, digestOf(PROOF, SALT), SALT)).deposit,
            0.01 ether
        );
        reveal(id, hunter, PROOF, SALT);
        assertState(id, IPopperRegistry.BondState.FALSIFIED);
    }

    // ================================================================== hostile verifiers

    function _bondWithVerifier(address v) internal returns (uint256 id) {
        id = createFor(address(usd), paramsFor(address(vault), v, PRINCIPAL));
        commit(id, hunter, PROOF, SALT);
        skip(MAT);
    }

    function test_verifier_hostileModes_allVerifierCallFailed_noStateChange() public {
        FailMode[9] memory modes = [
            FailMode.REVERT,
            FailMode.BURN_GAS,
            FailMode.BOMB,
            FailMode.SHORT_31,
            FailMode.LONG_64,
            FailMode.EMPTY,
            FailMode.WORD_TWO,
            FailMode.WORD_DIRTY,
            FailMode.WORD_MAX
        ];
        for (uint256 i; i < modes.length; ++i) {
            MisbehavingVerifier mv = new MisbehavingVerifier(modes[i]);
            uint256 id = _bondWithVerifier(address(mv));
            bytes32 d = digest(id, address(vault));
            revealExpectRevert(IPopperRegistry.VerifierCallFailed.selector, id, hunter, PROOF, SALT);
            assertEq(digest(id, address(vault)), d, "no state change");
            assertState(id, IPopperRegistry.BondState.ACTIVE);
            // control: the identical commit succeeds once the verifier behaves
            mv.setMode(FailMode.NONE);
            reveal(id, hunter, PROOF, SALT);
            assertState(id, IPopperRegistry.BondState.FALSIFIED);
        }
    }

    function test_verifier_wordZero_isNotFalsified_notCallFailed() public {
        MisbehavingVerifier mv = new MisbehavingVerifier(FailMode.WORD_ZERO);
        uint256 id = _bondWithVerifier(address(mv));
        revealExpectRevert(IPopperRegistry.NotFalsified.selector, id, hunter, PROOF, SALT);
    }

    function test_verifier_bombReallyReturnsHugeDataWithinCap_andRegistryDoesNotPayToCopyIt() public {
        MisbehavingVerifier bomb = new MisbehavingVerifier(FailMode.BOMB);
        MisbehavingVerifier plain = new MisbehavingVerifier(FailMode.REVERT);
        // the bomb is real: a direct call within the 300k cap succeeds and returns 352 KiB
        (bool ok, bytes memory ret) = address(bomb).staticcall{gas: 300_000}(hex"");
        assertTrue(ok, "bomb fits in the verifier gas cap");
        assertEq(ret.length, 0x58000);

        uint256 idB = _bondWithVerifier(address(bomb));
        uint256 idR = _bondWithVerifier(address(plain));
        vm.prank(hunter);
        uint256 g0 = gasleft();
        (bool okB,) = address(reg).call(abi.encodeCall(reg.revealAndFalsify, (idB, PROOF, SALT)));
        uint256 gasBomb = g0 - gasleft();
        vm.prank(hunter);
        g0 = gasleft();
        (bool okR,) = address(reg).call(abi.encodeCall(reg.revealAndFalsify, (idR, PROOF, SALT)));
        uint256 gasRevert = g0 - gasleft();
        assertFalse(okB);
        assertFalse(okR);
        // The callee itself pays ~282k to build the bomb. Copying it into the registry would cost ~282k more.
        assertLt(gasBomb, gasRevert + 300_000, "registry reads one word only; no returndata copy");
    }

    function test_verifier_callerDependent_isUnfalsifiableThroughRegistry_butLooksFalsifiableOutside()
        public
    {
        CallerDependentVerifier cdv = new CallerDependentVerifier(address(reg));
        // an external `eth_call` (or any non-registry caller) sees "falsified"
        assertTrue(cdv.isFalsified("", ""));
        vm.prank(other);
        assertTrue(cdv.isFalsified("", ""));
        // through the registry msg.sender is the registry: nobody can ever falsify it
        uint256 id = _bondWithVerifier(address(cdv));
        revealExpectRevert(IPopperRegistry.NotFalsified.selector, id, hunter, PROOF, SALT);
        // even the claimant or the fee sink as hunter
        vm.deal(sink, 1 ether);
        commit(id, claimant, PROOF, SALT);
        commit(id, sink, PROOF, SALT);
        skip(MAT);
        revealExpectRevert(IPopperRegistry.NotFalsified.selector, id, claimant, PROOF, SALT);
        revealExpectRevert(IPopperRegistry.NotFalsified.selector, id, sink, PROOF, SALT);
        // theatre: the bond survives, unbonds and pays the claimant everything; the hunters' deposits burn
        vm.prank(claimant);
        reg.initiateUnbond(id);
        skip(14 days + WIN + MAT + 1);
        reg.settle(id);
        assertEq(reg.shareCredits(address(vault), claimant), SHARES);
        bytes32 h = reg.commitHashOf(id, hunter, digestOf(PROOF, SALT), SALT);
        reg.resolveCommit(id, hunter, h);
        assertEq(reg.ethCredits(BURN), 0.01 ether, "closed after the window: forfeited, not refunded");
    }

    function test_verifier_txOriginGated_onlyTheInsiderOriginatedTxFalsifies() public {
        OriginGatedVerifier ogv = new OriginGatedVerifier(other); // `other` is the insider EOA
        uint256 id = createFor(address(usd), paramsFor(address(vault), address(ogv), PRINCIPAL));
        commit(id, hunter, PROOF, SALT);
        skip(MAT);
        // an ordinary hunter (tx.origin == msg.sender == hunter) can never falsify
        revealExpectRevert(IPopperRegistry.NotFalsified.selector, id, hunter, PROOF, SALT);
        // a tx that the insider originates (even through a relay contract acting as `hunter`) does
        vm.prank(hunter, other);
        reg.revealAndFalsify(id, PROOF, SALT);
        assertState(id, IPopperRegistry.BondState.FALSIFIED);
    }

    function test_verifier_mutableStorageIsOutsideTheCodePin_documented() public {
        SwitchVerifier sw = new SwitchVerifier(); // owned by this test contract
        uint256 id = createFor(address(usd), paramsFor(address(vault), address(sw), PRINCIPAL));
        commit(id, hunter, PROOF, SALT);
        skip(MAT);
        revealExpectRevert(IPopperRegistry.NotFalsified.selector, id, hunter, PROOF, SALT);
        sw.set(true); // codehash unchanged: the registry cannot tell
        reveal(id, hunter, PROOF, SALT);
        assertState(id, IPopperRegistry.BondState.FALSIFIED);
    }

    function test_verifier_cannotMutateTheRegistryFromInsideItsStaticcall() public {
        ReentrantVerifier rv = new ReentrantVerifier(address(reg));
        uint256 id = _bondWithVerifier(address(rv));
        // returns true iff every state-changing re-entry attempt failed
        reveal(id, hunter, PROOF, SALT);
        assertState(id, IPopperRegistry.BondState.FALSIFIED);
    }

    function test_verifier_codeSwappedBetweenCommitAndReveal_revealRefused_refundWorks() public {
        uint256 id = createBond(PRINCIPAL);
        bytes32 h = commit(id, hunter, PROOF, SALT);
        skip(MAT);
        bytes memory original = address(verifier).code;
        vm.etch(address(verifier), address(new MisbehavingVerifier(FailMode.NONE)).code); // "always true" code
        revealExpectRevert(IPopperRegistry.VerifierCodeChanged.selector, id, hunter, PROOF, SALT);
        reg.resolveCommit(id, hunter, h); // refunded: the verifier broke, not the hunter
        assertEq(reg.ethCredits(hunter), 0.01 ether);
        // the original code restored: bond fully live again, a new commit works
        vm.etch(address(verifier), original);
        commit(id, hunter, PROOF, bytes32(uint256(9)));
        skip(MAT);
        reveal(id, hunter, PROOF, bytes32(uint256(9)));
        assertState(id, IPopperRegistry.BondState.FALSIFIED);
    }

    // ================================================================== misc commit-reveal hygiene

    function test_afterFalsification_noFurtherCommitsOrReveals_resolveStillWorks() public {
        uint256 id = createBond(PRINCIPAL);
        bytes32 h = commit(id, other, "x", SALT);
        falsify(id, hunter, PROOF, bytes32(uint256(1)));
        vm.expectRevert(IPopperRegistry.NotSlashable.selector);
        vm.prank(other);
        reg.commitChallenge{value: 0.01 ether}(id, bytes32(uint256(1234)));
        reg.resolveCommit(id, other, h);
        vm.expectRevert(IPopperRegistry.NoSuchCommit.selector); // second resolve
        reg.resolveCommit(id, other, h);
        assertEq(reg.ethCredits(other), 0.01 ether);
    }

    function test_ethAccounting_registryBalanceEqualsLiveDepositsPlusCredits() public {
        uint256 id = createBond(PRINCIPAL);
        bytes32 hA = commit(id, hunter, PROOF, SALT);
        bytes32 hB = commit(id, other, "junk", SALT);
        address c3 = makeAddr("c3");
        vm.deal(c3, 1 ether);
        bytes32 hC = commit(id, c3, "junk2", SALT);
        assertEq(address(reg).balance, 0.03 ether);
        skip(MAT);
        reveal(id, hunter, PROOF, SALT); // pays hunter's own deposit back to ledger, leaves 2 live commits
        assertEq(reg.ethCredits(hunter), 0.01 ether);
        reg.resolveCommit(id, other, hB); // bond closed in window -> refund
        reg.resolveCommit(id, c3, hC);
        uint256 credits = reg.ethCredits(hunter) + reg.ethCredits(other) + reg.ethCredits(c3);
        assertEq(address(reg).balance, credits, "balance == sum of credits once nothing is live");
        assertEq(reg.getCommit(hunter, hA).committedAt, 0);
        // everyone can pull exactly their own, once
        vm.prank(other);
        reg.withdrawEth(other, 0.01 ether);
        vm.expectRevert(IPopperRegistry.InsufficientCredit.selector);
        vm.prank(other);
        reg.withdrawEth(other, 1);
    }
}
