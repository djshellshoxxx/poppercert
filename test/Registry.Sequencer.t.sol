// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {AdvBase} from "./mocks/adv/AdvHelpers.sol";
import {Actor} from "./mocks/adv/AdvReceivers.sol";
import {PopperRegistry} from "../src/PopperRegistry.sol";
import {IPopperRegistry} from "../src/interfaces/IPopperRegistry.sol";
import {CanaryPreimageFalsifier} from "../src/falsifiers/CanaryPreimageFalsifier.sol";
import {OnChainInvariantFalsifier} from "../src/falsifiers/OnChainInvariantFalsifier.sol";

/// @dev TEST ONLY. A protocol with a drainable reserve. The bond's claim is "reserves() >= 1_000_000".
contract MockSubject {
    uint256 public reserves = 1_000_000;

    function exploit() external {
        reserves = 0;
    }

    function restore() external {
        reserves = 1_000_000;
    }
}

/// @dev TEST ONLY. Exploit-and-claim bundler (design A4(2), research 09 item 10): the commit was made earlier; in ONE
///      transaction it exploits the subject, reveals, optionally undoes the exploit, and pulls its payout out of the
///      registry to itself.
contract ExploitBundler {
    PopperRegistry public immutable reg;

    constructor(PopperRegistry r) {
        reg = r;
    }

    function commit(uint256 bondId, bytes32 commitHash) external payable {
        reg.commitChallenge{value: msg.value}(bondId, commitHash);
    }

    function run(
        MockSubject s,
        uint256 bondId,
        bytes calldata proof,
        bytes32 salt,
        address vault,
        bool restoreAfter
    ) external returns (uint256 shares, uint256 eth) {
        s.exploit();
        reg.revealAndFalsify(bondId, proof, salt);
        if (restoreAfter) s.restore();
        shares = reg.shareCredits(vault, address(this));
        eth = reg.ethCredits(address(this));
        reg.withdrawShares(vault, address(this), shares);
        reg.withdrawEth(address(this), eth);
    }

    receive() external payable {}
}

/// @title Sequencer / builder actor
/// @notice The ordering authority (a rollup sequencer, an L1 block builder, a searcher with a private relay) controls
///         WHICH pending transactions are included, in WHAT order inside a block, and WHEN (any delay, including
///         never). It reads every pending transaction in plaintext. It cannot forge a signature, so it can never make
///         `msg.sender` an account it does not control: every attack below pranks only accounts the attacker owns
///         (`sequencer`, `thief`, spammers), and honest accounts act only when the attacker "includes" their
///         transaction. Transactions are modelled as the chain would see them: an included transaction either
///         succeeds or reverts (a revert does not roll back the block), see {_tx}.
/// @dev Covers research A5 (residual risks i, ii, iv), A6 (a)(b), A7 and design D3, D8, D9, D10, D16, D22:
///      (a) copy-cat proof theft, (b) ordering inside one block, (c) delay and censorship past `REVEAL_WINDOW`,
///      (d) commit spam, (e) exploit-and-claim bundling and the claimant-as-hunter path, (f) ordering-authority proof
///      theft with a verifier whose proof is not address-bound, and standing PRE-commits built from public data
///      (C1/V1: defended by the salt-blinded proof digest; the state-only verifier that ignores its proof is the
///      documented exception). Where the contract does NOT defend, the test pins the actual behaviour (confirming
///      the documented residual) instead of pretending otherwise.
contract RegistrySequencerTest is AdvBase {
    uint256 internal constant MAT = 10 minutes;
    uint256 internal constant WIN = 24 hours;
    uint256 internal constant DEP = 0.01 ether;
    /// @dev 3% slash fee on the standard 1e15-share bond (trancheBps == 0).
    uint256 internal constant FEE = SHARES * 300 / 10_000;
    bytes32 internal constant SALT2 = bytes32(uint256(0x5a172));

    /// @dev The ordering authority's own account (also the thief when it acts as a hunter).
    address internal sequencer = makeAddr("sequencer");
    address internal thief = makeAddr("thief");

    function setUp() public virtual override {
        super.setUp();
        vm.deal(sequencer, 100 ether);
        vm.deal(thief, 100 ether);
    }

    // ================================================================== sequencer toolkit

    /// @dev One transaction as the ordering authority includes it. A revert is data, not a test failure.
    function _tx(address from, uint256 value, bytes memory data) internal returns (bool ok, bytes4 sel) {
        vm.prank(from);
        (bool s, bytes memory ret) = address(reg).call{value: value}(data);
        ok = s;
        if (!s) sel = bytes4(ret);
    }

    function _commitTx(uint256 id, address who, bytes memory proof, bytes32 salt)
        internal
        returns (bool ok, bytes4 sel, bytes32 h)
    {
        h = reg.commitHashOf(id, who, digestOf(proof, salt), salt);
        (ok, sel) = _tx(
            who, reg.getBond(id).commitDepositWei, abi.encodeCall(IPopperRegistry.commitChallenge, (id, h))
        );
    }

    function _revealTx(uint256 id, address who, bytes memory proof, bytes32 salt)
        internal
        returns (bool ok, bytes4 sel)
    {
        (ok, sel) = _tx(who, 0, abi.encodeCall(IPopperRegistry.revealAndFalsify, (id, proof, salt)));
    }

    function _settleTx(address who, uint256 id) internal returns (bool ok, bytes4 sel) {
        (ok, sel) = _tx(who, 0, abi.encodeCall(IPopperRegistry.settle, (id)));
    }

    function _resolveTx(address who, uint256 id, address hunter_, bytes32 h)
        internal
        returns (bool ok, bytes4 sel)
    {
        (ok, sel) = _tx(who, 0, abi.encodeCall(IPopperRegistry.resolveCommit, (id, hunter_, h)));
    }

    function _sc(address who) internal view returns (uint256) {
        return reg.shareCredits(address(vault), who);
    }

    function _ec(address who) internal view returns (uint256) {
        return reg.ethCredits(who);
    }

    /// @dev Bond whose claimant already started the unbonding clock. Returns the first second settle is NOT allowed.
    function _unbonding() internal returns (uint256 id, uint256 ready) {
        id = createBond(PRINCIPAL);
        vm.prank(claimant);
        reg.initiateUnbond(id);
        ready = reg.getBond(id).unbondReadyAt;
    }

    function _assertSplit(address winner) internal view {
        assertEq(_sc(winner), SHARES - FEE, "winner gets everything but the 3% slash fee");
        assertEq(_sc(sink), FEE, "sink gets the slash fee");
        assertEq(_sc(claimant), 0, "claimant keeps nothing of a falsified bond");
        assertEq(_sc(winner) + _sc(sink) + _sc(BURN), SHARES, "every share of the bond is accounted for once");
    }

    // ================================================================== (a) copy-cat proof theft

    /// @dev The reveal transaction is public: (PROOF, SALT) is visible. Every thief variant that does not control
    ///      a matured commit made for ITS OWN address AND blinded with the proof fails, in any order inside the block,
    ///      and the hunter is paid in full afterwards. No thief account is ever credited anything. Variant 4 (C1/V1) is
    ///      the one the lemma used to omit: a standing PRE-commit built before the hunter commits, from public data
    ///      only (the `claimParams` word is keccak256(PROOF) for this verifier).
    function test_a_copycat_everyThiefVariantFails_hunterPaidInFull() public {
        uint256 id = createBond(PRINCIPAL);

        // variant 4: park a standing commit from public data, long before the hunter acts
        address[3] memory thieves = [thief, sequencer, other];
        bytes32[3] memory pre;
        bytes32 pub = abi.decode(reg.getBond(id).claimParams, (bytes32));
        for (uint256 i; i < 3; ++i) {
            // the three derived guesses cycle over the thieves: the bare word, salt-first packing, abi.encode
            bytes32 salt4 = bytes32(uint256(0x8000 + i));
            bytes32 guess = i == 0
                ? pub
                : (i == 1 ? keccak256(abi.encodePacked(salt4, pub)) : keccak256(abi.encode(pub, salt4)));
            pre[i] = reg.commitHashOf(id, thieves[i], guess, salt4);
            (bool pok,) = _tx(thieves[i], DEP, abi.encodeCall(IPopperRegistry.commitChallenge, (id, pre[i])));
            assertTrue(pok, "a standing commit from public data is accepted: the registry cannot tell");
        }
        skip(1 hours); // the standing commits are mature long before the hunter's

        bytes32 hH = commit(id, hunter, PROOF, SALT);
        skip(MAT); // the hunter's reveal is now broadcast; its calldata is public

        bytes32[3] memory copied;
        bytes32[3] memory own;
        for (uint256 i; i < 3; ++i) {
            address t = thieves[i];
            // variant 4 (continued): reveal the stolen proof through the standing pre-commit
            (bool ok4, bytes4 sel4) = _revealTx(id, t, PROOF, bytes32(uint256(0x8000 + i)));
            assertFalse(ok4);
            assertEq(
                sel4, IPopperRegistry.NoSuchCommit.selector, "a pre-commit without the proof is worthless"
            );

            // variant 1: replay the hunter's exact calldata from the thief's own address (no commit at all)
            (bool ok, bytes4 sel) = _revealTx(id, t, PROOF, SALT);
            assertFalse(ok);
            assertEq(sel, IPopperRegistry.NoSuchCommit.selector, "stolen calldata, no commit");

            // variant 2: commit the hunter's hash verbatim (a separate key), then reveal the stolen tuple
            copied[i] = hH;
            (ok, sel) = _tx(t, DEP, abi.encodeCall(IPopperRegistry.commitChallenge, (id, hH)));
            assertTrue(ok, "a copied hash is just another commit: it cannot squat the hunter's key");
            (ok, sel) = _revealTx(id, t, PROOF, SALT);
            assertFalse(ok);
            assertEq(
                sel, IPopperRegistry.NoSuchCommit.selector, "hash binds the hunter's address, not the thief's"
            );

            // variant 3: honest commit of the thief's own tuple with the stolen proof, revealed in the same second
            bytes32 s3 = bytes32(uint256(0x7000 + i));
            bool cok;
            (cok,, own[i]) = _commitTx(id, t, PROOF, s3);
            assertTrue(cok);
            (ok, sel) = _revealTx(id, t, PROOF, s3);
            assertFalse(ok);
            assertEq(sel, IPopperRegistry.CommitNotMature.selector, "a fresh commit needs its own 10 minutes");
        }

        // the sequencer finally includes the hunter's reveal (it cannot delay it past the window here)
        reveal(id, hunter, PROOF, SALT);
        _assertSplit(hunter);
        for (uint256 i; i < 3; ++i) {
            assertEq(_sc(thieves[i]), 0, "no thief account was credited");
        }

        // waiting for their own maturity is too late: the bond is closed
        skip(MAT);
        for (uint256 i; i < 3; ++i) {
            (bool ok, bytes4 sel) = _revealTx(id, thieves[i], PROOF, bytes32(uint256(0x7000 + i)));
            assertFalse(ok);
            assertEq(sel, IPopperRegistry.NotSlashable.selector);
            // both thief commits are refundable (the bond closed inside their windows): the attack cost nothing
            // but also bought nothing
            reg.resolveCommit(id, thieves[i], copied[i]);
            reg.resolveCommit(id, thieves[i], own[i]);
            reg.resolveCommit(id, thieves[i], pre[i]);
            assertEq(_ec(thieves[i]), 3 * DEP);
        }
        assertEq(_ec(hunter), DEP, "the hunter's deposit is refunded on reveal");
    }

    /// @dev A relaying contract is just another `msg.sender`: the hash binds the exact caller, so a relayer cannot
    ///      reveal someone else's commit, while a contract wallet that committed itself can reveal through itself.
    function test_a_relayerContract_cannotRevealForTheHunter_butAContractHunterCanForItself() public {
        uint256 id = createBond(PRINCIPAL);
        Actor wallet = new Actor();
        Actor relayer = new Actor();
        vm.deal(address(wallet), 1 ether);

        bytes32 h = reg.commitHashOf(id, address(wallet), digestOf(PROOF, SALT), SALT);
        wallet.exec(address(reg), DEP, abi.encodeCall(IPopperRegistry.commitChallenge, (id, h)));
        skip(MAT);

        // someone replays the wallet's reveal calldata through a different contract and from an EOA
        vm.expectRevert(IPopperRegistry.NoSuchCommit.selector);
        relayer.exec(address(reg), 0, abi.encodeCall(IPopperRegistry.revealAndFalsify, (id, PROOF, SALT)));
        revealExpectRevert(IPopperRegistry.NoSuchCommit.selector, id, thief, PROOF, SALT);
        assertEq(uint8(stateOf(id)), uint8(IPopperRegistry.BondState.ACTIVE));

        wallet.exec(address(reg), 0, abi.encodeCall(IPopperRegistry.revealAndFalsify, (id, PROOF, SALT)));
        assertEq(_sc(address(wallet)), SHARES - FEE);
        assertEq(_sc(address(relayer)), 0);
    }

    // ================================================================== (b) ordering inside one block

    /// @dev Same block, hunter commit and claimant `initiateUnbond` in either order. The hunter keeps the full
    ///      window both ways, and the bond cannot be settled before the 14-day timelock whichever order the builder
    ///      picked: the commit-hold (D16) is 0 for the ACTIVE-era commit and the deadline for the UNBONDING-era one,
    ///      but both are below the timelock, so settle is gated by `unbondReadyAt` alone.
    function test_b_sameBlock_commitAndInitiateUnbond_eitherOrder_sameOutcomeForTheHunter() public {
        uint256 id = createBond(PRINCIPAL);
        uint256 t0 = block.timestamp;
        uint256 dl = t0 + MAT + WIN;
        uint256 snap = vm.snapshotState();

        for (uint256 order; order < 2; ++order) {
            vm.revertToState(snap);
            bytes32 h;
            if (order == 0) {
                h = commit(id, hunter, PROOF, SALT);
                vm.prank(claimant);
                reg.initiateUnbond(id);
            } else {
                vm.prank(claimant);
                reg.initiateUnbond(id);
                h = commit(id, hunter, PROOF, SALT);
            }
            IPopperRegistry.Bond memory b = bond(id);
            assertEq(b.holdUntil, order == 0 ? 0 : dl, "hold only for a commit made while UNBONDING");
            assertEq(b.challengeDeadline, dl);
            assertEq(b.unbondReadyAt, t0 + 14 days);
            assertLt(b.holdUntil, b.unbondReadyAt, "the hold never exceeds the timelock here");

            // settle is gated by the timelock alone, identically in both orders
            vm.warp(dl);
            (bool ok, bytes4 sel) = _settleTx(sequencer, id);
            assertFalse(ok);
            assertEq(sel, IPopperRegistry.NotYetWithdrawable.selector);
            // the hunter reveals at the very last valid second: works in both orders
            reveal(id, hunter, PROOF, SALT);
            _assertSplit(hunter);
            assertEq(reg.getCommit(hunter, h).committedAt, 0);
        }
    }

    /// @dev A commit that reaches the chain at or after `unbondReadyAt` gets no holdback (A5 ii). Inside ONE block
    ///      the builder picks the outcome: [commit, settle] takes the deposit and later refunds it; [settle, commit]
    ///      makes the commit revert NotSlashable, so nothing is taken at all. Either way the hunter loses no ETH and
    ///      the claimant escapes; the client rule is to commit at least `F + margin` before `unbondReadyAt`.
    function test_b_lateCommit_sameBlockOrderDecides_neverCostsTheHunterEth() public {
        (uint256 id, uint256 ready) = _unbonding();

        // control: one second before the timelock ends the same commit IS held and the claimant cannot exit
        vm.warp(ready - 1);
        uint256 pre = vm.snapshotState();
        (bool cok,, bytes32 h) = _commitTx(id, hunter, PROOF, SALT);
        assertTrue(cok);
        assertEq(reg.getBond(id).holdUntil, ready - 1 + MAT + WIN);
        vm.warp(ready + 1);
        (bool ok, bytes4 sel) = _settleTx(claimant, id);
        assertFalse(ok);
        assertEq(sel, IPopperRegistry.NotYetWithdrawable.selector);
        vm.revertToState(pre);

        vm.warp(ready); // settle needs now > ready: nothing to order yet
        (ok, sel) = _settleTx(sequencer, id);
        assertFalse(ok);
        assertEq(sel, IPopperRegistry.NotYetWithdrawable.selector);

        vm.warp(ready + 1); // first second in which the claimant's exit is allowed
        uint256 hunterEth = hunter.balance;
        uint256 snap = vm.snapshotState();

        // order 1: [hunter.commit, settle]
        (cok,, h) = _commitTx(id, hunter, PROOF, SALT);
        assertTrue(cok);
        assertEq(reg.getBond(id).holdUntil, 0, "a commit at/after unbondReadyAt is not held");
        (ok,) = _settleTx(claimant, id);
        assertTrue(ok);
        assertEq(uint8(stateOf(id)), uint8(IPopperRegistry.BondState.WITHDRAWN));
        assertEq(_sc(claimant), SHARES, "claimant exits with the whole bond");
        reg.resolveCommit(id, hunter, h);
        assertEq(_ec(hunter), DEP, "refunded: the bond closed inside the hunter's window");

        vm.revertToState(snap);

        // order 2: [settle, hunter.commit]
        (ok,) = _settleTx(claimant, id);
        assertTrue(ok);
        (cok, sel, h) = _commitTx(id, hunter, PROOF, SALT);
        assertFalse(cok);
        assertEq(sel, IPopperRegistry.NotSlashable.selector);
        assertEq(hunter.balance, hunterEth, "a reverted commit takes no deposit");
        assertEq(address(reg).balance, 0);
    }

    /// @dev A late commit (no holdback, A5 ii) can be pre-empted by a settle. `resolveCommit` then splits on one
    ///      second: a settle ordered into the deadline second `D` closes the bond INSIDE the hunter's window (the hunter
    ///      could have been ordered after it, so the deposit is refunded); a settle at `D + 1` closes it after a window
    ///      in which the hunter could have revealed, so the unrevealed deposit is burned. The sequencer picks the second.
    function test_b_lateCommit_settleAtItsDeadlineSecondRefunds_plusOneBurns() public {
        (uint256 id, uint256 ready) = _unbonding();
        vm.warp(ready + 1);
        bytes32 h = commit(id, hunter, PROOF, SALT);
        uint256 d = block.timestamp + MAT + WIN;
        assertEq(reg.getBond(id).holdUntil, 0, "late commit: no holdback");
        uint256 snap = vm.snapshotState();

        // settle ordered into the deadline second: the bond closes at `d`, inside the window -> refund
        vm.warp(d);
        (bool ok,) = _settleTx(sequencer, id);
        assertTrue(ok);
        assertEq(reg.getBond(id).closedAt, d);
        (ok,) = _resolveTx(sequencer, id, hunter, h);
        assertTrue(ok);
        assertEq(_ec(hunter), DEP, "closed at D: refunded");
        assertEq(_ec(BURN), 0);

        vm.revertToState(snap);

        // one second later the window is over: reveal is closed, settle succeeds, the deposit is burned
        vm.warp(d + 1);
        (bool rok, bytes4 sel) = _revealTx(id, hunter, PROOF, SALT);
        assertFalse(rok);
        assertEq(sel, IPopperRegistry.RevealWindowClosed.selector);
        (ok,) = _settleTx(sequencer, id);
        assertTrue(ok);
        assertEq(reg.getBond(id).closedAt, d + 1);
        (ok,) = _resolveTx(sequencer, id, hunter, h);
        assertTrue(ok);
        assertEq(_ec(hunter), 0, "closed at D + 1: not refunded");
        assertEq(_ec(BURN), DEP, "closed at D + 1: burned");
        assertEq(address(reg).balance, DEP, "the burned deposit stays in the registry as BURN's credit");
    }

    /// @dev Reveal versus settle exactly at the commit deadline `D` and one second later, all orderings. At `D`:
    ///      `isChallenged` is true, settle reverts (strict `>`), reveal is valid (inclusive). At `D + 1`: the flag is
    ///      false, reveal reverts RevealWindowClosed (or NotSlashable if settle was ordered first), settle succeeds,
    ///      and the unrevealed commit is burned because the bond closed after the deadline.
    function test_b_deadlineSecond_revealBeatsSettle_inEveryOrder_plusOneFlipsEverything() public {
        (uint256 id, uint256 ready) = _unbonding();
        vm.warp(ready - 1);
        bytes32 h = commit(id, hunter, PROOF, SALT);
        uint256 d = ready - 1 + MAT + WIN;
        assertEq(reg.getBond(id).holdUntil, d);
        assertEq(reg.getBond(id).challengeDeadline, d);

        // ---- at D ----
        vm.warp(d);
        assertTrue(reg.isChallenged(id), "isChallenged is inclusive at the deadline second");
        uint256 atD = vm.snapshotState();
        for (uint256 order; order < 2; ++order) {
            vm.revertToState(atD);
            bool ok;
            bytes4 sel;
            if (order == 0) {
                (ok, sel) = _settleTx(sequencer, id); // [settle, reveal]
                assertFalse(ok);
                assertEq(sel, IPopperRegistry.NotYetWithdrawable.selector, "settle loses at D");
                (ok, sel) = _revealTx(id, hunter, PROOF, SALT);
                assertTrue(ok, "reveal is valid at now == deadline");
            } else {
                (ok, sel) = _revealTx(id, hunter, PROOF, SALT); // [reveal, settle]
                assertTrue(ok);
                (ok, sel) = _settleTx(sequencer, id);
                assertFalse(ok);
                assertEq(sel, IPopperRegistry.WrongState.selector, "nothing left to settle");
            }
            _assertSplit(hunter);
            assertEq(uint8(stateOf(id)), uint8(IPopperRegistry.BondState.FALSIFIED));
            assertFalse(reg.isChallenged(id), "a terminal bond is never challenged");
        }

        // ---- at D + 1 ----
        vm.revertToState(atD);
        vm.warp(d + 1);
        assertFalse(reg.isChallenged(id), "flag flips exactly when the reveal window closes");
        uint256 atD1 = vm.snapshotState();
        for (uint256 order; order < 2; ++order) {
            vm.revertToState(atD1);
            bool ok;
            bytes4 sel;
            if (order == 0) {
                (ok, sel) = _revealTx(id, hunter, PROOF, SALT); // [reveal, settle]
                assertFalse(ok);
                assertEq(sel, IPopperRegistry.RevealWindowClosed.selector);
                (ok,) = _settleTx(sequencer, id);
                assertTrue(ok, "settle wins one second after the deadline");
            } else {
                (ok,) = _settleTx(sequencer, id); // [settle, reveal]
                assertTrue(ok);
                (ok, sel) = _revealTx(id, hunter, PROOF, SALT);
                assertFalse(ok);
                assertEq(sel, IPopperRegistry.NotSlashable.selector);
            }
            assertEq(uint8(stateOf(id)), uint8(IPopperRegistry.BondState.WITHDRAWN));
            assertEq(_sc(claimant), SHARES);
            assertEq(_sc(hunter), 0);
            // the commit's window ended first (closedAt = D + 1 > D): burned, not refunded (D10)
            reg.resolveCommit(id, hunter, h);
            assertEq(_ec(BURN), DEP);
            assertEq(_ec(hunter), 0);
        }
    }

    /// @dev Two matured hunters, one block. The ordering authority alone picks the winner (A5 iv); commit order is
    ///      irrelevant. Whichever it picks gets exactly the same payout and the loser's deposit is refunded.
    function test_b_revealRace_sequencerPicksTheWinner_loserLosesNoEth() public {
        uint256 id = createBond(PRINCIPAL);
        address a = hunter;
        address b = other;
        commit(id, a, PROOF, SALT); // `a` committed first
        skip(1);
        commit(id, b, PROOF, SALT);
        skip(MAT);
        uint256 snap = vm.snapshotState();

        for (uint256 order; order < 2; ++order) {
            vm.revertToState(snap);
            (address first, address second) = order == 0 ? (a, b) : (b, a);
            (bool ok,) = _revealTx(id, first, PROOF, SALT);
            assertTrue(ok, "the first included reveal wins, not the first commit");
            bool ok2;
            bytes4 sel;
            (ok2, sel) = _revealTx(id, second, PROOF, SALT);
            assertFalse(ok2);
            assertEq(sel, IPopperRegistry.NotSlashable.selector);
            _assertSplit(first);
            assertEq(_sc(second), 0);
            bytes32 hs = reg.commitHashOf(id, second, digestOf(PROOF, SALT), SALT);
            reg.resolveCommit(id, second, hs);
            assertEq(_ec(second), DEP, "the beaten hunter keeps its deposit");
            assertEq(_ec(first), DEP);
        }
    }

    // ================================================================== (c) delay / censorship past REVEAL_WINDOW

    /// @dev A7. Reveal at the deadline second is fine; if the ordering authority (or an outage) pushes it one second
    ///      past, it is refused and the deposit is burned by anyone, including the censor.
    ///
    ///      RESIDUAL, NOT DEFENDED: nothing on chain can tell censorship from absence. A reveal delayed beyond
    ///      `committedAt + COMMIT_MATURITY + REVEAL_WINDOW` costs the hunter the deposit (burned, D10: the censor
    ///      gains nothing) and time; it is not theft, because the bond is untouched and the same proof works with a
    ///      fresh commit. `REVEAL_WINDOW` must exceed the host chain's forced-inclusion delay plus maturity plus
    ///      margin (A7), and a longer window would not help against ordering-authority proof theft (see (f)).
    function test_c_revealCensoredPastWindow_depositBurned_bondUntouched_freshCommitStillWins() public {
        uint256 id = createBond(PRINCIPAL);
        uint256 t0 = block.timestamp;
        bytes32 h = commit(id, hunter, PROOF, SALT);
        uint256 d = t0 + MAT + WIN;
        uint256 snap = vm.snapshotState();

        vm.warp(d); // delayed by the entire window: still the last valid second
        (bool ok,) = _revealTx(id, hunter, PROOF, SALT);
        assertTrue(ok);
        assertEq(uint8(stateOf(id)), uint8(IPopperRegistry.BondState.FALSIFIED));

        vm.revertToState(snap);
        vm.warp(d + 1); // one second more
        bytes4 sel;
        (ok, sel) = _revealTx(id, hunter, PROOF, SALT);
        assertFalse(ok);
        assertEq(sel, IPopperRegistry.RevealWindowClosed.selector);
        assertEq(uint8(stateOf(id)), uint8(IPopperRegistry.BondState.ACTIVE), "the bond is untouched");
        assertFalse(reg.isChallenged(id));

        // the censor itself can trigger the forfeiture; it profits nothing
        (ok,) = _resolveTx(sequencer, id, hunter, h);
        assertTrue(ok);
        assertEq(_ec(BURN), DEP, "forfeited deposit is burned (D10)");
        assertEq(_ec(sequencer), 0);
        assertEq(_ec(claimant), 0);
        assertEq(_ec(sink), 0);
        assertEq(_ec(hunter), 0, "the hunter lost its deposit");

        // the loss is bounded to the deposit: start over with the same proof and a fresh salt
        commit(id, hunter, PROOF, SALT2);
        skip(MAT);
        reveal(id, hunter, PROOF, SALT2);
        _assertSplit(hunter);
    }

    /// @dev For ANY inclusion time `at` (seconds after the commit): CommitNotMature before maturity, success through
    ///      the deadline inclusive, RevealWindowClosed after it. Nothing else decides the reveal's fate.
    function testFuzz_c_inclusionTime_revealValidIffInsideTheCommitsWindow(uint256 atRaw) public {
        uint256 at = bound(atRaw, 0, MAT + 2 * WIN);
        uint256 id = createBond(PRINCIPAL);
        uint256 t0 = block.timestamp;
        commit(id, hunter, PROOF, SALT);
        vm.warp(t0 + at);
        (bool ok, bytes4 sel) = _revealTx(id, hunter, PROOF, SALT);
        if (at < MAT) {
            assertFalse(ok);
            assertEq(sel, IPopperRegistry.CommitNotMature.selector);
        } else if (at <= MAT + WIN) {
            assertTrue(ok);
            _assertSplit(hunter);
        } else {
            assertFalse(ok);
            assertEq(sel, IPopperRegistry.RevealWindowClosed.selector);
            assertEq(uint8(stateOf(id)), uint8(IPopperRegistry.BondState.ACTIVE));
        }
    }

    /// @dev A halt longer than the reveal window AND the commit hold (A5 ii + A7 combined). When the chain restarts
    ///      the first block can order the claimant's `settle` before anything else; the hunter's late reveal is then
    ///      closed (or NotSlashable) and its deposit burned. RESIDUAL, NOT DEFENDED: the contract cannot extend a
    ///      window it cannot see; the hunter's only protection is to reveal early and to commit well before
    ///      `unbondReadyAt`.
    function test_c_haltLongerThanWindowAndHold_claimantExits_hunterLosesDeposit_residual() public {
        (uint256 id, uint256 ready) = _unbonding();
        vm.warp(ready - 2 hours);
        bytes32 h = commit(id, hunter, PROOF, SALT); // held: holdUntil = ready - 2h + MAT + WIN
        uint256 d = ready - 2 hours + MAT + WIN;
        assertEq(reg.getBond(id).holdUntil, d);

        vm.warp(d + 1 days); // nothing was included for more than a day; both the window and the hold lapsed
        uint256 snap = vm.snapshotState();
        for (uint256 order; order < 2; ++order) {
            vm.revertToState(snap);
            bool ok;
            bytes4 sel;
            if (order == 0) {
                (ok,) = _settleTx(claimant, id);
                assertTrue(ok);
                (ok, sel) = _revealTx(id, hunter, PROOF, SALT);
                assertFalse(ok);
                assertEq(sel, IPopperRegistry.NotSlashable.selector);
            } else {
                (ok, sel) = _revealTx(id, hunter, PROOF, SALT);
                assertFalse(ok);
                assertEq(sel, IPopperRegistry.RevealWindowClosed.selector);
                (ok,) = _settleTx(claimant, id);
                assertTrue(ok);
            }
            assertEq(_sc(claimant), SHARES, "the claimant exits with everything");
            assertEq(_sc(hunter), 0);
            reg.resolveCommit(id, hunter, h);
            assertEq(_ec(BURN), DEP, "closedAt > deadline: burned, not refunded");
            assertEq(_ec(hunter), 0);
        }
    }

    // ================================================================== (d) commit griefing / spam

    function _spammer(uint256 i) internal pure returns (address) {
        return address(uint160(0xA11CE000 + i));
    }

    function _spam(uint256 id, uint256 i) internal returns (bool ok) {
        address s = _spammer(i);
        vm.deal(s, 1 ether);
        (ok,) = _tx(
            s,
            reg.getBond(id).commitDepositWei,
            abi.encodeCall(IPopperRegistry.commitChallenge, (id, keccak256(abi.encode("junk", i))))
        );
    }

    /// @dev 120 spam commits from 120 addresses around the hunter's commit, plus copies of its hash. The hunter
    ///      still reveals at maturity and gets the exact payout; the claimant is not locked (it can still start
    ///      unbonding); spam deposits are refunded because the bond closes inside their windows.
    function test_d_spam_cannotBlockAValidReveal_cannotLockTheBond() public {
        uint256 id = createBond(PRINCIPAL);
        uint256 n = 120;
        bytes32 hH = reg.commitHashOf(id, hunter, digestOf(PROOF, SALT), SALT);
        for (uint256 i; i < n; ++i) {
            assertTrue(_spam(id, i));
            if (i == n / 2) commit(id, hunter, PROOF, SALT);
            if (i % 12 == 0) {
                // copies of the hunter's pending commit hash from other addresses (separate keys)
                (bool ok,) = _tx(_spammer(i), DEP, abi.encodeCall(IPopperRegistry.commitChallenge, (id, hH)));
                assertTrue(ok);
            }
            skip(3);
        }
        assertTrue(reg.isChallenged(id));
        skip(MAT); // the hunter's commit (made mid-spam) is mature

        // not locked: the claimant can still act on its bond while "challenged"
        vm.prank(claimant);
        reg.initiateUnbond(id);
        assertEq(uint8(stateOf(id)), uint8(IPopperRegistry.BondState.UNBONDING));

        reveal(id, hunter, PROOF, SALT);
        _assertSplit(hunter);
        assertEq(_ec(hunter), DEP);

        // every spam deposit is refundable: the spam bought nothing and (here) cost nothing but gas
        for (uint256 i; i < n; ++i) {
            reg.resolveCommit(id, _spammer(i), keccak256(abi.encode("junk", i)));
            assertEq(_ec(_spammer(i)) % DEP, 0);
        }
        // conservation: the registry holds exactly the credited ETH
        uint256 credits = _ec(hunter) + _ec(BURN);
        for (uint256 i; i < n; ++i) {
            credits += _ec(_spammer(i));
            if (i % 12 == 0) {
                reg.resolveCommit(id, _spammer(i), hH);
                credits += DEP;
            }
        }
        assertEq(address(reg).balance, credits);
    }

    /// @dev The reveal does a constant amount of work whatever the pile of other commits: gas with 200 spam commits on
    ///      the bond equals gas with none (within noise), so spam cannot price a reveal out of a block.
    function test_d_spam_doesNotChangeRevealGas() public {
        uint256 id = createBond(PRINCIPAL);
        uint256 snap = vm.snapshotState();

        commit(id, hunter, PROOF, SALT);
        skip(MAT);
        uint256 g0 = gasleft();
        reveal(id, hunter, PROOF, SALT);
        uint256 clean = g0 - gasleft();

        vm.revertToState(snap);
        for (uint256 i; i < 200; ++i) {
            assertTrue(_spam(id, i));
        }
        commit(id, hunter, PROOF, SALT);
        skip(MAT);
        g0 = gasleft();
        reveal(id, hunter, PROOF, SALT);
        uint256 spammed = g0 - gasleft();

        assertApproxEqAbs(spammed, clean, 3_000, "reveal gas is independent of the number of commits");
    }

    /// @dev Spam costs the attacker deposits: if the bond survives the window, every unrevealed deposit is burned
    ///      (credited to the dead address, withdrawable by nobody). Neither the claimant, the sink, the sequencer
    ///      nor any other party is paid for griefing.
    function test_d_spam_costsDepositsThatAreBurnedOnForfeit_nobodyProfits() public {
        uint256 id = createBond(PRINCIPAL);
        uint256 n = 40;
        uint256 total;
        for (uint256 i; i < n; ++i) {
            assertTrue(_spam(id, i));
            total += DEP;
            skip(1 hours);
        }
        assertEq(address(reg).balance, total);
        skip(MAT + WIN + 1); // every window has closed; nobody revealed

        for (uint256 i; i < n; ++i) {
            // anyone (here the sequencer) can settle the forfeiture
            (bool ok,) = _resolveTx(sequencer, id, _spammer(i), keccak256(abi.encode("junk", i)));
            assertTrue(ok);
            assertEq(_ec(_spammer(i)), 0, "a spammer is never repaid");
        }
        assertEq(_ec(BURN), total, "all forfeited deposits are burned");
        assertEq(_ec(sequencer) + _ec(claimant) + _ec(sink) + _ec(hunter), 0);
        assertEq(address(reg).balance, total, "the burn credit is real ETH that no one can withdraw");
        vm.expectRevert(IPopperRegistry.InsufficientCredit.selector);
        vm.prank(sequencer);
        reg.withdrawEth(sequencer, 1);
        assertEq(uint8(stateOf(id)), uint8(IPopperRegistry.BondState.ACTIVE), "the bond never noticed");
    }

    /// @dev Pinning cost (D16): delaying the claimant's exit by (almost) one extra window costs exactly ONE deposit,
    ///      burned; a hundred more commits cost a hundred more deposits and buy zero extra seconds.
    function test_d_pinCost_oneDepositBuysOneWindow_moreSpamBuysNothing() public {
        (uint256 id, uint256 ready) = _unbonding();
        vm.warp(ready - 1);
        assertTrue(_spam(id, 0)); // the single pinning commit
        uint256 pinned = reg.getBond(id).holdUntil;
        assertEq(pinned, ready - 1 + MAT + WIN);

        for (uint256 i = 1; i <= 100; ++i) {
            vm.warp(ready - 1 + (i % 2)); // same second and the next second (no longer before the timelock)
            assertTrue(_spam(id, i));
        }
        assertEq(reg.getBond(id).holdUntil, pinned, "a hundred more deposits extend nothing");

        vm.warp(pinned + 1);
        reg.settle(id);
        assertEq(uint8(stateOf(id)), uint8(IPopperRegistry.BondState.WITHDRAWN));
        assertEq(pinned + 1 - (ready + 1), MAT + WIN - 1, "extra delay is at most one window less a second");
        reg.resolveCommit(id, _spammer(0), keccak256(abi.encode("junk", uint256(0))));
        assertEq(_ec(BURN), DEP, "the pinning deposit is burned: the closing second is past its deadline");
    }

    /// @dev Fuzz: whatever random spam (count, timing, duplicates) precedes the reveal, a valid mature commit wins.
    function testFuzz_d_spamAnywhereBeforeReveal_validRevealAlwaysWins(uint8 nRaw, uint256 seed) public {
        uint256 id = createBond(PRINCIPAL);
        uint256 n = bound(nRaw, 0, 40);
        uint256 hunterAt = uint256(keccak256(abi.encode(seed, "at"))) % (n + 1);
        for (uint256 i; i <= n; ++i) {
            if (i == hunterAt) commit(id, hunter, PROOF, SALT);
            if (i < n) {
                uint256 who = uint256(keccak256(abi.encode(seed, i))) % 8; // few addresses: duplicates revert, fine
                address s = _spammer(who);
                vm.deal(s, 1 ether);
                _tx(
                    s,
                    DEP,
                    abi.encodeCall(
                        IPopperRegistry.commitChallenge,
                        (id, keccak256(abi.encode("junk", uint256(keccak256(abi.encode(seed, i, "h"))) % 4)))
                    )
                );
            }
            skip(uint256(keccak256(abi.encode(seed, i, "dt"))) % 90);
        }
        // the hunter committed at hunterAt; reveal as soon as it matured (never later than the window)
        uint256 matured = reg.getCommit(hunter, reg.commitHashOf(id, hunter, digestOf(PROOF, SALT), SALT))
            .committedAt + MAT;
        if (block.timestamp < matured) vm.warp(matured);
        (bool ok,) = _revealTx(id, hunter, PROOF, SALT);
        assertTrue(ok, "no spam pattern can stop a valid mature reveal");
        _assertSplit(hunter);
    }

    // ================================================================== (e) exploit-and-claim bundling

    function _subjectBond(MockSubject s, OnChainInvariantFalsifier inv, uint16 tranche)
        internal
        returns (uint256 id)
    {
        IPopperRegistry.CreateParams memory p = paramsFor(address(vault), address(inv), PRINCIPAL);
        p.claimParams = abi.encode(
            address(s), address(s).codehash, abi.encodeWithSignature("reserves()"), inv.OP_GTE(), 1_000_000
        );
        p.trancheBps = tranche;
        id = createFor(address(usd), p);
    }

    /// @dev A hunter that commits first, waits out maturity, then in ONE transaction exploits the subject, reveals and
    ///      pulls the payout to itself. Exact accounting: the whole bond is split once into hunter / sink / burn, the
    ///      bundler ends holding precisely the hunter shares in the vault and its commit deposit round-trips.
    ///
    ///      Design A4(2): the bond does not protect the subject, it prices silence. The bundler's take is the bond's
    ///      full value, which is the prize an attacker of the claimed asset can see in advance (prize effect).
    function test_e_bundledExploitRevealAndWithdraw_oneTx_exactConservation() public {
        MockSubject s = new MockSubject();
        OnChainInvariantFalsifier inv = new OnChainInvariantFalsifier();
        uint256 id = _subjectBond(s, inv, 1500);
        ExploitBundler bundler = new ExploitBundler(reg);
        vm.deal(address(bundler), 1 ether);

        bytes memory proof = ""; // the invariant verifier ignores the proof; the commitment still binds the bundler
        bytes32 h = reg.commitHashOf(id, address(bundler), digestOf(proof, SALT), SALT);
        bundler.commit{value: DEP}(id, h);
        uint256 ethBefore = address(bundler).balance + DEP;
        skip(MAT);

        // nothing is falsified yet: the subject is healthy, so a reveal now is refused and changes nothing
        vm.expectRevert(IPopperRegistry.NotFalsified.selector);
        vm.prank(address(bundler));
        reg.revealAndFalsify(id, proof, SALT);
        assertEq(uint8(stateOf(id)), uint8(IPopperRegistry.BondState.ACTIVE));

        (uint256 gotShares, uint256 gotEth) = bundler.run(s, id, proof, SALT, address(vault), false);

        uint256 tranche = SHARES * 1500 / 10_000;
        assertEq(gotShares, SHARES - FEE - tranche, "hunter payout = bond - 3% fee - burned tranche");
        assertEq(gotEth, DEP, "the commit deposit is refunded in the same tx");
        assertEq(
            vault.balanceOf(address(bundler)), gotShares, "payout really left the registry in the same tx"
        );
        assertEq(address(bundler).balance, ethBefore, "ETH round-trips exactly");
        assertEq(_sc(address(bundler)), 0);
        assertEq(_sc(sink), FEE);
        assertEq(_sc(BURN), tranche);
        assertEq(_sc(claimant), 0);
        assertEq(vault.balanceOf(address(reg)), FEE + tranche, "registry keeps only the unpulled credits");
        assertEq(gotShares + FEE + tranche, SHARES, "nothing created, nothing lost");
        assertEq(address(reg).balance, 0, "no ETH left behind");
        assertEq(s.reserves(), 0, "and the subject was in fact drained");
        assertEq(uint8(stateOf(id)), uint8(IPopperRegistry.BondState.FALSIFIED));
        assertEq(reg.getBond(id).shares, 0);
    }

    /// @dev Flash-flip: the exploit is undone inside the same transaction. The claim ("reserves >= 1e6") is
    ///      true again after the tx, yet the falsification is final. Pins the documented `flipContestable` caveat
    ///      (design section 9): a current-block spot predicate proves nothing about history.
    function test_e_flashFlip_exploitUndoneInSameTx_falsificationStaysFinal() public {
        MockSubject s = new MockSubject();
        OnChainInvariantFalsifier inv = new OnChainInvariantFalsifier();
        uint256 id = _subjectBond(s, inv, 0);
        ExploitBundler bundler = new ExploitBundler(reg);
        vm.deal(address(bundler), 1 ether);
        bytes32 h = reg.commitHashOf(id, address(bundler), digestOf("", SALT), SALT);
        bundler.commit{value: DEP}(id, h);
        skip(MAT);

        (uint256 gotShares,) = bundler.run(s, id, "", SALT, address(vault), true);
        assertEq(s.reserves(), 1_000_000, "the subject is healthy again after the transaction");
        bytes memory cp = reg.getBond(id).claimParams;
        assertFalse(inv.isFalsified(cp, ""), "re-checking the claim now says 'not falsified'");
        assertEq(
            uint8(stateOf(id)), uint8(IPopperRegistry.BondState.FALSIFIED), "yet the bond is closed for good"
        );
        assertEq(gotShares, SHARES - FEE);
        // and the claimant cannot undo it
        vm.expectRevert(IPopperRegistry.WrongState.selector);
        vm.prank(claimant);
        reg.initiateUnbond(id);
    }

    /// @dev Claimant-as-hunter (self-falsify, design D12 / section 9). The claimant commits and reveals on its own
    ///      bond with a tranche. Everything is accounted exactly once; the claimant ends with strictly fewer shares
    ///      than it deposited (it pays the 3% fee and the burned tranche) and its ETH deposit round-trips.
    function test_e_claimantAsHunter_selfSlash_exactConservation_neverMoreThanPrincipal() public {
        IPopperRegistry.CreateParams memory p = hpParams(address(vault), PRINCIPAL);
        p.trancheBps = 1000;
        uint256 id = createFor(address(usd), p);
        uint256 ethBefore = claimant.balance;

        bytes32 h = commit(id, claimant, PROOF, SALT);
        skip(MAT);
        reveal(id, claimant, PROOF, SALT);
        assertEq(reg.getCommit(claimant, h).committedAt, 0);

        uint256 tranche = SHARES * 1000 / 10_000;
        assertEq(_sc(claimant), SHARES - FEE - tranche);
        assertEq(_sc(sink), FEE);
        assertEq(_sc(BURN), tranche);
        assertEq(_sc(claimant) + _sc(sink) + _sc(BURN), SHARES, "exact: all shares, once");

        vm.startPrank(claimant);
        reg.withdrawShares(address(vault), claimant, _sc(claimant));
        reg.withdrawEth(claimant, _ec(claimant));
        vm.stopPrank();
        assertEq(claimant.balance, ethBefore, "commit deposit is a pure round trip");
        uint256 backInAssets = vault.convertToAssets(vault.balanceOf(claimant));
        assertLt(backInAssets, PRINCIPAL, "self-slashing always loses money");
        assertEq(PRINCIPAL - backInAssets, PRINCIPAL * 1300 / 10_000, "loss = 3% fee + 10% burned tranche");
    }

    /// @dev Fuzz of the same path with yield, harvests and any tranche: shares in the system are conserved exactly
    ///      (claimant + sink + burn == what the registry received), and the claimant never ends with more shares
    ///      than it deposited nor with more value than principal when the vault earned nothing.
    function testFuzz_e_claimantSelfSlash_conservation(
        uint256 principalRaw,
        uint16 trancheRaw,
        uint256 yieldRaw,
        bool harvestFirst,
        uint32 waitRaw
    ) public {
        uint256 principal = bound(principalRaw, 1e4, 1e15);
        IPopperRegistry.CreateParams memory p = hpParams(address(vault), principal);
        p.trancheBps = trancheRaw % 1501;
        uint256 id = createFor(address(usd), p);
        uint256 deposited = vault.balanceOf(address(reg));
        assertEq(deposited, reg.getBond(id).shares);

        uint256 yield_ = bound(yieldRaw, 0, principal * 2);
        skip(1 days + (waitRaw % 60 days));
        if (yield_ != 0) vault.simulateYield(yield_);
        if (harvestFirst) {
            vm.prank(claimant);
            try reg.harvestYield(id) {} catch {} // NothingToHarvest is a legitimate outcome
        }
        uint256 harvested = _sc(claimant);

        commit(id, claimant, PROOF, SALT);
        skip(MAT);
        reveal(id, claimant, PROOF, SALT);

        uint256 total = _sc(claimant); // harvested + hunter payout, both credited to the claimant
        assertGe(total, harvested);
        assertEq(total + _sc(sink) + _sc(BURN), deposited, "conservation: nothing created, nothing lost");
        assertLe(total, deposited, "the claimant cannot end with more shares than it deposited");
        if (yield_ == 0) {
            assertLe(vault.convertToAssets(total), principal, "no yield: never more than principal");
            if (deposited >= 34) assertLt(total, deposited, "the slash fee is never zero for a real bond");
        }
    }

    // ================================================================== (f) A5(i): proof theft by the ordering authority

    function _canaryBond()
        internal
        returns (uint256 id, CanaryPreimageFalsifier canary, bytes memory secret)
    {
        canary = new CanaryPreimageFalsifier();
        secret = "canary preimage with >=128 bits of entropy: 0x7f3a9c1e5b2d4f60";
        IPopperRegistry.CreateParams memory p = paramsFor(address(vault), address(canary), PRINCIPAL);
        p.claimParams = abi.encode(keccak256(secret));
        id = createFor(address(usd), p);
    }

    /// @dev A mempool observer (it can race by priority fee but cannot hold the hunter's transaction back) sees the
    ///      reveal. The Canary verifier accepts the preimage from ANY caller, so the proof itself is not
    ///      address-bound: the commit-reveal binding (D8) is the only thing standing between the hunter and a
    ///      thief. Against a thief that learns the proof only from the reveal it holds: no commit means NoSuchCommit;
    ///      a fresh commit means CommitNotMature; the hunter's reveal lands and the thief ends with nothing. A thief
    ///      that parks a commit BEFORE seeing the proof is covered by the `standingPrecommit` tests below.
    function test_f_canary_mempoolThief_isDefeatedByTheAddressBoundCommitment() public {
        (uint256 id, CanaryPreimageFalsifier canary, bytes memory secret) = _canaryBond();
        bytes memory cp = reg.getBond(id).claimParams;

        // the proof is NOT address-bound: the verifier says "falsified" for every caller
        vm.prank(thief);
        assertTrue(canary.isFalsified(cp, secret));
        vm.prank(hunter);
        assertTrue(canary.isFalsified(cp, secret));
        vm.prank(address(reg));
        assertTrue(canary.isFalsified(cp, secret));

        commit(id, hunter, secret, SALT);
        skip(MAT); // hunter's reveal broadcast: `secret` and SALT are now visible
        (bool ok, bytes4 sel) = _revealTx(id, thief, secret, SALT);
        assertFalse(ok);
        assertEq(sel, IPopperRegistry.NoSuchCommit.selector, "stolen proof alone is worthless");
        bytes32 hT;
        (ok,, hT) = _commitTx(id, thief, secret, bytes32(uint256(0x7ee1)));
        assertTrue(ok);
        (ok, sel) = _revealTx(id, thief, secret, bytes32(uint256(0x7ee1)));
        assertFalse(ok);
        assertEq(
            sel, IPopperRegistry.CommitNotMature.selector, "the thief's own commit needs its own maturity"
        );

        (ok,) = _revealTx(id, hunter, secret, SALT);
        assertTrue(ok);
        _assertSplit(hunter);
        assertEq(_sc(thief), 0);
        reg.resolveCommit(id, thief, hT);
        assertEq(_ec(thief), DEP, "the thief is refunded: it lost the race, not its deposit");
    }

    /// @dev The four digests a thief with NO secret can compute from public chain data alone, for salt `salt`:
    ///      the `claimParams` word `pub` (== keccak256(secret) for a Canary claim, the pre-fix commit digest) and three
    ///      natural derivations that mix in a salt of its own.
    function _publicGuesses(bytes32 pub, bytes32 salt) internal pure returns (bytes32[4] memory g) {
        g[0] = pub;
        g[1] = keccak256(abi.encodePacked(salt, pub));
        g[2] = keccak256(abi.encode(pub, salt));
        g[3] = keccak256(abi.encodePacked(pub, salt));
    }

    /// @dev Parks one standing commit per public guess for `who` and returns the salts and commit hashes used.
    function _parkStandingCommits(uint256 id, address who, bytes32 pub, bytes32 saltBase)
        internal
        returns (bytes32[4] memory salts, bytes32[4] memory hs)
    {
        for (uint256 i; i < 4; ++i) {
            salts[i] = bytes32(uint256(saltBase) + i);
            hs[i] = reg.commitHashOf(id, who, _publicGuesses(pub, salts[i])[i], salts[i]);
            (bool ok,) = _tx(who, DEP, abi.encodeCall(IPopperRegistry.commitChallenge, (id, hs[i])));
            assertTrue(ok, "the registry cannot tell a blind commit from a real one at commit time");
        }
    }

    /// @dev C1/V1 regression. The thief NEVER learns the secret. The Canary `claimParams` word is public and equals
    ///      keccak256(secret), so before the fix a commit computed from it matured into a reveal of the secret copied
    ///      from the hunter's transaction (zero delay, the hunter loses 97%). The commit now binds
    ///      keccak256(abi.encodePacked(salt, proof)), which cannot be computed without the proof: every standing
    ///      commit the thief can build is unrevealable, the hunter gets the full split, the thief nothing.
    function test_f_canary_standingPrecommit_cannotStealWithoutSecret() public {
        (uint256 id,, bytes memory secret) = _canaryBond();
        bytes32 pub = abi.decode(reg.getBond(id).claimParams, (bytes32)); // public chain data
        assertEq(pub, keccak256(secret), "the public word IS the pre-fix commit digest");

        (bytes32[4] memory salts, bytes32[4] memory hs) =
            _parkStandingCommits(id, thief, pub, bytes32(uint256(0x7ee100)));
        skip(1 hours); // the standing commits are long mature
        commit(id, hunter, secret, SALT);
        skip(MAT); // the hunter's reveal is broadcast: `secret` is public from here on

        for (uint256 i; i < 4; ++i) {
            (bool ok, bytes4 sel) = _revealTx(id, thief, secret, salts[i]); // ordered first, zero delay
            assertFalse(ok, "a standing commit built from public data must not reveal");
            assertEq(sel, IPopperRegistry.NoSuchCommit.selector);
        }
        assertEq(uint8(stateOf(id)), uint8(IPopperRegistry.BondState.ACTIVE), "nothing moved");

        reveal(id, hunter, secret, SALT);
        _assertSplit(hunter);
        assertEq(_sc(thief), 0, "the thief never held a share credit");
        assertEq(_ec(hunter), DEP, "the hunter's deposit is refunded on reveal");
        for (uint256 i; i < 4; ++i) {
            reg.resolveCommit(id, thief, hs[i]); // bond closed inside the window: refundable, burn-free
        }
        assertEq(_ec(thief), 4 * DEP, "the blind commits cost the thief only gas");
    }

    /// @dev Mirror variant (V1): thief and hunter commit in the SAME block, the thief from public data. After maturity
    ///      the hunter's reveal is in the mempool; the thief copies the secret and is ordered first. Before the fix
    ///      that reveal matched the thief's commit and stole the bond; now it reverts and the hunter's lands.
    function test_f_canary_sameBlockMirrorCommit_cannotStealWithoutSecret() public {
        (uint256 id,, bytes memory secret) = _canaryBond();
        bytes32 pub = abi.decode(reg.getBond(id).claimParams, (bytes32));

        commit(id, hunter, secret, SALT);
        (bytes32[4] memory salts, bytes32[4] memory hs) =
            _parkStandingCommits(id, thief, pub, bytes32(uint256(0x7ee200))); // same second as the hunter
        skip(MAT); // both commits mature at the same instant

        for (uint256 i; i < 4; ++i) {
            (bool ok, bytes4 sel) = _revealTx(id, thief, secret, salts[i]);
            assertFalse(ok);
            assertEq(sel, IPopperRegistry.NoSuchCommit.selector, "same-block mirror commit is unrevealable");
        }
        reveal(id, hunter, secret, SALT);
        _assertSplit(hunter);
        assertEq(_sc(thief), 0);
        for (uint256 i; i < 4; ++i) {
            reg.resolveCommit(id, thief, hs[i]);
        }
        assertEq(_ec(thief), 4 * DEP);
    }

    /// @dev "Standing commit parked before the secret leaks" (V1). The thief parks blind commits at t0; later the
    ///      secret becomes public by any route (a leak, a hunter's reveal) and the thief now KNOWS it. The standing
    ///      commits are still worthless: it cannot reveal at once, it must commit again like anyone else, and then it
    ///      is a plain, equal race with the hunter that committed at the same moment: no advantage from parking.
    function test_f_canary_standingCommit_secretLeaksLater_thiefHasNoHeadStart() public {
        (uint256 id,, bytes memory secret) = _canaryBond();
        bytes32 pub = abi.decode(reg.getBond(id).claimParams, (bytes32));
        (bytes32[4] memory salts,) = _parkStandingCommits(id, thief, pub, bytes32(uint256(0x7ee300)));
        skip(6 hours); // the secret leaks now; the standing commits have been mature for hours

        for (uint256 i; i < 4; ++i) {
            (bool bok, bytes4 bsel) = _revealTx(id, thief, secret, salts[i]);
            assertFalse(bok);
            assertEq(
                bsel,
                IPopperRegistry.NoSuchCommit.selector,
                "knowing the secret now does not revive a blind commit"
            );
        }

        // from the leak on the thief is an ordinary hunter: same maturity as the hunter that commits with it
        commit(id, hunter, secret, SALT);
        (bool cok,, bytes32 hT) = _commitTx(id, thief, secret, SALT2);
        assertTrue(cok);
        (bool ok, bytes4 sel) = _revealTx(id, thief, secret, SALT2);
        assertFalse(ok);
        assertEq(sel, IPopperRegistry.CommitNotMature.selector, "no instant reveal after the leak");
        skip(MAT);
        reveal(id, hunter, secret, SALT); // ordering is the only difference now; here the hunter is first
        _assertSplit(hunter);
        assertEq(_sc(thief), 0);
        reg.resolveCommit(id, thief, hT);
        assertEq(_ec(thief), DEP);
    }

    /// @dev C1/V1 fuzz: whatever digest the thief builds from the public `claimParams` word and whatever salt it
    ///      picks (including an arbitrary 32-byte word), a standing pre-commit never reveals, at any delay inside the
    ///      hunter's window, and the hunter is always paid in full.
    function testFuzz_f_canary_preCommittedThiefNeverWins(uint256 delayRaw, uint256 variant, bytes32 salt)
        public
    {
        uint256 delay = bound(delayRaw, 0, WIN); // any reveal time inside the hunter's window
        (uint256 id,, bytes memory secret) = _canaryBond();
        bytes32 pub = abi.decode(reg.getBond(id).claimParams, (bytes32));
        bytes32[4] memory g = _publicGuesses(pub, salt);
        bytes32 guess = variant % 5 == 4 ? bytes32(variant) : g[variant % 5];
        bytes32 hT = reg.commitHashOf(id, thief, guess, salt);
        (bool ok,) = _tx(thief, DEP, abi.encodeCall(IPopperRegistry.commitChallenge, (id, hT)));
        assertTrue(ok);

        skip(1 hours);
        commit(id, hunter, secret, SALT);
        skip(MAT + delay);
        bytes4 sel;
        (ok, sel) = _revealTx(id, thief, secret, salt);
        assertFalse(ok, "a pre-commit from public data won a reveal");
        assertEq(sel, IPopperRegistry.NoSuchCommit.selector);

        reveal(id, hunter, secret, SALT);
        _assertSplit(hunter);
        assertEq(_sc(thief), 0);
    }

    /// @dev C1 note, pinned: the pre-fix digest `keccak256(proof)` is exactly the public Canary word, and a commit
    ///      posted with it can no longer be revealed by anyone, thief or the honest owner of that stale-format hash.
    function test_f_canary_publicWordIsTheOldDigest_andNoLongerRevealable() public {
        (uint256 id,, bytes memory secret) = _canaryBond();
        bytes32 pub = abi.decode(reg.getBond(id).claimParams, (bytes32));
        assertEq(pub, keccak256(secret));
        bytes32 hOld = reg.commitHashOf(id, hunter, pub, SALT); // old format
        vm.prank(hunter);
        reg.commitChallenge{value: DEP}(id, hOld);
        skip(MAT);
        revealExpectRevert(IPopperRegistry.NoSuchCommit.selector, id, hunter, secret, SALT);
    }

    /// @dev State-only verifier (X-2). OnChainInvariantFalsifier ignores the proof, so there is no secret to blind:
    ///      every hunter's digest is a function of (salt, "") and ANY mature standing commit can race. First mature
    ///      reveal wins (D3); the honest hunter's own commit buys nothing for such claims, because a standing commit
    ///      parked earlier is already mature the moment the subject breaks. DOCUMENTED RESIDUAL (design A5 / flip-
    ///      contestable claims), pinned so the docs cannot drift: the C1/V1 fix does not and cannot cover it.
    function test_f_stateOnlyVerifier_anyMatureStandingCommitWins_hunterCommitBuysNothing() public {
        MockSubject s = new MockSubject();
        OnChainInvariantFalsifier inv = new OnChainInvariantFalsifier();
        uint256 id = _subjectBond(s, inv, 0);

        // the thief parks a standing commit with an EMPTY proof (anything works): nothing to know, nothing to guess
        (bool cok,,) = _commitTx(id, thief, "", SALT2);
        assertTrue(cok);
        skip(1 hours); // mature; the subject is still healthy, so nobody can reveal yet
        (bool rok, bytes4 rsel) = _revealTx(id, thief, "", SALT2);
        assertFalse(rok);
        assertEq(rsel, IPopperRegistry.NotFalsified.selector);

        // the subject breaks (an honest hunter finds it, or it fails on its own); the hunter commits NOW
        s.exploit();
        bytes32 hHunter = commit(id, hunter, "", SALT);
        (rok, rsel) = _revealTx(id, hunter, "", SALT);
        assertFalse(rok);
        assertEq(rsel, IPopperRegistry.CommitNotMature.selector, "the hunter must wait the full maturity");

        // the standing committer reveals immediately, ahead of the hunter by a whole COMMIT_MATURITY
        (rok,) = _revealTx(id, thief, "", SALT2);
        assertTrue(rok, "any mature commit wins a state-only claim");
        _assertSplit(thief);
        assertEq(_sc(hunter), 0, "the hunter's commit bought nothing");

        skip(MAT);
        (rok, rsel) = _revealTx(id, hunter, "", SALT);
        assertFalse(rok);
        assertEq(rsel, IPopperRegistry.NotSlashable.selector);
        reg.resolveCommit(id, hunter, hHunter);
        assertEq(_ec(hunter), DEP, "the beaten hunter's deposit is refunded");
        assertEq(_ec(thief), DEP, "the winner's deposit is refunded on reveal");
    }

    /// @dev RESIDUAL, NOT DEFENDED (research A5 item i, now tested). An ordering authority that reads the hunter's
    ///      reveal, withholds it for COMMIT_MATURITY, commits and matures its own tuple with the stolen proof and
    ///      includes its own reveal first, takes the bond. The first valid reveal wins (D3) and the registry cannot
    ///      tell who saw whose proof. What the contract DOES guarantee, pinned here:
    ///        - the theft needs a delay of at least COMMIT_MATURITY (see the fuzz test below);
    ///        - the thief earns exactly the honest payout (97%), the sink its fee, nothing is created;
    ///        - the beaten hunter loses the bounty but not its ETH (refund, because the bond closed in its window);
    ///        - the thief's own cost is gas plus a deposit that is refunded on its reveal.
    ///      NOT defended: a longer `REVEAL_WINDOW` does not help (the thief's clock is 10 minutes, independent of
    ///      the window); a verifier cannot bind the proof to the revealer because `IFalsifier.isFalsified` receives
    ///      only `(claimParams, proof)`; privacy features (hidden commits, time-lock encryption) are rejected for the
    ///      core (research R1, R14). Mitigation lives outside the core: the client reveals as soon as the commit
    ///      matures, and forced-inclusion paths are used for the commit only (the reveal would publish the proof).
    function test_f_canary_orderingAuthority_withholdsRevealForMaturity_stealsTheBond_residual() public {
        (uint256 id,, bytes memory secret) = _canaryBond();
        bytes32 hHunter = commit(id, hunter, secret, SALT);
        skip(MAT); // t_r: the hunter's reveal reaches the sequencer, which holds it back
        uint256 sequencerEth = sequencer.balance;
        uint256 hunterEth = hunter.balance;

        (bool ok,, bytes32 hSeq) = _commitTx(id, sequencer, secret, SALT2); // same second, own address
        assertTrue(ok);
        skip(MAT); // the sequencer's commit matures; the hunter's tx is still "in flight"

        (ok,) = _revealTx(id, sequencer, secret, SALT2); // included first
        assertTrue(ok, "the first valid reveal wins");
        bytes4 sel;
        (ok, sel) = _revealTx(id, hunter, secret, SALT); // the withheld transaction is finally included
        assertFalse(ok);
        assertEq(sel, IPopperRegistry.NotSlashable.selector);

        // pinned balances
        _assertSplit(sequencer);
        assertEq(_sc(hunter), 0, "the hunter gets nothing of the bond");
        assertEq(reg.getCommit(sequencer, hSeq).committedAt, 0);
        reg.resolveCommit(id, hunter, hHunter);
        assertEq(_ec(hunter), DEP, "the hunter's deposit comes back (bond closed inside its window)");
        vm.prank(hunter);
        reg.withdrawEth(hunter, DEP);
        assertEq(hunter.balance, hunterEth + DEP);
        uint256 seqCredit = _ec(sequencer); // read BEFORE pranking: a prank is consumed by the next external call
        vm.prank(sequencer);
        reg.withdrawEth(sequencer, seqCredit);
        assertEq(
            sequencer.balance, sequencerEth, "the thief's deposit round-trips: the theft cost it only gas"
        );
    }

    /// @dev Oracle for the theft: the hunter's reveal is broadcast at maturity `t_r` and included `delay` seconds
    ///      later; the thief (the ordering authority) SEES the proof only from that reveal, so it can commit no
    ///      earlier than `t_r`, and reveals first once its own commit matures. The thief wins iff
    ///      `delay >= COMMIT_MATURITY`. Below that the hunter lands first and the thief is refunded; the contract never
    ///      lets a thief that learned the proof from the reveal win faster than its own maturity. A thief that commits
    ///      BEFORE `t_r` has no proof to blind its digest with and never wins at any delay (see
    ///      `testFuzz_f_canary_preCommittedThiefNeverWins`); a state-only verifier is the documented exception.
    function testFuzz_f_theftNeedsADelayOfAtLeastMaturity(uint256 delayRaw) public {
        uint256 delay = bound(delayRaw, 0, MAT + WIN);
        (uint256 id,, bytes memory secret) = _canaryBond();
        bytes32 hHunter = commit(id, hunter, secret, SALT);
        skip(MAT); // t_r
        uint256 tr = block.timestamp;
        (bool ok,, bytes32 hSeq) = _commitTx(id, sequencer, secret, SALT2);
        assertTrue(ok);

        bool thiefWins = delay >= MAT;
        if (thiefWins) {
            vm.warp(tr + MAT);
            (ok,) = _revealTx(id, sequencer, secret, SALT2); // ordered before the hunter's withheld reveal
            assertTrue(ok);
            vm.warp(tr + delay);
            bytes4 sel;
            (ok, sel) = _revealTx(id, hunter, secret, SALT);
            assertFalse(ok);
            assertEq(sel, IPopperRegistry.NotSlashable.selector);
            _assertSplit(sequencer);
            reg.resolveCommit(id, hunter, hHunter);
            assertEq(_ec(hunter), DEP, "the loser's ETH is safe");
        } else {
            vm.warp(tr + delay);
            (ok,) = _revealTx(id, hunter, secret, SALT);
            assertTrue(ok, "a thief that saw the proof at t_r cannot beat a delay below maturity");
            vm.warp(tr + MAT);
            bytes4 sel;
            (ok, sel) = _revealTx(id, sequencer, secret, SALT2);
            assertFalse(ok);
            assertEq(sel, IPopperRegistry.NotSlashable.selector);
            _assertSplit(hunter);
            reg.resolveCommit(id, sequencer, hSeq);
            assertEq(_ec(sequencer), DEP);
        }
    }
}
