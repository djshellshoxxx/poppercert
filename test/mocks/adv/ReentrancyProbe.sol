// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC4626} from "@openzeppelin/contracts/interfaces/IERC4626.sol";
import {IPopperRegistry} from "../../../src/interfaces/IPopperRegistry.sol";
import {IFalsifier} from "../../../src/interfaces/IFalsifier.sol";

/// @dev TEST ONLY. Mix-in for hostile callees. `_probe()` calls every state-changing registry function once and
///      records, per function, how many attempts were made and how many died with the registry's reentrancy
///      guard error. A hook (vault deposit, asset transferFrom, share transfer, ETH receive) calls `_probe()` and
///      then returns normally, so the outer registry call still completes and the test can compare end states.
abstract contract ReentrancyProbe {
    uint256 internal constant PROBE_N = 13;
    bytes4 internal constant GUARD = bytes4(keccak256("ReentrancyGuardReentrantCall()"));

    IPopperRegistry public probeReg;
    uint256 public probeBondId;
    bytes32 public probeCommitHash;
    address public probeVault;
    address public probeVerifier;
    bool public probeArmed;
    uint256 public probeRuns;

    uint256[13] internal _attempts;
    uint256[13] internal _blocked;
    bool[13] internal _lastOk;
    bytes4[13] internal _lastSel;

    function configureProbe(
        address reg,
        uint256 bondId,
        bytes32 commitHash,
        address vault_,
        address verifier_
    ) external {
        probeReg = IPopperRegistry(reg);
        probeBondId = bondId;
        probeCommitHash = commitHash;
        probeVault = vault_;
        probeVerifier = verifier_;
    }

    function armProbe(bool on) external {
        probeArmed = on;
    }

    /// @return attempts how many times function `i` was tried, blocked how many died with the guard error
    function probeStat(uint256 i)
        external
        view
        returns (uint256 attempts, uint256 blocked, bool lastOk, bytes4 lastSelector)
    {
        return (_attempts[i], _blocked[i], _lastOk[i], _lastSel[i]);
    }

    function probeName(uint256 i) public pure returns (string memory) {
        string[13] memory n = [
            "createBond",
            "topUp",
            "skimYield",
            "harvestYield",
            "initiateUnbond",
            "settle",
            "commitChallenge",
            "revealAndFalsify",
            "resolveCommit",
            "withdrawShares",
            "withdrawEth",
            "sweepFees",
            "sweepEth"
        ];
        return n[i];
    }

    function _probeCalls() private view returns (bytes[13] memory cd) {
        IPopperRegistry.CreateParams memory p = IPopperRegistry.CreateParams({
            vault: IERC4626(probeVault),
            verifier: IFalsifier(probeVerifier),
            claimParams: "",
            specHash: bytes32(0),
            uri: "",
            unbondingPeriod: 14 days,
            trancheBps: 0,
            commitDepositWei: 0.01 ether,
            assets: 1,
            minShares: 0
        });
        uint256 id = probeBondId;
        bytes32 h = probeCommitHash;
        cd[0] = abi.encodeCall(IPopperRegistry.createBond, (p));
        cd[1] = abi.encodeCall(IPopperRegistry.topUp, (id, 1, 0));
        cd[2] = abi.encodeCall(IPopperRegistry.skimYield, (id));
        cd[3] = abi.encodeCall(IPopperRegistry.harvestYield, (id));
        cd[4] = abi.encodeCall(IPopperRegistry.initiateUnbond, (id));
        cd[5] = abi.encodeCall(IPopperRegistry.settle, (id));
        cd[6] = abi.encodeCall(IPopperRegistry.commitChallenge, (id, h));
        cd[7] = abi.encodeCall(IPopperRegistry.revealAndFalsify, (id, bytes("x"), bytes32(0)));
        cd[8] = abi.encodeCall(IPopperRegistry.resolveCommit, (id, address(this), h));
        cd[9] = abi.encodeCall(IPopperRegistry.withdrawShares, (probeVault, address(this), 1));
        cd[10] = abi.encodeCall(IPopperRegistry.withdrawEth, (address(this), 1));
        cd[11] = abi.encodeCall(IPopperRegistry.sweepFees, (probeVault));
        cd[12] = abi.encodeCall(IPopperRegistry.sweepEth, ());
    }

    function _probe() internal {
        if (!probeArmed) return;
        probeArmed = false; // never recurse, even if a reentry unexpectedly succeeds
        probeRuns++;
        bytes[13] memory cd = _probeCalls();
        for (uint256 i; i < PROBE_N; ++i) {
            (bool ok, bytes memory ret) = address(probeReg).call(cd[i]);
            _attempts[i]++;
            bytes4 sel = ret.length >= 4 ? bytes4(ret) : bytes4(0);
            _lastOk[i] = ok;
            _lastSel[i] = sel;
            if (!ok && sel == GUARD) _blocked[i]++;
        }
        probeArmed = true;
    }
}
