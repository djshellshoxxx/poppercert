// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {PopperRegistry} from "../../src/PopperRegistry.sol";
import {MockERC20} from "../mocks/MockERC20.sol";
import {MockVault} from "../mocks/MockVault.sol";
import {ToggleVault} from "../mocks/inv/ToggleVault.sol";
import {HashPreimageFalsifier} from "../mocks/MockFalsifiers.sol";

/// @dev Minimal common surface of `MockVault` and `ToggleVault` (both are test doubles, not OZ contracts).
interface IVaultLike {
    function totalAssets() external view returns (uint256);
    function convertToShares(uint256 assets) external view returns (uint256);
    function convertToAssets(uint256 shares) external view returns (uint256);
    function previewWithdraw(uint256 assets) external view returns (uint256);
    function deposit(uint256 assets, address receiver) external returns (uint256);
    function balanceOf(address who) external view returns (uint256);
    function transfer(address to, uint256 amount) external returns (bool);
    function approve(address spender, uint256 amount) external returns (bool);
    function simulateYield(uint256 amount) external;
    function simulateLoss(uint256 amount) external;
}

/// @dev Ghost state of the invariant campaign: an independent reference model of the registry's bookkeeping written
///      from the design document (sections 5, 7, 8) and updated only from oracle values computed by the handler, never
///      by copying numbers out of the registry. Invariants compare registry state against it field by field.
abstract contract Ghost is Test {
    // ---- constants restated from the spec (NOT read from the registry, so a changed constant is detected) ----
    uint256 internal constant MAX_AMOUNT = type(uint128).max;
    uint256 internal constant YEAR = 365 days;
    uint256 internal constant MATURITY = 10 minutes;
    uint256 internal constant REVEAL_WINDOW = 24 hours;
    uint256 internal constant SLASH_FEE_BPS = 300;
    uint256 internal constant YIELD_FEE_BPS = 1000;
    uint256 internal constant MAX_YIELD_BPS_PER_YEAR = 10_000;
    uint256 internal constant MAX_SKIM_ELAPSED = 90 days;
    uint256 internal constant BPS = 10_000;
    address internal constant BURN = 0x000000000000000000000000000000000000dEaD;

    // BondState as uint8 (registry enum): NONE, ACTIVE, UNBONDING, FALSIFIED, WITHDRAWN
    uint8 internal constant ST_ACTIVE = 1;
    uint8 internal constant ST_UNBONDING = 2;
    uint8 internal constant ST_FALSIFIED = 3;
    uint8 internal constant ST_WITHDRAWN = 4;

    uint256 internal constant MAX_BONDS = 12;
    uint256 internal constant MAX_COMMITS = 36;

    // ---- environment (set by the invariant test) ----
    PopperRegistry public reg;
    MockERC20 public usd;
    ToggleVault public vaultA; // can be made hostile
    MockVault public vaultB; // always honest
    HashPreimageFalsifier[2] public verifiers; // [1] can be broken (code replaced)
    address public sink;
    address[3] public claimants;
    address[3] public hunters;
    address public other;

    struct BondGhost {
        // creation parameters
        address claimant;
        address vault;
        uint8 verifierIdx;
        uint96 deposit;
        uint16 tranche;
        uint40 unbondingPeriod;
        bytes32 immHash;
        // reference bookkeeping (design section 7)
        uint256 shares;
        uint256 principal;
        uint256 baseline;
        uint256 lastSkimAt;
        uint8 state;
        uint256 closedAt;
        uint256 unbondReadyAt;
        // SCD (D17)
        uint256 scdAcc;
        uint256 scdAt;
        uint256 scdLast; // last observed value (monotonicity)
        // commit holdback (D16) and informational challenge flag
        uint256 holdCommitAt; // latest commit made while UNBONDING and before unbondReadyAt (0 = none)
        uint256 maxDeadline; // latest reveal deadline of any commit
        // fee ghosts
        uint256 feeShares; // cumulative fee shares credited from this bond
        uint256 feeAssets; // cumulative fee in asset units (spec formula, at time of charge)
        uint256 yieldY; // cumulative recognised yield y (spec formula)
        uint256 deposits; // number of deposits (dust bound)
        bool drawdown; // vault share price fell at some point while the bond existed
        // finality
        bytes32 terminalHash;
    }

    struct CommitRec {
        uint256 bondId;
        address hunter;
        bytes32 hash;
        bytes32 salt;
        bool valid; // hunter knows the preimage
        bool live;
        uint96 deposit;
        uint256 committedAt;
    }

    uint256[] internal bondIds;
    mapping(uint256 => BondGhost) internal g;
    CommitRec[] internal commits;
    mapping(bytes32 => bool) internal liveKey; // keccak(hunter, hash) of live commits

    // ghost ledgers (oracle-maintained credits)
    mapping(address vault => mapping(address account => uint256)) public gCredit;
    mapping(address account => uint256) public gEth;
    mapping(address vault => uint256) public sharesDonated;
    mapping(address vault => uint256) public slashFeeShares; // cumulative 3% slash fees credited to the sink
    mapping(address vault => uint256) public sinkOut; // shares pulled out of the sink's ledger
    mapping(address vault => bool) public yieldEver;
    mapping(address vault => bool) public lossEver;

    // ETH flows
    uint256 public ethIn; // msg.value of successful commits
    uint256 public ethCreditedGhost; // deposits that left the live-commit set (refund, reveal refund, burn)
    uint256 public ethOut; // withdrawn
    uint256 public ethDonated;

    bool public verifierBroken; // verifiers[1] code replaced

    // violations recorded by oracle checks inside actions (actions never revert on their own bookkeeping)
    uint256 public violations;
    string public firstViolation;

    // coverage counters (per action: successful executions)
    mapping(bytes32 => uint256) public hits;
    bytes32[] internal hitNames;

    function _hit(bytes32 name) internal {
        if (hits[name]++ == 0) hitNames.push(name);
    }

    function hitNamesLength() external view returns (uint256) {
        return hitNames.length;
    }

    function hitName(uint256 i) external view returns (bytes32) {
        return hitNames[i];
    }

    function _fail(string memory m) internal {
        if (violations++ == 0) firstViolation = m;
    }

    function _check(bool ok, string memory m) internal {
        if (!ok) _fail(m);
    }

    // ---- views for the invariant contract ----
    function bondCountG() external view returns (uint256) {
        return bondIds.length;
    }

    function bondIdAt(uint256 i) external view returns (uint256) {
        return bondIds[i];
    }

    function bondGhost(uint256 id) external view returns (BondGhost memory) {
        return g[id];
    }

    function isLiveKey(address hunter, bytes32 hash) external view returns (bool) {
        return liveKey[keccak256(abi.encode(hunter, hash))];
    }

    function commitCount() external view returns (uint256) {
        return commits.length;
    }

    function commitAt(uint256 i) external view returns (CommitRec memory) {
        return commits[i];
    }

    function vaults() public view returns (address[2] memory v) {
        v[0] = address(vaultA);
        v[1] = address(vaultB);
    }

    /// @dev Every account a credit may legitimately reach, plus `other`, which must always stay at zero.
    function knownAccounts() public view returns (address[9] memory a) {
        a[0] = claimants[0];
        a[1] = claimants[1];
        a[2] = claimants[2];
        a[3] = hunters[0];
        a[4] = hunters[1];
        a[5] = hunters[2];
        a[6] = other;
        a[7] = sink;
        a[8] = BURN;
    }

    function isHostile(address vault) public view returns (bool) {
        return vault == address(vaultA) && vaultA.mode() != 0;
    }

    function expectedHold(uint256 id) public view returns (uint256) {
        uint256 c = g[id].holdCommitAt;
        return c == 0 ? 0 : c + MATURITY + REVEAL_WINDOW;
    }
}
