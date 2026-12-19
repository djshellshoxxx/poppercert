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
import {proofDigest} from "../Base.t.sol";
import {AdvBase} from "../mocks/adv/AdvHelpers.sol";
import {AdvVault} from "../mocks/adv/AdvVault.sol";
import {FailMode} from "../mocks/adv/Misbehave.sol";
import {Ghost, IVaultLike} from "./Ghost.sol";
import {PopperHandler} from "./Handler.sol";

/*//////////////////////////////////////////////////////////////////////////
  Thesis-style properties (research A6(c); design sections 7, 8, 11c).

  The existing campaign (Registry.Invariant.t.sol) proves the registry equals an oracle model field by field. This
  file adds the properties a reader of the protocol's thesis would state as lemmas, each formulated WITHOUT copying
  numbers out of the registry or the ghost:

    TH1  ledger conservation       every share token: balance - donations == sum(bond shares) + sum(share credits);
                                   ETH: balance - donations == sum(ETH credits) + sum(live commit deposits)
    TH2  no theft                  (flow form, after EVERY handler step) principal leaves a live bond only into the
                                   sink (fee), the claimant (harvest/settle) or, on a valid reveal by the address
                                   bound in a matured, in-window commit, into {that hunter, sink fee, burn tranche};
                                   a bystander or attacker account is never credited. (level form, after every
                                   step) no account's total claim exceeds what the oracle model allows
    TH3  liveness of falsification a valid mature commit + reveal inside the window ALWAYS succeeds, whatever the
                                   other actors did earlier, with the exact payout (handler action + invariant)
    TH4  commit commutativity      the bond-level state after two hunters' commits does not depend on their order,
                                   and with both matured the first valid reveal wins, whatever the commit order
    TH5  sequencer theft           a thief needs the proof AND a delay >= COMMIT_MATURITY: a standing pre-commit built
                                   from public data only (the claimParams word and salt-derived guesses) never
                                   wins; the loser of any race keeps its ETH (the documented residual A5(i), a
                                   thief that sees the proof and withholds it for maturity, is asserted, not hidden)
    TH6  terminal finality and legal transitions, in flow form

  TH3's interleavings reach the exact seconds of the D16 hold boundary only by chance (a random clock, random
  commit times). The deterministic counterpart, which pins every boundary second against literals and kills every
  hold, reveal-window and refund/burn comparison mutant on every run (two state-equivalent `>` to `>=` mutants
  excepted, see its header), is test/Registry.HoldBoundary.t.sol.

  TH3 to TH5 are SNAPSHOT-NEUTRAL probes: they run the scenario on the live campaign state, record the verdict in
  memory, and `revertToState` before returning, so the oracle model in `Ghost` stays in sync and the original
  invariants still apply unchanged to the same campaign.
//////////////////////////////////////////////////////////////////////////*/

/// @dev Wraps the existing `PopperHandler` (untouched). Every base action is forwarded, bracketed by a before / after
///      observation of the registry that checks TH2 and TH6 in flow form; three extra probe actions run TH3 to TH5.
contract ThesisHandler is Test {
    uint256 internal constant MAT = 10 minutes;
    uint256 internal constant WIN = 24 hours;
    uint256 internal constant BPS = 10_000;
    uint256 internal constant SLASH_FEE_BPS = 300;
    address internal constant BURN = 0x000000000000000000000000000000000000dEaD;

    // attacker / probe accounts: outside every account the base campaign uses
    address public constant PX = address(uint160(uint256(keccak256("thesis/probe/x"))));
    address public constant PY = address(uint160(uint256(keccak256("thesis/probe/y"))));
    address public constant THIEF = address(uint160(uint256(keccak256("thesis/thief"))));
    address public constant SEQ = address(uint160(uint256(keccak256("thesis/sequencer"))));

    uint8 internal constant ST_ACTIVE = 1;
    uint8 internal constant ST_UNBONDING = 2;
    uint8 internal constant ST_FALSIFIED = 3;
    uint8 internal constant ST_WITHDRAWN = 4;

    PopperHandler public immutable base;
    PopperRegistry public immutable reg;
    ToggleVault public immutable vaultA;
    MockVault public immutable vaultB;
    address public immutable sink;

    // account table: [0..2] claimants, [3..5] hunters, [6] other, [7] sink, [8] burn, [9..12] attackers/probes
    address[13] internal ac;

    uint256 public violations;
    string public firstViolation;
    mapping(bytes32 => uint256) public hits;

    constructor(PopperHandler base_) {
        base = base_;
        reg = base_.reg();
        vaultA = base_.vaultA();
        vaultB = base_.vaultB();
        sink = base_.sink();
        for (uint256 i; i < 3; ++i) {
            ac[i] = base_.claimants(i);
            ac[3 + i] = base_.hunters(i);
        }
        ac[6] = base_.other();
        ac[7] = base_.sink();
        ac[8] = BURN;
        ac[9] = THIEF;
        ac[10] = SEQ;
        ac[11] = PX;
        ac[12] = PY;
    }

    function accounts() external view returns (address[13] memory) {
        return ac;
    }

    function _fail(string memory m) internal {
        if (violations++ == 0) firstViolation = m;
    }

    function _hit(bytes32 n) internal {
        hits[n]++;
    }

    function _vaults() internal view returns (address[2] memory v) {
        v[0] = address(vaultA);
        v[1] = address(vaultB);
    }

    function _proof(uint256 id) internal pure returns (bytes memory) {
        return abi.encodePacked("black swan #", id); // the base handler's proof for bond `id`
    }

    function _slashable(IPopperRegistry.BondState st) internal pure returns (bool) {
        return st == IPopperRegistry.BondState.ACTIVE || st == IPopperRegistry.BondState.UNBONDING;
    }

    /*//////////////////////////////////////////////////////////////
                 FLOW-FORM OBSERVER (TH2, TH6) AND FORWARDERS
    //////////////////////////////////////////////////////////////*/

    struct Snap {
        uint256 n; // bonds
        uint8[] st;
        uint256[] sh;
        uint256[] pr; // principalAssets
        uint256[] ba; // baselineAssets
        uint256[13][2] sc; // share credits [vault][account]
        uint256[13] ec; // ETH credits
        uint256[2] bal; // registry balance of each share token
        uint256[2] don; // share donations so far
        uint256 nc; // commit records
        bool[] live; // record live before the step
    }

    function _snap() internal view returns (Snap memory s) {
        s.n = reg.bondCount();
        s.st = new uint8[](s.n);
        s.sh = new uint256[](s.n);
        s.pr = new uint256[](s.n);
        s.ba = new uint256[](s.n);
        for (uint256 i; i < s.n; ++i) {
            IPopperRegistry.Bond memory b = reg.getBond(i + 1);
            s.st[i] = uint8(b.state);
            s.sh[i] = b.shares;
            s.pr[i] = b.principalAssets;
            s.ba[i] = b.baselineAssets;
        }
        address[2] memory vs = _vaults();
        for (uint256 k; k < 2; ++k) {
            s.bal[k] = IVaultLike(vs[k]).balanceOf(address(reg));
            s.don[k] = base.sharesDonated(vs[k]);
            for (uint256 j; j < 13; ++j) {
                s.sc[k][j] = reg.shareCredits(vs[k], ac[j]);
            }
        }
        for (uint256 j; j < 13; ++j) {
            s.ec[j] = reg.ethCredits(ac[j]);
        }
        s.nc = base.commitCount();
        s.live = new bool[](s.nc);
        for (uint256 i; i < s.nc; ++i) {
            s.live[i] = base.commitAt(i).live;
        }
    }

    function _legal(uint8 from, uint8 to) internal pure returns (bool) {
        return from == to || (from == 0 && to == ST_ACTIVE)
            || (from == ST_ACTIVE && (to == ST_UNBONDING || to == ST_FALSIFIED))
            || (from == ST_UNBONDING && (to == ST_FALSIFIED || to == ST_WITHDRAWN));
    }

    struct Flow {
        bool slash; // some bond on this vault went live -> FALSIFIED
        bool changed; // some bond on this vault changed shares or state
        uint256 slashedId;
        uint256 fee;
        uint256 tranche;
        uint256 hunterPay;
        int256 dBonds;
        uint256 claimantMask; // claimants whose bond lost shares or changed state (harvest / settle)
    }

    function _post(Snap memory s) internal {
        address[2] memory vs = _vaults();
        for (uint256 k; k < 2; ++k) {
            _postVault(s, k, vs[k]);
        }
        for (uint256 j; j < 13; ++j) {
            int256 d = int256(reg.ethCredits(ac[j])) - int256(s.ec[j]);
            if (d > 0 && !((j >= 3 && j <= 5) || j == 8)) {
                _fail("TH2: ETH credited to a non-hunter, non-burn account");
            }
        }
    }

    function _scanBonds(Snap memory s, address v) internal returns (Flow memory f) {
        uint256 n = reg.bondCount();
        for (uint256 id = 1; id <= n; ++id) {
            IPopperRegistry.Bond memory b = reg.getBond(id);
            uint8 bst = id <= s.n ? s.st[id - 1] : 0;
            uint256 before_ = id <= s.n ? s.sh[id - 1] : 0;
            uint256 beforePr = id <= s.n ? s.pr[id - 1] : 0;
            uint256 beforeBa = id <= s.n ? s.ba[id - 1] : 0;
            uint8 ast = uint8(b.state);
            if (!_legal(bst, ast)) _fail("TH6: illegal bond state transition");
            if (bst >= ST_FALSIFIED && (before_ != b.shares || ast != bst)) {
                _fail("TH6: a terminal bond changed");
            }
            if (address(b.vault) != v) continue;
            f.dBonds += int256(b.shares) - int256(before_);
            bool moved = b.shares != before_ || ast != bst;
            // topUp runs _skim then _deposit; when received == feeShares, net b.shares is unchanged while principal/baseline move.
            if (moved || b.principalAssets != beforePr || b.baselineAssets != beforeBa) f.changed = true;
            // harvest (shares leave a live bond) or settle (bond closes): the claimant may be credited
            if (moved && (b.shares < before_ || ast == ST_WITHDRAWN)) {
                for (uint256 c; c < 3; ++c) {
                    if (ac[c] == b.claimant) f.claimantMask |= 1 << c;
                }
            }
            if ((bst == ST_ACTIVE || bst == ST_UNBONDING) && ast == ST_FALSIFIED) {
                f.slash = true;
                f.slashedId = id;
                f.fee += before_ * SLASH_FEE_BPS / BPS;
                f.tranche += before_ * b.trancheBps / BPS;
                f.hunterPay += before_ - before_ * SLASH_FEE_BPS / BPS - before_ * b.trancheBps / BPS;
            }
        }
    }

    function _postVault(Snap memory s, uint256 k, address v) internal {
        Flow memory f = _scanBonds(s, v);
        int256 dCred;
        uint256 hunterGain;
        for (uint256 j; j < 13; ++j) {
            int256 d = int256(reg.shareCredits(v, ac[j])) - int256(s.sc[k][j]);
            dCred += d;
            if (d > 0) hunterGain += _closure(s, f, j, uint256(d));
        }
        // flow-form conservation: the registry's token balance moves exactly as bonds + credits + donations move
        int256 dBal = int256(IVaultLike(v).balanceOf(address(reg))) - int256(s.bal[k]);
        int256 dDon = int256(base.sharesDonated(v)) - int256(s.don[k]);
        if (dBal != f.dBonds + dCred + dDon) {
            _fail("TH1: share balance moved differently from bonds + credits");
        }

        if (f.slash) {
            // a slash moves the whole bond exactly once: fee to the sink, tranche to burn, rest to ONE hunter
            if (reg.shareCredits(v, sink) - s.sc[k][7] != f.fee) {
                _fail("TH2: slash fee != 3% of the slashed shares");
            }
            if (reg.shareCredits(v, BURN) - s.sc[k][8] != f.tranche) {
                _fail("TH2: burned tranche != trancheBps");
            }
            if (hunterGain != f.hunterPay) _fail("TH2: hunter payout != shares - fee - tranche");
            _hit("flowSlash");
        }
    }

    /// @dev Account `j` gained `d` shares on this vault. Returns `d` when it is a hunter gain (for the payout sum).
    function _closure(Snap memory s, Flow memory f, uint256 j, uint256 d)
        internal
        returns (uint256 hunterGain)
    {
        if (j == 6 || j >= 9) {
            _fail("TH2: a bystander or attacker account was credited shares");
        } else if (j >= 3 && j <= 5) {
            if (!f.slash) {
                _fail("TH2: a hunter was credited without a slash");
            } else if (!_authorised(s, ac[j], f.slashedId)) {
                _fail("TH2: payout went to an address without a matured, in-window commit on that bond");
            } else {
                hunterGain = d;
            }
        } else if (j == 7) {
            if (!f.changed) _fail("TH2: the sink was credited without any bond changing");
        } else if (j == 8) {
            if (!f.slash || f.tranche == 0) _fail("TH2: burn credited shares without a tranche slash");
        } else if (f.claimantMask & (1 << j) == 0) {
            _fail("TH2: a claimant was credited without its own bond being harvested or settled");
        }
    }

    function _authorised(Snap memory s, address hunter, uint256 id) internal view returns (bool) {
        for (uint256 i; i < s.nc; ++i) {
            if (!s.live[i]) continue;
            Ghost.CommitRec memory r = base.commitAt(i);
            if (r.hunter != hunter || r.bondId != id || !r.valid) continue;
            if (block.timestamp >= r.committedAt + MAT && block.timestamp <= r.committedAt + MAT + WIN) {
                return true;
            }
        }
        return false;
    }

    // ---- forwarders: every base action, observed ----

    function createBond(uint256 a, uint256 b) external {
        Snap memory s = _snap();
        base.createBond(a, b);
        _post(s);
    }

    function topUp(uint256 a, uint256 b) external {
        Snap memory s = _snap();
        base.topUp(a, b);
        _post(s);
    }

    function skimYield(uint256 a, uint256 b) external {
        Snap memory s = _snap();
        base.skimYield(a, b);
        _post(s);
    }

    function harvestYield(uint256 a, uint256 b) external {
        Snap memory s = _snap();
        base.harvestYield(a, b);
        _post(s);
    }

    function initiateUnbond(uint256 a, uint256 b) external {
        Snap memory s = _snap();
        base.initiateUnbond(a, b);
        _post(s);
    }

    function settle(uint256 a, uint256 b) external {
        Snap memory s = _snap();
        base.settle(a, b);
        _post(s);
    }

    function commitChallenge(uint256 a, uint256 b) external {
        Snap memory s = _snap();
        base.commitChallenge(a, b);
        _post(s);
    }

    function revealAndFalsify(uint256 a, uint256 b) external {
        Snap memory s = _snap();
        base.revealAndFalsify(a, b);
        _post(s);
    }

    function resolveCommit(uint256 a, uint256 b) external {
        Snap memory s = _snap();
        base.resolveCommit(a, b);
        _post(s);
    }

    function payout(uint256 a, uint256 b) external {
        Snap memory s = _snap();
        base.payout(a, b);
        _post(s);
    }

    function vaultMove(uint256 a, uint256 b) external {
        Snap memory s = _snap();
        base.vaultMove(a, b);
        _post(s);
    }

    function warp(uint256 a) external {
        Snap memory s = _snap();
        base.warp(a);
        _post(s);
    }

    function faults(uint256 a, uint256 b) external {
        Snap memory s = _snap();
        base.faults(a, b);
        _post(s);
    }

    /*//////////////////////////////////////////////////////////////
                       SNAPSHOT-NEUTRAL PROBES (TH3..TH5)
    //////////////////////////////////////////////////////////////*/

    function _commitAs(address who, uint256 id, bytes32 h) internal returns (bool ok) {
        uint256 dep = reg.getBond(id).commitDepositWei;
        vm.deal(who, who.balance + dep);
        vm.prank(who);
        try reg.commitChallenge{value: dep}(id, h) {
            ok = true;
        } catch {}
    }

    function _revealAs(address who, uint256 id, bytes memory proof, bytes32 salt)
        internal
        returns (bool ok, bytes4 sel)
    {
        vm.prank(who);
        try reg.revealAndFalsify(id, proof, salt) {
            ok = true;
        } catch (bytes memory e) {
            sel = bytes4(e);
        }
    }

    function _pickLive(uint256 seed) internal view returns (bool, uint256) {
        uint256 n = reg.bondCount();
        for (uint256 i; i < n; ++i) {
            uint256 id = (seed % n) + 1 + i;
            if (id > n) id -= n;
            IPopperRegistry.Bond memory b = reg.getBond(id);
            if (_slashable(b.state) && address(b.verifier).codehash == b.verifierCodehash) return (true, id);
        }
        return (false, 0);
    }

    function probeLiveness(uint256 s1, uint256 s2) external {
        (bool has, uint256 id) = _pickLive(s1);
        if (!has) return;
        (bool ok, string memory why) = _liveness(id, s2);
        if (!ok) _fail(why);
        _hit("probeLiveness");
        if (s2 & 4 != 0) _hit("probeLivenessHostile");
    }

    function probeCommute(uint256 s1, uint256 s2) external {
        (bool has, uint256 id) = _pickLive(s1);
        if (!has) return;
        (bool ok, string memory why) = _commute(id, s2);
        if (!ok) _fail(why);
        _hit("probeCommute");
    }

    function probeTheft(uint256 s1, uint256 s2) external {
        (bool has, uint256 id) = _pickLive(s1);
        if (!has) return;
        (bool ok, string memory why) = _theft(id, s2);
        if (!ok) _fail(why);
        _hit("probeTheft");
        // verdict bookkeeping happens here, after the probe's `revertToState`, so it persists
        uint256 mode = _theftMode(s2);
        _hit(
            mode == 0
                ? bytes32("theftDefended")
                : (mode == 1
                        ? bytes32("theftDelayedBelowMaturity")
                        : (mode == 2 ? bytes32("theftResidual") : bytes32("theftPreCommitDefended")))
        );
    }

    /// @dev Direct entry points for an invariant function (verdict returned, nothing persisted).
    function livenessVerdict(uint256 id, uint256 s) external returns (bool, string memory) {
        return _liveness(id, s);
    }

    // ---------------------------------------------------------------- TH3

    function _liveness(uint256 id, uint256 s) internal returns (bool ok, string memory why) {
        IPopperRegistry.Bond memory b = reg.getBond(id);
        // G2 is conditional on a sound, responsive verifier: a swapped verifier is refused by design (D13)
        if (!_slashable(b.state) || address(b.verifier).codehash != b.verifierCodehash) return (true, "");
        uint256 snap = vm.snapshotState();
        (ok, why) = _livenessBody(id, b, s);
        vm.revertToState(snap);
    }

    /// @dev The commit hash `who` must post to later reveal (`proof`, `salt`) on bond `id`.
    function _commitHashFor(uint256 id, address who, bytes memory proof, bytes32 salt)
        internal
        view
        returns (bytes32)
    {
        return reg.commitHashOf(id, who, proofDigest(proof, salt), salt);
    }

    function _livenessBody(uint256 id, IPopperRegistry.Bond memory b, uint256 s)
        internal
        returns (bool, string memory)
    {
        bytes memory proof = _proof(id);
        bytes32 salt = keccak256(abi.encode("thesis/liveness", s));
        bytes32 h = _commitHashFor(id, PX, proof, salt);
        // protected: a settle cannot pre-empt this commit (bond ACTIVE, or commit made before unbondReadyAt)
        bool prot = b.state == IPopperRegistry.BondState.ACTIVE || block.timestamp < b.unbondReadyAt;
        if (!_commitAs(PX, id, h)) {
            return (false, "TH3: a fresh commit on a live bond with an intact verifier reverted");
        }
        uint256 t0 = block.timestamp;

        // adversarial interleaving inside the commit's own second
        if (s & 1 != 0) {
            for (uint256 i; i < 3; ++i) {
                _commitAs(address(uint160(0xB0B0 + i)), id, keccak256(abi.encode("junk", s, i)));
            }
        }
        if (s & 2 != 0) {
            _commitAs(PY, id, _commitHashFor(id, PY, proof, keccak256(abi.encode("y", s))));
        }
        if (s & 4 != 0) vaultA.setMode(uint8(1 + (s >> 8) % 4)); // hostile views on vaultA: the reveal never calls a vault

        // reveal at maturity, at a random second of the window, or at the deadline second
        uint256 m = (s >> 16) % 3;
        uint256 t = m == 0
            ? t0 + MAT
            : (m == 1 ? t0 + MAT + uint256(keccak256(abi.encode(s, "t"))) % (WIN + 1) : t0 + MAT + WIN);
        vm.warp(t);

        if (s & 8 != 0) {
            if (prot) {
                vm.prank(SEQ);
                try reg.settle(id) {
                    return (false, "TH3: settle pre-empted a protected commit");
                } catch {}
            }
            vm.prank(SEQ);
            try reg.resolveCommit(id, PX, h) {
                return (false, "TH3: resolveCommit resolved a live commit");
            } catch {}
            vm.prank(SEQ);
            try reg.skimYield(id) {} catch {}
        }
        return _livenessReveal(id, b, proof, salt, t);
    }

    struct Before {
        address vault;
        uint256 shares;
        uint256 hunter;
        uint256 sinkCredit;
        uint256 burnCredit;
        uint256 eth;
    }

    function _livenessReveal(
        uint256 id,
        IPopperRegistry.Bond memory b,
        bytes memory proof,
        bytes32 salt,
        uint256 t
    ) internal returns (bool, string memory) {
        Before memory z;
        z.vault = address(b.vault);
        z.shares = reg.getBond(id).shares;
        z.hunter = reg.shareCredits(z.vault, PX);
        z.sinkCredit = reg.shareCredits(z.vault, sink);
        z.burnCredit = reg.shareCredits(z.vault, BURN);
        z.eth = reg.ethCredits(PX);
        (bool ok,) = _revealAs(PX, id, proof, salt);
        if (!ok) return (false, "TH3: a valid, mature, in-window reveal reverted");
        IPopperRegistry.Bond memory a = reg.getBond(id);
        if (a.state != IPopperRegistry.BondState.FALSIFIED || a.shares != 0 || a.closedAt != t) {
            return (false, "TH3: the reveal did not close the bond");
        }
        uint256 fee = z.shares * SLASH_FEE_BPS / BPS;
        uint256 tr = z.shares * b.trancheBps / BPS;
        if (reg.shareCredits(z.vault, PX) - z.hunter != z.shares - fee - tr) {
            return (false, "TH3: hunter payout != shares - fee - tranche");
        }
        if (reg.shareCredits(z.vault, sink) - z.sinkCredit != fee) return (false, "TH3: sink fee != 3%");
        if (reg.shareCredits(z.vault, BURN) - z.burnCredit != tr) {
            return (false, "TH3: burned tranche != trancheBps");
        }
        if (reg.ethCredits(PX) - z.eth != b.commitDepositWei) {
            return (false, "TH3: commit deposit not refunded");
        }
        return (true, "");
    }

    // ---------------------------------------------------------------- TH4

    function _commute(uint256 id, uint256 s) internal returns (bool ok, string memory why) {
        IPopperRegistry.Bond memory b = reg.getBond(id);
        if (!_slashable(b.state) || address(b.verifier).codehash != b.verifierCodehash) return (true, "");
        uint256 snap = vm.snapshotState();
        (ok, why) = _commuteBody(id, b, s);
        vm.revertToState(snap);
    }

    struct Pair {
        bytes proof;
        bytes32 hX;
        bytes32 hY;
        bytes32 sX;
        bytes32 sY;
        uint256 gap;
        uint256 t0;
        uint256 dep;
        address vault;
    }

    function _bondDigest(uint256 id) internal view returns (bytes32) {
        IPopperRegistry.Bond memory b = reg.getBond(id);
        return keccak256(
            abi.encode(
                b.state,
                b.shares,
                b.challengeDeadline,
                b.holdUntil,
                b.closedAt,
                b.principalAssets,
                b.baselineAssets,
                address(reg).balance
            )
        );
    }

    function _commuteBody(uint256 id, IPopperRegistry.Bond memory b, uint256 s)
        internal
        returns (bool, string memory)
    {
        Pair memory p;
        p.proof = _proof(id);
        p.sX = keccak256(abi.encode("thesis/commute/x", s));
        p.sY = keccak256(abi.encode("thesis/commute/y", s));
        p.hX = reg.commitHashOf(id, PX, proofDigest(p.proof, p.sX), p.sX);
        p.hY = reg.commitHashOf(id, PY, proofDigest(p.proof, p.sY), p.sY);
        p.gap = s % 3 == 0 ? 0 : 1 + uint256(keccak256(abi.encode(s, "gap"))) % 3 hours;
        p.t0 = block.timestamp;
        p.dep = b.commitDepositWei;
        p.vault = address(b.vault);
        uint256 snap = vm.snapshotState();

        bytes32[2] memory afterCommits;
        bytes32[2][2] memory outcome;
        for (uint256 o; o < 2; ++o) {
            vm.revertToState(snap);
            bool ok;
            string memory why;
            (ok, why, afterCommits[o]) = _commuteOrder(id, p, o, outcome);
            if (!ok) return (false, why);
        }
        if (afterCommits[0] != afterCommits[1]) {
            return (false, "TH4: bond state after two commits depends on their order");
        }
        for (uint256 r; r < 2; ++r) {
            if (outcome[0][r] != outcome[1][r]) {
                return (false, "TH4: reveal outcome depends on commit order");
            }
        }
        return (true, "");
    }

    /// @dev Commit order `o` (0: X first, 1: Y first, `gap` seconds apart). Returns the bond-level digest after both
    ///      commits and fills the outcome digests of both reveal orders.
    function _commuteOrder(uint256 id, Pair memory p, uint256 o, bytes32[2][2] memory outcome)
        internal
        returns (bool, string memory, bytes32 digest)
    {
        if (!_commitAs(o == 0 ? PX : PY, id, o == 0 ? p.hX : p.hY)) {
            return (false, "TH4: first commit reverted", 0);
        }
        vm.warp(p.t0 + p.gap);
        if (!_commitAs(o == 0 ? PY : PX, id, o == 0 ? p.hY : p.hX)) {
            return (false, "TH4: second commit reverted", 0);
        }
        digest = _bondDigest(id);

        uint256 both = vm.snapshotState();
        (bool ok, string memory why) = _commuteReveals(id, p, o, outcome);
        if (!ok) return (false, why, 0);
        vm.revertToState(both);
        if (p.gap > 0) {
            (ok, why) = _perCommitMaturity(id, p, o);
            if (!ok) return (false, why, 0);
        }
        return (true, "", digest);
    }

    /// @dev Maturity is per commit: before the later commit matured only the earlier one can reveal.
    function _perCommitMaturity(uint256 id, Pair memory p, uint256 o) internal returns (bool, string memory) {
        vm.warp(p.t0 + MAT);
        (address first, address second) = o == 0 ? (PX, PY) : (PY, PX);
        (bool rok, bytes4 sel) = _revealAs(second, id, p.proof, o == 0 ? p.sY : p.sX);
        if (rok || sel != IPopperRegistry.CommitNotMature.selector) {
            return (false, "TH4: a later commit revealed before its own maturity");
        }
        (rok,) = _revealAs(first, id, p.proof, o == 0 ? p.sX : p.sY);
        if (!rok) return (false, "TH4: the earlier committer could not reveal at its own maturity");
        return (true, "");
    }

    /// @dev Both matured: whoever reveals first wins, whatever the commit order; the loser's reveal is refused and
    ///      its deposit comes back. Records a commit-order-independent digest of each outcome.
    function _commuteReveals(uint256 id, Pair memory p, uint256 o, bytes32[2][2] memory outcome)
        internal
        returns (bool, string memory)
    {
        uint256 both = vm.snapshotState();
        for (uint256 r; r < 2; ++r) {
            vm.revertToState(both);
            vm.warp(p.t0 + p.gap + MAT);
            (bool ok, string memory why) = _revealPair(id, p, r);
            if (!ok) return (false, why);
            outcome[o][r] = _outcomeDigest(id, p, r);
        }
        return (true, "");
    }

    /// @dev Reveal order `r` (0: X first, 1: Y first): the first reveal wins, the second is refused, the loser's
    ///      deposit is refunded by `resolveCommit`.
    function _revealPair(uint256 id, Pair memory p, uint256 r) internal returns (bool, string memory) {
        (address w, address l) = r == 0 ? (PX, PY) : (PY, PX);
        (bool ok,) = _revealAs(w, id, p.proof, r == 0 ? p.sX : p.sY);
        if (!ok) return (false, "TH4: the first valid reveal did not win");
        bytes4 sel;
        (ok, sel) = _revealAs(l, id, p.proof, r == 0 ? p.sY : p.sX);
        if (ok || sel != IPopperRegistry.NotSlashable.selector) {
            return (false, "TH4: a second reveal was not refused");
        }
        vm.prank(SEQ);
        reg.resolveCommit(id, l, l == PX ? p.hX : p.hY);
        if (reg.ethCredits(l) != p.dep) return (false, "TH4: the loser's deposit was not refunded");
        return (true, "");
    }

    function _outcomeDigest(uint256 id, Pair memory p, uint256 r) internal view returns (bytes32) {
        return keccak256(
            abi.encode(
                r == 0,
                reg.shareCredits(p.vault, PX),
                reg.shareCredits(p.vault, PY),
                reg.shareCredits(p.vault, sink),
                reg.shareCredits(p.vault, BURN),
                reg.ethCredits(PX),
                reg.ethCredits(PY),
                reg.getBond(id).closedAt
            )
        );
    }

    // ---------------------------------------------------------------- TH5

    function _theft(uint256 id, uint256 s) internal returns (bool ok, string memory why) {
        IPopperRegistry.Bond memory b = reg.getBond(id);
        if (!_slashable(b.state) || address(b.verifier).codehash != b.verifierCodehash) return (true, "");
        uint256 snap = vm.snapshotState();
        (ok, why) = _theftBody(id, b, s);
        vm.revertToState(snap);
    }

    struct Theft {
        bytes proof;
        bytes32 sX;
        bytes32 sT;
        bytes32 hX;
        bytes32 hT;
        bytes32[] hMore; // further commits of the loser (mode 3 only), refunded with `hT`
        uint256 tr; // t_r: the hunter's reveal is public
        address winner;
    }

    function _theftMode(uint256 s) internal pure returns (uint256) {
        return (s >> 8) % 4;
    }

    /// @dev mode 0: mempool copy-cat (cannot delay): the commitment defeats it. mode 1: a thief that commits only
    ///      once the proof is public, delay below COMMIT_MATURITY: defeated. mode 2: the same thief, delay >=
    ///      COMMIT_MATURITY: the thief WINS (documented residual A5(i); not defended). mode 3: a thief that never sees
    ///      the proof parks standing commits BEFORE the hunter commits, built from public data only (the claimParams
    ///      word, which for a hash-preimage claim IS keccak256(proof), and salt-derived guesses): it must never win
    ///      (C1/V1). Either way exactly one party is paid and the loser keeps its ETH.
    function _theftBody(uint256 id, IPopperRegistry.Bond memory b, uint256 s)
        internal
        returns (bool, string memory)
    {
        if (_theftMode(s) == 3) return _theftPreCommit(id, b, s);
        Theft memory t;
        t.proof = _proof(id);
        t.sX = keccak256(abi.encode("thesis/theft/x", s));
        t.sT = keccak256(abi.encode("thesis/theft/t", s));
        t.hX = reg.commitHashOf(id, PX, proofDigest(t.proof, t.sX), t.sX);
        t.hT = reg.commitHashOf(id, THIEF, proofDigest(t.proof, t.sT), t.sT);
        if (!_commitAs(PX, id, t.hX)) return (false, "TH5: victim commit reverted");
        vm.warp(block.timestamp + MAT + uint256(keccak256(abi.encode(s, "extra"))) % (WIN / 2));
        t.tr = block.timestamp;
        uint256 mode = _theftMode(s);
        bool rok;
        bytes4 sel;

        if (mode == 0) {
            (rok, sel) = _revealAs(THIEF, id, t.proof, t.sX); // replay the stolen calldata
            if (rok || sel != IPopperRegistry.NoSuchCommit.selector) {
                return (false, "TH5: replayed calldata != NoSuchCommit");
            }
            if (!_commitAs(THIEF, id, t.hT)) return (false, "TH5: thief commit reverted");
            (rok, sel) = _revealAs(THIEF, id, t.proof, t.sT); // commit and reveal in one second
            if (rok || sel != IPopperRegistry.CommitNotMature.selector) {
                return (false, "TH5: same-second reveal != CommitNotMature");
            }
            (rok,) = _revealAs(PX, id, t.proof, t.sX);
            if (!rok) return (false, "TH5: the victim's reveal was blocked by a mempool thief");
            t.winner = PX;
        } else {
            if (!_commitAs(THIEF, id, t.hT)) return (false, "TH5: thief commit reverted");
            if (mode == 1) {
                vm.warp(t.tr + uint256(keccak256(abi.encode(s, "d"))) % MAT); // delay below maturity
                (rok, sel) = _revealAs(THIEF, id, t.proof, t.sT);
                if (rok || sel != IPopperRegistry.CommitNotMature.selector) {
                    return (false, "TH5: a thief used a delay < maturity");
                }
                (rok,) = _revealAs(PX, id, t.proof, t.sX);
                if (!rok) return (false, "TH5: the victim's reveal failed within the delay");
                t.winner = PX;
            } else {
                vm.warp(t.tr + MAT); // the ordering authority includes its own, now mature reveal first
                (rok,) = _revealAs(THIEF, id, t.proof, t.sT);
                if (!rok) return (false, "TH5: a mature thief commit could not reveal");
                vm.warp(t.tr + MAT + uint256(keccak256(abi.encode(s, "d2"))) % 1 hours);
                (rok, sel) = _revealAs(PX, id, t.proof, t.sX);
                if (rok || sel != IPopperRegistry.NotSlashable.selector) {
                    return (false, "TH5: second reveal not refused");
                }
                t.winner = THIEF;
            }
        }
        return _theftSettle(id, b, t);
    }

    /// @dev mode 3 (C1/V1). The thief commits BEFORE the victim, using only what any observer can read from the chain:
    ///      the `claimParams` word `pub` (== keccak256(proof) for the hash-preimage verifiers of this campaign) and
    ///      guesses derived from it and a salt of its own. After the victim has committed and matured, none of the
    ///      thief's commits may reveal (NoSuchCommit), the victim's reveal lands, and every thief deposit is refunded.
    function _theftPreCommit(uint256 id, IPopperRegistry.Bond memory b, uint256 s)
        internal
        returns (bool, string memory)
    {
        Theft memory t;
        t.proof = _proof(id);
        t.sX = keccak256(abi.encode("thesis/theft/x", s));
        bytes32 pub = abi.decode(b.claimParams, (bytes32));
        bytes32[4] memory salts;
        t.hMore = new bytes32[](3);
        for (uint256 i; i < 4; ++i) {
            salts[i] = keccak256(abi.encode("thesis/theft/pre", s, i));
            bytes32 guess = i == 0
                ? pub
                : (i == 1
                        ? keccak256(abi.encodePacked(salts[i], pub))
                        : (i == 2
                                ? keccak256(abi.encode(pub, salts[i]))
                                : keccak256(abi.encodePacked(pub, salts[i]))));
            bytes32 h = reg.commitHashOf(id, THIEF, guess, salts[i]);
            if (!_commitAs(THIEF, id, h)) return (false, "TH5: standing pre-commit reverted");
            if (i == 0) t.hT = h;
            else t.hMore[i - 1] = h;
        }
        t.hX = reg.commitHashOf(id, PX, proofDigest(t.proof, t.sX), t.sX);
        if (!_commitAs(PX, id, t.hX)) return (false, "TH5: victim commit reverted");
        vm.warp(block.timestamp + MAT + uint256(keccak256(abi.encode(s, "extra"))) % (WIN / 2));
        t.tr = block.timestamp;

        // the pre-commits are mature and in the window, yet none of them can be revealed with the real proof
        for (uint256 i; i < 4; ++i) {
            (bool rok, bytes4 sel) = _revealAs(THIEF, id, t.proof, salts[i]);
            if (rok || sel != IPopperRegistry.NoSuchCommit.selector) {
                return (false, "TH5: a pre-commit built from public data was revealed");
            }
        }
        (bool vok,) = _revealAs(PX, id, t.proof, t.sX);
        if (!vok) return (false, "TH5: the victim's reveal was blocked by a standing pre-commit");
        t.winner = PX;
        return _theftSettle(id, b, t);
    }

    function _theftSettle(uint256 id, IPopperRegistry.Bond memory b, Theft memory t)
        internal
        returns (bool, string memory)
    {
        address v = address(b.vault);
        address loser = t.winner == PX ? THIEF : PX;
        uint256 shares = b.shares;
        // no skim ran in this probe, so the bond held `shares` until the slash
        uint256 pay = shares - shares * SLASH_FEE_BPS / BPS - shares * b.trancheBps / BPS;
        if (reg.shareCredits(v, t.winner) != pay) {
            return (false, "TH5: winner payout != shares - fee - tranche");
        }
        if (reg.shareCredits(v, loser) != 0) return (false, "TH5: the loser holds shares");
        vm.warp(block.timestamp + MAT);
        vm.prank(SEQ);
        reg.resolveCommit(id, loser, loser == PX ? t.hX : t.hT);
        for (uint256 i; i < t.hMore.length; ++i) {
            vm.prank(SEQ);
            reg.resolveCommit(id, loser, t.hMore[i]);
        }
        if (reg.ethCredits(loser) != b.commitDepositWei * (1 + t.hMore.length)) {
            return (false, "TH5: the loser lost ETH");
        }
        if (reg.ethCredits(t.winner) != b.commitDepositWei) {
            return (false, "TH5: the winner's deposit not refunded");
        }
        return (true, "");
    }
}

/// @dev Thesis invariants over the existing campaign. Same environment as `RegistryInvariantTest`; the handler is the
///      `ThesisHandler` wrapper around the untouched `PopperHandler`.
contract RegistryThesisInvariantTest is StdInvariant, Test {
    uint256 internal constant MIN_DEP = 0.001 ether;
    uint256 internal constant MAX_DEP = 1 ether;
    address internal constant BURN = 0x000000000000000000000000000000000000dEaD;

    PopperRegistry internal reg;
    MockERC20 internal usd;
    ToggleVault internal vaultA;
    MockVault internal vaultB;
    HashPreimageFalsifier internal v0;
    HashPreimageFalsifier internal v1;
    PopperHandler internal base;
    ThesisHandler internal th;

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
        base = new PopperHandler(reg, usd, vaultA, vaultB, v0, v1, sink, claimants, hunters, other);
        th = new ThesisHandler(base);

        bytes4[] memory sel = new bytes4[](16);
        sel[0] = ThesisHandler.createBond.selector;
        sel[1] = ThesisHandler.topUp.selector;
        sel[2] = ThesisHandler.skimYield.selector;
        sel[3] = ThesisHandler.harvestYield.selector;
        sel[4] = ThesisHandler.initiateUnbond.selector;
        sel[5] = ThesisHandler.settle.selector;
        sel[6] = ThesisHandler.commitChallenge.selector;
        sel[7] = ThesisHandler.revealAndFalsify.selector;
        sel[8] = ThesisHandler.resolveCommit.selector;
        sel[9] = ThesisHandler.payout.selector;
        sel[10] = ThesisHandler.vaultMove.selector;
        sel[11] = ThesisHandler.warp.selector;
        sel[12] = ThesisHandler.faults.selector;
        sel[13] = ThesisHandler.probeLiveness.selector;
        sel[14] = ThesisHandler.probeCommute.selector;
        sel[15] = ThesisHandler.probeTheft.selector;
        targetContract(address(th));
        targetSelector(FuzzSelector({addr: address(th), selectors: sel}));

        excludeContract(address(base));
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

    /// @dev Every flow-form check (TH2, TH6), every probe (TH3..TH5) and every base-handler oracle held.
    function invariant_TH0_noViolationsRecorded() public view {
        assertEq(th.violations(), 0, th.firstViolation());
        assertEq(base.violations(), 0, base.firstViolation());
    }

    function invariant_TH1_ledgerConservation() public view {
        _checkConservation();
    }

    function invariant_TH2_noAccountClaimsMoreThanTheModelAllows() public view {
        _checkClaims();
    }

    /// @dev TH3 on the current state: one live bond per call (rotating with time and bond count), every adversarial
    ///      interleaving selected by the clock. The handler action `probeLiveness` covers the rest.
    function invariant_TH3_everyLiveBondIsFalsifiableNow() public {
        uint256 n = reg.bondCount();
        if (n == 0) return;
        uint256 seed = uint256(keccak256(abi.encode(block.timestamp, n)));
        uint256 id = 1 + seed % n;
        (bool ok, string memory why) = th.livenessVerdict(id, seed >> 8);
        assertTrue(ok, why);
    }

    /*//////////////////////////////////////////////////////////////
                                   CHECKS
    //////////////////////////////////////////////////////////////*/

    /// @dev TH1, written against raw registry reads and donation counters only.
    function _checkConservation() internal view {
        address[13] memory ac = th.accounts();
        address[2] memory vs = [address(vaultA), address(vaultB)];
        uint256 n = reg.bondCount();
        for (uint256 k; k < 2; ++k) {
            uint256 owed;
            for (uint256 i = 1; i <= n; ++i) {
                IPopperRegistry.Bond memory b = reg.getBond(i);
                if (address(b.vault) == vs[k]) owed += b.shares;
            }
            for (uint256 j; j < 13; ++j) {
                owed += reg.shareCredits(vs[k], ac[j]);
            }
            assertEq(
                IVaultLike(vs[k]).balanceOf(address(reg)) - base.sharesDonated(vs[k]),
                owed,
                "TH1: registry share balance != bond shares + share credits (+ donations)"
            );
        }
        uint256 live;
        uint256 nc = base.commitCount();
        for (uint256 i; i < nc; ++i) {
            Ghost.CommitRec memory r = base.commitAt(i);
            if (!r.live) continue;
            IPopperRegistry.Commit memory c = reg.getCommit(r.hunter, r.hash);
            assertEq(c.committedAt, r.committedAt, "a live commit vanished or changed");
            live += c.deposit;
        }
        uint256 credits;
        for (uint256 j; j < 13; ++j) {
            credits += reg.ethCredits(ac[j]);
        }
        assertEq(
            address(reg).balance - base.ethDonated(),
            credits + live,
            "TH1: ETH balance != credits + live deposits"
        );
    }

    /// @dev TH2 level form: an account's total claim on a vault (credits plus, for a claimant, its live bonds' shares)
    ///      never exceeds the oracle's, and attackers / bystanders hold exactly nothing.
    function _checkClaims() internal view {
        address[13] memory ac = th.accounts();
        address[2] memory vs = [address(vaultA), address(vaultB)];
        uint256 n = reg.bondCount();
        for (uint256 k; k < 2; ++k) {
            uint256[13] memory claim;
            uint256[13] memory model;
            for (uint256 j; j < 13; ++j) {
                claim[j] = reg.shareCredits(vs[k], ac[j]);
                model[j] = base.gCredit(vs[k], ac[j]);
            }
            for (uint256 i = 1; i <= n; ++i) {
                IPopperRegistry.Bond memory b = reg.getBond(i);
                if (address(b.vault) != vs[k]) continue;
                uint256 ghostShares = base.bondGhost(i).shares;
                for (uint256 j; j < 13; ++j) {
                    if (b.claimant == ac[j]) {
                        claim[j] += b.shares;
                        model[j] += ghostShares;
                    }
                }
            }
            uint256 total;
            for (uint256 j; j < 13; ++j) {
                assertLe(claim[j], model[j], "TH2: an account's claim exceeds the oracle's");
                if (j == 6 || j >= 9) assertEq(claim[j], 0, "TH2: a bystander or attacker holds a claim");
                total += claim[j];
            }
            assertLe(
                total,
                IVaultLike(vs[k]).balanceOf(address(reg)),
                "TH2: claims exceed the registry's token balance"
            );
        }
        for (uint256 j; j < 13; ++j) {
            assertLe(reg.ethCredits(ac[j]), base.gEth(ac[j]), "TH2: ETH credit above the oracle's");
            if (j == 6 || j >= 9) {
                assertEq(reg.ethCredits(ac[j]), 0, "TH2: ETH reached a bystander or attacker");
            }
        }
    }

    /*//////////////////////////////////////////////////////////////
                  DETERMINISTIC CAMPAIGNS (coverage + CI smoke)
    //////////////////////////////////////////////////////////////*/

    function _checkAll() internal view {
        assertEq(th.violations(), 0, th.firstViolation());
        assertEq(base.violations(), 0, base.firstViolation());
        _checkConservation();
        _checkClaims();
    }

    function _drive(uint256 seed, uint256 steps, uint256 probeEvery) internal {
        bytes4[16] memory sels = [
            ThesisHandler.createBond.selector,
            ThesisHandler.topUp.selector,
            ThesisHandler.skimYield.selector,
            ThesisHandler.harvestYield.selector,
            ThesisHandler.initiateUnbond.selector,
            ThesisHandler.settle.selector,
            ThesisHandler.commitChallenge.selector,
            ThesisHandler.revealAndFalsify.selector,
            ThesisHandler.resolveCommit.selector,
            ThesisHandler.payout.selector,
            ThesisHandler.vaultMove.selector,
            ThesisHandler.warp.selector,
            ThesisHandler.faults.selector,
            ThesisHandler.probeLiveness.selector,
            ThesisHandler.probeCommute.selector,
            ThesisHandler.probeTheft.selector
        ];
        for (uint256 i; i < steps; ++i) {
            uint256 r = uint256(keccak256(abi.encode(seed, i)));
            bytes4 s = probeEvery != 0 && i % probeEvery == 0 ? sels[13 + (r >> 200) % 3] : sels[r % 13];
            uint256 a = uint256(keccak256(abi.encode(r, 1)));
            bytes memory data = s == ThesisHandler.warp.selector
                ? abi.encodeWithSelector(s, a)
                : abi.encodeWithSelector(s, a, uint256(keccak256(abi.encode(r, 2))));
            (bool ok,) = address(th).call(data);
            assertTrue(ok, "handler action reverted");
            _checkAll();
            if (i % 7 == 0) {
                (bool lok, string memory why) = _livenessNow(r);
                assertTrue(lok, why);
            }
        }
    }

    function _livenessNow(uint256 r) internal returns (bool, string memory) {
        uint256 n = reg.bondCount();
        if (n == 0) return (true, "");
        return th.livenessVerdict(1 + r % n, r >> 8);
    }

    function _need(bytes32 name) internal view {
        assertGt(th.hits(name), 0, string.concat("campaign never reached: ", string(abi.encodePacked(name))));
    }

    function test_thesis_campaign_a() public {
        _drive(0xC0FFEE, 120, 3);
        _need("probeLiveness");
        _need("probeCommute");
        _need("probeTheft");
    }

    function test_thesis_campaign_b() public {
        _drive(0xBADC0DE, 120, 4);
        _need("probeLiveness");
        _need("probeCommute");
    }

    /// @dev Same seed and action stream as the base campaign `test_campaign_c` (no probe steps), which reaches reveals:
    ///      the flow-form slash check must therefore have run.
    function test_thesis_campaign_c() public {
        _drive(0xFEED1, 130, 0);
        _need("flowSlash");
    }

    /// @dev Direct drive of the probes on a freshly created bond: each must run non-vacuously and report no violation.
    function test_thesis_probes_runNonVacuouslyOnFreshBonds() public {
        for (uint256 i; i < 6 && reg.bondCount() < 3; ++i) {
            th.createBond(uint256(keccak256(abi.encode("c", i))), uint256(keccak256(abi.encode("d", i))));
        }
        assertGt(reg.bondCount(), 0, "no bond could be created");
        for (uint256 s; s < 24; ++s) {
            th.probeLiveness(s, s * 0x10001 + 7);
            th.probeCommute(s, s * 0x20003 + 11);
            th.probeTheft(s, ((s % 4) << 8) | (s << 16) | 5);
        }
        assertEq(th.violations(), 0, th.firstViolation());
        _need("probeLiveness");
        _need("probeCommute");
        _need("probeTheft");
        _need("theftDefended");
        _need("theftDelayedBelowMaturity");
        _need("theftResidual");
        _need("theftPreCommitDefended");
        _need("probeLivenessHostile");
    }
}

/// @dev Matching fuzz tests on the plain fixture (cheaper than a campaign, one property each).
contract RegistryThesisFuzzTest is AdvBase {
    uint256 internal constant MAT = 10 minutes;
    uint256 internal constant WIN = 24 hours;
    uint256 internal constant DEP = 0.01 ether;
    uint256 internal constant FEE = SHARES * 300 / 10_000;
    address internal thief = makeAddr("thief");
    address internal sequencer = makeAddr("sequencer");

    function setUp() public virtual override {
        super.setUp();
        vm.deal(thief, 100 ether);
        vm.deal(sequencer, 100 ether);
    }

    function _try(address from, uint256 value, bytes memory data) internal returns (bool ok, bytes4 sel) {
        vm.prank(from);
        (bool s, bytes memory ret) = address(reg).call{value: value}(data);
        ok = s;
        if (!s) sel = bytes4(ret);
    }

    function _r(uint256 seed, string memory tag, uint256 mod) internal pure returns (uint256) {
        return uint256(keccak256(abi.encode(seed, tag))) % mod;
    }

    // ------------------------------------------------------------------ commit commutativity

    function _bondDigest(uint256 id) internal view returns (bytes32) {
        IPopperRegistry.Bond memory b = reg.getBond(id);
        return keccak256(
            abi.encode(b.state, b.shares, b.challengeDeadline, b.holdUntil, b.closedAt, address(reg).balance)
        );
    }

    struct Cx {
        uint256 id;
        uint256 gap;
        uint256 t0;
    }

    function _saltOf(address who) internal view returns (bytes32) {
        return who == hunter ? SALT : bytes32(uint256(2));
    }

    /// @dev Two hunters commit in either order, `gap` seconds apart. The bond-level state is identical; with both
    ///      matured the first valid reveal wins whichever commit came first; before the later commit matures only
    ///      the earlier one can reveal (maturity is per commit). Also an UNBONDING bond, where the commits feed D16.
    function testFuzz_thesis_commitCommutativity(uint32 gapRaw, bool unbonding, uint8 offsetRaw) public {
        Cx memory c;
        c.gap = bound(gapRaw, 0, 3 hours);
        c.id = createBond(PRINCIPAL);
        if (unbonding) {
            vm.prank(claimant);
            reg.initiateUnbond(c.id);
            // commits land before, at or after the end of the timelock window (D16 boundary)
            vm.warp(reg.getBond(c.id).unbondReadyAt - 1 hours + bound(offsetRaw, 0, 2 hours));
        }
        c.t0 = block.timestamp;
        uint256 snap = vm.snapshotState();
        bytes32[2] memory afterCommits;
        bytes32[2][2] memory result;
        for (uint256 o; o < 2; ++o) {
            vm.revertToState(snap);
            afterCommits[o] = _commitsThenReveals(c, o, result);
        }
        assertEq(afterCommits[0], afterCommits[1], "commits commute at the bond level");
        assertEq(result[0][0], result[1][0], "outcome (hunter first) independent of commit order");
        assertEq(result[0][1], result[1][1], "outcome (other first) independent of commit order");
        assertTrue(result[0][0] != result[0][1], "while the reveal order does matter");
    }

    function _commitsThenReveals(Cx memory c, uint256 o, bytes32[2][2] memory result)
        internal
        returns (bytes32 digest)
    {
        (address first, address second) = o == 0 ? (hunter, other) : (other, hunter);
        commit(c.id, first, PROOF, _saltOf(first));
        vm.warp(c.t0 + c.gap);
        commit(c.id, second, PROOF, _saltOf(second));
        digest = _bondDigest(c.id);
        uint256 both = vm.snapshotState();
        for (uint256 r; r < 2; ++r) {
            vm.revertToState(both);
            vm.warp(c.t0 + c.gap + MAT);
            result[o][r] = _revealOrder(c, r);
        }
        if (c.gap > 0) {
            // maturity is per commit: the later commit cannot reveal at the earlier one's maturity
            vm.revertToState(both);
            vm.warp(c.t0 + MAT);
            revealExpectRevert(IPopperRegistry.CommitNotMature.selector, c.id, second, PROOF, _saltOf(second));
            reveal(c.id, first, PROOF, _saltOf(first));
        }
    }

    /// @dev Reveal order `r` (0: hunter first, 1: other first); returns an order-independent digest of the outcome.
    function _revealOrder(Cx memory c, uint256 r) internal returns (bytes32) {
        (address w, address l) = r == 0 ? (hunter, other) : (other, hunter);
        reveal(c.id, w, PROOF, _saltOf(w));
        revealExpectRevert(IPopperRegistry.NotSlashable.selector, c.id, l, PROOF, _saltOf(l));
        bytes32 hl = reg.commitHashOf(c.id, l, digestOf(PROOF, _saltOf(l)), _saltOf(l));
        reg.resolveCommit(c.id, l, hl);
        assertEq(reg.shareCredits(address(vault), w), SHARES - FEE, "first valid reveal wins");
        return keccak256(
            abi.encode(
                reg.shareCredits(address(vault), hunter),
                reg.shareCredits(address(vault), other),
                reg.shareCredits(address(vault), sink),
                reg.ethCredits(hunter),
                reg.ethCredits(other),
                reg.getBond(c.id).closedAt
            )
        );
    }

    // ------------------------------------------------------------------ liveness after an arbitrary history

    /// @dev `seed` drives up to 14 random actions by random actors (yield, loss, top-up, skim, harvest, junk commits,
    ///      a hostile vault, unbonding, resolve attempts, time). A settle that could succeed is never sent (that would
    ///      legitimately close the bond). Afterwards a fresh valid commit still matures and reveals into FALSIFIED with
    ///      the exact payout, at maturity, mid-window or at the deadline second.
    function testFuzz_thesis_livenessAfterArbitraryHistory(uint256 seed) public {
        AdvVault av = newAdv(3);
        uint256 id = createAdvBond(av, PRINCIPAL);
        uint256 steps = 4 + _r(seed, "n", 11);
        for (uint256 i; i < steps; ++i) {
            _historyStep(av, id, uint256(keccak256(abi.encode(seed, i))));
        }
        IPopperRegistry.Bond memory b = reg.getBond(id);
        assertTrue(
            b.state == IPopperRegistry.BondState.ACTIVE || b.state == IPopperRegistry.BondState.UNBONDING,
            "history never closes the bond"
        );

        bytes32 salt = bytes32(uint256(0xface));
        uint256 shares = b.shares;
        commit(id, hunter, PROOF, salt);
        uint256 t0 = block.timestamp;
        // D16: a commit made before the timelock ends is protected; nobody may settle until the reveal window is over
        bool protectedCommit = b.state == IPopperRegistry.BondState.UNBONDING && t0 < b.unbondReadyAt;
        uint256 pick = _r(seed, "when", 3);
        vm.warp(pick == 0 ? t0 + MAT : (pick == 1 ? t0 + MAT + _r(seed, "mid", WIN + 1) : t0 + MAT + WIN));
        if (protectedCommit) {
            (bool settled,) = _try(other, 0, abi.encodeCall(IPopperRegistry.settle, (id)));
            assertFalse(settled, "settle pre-empted a protected commit (deadline second included)");
        }
        reveal(id, hunter, PROOF, salt);
        assertEq(uint8(stateOf(id)), uint8(IPopperRegistry.BondState.FALSIFIED));
        uint256 fee = shares * 300 / 10_000;
        assertEq(reg.shareCredits(address(av), hunter), shares - fee);
        assertEq(reg.ethCredits(hunter), DEP);
    }

    function _historyStep(AdvVault av, uint256 id, uint256 r) internal {
        uint256 op = r % 11;
        address who = op % 2 == 0 ? other : claimant;
        if (op == 0) {
            skip(1 + (r >> 8) % 5 days);
        } else if (op == 1) {
            av.simulateYield(1 + (r >> 8) % PRINCIPAL);
        } else if (op == 2) {
            av.simulateLoss(1 + (r >> 8) % (PRINCIPAL / 10));
        } else if (op == 3) {
            usd.mint(who, 1000 * ONE);
            vm.prank(who);
            usd.approve(address(reg), 1000 * ONE);
            _try(who, 0, abi.encodeCall(IPopperRegistry.topUp, (id, 1000 * ONE, 0)));
        } else if (op == 4) {
            _try(who, 0, abi.encodeCall(IPopperRegistry.skimYield, (id)));
        } else if (op == 5) {
            _try(claimant, 0, abi.encodeCall(IPopperRegistry.harvestYield, (id)));
        } else if (op == 6) {
            for (uint256 i; i < 1 + (r >> 8) % 4; ++i) {
                address s = address(uint160(0xC0DE0000 + (r >> 16) % 6 * 16 + i));
                vm.deal(s, 1 ether);
                _try(
                    s,
                    DEP,
                    abi.encodeCall(IPopperRegistry.commitChallenge, (id, keccak256(abi.encode("junk", r, i))))
                );
            }
        } else if (op == 7) {
            _try(claimant, 0, abi.encodeCall(IPopperRegistry.initiateUnbond, (id)));
        } else if (op == 8) {
            av.setFail(av.BIT_ALL(), FailMode(1 + (r >> 8) % 3)); // revert / burn gas / bomb
        } else if (op == 9) {
            av.setFail(0, FailMode.NONE);
        } else {
            // resolve attempts on junk commits, and a settle only when it provably cannot succeed
            _try(other, 0, abi.encodeCall(IPopperRegistry.resolveCommit, (id, other, bytes32(r))));
            IPopperRegistry.Bond memory b = reg.getBond(id);
            bool couldSettle = b.state == IPopperRegistry.BondState.UNBONDING
                && block.timestamp > b.unbondReadyAt && block.timestamp > b.holdUntil;
            if (!couldSettle) _try(other, 0, abi.encodeCall(IPopperRegistry.settle, (id)));
        }
    }

    // ------------------------------------------------------------------ no theft / first valid reveal wins

    struct Model {
        uint256[4] at; // committedAt (0 = none)
        bool[4] live; // commit record still held
        uint256 closedAt;
        int256 winner; // -1 while the bond is open
        uint256 burned;
        uint256[4] refunds;
    }

    function _actors() internal view returns (address[4] memory) {
        return [hunter, other, thief, sequencer];
    }

    /// @dev Four accounts (the hunter, a bystander, a thief, the sequencer) run random commits, reveals, resolves and
    ///      clock jumps against ONE bond, with an independent model deciding each call's exact outcome. At the end the
    ///      hunter payout sits with the first successful revealer only, and ETH is conserved.
    function testFuzz_thesis_noTheft_firstValidRevealWins_independentModel(uint256 seed) public {
        uint256 id = createBond(PRINCIPAL);
        Model memory m;
        m.winner = -1;
        for (uint256 i; i < 18; ++i) {
            _modelStep(m, id, uint256(keccak256(abi.encode(seed, i))));
        }
        _modelVerdict(m, id);
    }

    function _modelStep(Model memory m, uint256 id, uint256 r) internal {
        uint256 who = r % 4;
        uint256 op = (r >> 8) % 8;
        if (op <= 1) _modelCommit(m, id, who);
        else if (op <= 4) _modelReveal(m, id, who);
        else if (op == 5) _modelResolve(m, id, who);
        else skip(op == 6 ? 1 + (r >> 16) % 20 minutes : 1 + (r >> 16) % 30 hours);
    }

    function _modelCommit(Model memory m, uint256 id, uint256 who) internal {
        address a = _actors()[who];
        bytes32 h = reg.commitHashOf(id, a, digestOf(PROOF, SALT), SALT);
        (bool ok, bytes4 sel) = _try(a, DEP, abi.encodeCall(IPopperRegistry.commitChallenge, (id, h)));
        if (m.winner >= 0) {
            assertFalse(ok);
            assertEq(sel, IPopperRegistry.NotSlashable.selector);
        } else if (m.live[who]) {
            assertFalse(ok);
            assertEq(sel, IPopperRegistry.CommitExists.selector);
        } else {
            assertTrue(ok);
            m.at[who] = block.timestamp;
            m.live[who] = true;
        }
    }

    function _modelReveal(Model memory m, uint256 id, uint256 who) internal {
        address a = _actors()[who];
        (bool ok, bytes4 sel) =
            _try(a, 0, abi.encodeCall(IPopperRegistry.revealAndFalsify, (id, PROOF, SALT)));
        if (m.winner >= 0) {
            assertFalse(ok);
            assertEq(sel, IPopperRegistry.NotSlashable.selector);
        } else if (!m.live[who]) {
            assertFalse(ok);
            assertEq(sel, IPopperRegistry.NoSuchCommit.selector, "only a commit bound to msg.sender reveals");
        } else if (block.timestamp < m.at[who] + MAT) {
            assertFalse(ok);
            assertEq(sel, IPopperRegistry.CommitNotMature.selector);
        } else if (block.timestamp > m.at[who] + MAT + WIN) {
            assertFalse(ok);
            assertEq(sel, IPopperRegistry.RevealWindowClosed.selector);
        } else {
            assertTrue(ok, "a mature, in-window commit of the caller must reveal");
            m.winner = int256(who);
            m.closedAt = block.timestamp;
            m.live[who] = false;
            m.refunds[who] += DEP;
        }
    }

    /// @dev Anyone (here the sequencer) resolves somebody's commit: refund if the bond closed inside that commit's
    ///      window, burn if the window passed with the bond alive, otherwise refused.
    function _modelResolve(Model memory m, uint256 id, uint256 who) internal {
        address a = _actors()[who];
        bytes32 h = reg.commitHashOf(id, a, digestOf(PROOF, SALT), SALT);
        (bool ok, bytes4 sel) = _try(sequencer, 0, abi.encodeCall(IPopperRegistry.resolveCommit, (id, a, h)));
        if (!m.live[who]) {
            assertFalse(ok);
            assertEq(sel, IPopperRegistry.NoSuchCommit.selector);
            return;
        }
        uint256 deadline = m.at[who] + MAT + WIN;
        if (m.winner >= 0 && m.closedAt <= deadline) {
            assertTrue(ok);
            m.refunds[who] += DEP;
            m.live[who] = false;
        } else if (block.timestamp > deadline) {
            assertTrue(ok);
            m.burned += DEP;
            m.live[who] = false;
        } else {
            assertFalse(ok);
            assertEq(sel, IPopperRegistry.CommitStillLive.selector);
        }
    }

    function _modelVerdict(Model memory m, uint256 id) internal view {
        address[4] memory a = _actors();
        IPopperRegistry.Bond memory b = reg.getBond(id);
        if (m.winner >= 0) {
            assertEq(uint8(b.state), uint8(IPopperRegistry.BondState.FALSIFIED));
            assertEq(b.closedAt, m.closedAt);
            for (uint256 k; k < 4; ++k) {
                assertEq(
                    reg.shareCredits(address(vault), a[k]),
                    int256(k) == m.winner ? SHARES - FEE : 0,
                    "payout only to the first valid revealer"
                );
            }
            assertEq(reg.shareCredits(address(vault), sink), FEE);
        } else {
            assertEq(uint8(b.state), uint8(IPopperRegistry.BondState.ACTIVE));
            assertEq(b.shares, SHARES);
            for (uint256 k; k < 4; ++k) {
                assertEq(reg.shareCredits(address(vault), a[k]), 0);
            }
        }
        uint256 expected = m.burned;
        for (uint256 k; k < 4; ++k) {
            assertEq(reg.ethCredits(a[k]), m.refunds[k], "ETH credits follow the model");
            expected += m.refunds[k] + (m.live[k] ? DEP : 0);
        }
        assertEq(reg.ethCredits(BURN), m.burned);
        assertEq(address(reg).balance, expected, "ETH is conserved: balance = credits + live deposits");
    }
}
