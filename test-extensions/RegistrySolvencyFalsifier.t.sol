// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {console2} from "forge-std/console2.sol";
import {IERC4626} from "@openzeppelin/contracts/interfaces/IERC4626.sol";

import {PopperRegistry} from "../src/PopperRegistry.sol";
import {IPopperRegistry} from "../src/interfaces/IPopperRegistry.sol";
import {IFalsifier} from "../src/interfaces/IFalsifier.sol";
import {RegistrySolvencyFalsifier} from "../extensions/RegistrySolvencyFalsifier.sol";

import {MockERC20} from "../test/mocks/MockERC20.sol";
import {MockVault} from "../test/mocks/MockVault.sol";
import {HashPreimageFalsifier} from "../test/mocks/MockFalsifiers.sol";
import {Misbehave, FailMode} from "../test/mocks/adv/Misbehave.sol";

/// @dev TEST ONLY. Hostile vault whose `balanceOf` fails per `FailMode` (revert, gas-burn, 352 KiB return bomb,
///      short/long/empty return) or returns a configurable constant balance.
contract HostileBalanceVault is Misbehave {
    FailMode public mode;
    uint256 public fixedBalance;

    function setMode(FailMode m) external {
        mode = m;
    }

    function setFixedBalance(uint256 bal) external {
        mode = FailMode.NONE;
        fixedBalance = bal;
    }

    function balanceOf(address) external view returns (uint256) {
        _misbehave(mode);
        return fixedBalance;
    }
}

/// @dev TEST ONLY. Minimal mock registry to exercise fail-closed `try/catch` branches and uint256 overflow latching
///      (unreachable on real `PopperRegistry`, which caps stored amounts at `type(uint128).max`).
contract MockSolvencyRegistry {
    bool public revertGetBond;
    bool public revertShareCredits;
    bool public revertGetCommit;
    bool public revertEthCredits;

    mapping(uint256 => IPopperRegistry.Bond) private _bonds;
    mapping(address => mapping(address => uint256)) private _shareCredits;
    mapping(bytes32 => IPopperRegistry.Commit) private _commits;
    mapping(address => uint256) private _ethCredits;

    receive() external payable {}

    function setReverts(bool rBond, bool rShare, bool rCommit, bool rEth) external {
        revertGetBond = rBond;
        revertShareCredits = rShare;
        revertGetCommit = rCommit;
        revertEthCredits = rEth;
    }

    function setBond(uint256 bondId, address vault, uint256 shares) external {
        _bonds[bondId].vault = IERC4626(vault);
        _bonds[bondId].shares = shares;
        _bonds[bondId].state = IPopperRegistry.BondState.ACTIVE;
    }

    function setShareCredit(address vault, address account, uint256 amount) external {
        _shareCredits[vault][account] = amount;
    }

    function setCommit(address hunter, bytes32 commitHash, uint256 bondId, uint96 deposit, uint40 committedAt)
        external
    {
        _commits[keccak256(abi.encode(hunter, commitHash))] =
            IPopperRegistry.Commit({bondId: bondId, deposit: deposit, committedAt: committedAt});
    }

    function setEthCredit(address account, uint256 amount) external {
        _ethCredits[account] = amount;
    }

    function getBond(uint256 bondId) external view returns (IPopperRegistry.Bond memory) {
        if (revertGetBond) revert("getBond");
        return _bonds[bondId];
    }

    function shareCredits(address vault, address account) external view returns (uint256) {
        if (revertShareCredits) revert("shareCredits");
        return _shareCredits[vault][account];
    }

    function getCommit(address hunter, bytes32 commitHash)
        external
        view
        returns (IPopperRegistry.Commit memory)
    {
        if (revertGetCommit) revert("getCommit");
        return _commits[keccak256(abi.encode(hunter, commitHash))];
    }

    function ethCredits(address account) external view returns (uint256) {
        if (revertEthCredits) revert("ethCredits");
        return _ethCredits[account];
    }
}

contract RegistrySolvencyFalsifierTest is Test {
    PopperRegistry internal reg;
    RegistrySolvencyFalsifier internal verifier;
    MockERC20 internal usd;
    MockVault internal vault;
    MockVault internal otherVault;
    HashPreimageFalsifier internal dummyVerifier;

    address internal claimant = makeAddr("claimant");
    address internal hunter = makeAddr("hunter");
    address internal hunter2 = makeAddr("hunter2");
    address internal sink = makeAddr("sink");
    address internal drainSink = makeAddr("drainSink");

    uint256 internal constant ONE = 1e6;
    uint256 internal constant PRINCIPAL = 10_000 * ONE;
    uint96 internal constant DEPOSIT = 0.01 ether;
    uint40 internal constant UNBOND = 14 days;

    uint256 internal constant VERIFIER_CAP = 300_000;
    uint256 internal constant REVEAL_TX_BUDGET = 500_000;
    /// @dev Conservative EIP-2929 cold-account delta omitted by Foundry's `vm.cool()` (`EXTCODEHASH` / cold
    ///      `STATICCALL` on verifier, registry, and vault).
    uint256 internal constant LIVE_COLD_ACCOUNT_MARGIN = 7_500;

    function setUp() public {
        reg = new PopperRegistry(sink, 0.001 ether, 1 ether);
        verifier = new RegistrySolvencyFalsifier();
        usd = new MockERC20("Mock USD", "mUSD", 6);
        vault = new MockVault(usd, 3);
        otherVault = new MockVault(usd, 3);
        dummyVerifier = new HashPreimageFalsifier();

        vm.deal(claimant, 100 ether);
        vm.deal(hunter, 100 ether);
        vm.deal(hunter2, 100 ether);
    }

    /*//////////////////////////////////////////////////////////////
                                HELPERS
    //////////////////////////////////////////////////////////////*/

    function _claim(address r, address v) internal pure returns (bytes memory) {
        return abi.encode(r, v);
    }

    function _shareProof(uint256[] memory bondIds, address[] memory creditHolders)
        internal
        pure
        returns (bytes memory)
    {
        return abi.encode(uint8(1), bondIds, creditHolders);
    }

    function _ethProof(RegistrySolvencyFalsifier.CommitRef[] memory commits, address[] memory creditHolders)
        internal
        pure
        returns (bytes memory)
    {
        return abi.encode(uint8(2), commits, creditHolders);
    }

    function _createDummyBond(MockVault v, uint256 assets) internal returns (uint256 id) {
        usd.mint(claimant, assets);
        vm.startPrank(claimant);
        usd.approve(address(reg), assets);
        id = reg.createBond(
            IPopperRegistry.CreateParams({
                vault: IERC4626(address(v)),
                verifier: IFalsifier(address(dummyVerifier)),
                claimParams: abi.encode(keccak256("secret")),
                specHash: keccak256("dummy-spec"),
                uri: "ipfs://dummy",
                unbondingPeriod: UNBOND,
                trancheBps: 500,
                commitDepositWei: DEPOSIT,
                assets: assets,
                minShares: 0
            })
        );
        vm.stopPrank();
    }

    function _createDogfoodBond(address pinnedVault, uint256 assets) internal returns (uint256 id) {
        usd.mint(claimant, assets);
        vm.startPrank(claimant);
        usd.approve(address(reg), assets);
        id = reg.createBond(
            IPopperRegistry.CreateParams({
                vault: IERC4626(address(vault)),
                verifier: IFalsifier(address(verifier)),
                claimParams: _claim(address(reg), pinnedVault),
                specHash: keccak256("popper-dogfood-solvency-v1"),
                uri: "ipfs://popper-dogfood-solvency",
                unbondingPeriod: UNBOND,
                trancheBps: 500,
                commitDepositWei: DEPOSIT,
                assets: assets,
                minShares: 0
            })
        );
        vm.stopPrank();
    }

    function _commit(uint256 bondId, address who, bytes memory proof, bytes32 salt)
        internal
        returns (bytes32 commitHash)
    {
        bytes32 digest = keccak256(abi.encodePacked(salt, proof));
        commitHash = reg.commitHashOf(bondId, who, digest, salt);
        vm.prank(who);
        reg.commitChallenge{value: DEPOSIT}(bondId, commitHash);
    }

    function _drainShares(MockVault v, uint256 amount) internal {
        vm.prank(address(reg));
        require(v.transfer(drainSink, amount), "drain");
    }

    function _sortAddresses(address[] memory arr) internal pure {
        uint256 n = arr.length;
        for (uint256 i; i < n; ++i) {
            for (uint256 j = i + 1; j < n; ++j) {
                if (arr[j] < arr[i]) (arr[i], arr[j]) = (arr[j], arr[i]);
            }
        }
    }

    function _sortCommits(RegistrySolvencyFalsifier.CommitRef[] memory arr) internal pure {
        uint256 n = arr.length;
        for (uint256 i; i < n; ++i) {
            for (uint256 j = i + 1; j < n; ++j) {
                if (
                    arr[j].hunter < arr[i].hunter
                        || (arr[j].hunter == arr[i].hunter && arr[j].commitHash < arr[i].commitHash)
                ) {
                    (arr[i], arr[j]) = (arr[j], arr[i]);
                }
            }
        }
    }

    function _calldataIntrinsicGas(bytes memory data) internal pure returns (uint256 gas) {
        gas = 21_000;
        for (uint256 i; i < data.length; ++i) {
            gas += data[i] == 0 ? 4 : 16;
        }
    }

    /*//////////////////////////////////////////////////////////////
                    CONSTANTS & BYTECODE INVARIANTS
    //////////////////////////////////////////////////////////////*/

    function test_constantsAndBytecodeInvariants() public view {
        assertEq(verifier.KIND_SHARE_INSOLVENCY(), 1);
        assertEq(verifier.KIND_ETH_INSOLVENCY(), 2);
        assertEq(verifier.MAX_WITNESS_ITEMS(), 64);
        assertEq(verifier.BALANCE_CALL_GAS(), 50_000);

        bytes memory code = address(verifier).code;
        assertGt(code.length, 23, "deployed runtime code must exceed EIP-7702 designator size");
        assertLt(code.length, 24_576, "runtime bytecode must be below EIP-170 limit");

        // Walk executable opcodes (skipping PUSH1..PUSH32 immediate bytes) and verify zero forbidden or storage
        // opcodes: SLOAD (0x54), SSTORE (0x55), CREATE (0xf0), CALLCODE (0xf2), DELEGATECALL (0xf4),
        // CREATE2 (0xf5), SELFDESTRUCT (0xff).
        uint256 i;
        while (i < code.length) {
            uint8 op = uint8(code[i]);
            assertTrue(op != 0x54, "unexpected SLOAD: verifier must be stateless");
            assertTrue(op != 0x55, "unexpected SSTORE: verifier must be stateless");
            assertTrue(op != 0xf0, "forbidden CREATE opcode");
            assertTrue(op != 0xf2, "forbidden CALLCODE opcode");
            assertTrue(op != 0xf4, "forbidden DELEGATECALL opcode");
            assertTrue(op != 0xf5, "forbidden CREATE2 opcode");
            assertTrue(op != 0xff, "forbidden SELFDESTRUCT opcode");

            if (op >= 0x60 && op <= 0x7f) {
                i += 1 + (op - 0x5f);
            } else {
                i += 1;
            }
        }
    }

    /*//////////////////////////////////////////////////////////////
                         VALIDATE CLAIM MATRIX
    //////////////////////////////////////////////////////////////*/

    function test_validateClaim_matrix() public {
        address eoaReg = makeAddr("eoaReg");
        address eoaVault = makeAddr("eoaVault");

        // Valid claims: (reg, vault) and (reg, address(0))
        assertTrue(verifier.validateClaim(_claim(address(reg), address(vault))));
        assertTrue(verifier.validateClaim(_claim(address(reg), address(0))));

        // Wrong lengths: 0, 32, 63, 65, 96
        assertFalse(verifier.validateClaim(""));
        assertFalse(verifier.validateClaim(abi.encode(address(reg))));
        assertFalse(verifier.validateClaim(new bytes(63)));
        assertFalse(verifier.validateClaim(new bytes(65)));
        assertFalse(verifier.validateClaim(abi.encode(address(reg), address(vault), uint256(0))));

        // Dirty upper 12 bits in registry word
        bytes memory dirtyReg = abi.encode(
            (uint256(1) << 160) | uint256(uint160(address(reg))), uint256(uint160(address(vault)))
        );
        assertFalse(verifier.validateClaim(dirtyReg));

        bytes memory dirtyRegMsb =
            abi.encode((uint256(1) << 255) | uint256(uint160(address(reg))), uint256(0));
        assertFalse(verifier.validateClaim(dirtyRegMsb));

        // Dirty upper 12 bits in vault word (non-zero vault and zero-low-160-bits vault)
        bytes memory dirtyVault = abi.encode(
            uint256(uint160(address(reg))), (uint256(1) << 160) | uint256(uint160(address(vault)))
        );
        assertFalse(verifier.validateClaim(dirtyVault));

        bytes memory dirtyZeroVault = abi.encode(uint256(uint160(address(reg))), uint256(1) << 160);
        assertFalse(verifier.validateClaim(dirtyZeroVault));

        // Zero registry
        assertFalse(verifier.validateClaim(_claim(address(0), address(vault))));
        assertFalse(verifier.validateClaim(_claim(address(0), address(0))));

        // EOA registry
        assertFalse(verifier.validateClaim(_claim(eoaReg, address(vault))));
        assertFalse(verifier.validateClaim(_claim(eoaReg, address(0))));

        // EOA vault
        assertFalse(verifier.validateClaim(_claim(address(reg), eoaVault)));

        // Every invalid claim also fails cleanly (returns false, never reverts) in isFalsified even with a real
        // ETH insolvency present on `reg`.
        uint256 id = _createDummyBond(vault, PRINCIPAL);
        bytes32 h = _commit(id, hunter, "x", bytes32(uint256(1)));
        vm.deal(address(reg), address(reg).balance - 1);

        RegistrySolvencyFalsifier.CommitRef[] memory commits = new RegistrySolvencyFalsifier.CommitRef[](1);
        commits[0] = RegistrySolvencyFalsifier.CommitRef({hunter: hunter, commitHash: h});
        bytes memory validEthProof = _ethProof(commits, new address[](0));
        assertTrue(verifier.isFalsified(_claim(address(reg), address(vault)), validEthProof));

        assertFalse(verifier.isFalsified("", validEthProof));
        assertFalse(verifier.isFalsified(dirtyReg, validEthProof));
        assertFalse(verifier.isFalsified(dirtyVault, validEthProof));
        assertFalse(verifier.isFalsified(dirtyZeroVault, validEthProof));
        assertFalse(verifier.isFalsified(_claim(address(0), address(vault)), validEthProof));
        assertFalse(verifier.isFalsified(_claim(eoaReg, address(vault)), validEthProof));
        assertFalse(verifier.isFalsified(_claim(address(reg), eoaVault), validEthProof));
    }

    function testFuzz_validateClaim_matchesCanonicalAndNeverReverts(bytes calldata raw) public view {
        bool valid = verifier.validateClaim(raw);
        bool expected = false;
        if (raw.length == 64) {
            uint256 rWord = uint256(bytes32(raw[0:32]));
            uint256 vWord = uint256(bytes32(raw[32:64]));
            if (rWord != 0 && rWord <= type(uint160).max && vWord <= type(uint160).max) {
                address r = address(uint160(rWord));
                address v = address(uint160(vWord));
                if (r.code.length > 0 && (v == address(0) || v.code.length > 0)) {
                    expected = true;
                }
            }
        }
        assertEq(valid, expected);

        if (!valid) {
            address[] memory holders = new address[](1);
            holders[0] = claimant;
            assertFalse(
                verifier.isFalsified(raw, _ethProof(new RegistrySolvencyFalsifier.CommitRef[](0), holders))
            );
        }
    }

    /*//////////////////////////////////////////////////////////////
                      MODE 1: SHARE INSOLVENCY
    //////////////////////////////////////////////////////////////*/

    function test_shareMode_exactSolventSurplusAndOneWeiDeficit() public {
        uint256 id1 = _createDummyBond(vault, PRINCIPAL);
        uint256 id2 = _createDummyBond(vault, PRINCIPAL * 2);

        // Accrue yield and create shareCredits for FEE_SINK and claimant.
        vault.simulateYield(5_000 * ONE);
        vm.warp(block.timestamp + 30 days);
        vm.prank(claimant);
        reg.harvestYield(id1);

        uint256[] memory bondIds = new uint256[](2);
        bondIds[0] = id1;
        bondIds[1] = id2;

        address[] memory holders = new address[](2);
        holders[0] = claimant;
        holders[1] = sink;
        _sortAddresses(holders);

        bytes memory claim = _claim(address(reg), address(vault));
        bytes memory proof = _shareProof(bondIds, holders);

        // Exact solvent boundary: L == B -> false
        uint256 liabilities = reg.getBond(id1).shares + reg.getBond(id2).shares
            + reg.shareCredits(address(vault), claimant) + reg.shareCredits(address(vault), sink);
        assertEq(liabilities, vault.balanceOf(address(reg)));
        assertFalse(verifier.isFalsified(claim, proof));

        // 1-wei surplus (direct share donation): L < B -> false
        usd.mint(address(this), ONE);
        usd.approve(address(vault), ONE);
        vault.deposit(ONE, address(this));
        require(vault.transfer(address(reg), 1), "donate");
        assertEq(vault.balanceOf(address(reg)), liabilities + 1);
        assertFalse(verifier.isFalsified(claim, proof));

        // Drain 1 wei -> back to exact L == B -> false
        _drainShares(vault, 1);
        assertFalse(verifier.isFalsified(claim, proof));

        // Drain 1 more wei -> L == B + 1 -> true!
        _drainShares(vault, 1);
        assertTrue(verifier.isFalsified(claim, proof));

        // Partial subsets (bonds only or credits only) are still <= B -> false
        assertFalse(verifier.isFalsified(claim, _shareProof(bondIds, new address[](0))));
        assertFalse(verifier.isFalsified(claim, _shareProof(new uint256[](0), holders)));

        // Mode 1 rejected cleanly when claimParams has vault == address(0)
        assertFalse(verifier.isFalsified(_claim(address(reg), address(0)), proof));
    }

    function test_shareMode_creditsOnlyAndClosedSameVaultBond() public {
        uint256 id = _createDummyBond(vault, PRINCIPAL);
        vm.prank(claimant);
        reg.initiateUnbond(id);
        vm.warp(block.timestamp + UNBOND + 1);
        reg.settle(id);
        assertEq(reg.getBond(id).shares, 0);
        assertGt(reg.shareCredits(address(vault), claimant), 0);

        bytes memory claim = _claim(address(reg), address(vault));
        uint256[] memory emptyBonds = new uint256[](0);
        uint256[] memory closedBond = new uint256[](1);
        closedBond[0] = id;
        address[] memory holders = new address[](1);
        holders[0] = claimant;

        // Solvent -> false
        assertFalse(verifier.isFalsified(claim, _shareProof(emptyBonds, holders)));
        assertFalse(verifier.isFalsified(claim, _shareProof(closedBond, holders)));

        // 1-wei deficit -> true both with credits-only AND when closed same-vault bond is listed
        _drainShares(vault, 1);
        assertTrue(verifier.isFalsified(claim, _shareProof(emptyBonds, holders)));
        assertTrue(verifier.isFalsified(claim, _shareProof(closedBond, holders)));

        // address(0) as first credit holder in strictly ascending list is valid
        address[] memory holdersWithZero = new address[](2);
        holdersWithZero[0] = address(0);
        holdersWithZero[1] = claimant;
        assertTrue(verifier.isFalsified(claim, _shareProof(emptyBonds, holdersWithZero)));
    }

    function test_shareMode_rejectsDuplicatesUnsortedZeroBondAndDirtyBits() public {
        uint256 id1 = _createDummyBond(vault, PRINCIPAL);
        uint256 id2 = _createDummyBond(vault, PRINCIPAL);
        vault.simulateYield(5_000 * ONE);
        vm.warp(block.timestamp + 30 days);
        vm.prank(claimant);
        reg.harvestYield(id1);

        bytes memory claim = _claim(address(reg), address(vault));

        // Duplicate bondId [1, 1] rejected on solvent registry (would double-count if accepted!)
        uint256[] memory dupBonds = new uint256[](2);
        dupBonds[0] = id1;
        dupBonds[1] = id1;
        assertFalse(verifier.isFalsified(claim, _shareProof(dupBonds, new address[](0))));

        // Drain 1 wei so valid proofs WOULD return true; verify every ordering/duplicate violation STILL returns false.
        _drainShares(vault, 1);

        // Duplicate bondId [1, 1] -> false
        assertFalse(verifier.isFalsified(claim, _shareProof(dupBonds, new address[](0))));

        // Unsorted bondIds [2, 1] -> false
        uint256[] memory unsortedBonds = new uint256[](2);
        unsortedBonds[0] = id2;
        unsortedBonds[1] = id1;
        assertFalse(verifier.isFalsified(claim, _shareProof(unsortedBonds, new address[](0))));

        // Zero bondId [0, 1] -> false
        uint256[] memory zeroBond = new uint256[](2);
        zeroBond[0] = 0;
        zeroBond[1] = id1;
        assertFalse(verifier.isFalsified(claim, _shareProof(zeroBond, new address[](0))));

        // Duplicate creditHolders [claimant, claimant] and [0, 0] -> false
        address[] memory dupHolders = new address[](2);
        dupHolders[0] = claimant;
        dupHolders[1] = claimant;
        uint256[] memory validBonds = new uint256[](2);
        validBonds[0] = id1;
        validBonds[1] = id2;
        assertFalse(verifier.isFalsified(claim, _shareProof(validBonds, dupHolders)));

        address[] memory dupZeroHolders = new address[](2);
        dupZeroHolders[0] = address(0);
        dupZeroHolders[1] = address(0);
        assertFalse(verifier.isFalsified(claim, _shareProof(validBonds, dupZeroHolders)));

        // Unsorted creditHolders -> false
        address[] memory unsortedHolders = new address[](2);
        unsortedHolders[0] = claimant > sink ? claimant : sink;
        unsortedHolders[1] = claimant > sink ? sink : claimant;
        assertFalse(verifier.isFalsified(claim, _shareProof(validBonds, unsortedHolders)));

        // Dirty upper bits in creditHolders: [uint160(claimant), (1<<160) | uint160(claimant)] is strictly ascending
        // as uint256, but would double-count `claimant` if upper bits were truncated! Must return false.
        uint256[] memory dirtyHolderWords = new uint256[](2);
        dirtyHolderWords[0] = uint256(uint160(claimant));
        dirtyHolderWords[1] = (uint256(1) << 160) | uint256(uint160(claimant));
        bytes memory dirtyProof = abi.encode(uint8(1), validBonds, dirtyHolderWords);
        assertFalse(verifier.isFalsified(claim, dirtyProof));
    }

    function test_shareMode_rejectsWrongVaultAndNonexistentBond() public {
        uint256 idVault = _createDummyBond(vault, PRINCIPAL);
        uint256 idOther = _createDummyBond(otherVault, PRINCIPAL * 10);

        bytes memory claim = _claim(address(reg), address(vault));

        // Trying to include a bond from `otherVault` against `vault` -> false (even though otherVault's shares >> vault balance)
        uint256[] memory otherOnly = new uint256[](1);
        otherOnly[0] = idOther;
        assertFalse(verifier.isFalsified(claim, _shareProof(otherOnly, new address[](0))));

        // Drain vault completely so idVault alone exceeds balance, then append wrong-vault bond -> MUST still return false!
        _drainShares(vault, vault.balanceOf(address(reg)));
        uint256[] memory mixed = new uint256[](2);
        mixed[0] = idVault;
        mixed[1] = idOther;
        assertFalse(verifier.isFalsified(claim, _shareProof(mixed, new address[](0))));

        // Nonexistent bondId (999) has b.vault == address(0) != vault -> false
        uint256[] memory withMissing = new uint256[](2);
        withMissing[0] = idVault;
        withMissing[1] = 999;
        assertFalse(verifier.isFalsified(claim, _shareProof(withMissing, new address[](0))));
    }

    function test_shareMode_hostileVaultBalanceOfFailsClosed() public {
        HostileBalanceVault badVault = new HostileBalanceVault();
        MockSolvencyRegistry mockReg = new MockSolvencyRegistry();
        mockReg.setBond(1, address(badVault), 1_000);

        bytes memory claim = _claim(address(mockReg), address(badVault));
        uint256[] memory bonds = new uint256[](1);
        bonds[0] = 1;
        bytes memory proof = _shareProof(bonds, new address[](0));

        // Sanity: honest 0 balance -> insolvent (true)
        badVault.setFixedBalance(0);
        assertTrue(verifier.isFalsified(claim, proof));

        // Every hostile vault failure mode returns false cleanly without reverting
        FailMode[6] memory modes = [
            FailMode.REVERT,
            FailMode.BURN_GAS,
            FailMode.BOMB,
            FailMode.SHORT_31,
            FailMode.LONG_64,
            FailMode.EMPTY
        ];
        for (uint256 i; i < modes.length; ++i) {
            badVault.setMode(modes[i]);
            uint256 g0 = gasleft();
            bool res = verifier.isFalsified(claim, proof);
            uint256 used = g0 - gasleft();
            assertFalse(res, "hostile vault must fail closed");
            assertLt(used, VERIFIER_CAP, "hostile vault must stay well within VERIFIER_GAS");
        }
    }

    function test_shareMode_revertingRegistryAndOverflowSafety() public {
        HostileBalanceVault mockVault = new HostileBalanceVault();
        MockSolvencyRegistry mockReg = new MockSolvencyRegistry();
        mockReg.setBond(1, address(mockVault), type(uint256).max);
        mockReg.setBond(2, address(mockVault), 1);
        mockReg.setShareCredit(address(mockVault), address(0x10), type(uint256).max);
        mockReg.setShareCredit(address(mockVault), address(0x20), 1);
        mockReg.setShareCredit(address(mockVault), address(0x30), 5);
        mockVault.setFixedBalance(type(uint256).max);

        bytes memory claim = _claim(address(mockReg), address(mockVault));

        // Bond shares overflow: (2^256 - 1) + 1 > 2^256 - 1 == actualBalance -> true (must NOT wrap to 0!)
        uint256[] memory bonds2 = new uint256[](2);
        bonds2[0] = 1;
        bonds2[1] = 2;
        assertTrue(verifier.isFalsified(claim, _shareProof(bonds2, new address[](0))));

        // Share credits overflow + 3rd item keeps overflow latched -> true
        address[] memory holders3 = new address[](3);
        holders3[0] = address(0x10);
        holders3[1] = address(0x20);
        holders3[2] = address(0x30);
        assertTrue(verifier.isFalsified(claim, _shareProof(new uint256[](0), holders3)));

        // Reverting getBond fails closed -> false
        mockReg.setReverts(true, false, false, false);
        assertFalse(verifier.isFalsified(claim, _shareProof(bonds2, new address[](0))));

        // Reverting shareCredits fails closed -> false
        mockReg.setReverts(false, true, false, false);
        assertFalse(verifier.isFalsified(claim, _shareProof(new uint256[](0), holders3)));
    }

    function test_shareMode_witnessBounds() public {
        HostileBalanceVault mockVault = new HostileBalanceVault();
        MockSolvencyRegistry mockReg = new MockSolvencyRegistry();
        mockReg.setBond(1, address(mockVault), 100);
        mockVault.setFixedBalance(99);

        bytes memory claim = _claim(address(mockReg), address(mockVault));

        // Empty (0 + 0) -> false
        assertFalse(verifier.isFalsified(claim, _shareProof(new uint256[](0), new address[](0))));

        // Exact max 64 items (1 bond + 63 credit holders) -> true
        uint256[] memory oneBond = new uint256[](1);
        oneBond[0] = 1;
        address[] memory holders63 = new address[](63);
        for (uint256 i; i < 63; ++i) {
            holders63[i] = address(uint160(i + 1));
        }
        assertTrue(verifier.isFalsified(claim, _shareProof(oneBond, holders63)));

        // 65 items (1 + 64) -> false
        address[] memory holders64 = new address[](64);
        for (uint256 i; i < 64; ++i) {
            holders64[i] = address(uint160(i + 1));
        }
        assertFalse(verifier.isFalsified(claim, _shareProof(oneBond, holders64)));

        // 65 bonds alone -> false
        uint256[] memory bonds65 = new uint256[](65);
        for (uint256 i; i < 65; ++i) {
            bonds65[i] = i + 1;
        }
        assertFalse(verifier.isFalsified(claim, _shareProof(bonds65, new address[](0))));
    }

    /*//////////////////////////////////////////////////////////////
                       MODE 2: ETH INSOLVENCY
    //////////////////////////////////////////////////////////////*/

    function test_ethMode_exactSolventSurplusAndOneWeiDeficitMixed() public {
        uint256 id = _createDummyBond(vault, PRINCIPAL);
        uint256 id2 = _createDummyBond(vault, PRINCIPAL);

        // Post four commits, let them expire, and resolve them to populate ethCredits[BURN_ADDRESS] = 4 * DEPOSIT.
        bytes32 h1 = _commit(id, hunter, "p1", bytes32(uint256(1)));
        bytes32 h2 = _commit(id, hunter2, "p2", bytes32(uint256(2)));
        bytes32 h3 = _commit(id, hunter, "p3", bytes32(uint256(3)));
        bytes32 h4 = _commit(id2, hunter, "p4", bytes32(uint256(4)));

        vm.warp(block.timestamp + reg.COMMIT_MATURITY() + reg.REVEAL_WINDOW() + 1);
        reg.resolveCommit(id, hunter, h1);
        reg.resolveCommit(id, hunter2, h2);
        reg.resolveCommit(id, hunter, h3);
        reg.resolveCommit(id2, hunter, h4);
        assertEq(reg.ethCredits(reg.BURN_ADDRESS()), 4 * DEPOSIT);

        // Post two fresh live commits so total ETH liabilities = 2 * DEPOSIT (live) + 4 * DEPOSIT (ethCredits).
        bytes32 hLive1 = _commit(id, hunter, "live1", bytes32(uint256(10)));
        bytes32 hLive2 = _commit(id, hunter2, "live2", bytes32(uint256(11)));
        assertEq(address(reg).balance, 6 * DEPOSIT);

        RegistrySolvencyFalsifier.CommitRef[] memory commits = new RegistrySolvencyFalsifier.CommitRef[](2);
        commits[0] = RegistrySolvencyFalsifier.CommitRef({hunter: hunter, commitHash: hLive1});
        commits[1] = RegistrySolvencyFalsifier.CommitRef({hunter: hunter2, commitHash: hLive2});
        _sortCommits(commits);

        address[] memory holders = new address[](1);
        holders[0] = reg.BURN_ADDRESS();

        bytes memory proof = _ethProof(commits, holders);
        bytes memory claimWithVault = _claim(address(reg), address(vault));
        bytes memory claimEthOnly = _claim(address(reg), address(0));

        // Exact solvent boundary (L == B == 6 * DEPOSIT) -> false for both claim shapes
        assertFalse(verifier.isFalsified(claimWithVault, proof));
        assertFalse(verifier.isFalsified(claimEthOnly, proof));

        // 1-wei ETH surplus -> false
        vm.deal(address(reg), 6 * DEPOSIT + 1);
        assertFalse(verifier.isFalsified(claimWithVault, proof));
        assertFalse(verifier.isFalsified(claimEthOnly, proof));

        // 1-wei ETH deficit (L == B + 1) -> true for BOTH claim shapes!
        vm.deal(address(reg), 6 * DEPOSIT - 1);
        assertTrue(verifier.isFalsified(claimWithVault, proof));
        assertTrue(verifier.isFalsified(claimEthOnly, proof));

        // Commits alone (2*DEPOSIT) or credits alone (4*DEPOSIT) are <= 6*DEPOSIT - 1 -> false
        assertFalse(verifier.isFalsified(claimEthOnly, _ethProof(commits, new address[](0))));
        assertFalse(
            verifier.isFalsified(
                claimEthOnly, _ethProof(new RegistrySolvencyFalsifier.CommitRef[](0), holders)
            )
        );
    }

    function test_ethMode_sameHunterAscendingAndOrderingRejections() public {
        uint256 id = _createDummyBond(vault, PRINCIPAL);
        bytes32 hA = _commit(id, hunter, "a", bytes32(uint256(1)));
        bytes32 hB = _commit(id, hunter, "b", bytes32(uint256(2)));
        bytes32 hLow = hA < hB ? hA : hB;
        bytes32 hHigh = hA < hB ? hB : hA;
        assertTrue(hLow < hHigh);

        // Also commit as hunter2 for cross-hunter lexicographic check where h1 > h2
        bytes32 hOther = _commit(id, hunter2, "c", bytes32(uint256(3)));

        bytes memory claim = _claim(address(reg), address(0));

        // Simulate 1-wei deficit across the 2 same-hunter commits (balance = 2*DEPOSIT - 1)
        vm.deal(address(reg), 2 * DEPOSIT - 1);

        // Same hunter, ascending commitHash -> accepted (true)
        RegistrySolvencyFalsifier.CommitRef[] memory ascSame = new RegistrySolvencyFalsifier.CommitRef[](2);
        ascSame[0] = RegistrySolvencyFalsifier.CommitRef({hunter: hunter, commitHash: hLow});
        ascSame[1] = RegistrySolvencyFalsifier.CommitRef({hunter: hunter, commitHash: hHigh});
        assertTrue(verifier.isFalsified(claim, _ethProof(ascSame, new address[](0))));

        // Same hunter, duplicate (hunter, commitHash) -> rejected (false)
        RegistrySolvencyFalsifier.CommitRef[] memory dupSame = new RegistrySolvencyFalsifier.CommitRef[](2);
        dupSame[0] = RegistrySolvencyFalsifier.CommitRef({hunter: hunter, commitHash: hLow});
        dupSame[1] = RegistrySolvencyFalsifier.CommitRef({hunter: hunter, commitHash: hLow});
        assertFalse(verifier.isFalsified(claim, _ethProof(dupSame, new address[](0))));

        // Same hunter, descending commitHash -> rejected (false)
        RegistrySolvencyFalsifier.CommitRef[] memory descSame = new RegistrySolvencyFalsifier.CommitRef[](2);
        descSame[0] = RegistrySolvencyFalsifier.CommitRef({hunter: hunter, commitHash: hHigh});
        descSame[1] = RegistrySolvencyFalsifier.CommitRef({hunter: hunter, commitHash: hLow});
        assertFalse(verifier.isFalsified(claim, _ethProof(descSame, new address[](0))));

        // Different hunters: ascending hunter allowed even when first hash > second hash
        RegistrySolvencyFalsifier.CommitRef[] memory crossAsc = new RegistrySolvencyFalsifier.CommitRef[](2);
        if (hunter < hunter2) {
            crossAsc[0] = RegistrySolvencyFalsifier.CommitRef({hunter: hunter, commitHash: hHigh});
            crossAsc[1] = RegistrySolvencyFalsifier.CommitRef({hunter: hunter2, commitHash: hOther});
        } else {
            crossAsc[0] = RegistrySolvencyFalsifier.CommitRef({hunter: hunter2, commitHash: hOther});
            crossAsc[1] = RegistrySolvencyFalsifier.CommitRef({hunter: hunter, commitHash: hLow});
        }
        assertTrue(verifier.isFalsified(claim, _ethProof(crossAsc, new address[](0))));

        // Different hunters: descending hunter -> rejected (false)
        RegistrySolvencyFalsifier.CommitRef[] memory crossDesc = new RegistrySolvencyFalsifier.CommitRef[](2);
        crossDesc[0] = crossAsc[1];
        crossDesc[1] = crossAsc[0];
        assertFalse(verifier.isFalsified(claim, _ethProof(crossDesc, new address[](0))));

        // Dirty upper bits in commits[0].hunter -> rejected (false)
        bytes memory dirtyCommitProof = _ethProof(ascSame, new address[](0));
        // Overwrite upper byte of commits[0].hunter (at byte offset 128)
        dirtyCommitProof[128] = 0x01;
        assertFalse(verifier.isFalsified(claim, dirtyCommitProof));

        // Duplicate / unsorted creditHolders in ETH mode -> rejected (false)
        address[] memory dupHolders = new address[](2);
        dupHolders[0] = hunter;
        dupHolders[1] = hunter;
        assertFalse(verifier.isFalsified(claim, _ethProof(ascSame, dupHolders)));

        address[] memory unsortedHolders = new address[](2);
        unsortedHolders[0] = hunter > hunter2 ? hunter : hunter2;
        unsortedHolders[1] = hunter > hunter2 ? hunter2 : hunter;
        assertFalse(verifier.isFalsified(claim, _ethProof(ascSame, unsortedHolders)));
    }

    function test_ethMode_resolvedCommitIgnoredAndRevertingRegistryAndOverflow() public {
        MockSolvencyRegistry mockReg = new MockSolvencyRegistry();
        bytes memory claim = _claim(address(mockReg), address(0));

        // A commit with committedAt == 0 MUST contribute 0 even if deposit is non-zero
        mockReg.setCommit(hunter, bytes32(uint256(1)), 1, 1 ether, 0);
        RegistrySolvencyFalsifier.CommitRef[] memory c1 = new RegistrySolvencyFalsifier.CommitRef[](1);
        c1[0] = RegistrySolvencyFalsifier.CommitRef({hunter: hunter, commitHash: bytes32(uint256(1))});
        assertFalse(verifier.isFalsified(claim, _ethProof(c1, new address[](0))));

        // Including a resolved commit alongside a live commit does not break the witness
        mockReg.setCommit(hunter, bytes32(uint256(2)), 1, 1 ether, 123);
        RegistrySolvencyFalsifier.CommitRef[] memory c2 = new RegistrySolvencyFalsifier.CommitRef[](2);
        c2[0] = RegistrySolvencyFalsifier.CommitRef({hunter: hunter, commitHash: bytes32(uint256(1))});
        c2[1] = RegistrySolvencyFalsifier.CommitRef({hunter: hunter, commitHash: bytes32(uint256(2))});
        assertTrue(verifier.isFalsified(claim, _ethProof(c2, new address[](0))));

        // Overflow safety in ethCredits against max uint256 balance
        mockReg.setEthCredit(address(0x10), type(uint256).max);
        mockReg.setEthCredit(address(0x20), 1);
        vm.deal(address(mockReg), type(uint256).max);
        address[] memory holders2 = new address[](2);
        holders2[0] = address(0x10);
        holders2[1] = address(0x20);
        assertTrue(
            verifier.isFalsified(claim, _ethProof(new RegistrySolvencyFalsifier.CommitRef[](0), holders2))
        );

        // Reverting getCommit fails closed -> false
        mockReg.setReverts(false, false, true, false);
        assertFalse(verifier.isFalsified(claim, _ethProof(c2, new address[](0))));

        // Reverting ethCredits fails closed -> false
        mockReg.setReverts(false, false, false, true);
        assertFalse(
            verifier.isFalsified(claim, _ethProof(new RegistrySolvencyFalsifier.CommitRef[](0), holders2))
        );

        // Bounds: empty -> false; 64 -> true; 65 -> false
        mockReg.setReverts(false, false, false, false);
        vm.deal(address(mockReg), 0);
        assertFalse(
            verifier.isFalsified(
                claim, _ethProof(new RegistrySolvencyFalsifier.CommitRef[](0), new address[](0))
            )
        );

        RegistrySolvencyFalsifier.CommitRef[] memory oneCommit = new RegistrySolvencyFalsifier.CommitRef[](1);
        oneCommit[0] = RegistrySolvencyFalsifier.CommitRef({hunter: hunter, commitHash: bytes32(uint256(2))});
        address[] memory holders63 = new address[](63);
        for (uint256 i; i < 63; ++i) {
            holders63[i] = address(uint160(i + 1));
        }
        assertTrue(verifier.isFalsified(claim, _ethProof(oneCommit, holders63)));

        address[] memory holders64 = new address[](64);
        for (uint256 i; i < 64; ++i) {
            holders64[i] = address(uint160(i + 1));
        }
        assertFalse(verifier.isFalsified(claim, _ethProof(oneCommit, holders64)));

        RegistrySolvencyFalsifier.CommitRef[] memory commits65 = new RegistrySolvencyFalsifier.CommitRef[](65);
        for (uint256 i; i < 65; ++i) {
            commits65[i] = RegistrySolvencyFalsifier.CommitRef({
                hunter: address(uint160(i + 1)), commitHash: bytes32(uint256(1))
            });
        }
        assertFalse(verifier.isFalsified(claim, _ethProof(commits65, new address[](0))));
    }

    /*//////////////////////////////////////////////////////////////
              MALFORMED / NON-CANONICAL PROOF MATRIX
    //////////////////////////////////////////////////////////////*/

    function test_malformedAndNonCanonicalProofs_returnFalseWithoutReverting() public {
        uint256 id = _createDummyBond(vault, PRINCIPAL);
        bytes32 h = _commit(id, hunter, "x", bytes32(uint256(1)));
        _drainShares(vault, 1);
        vm.deal(address(reg), address(reg).balance - 1);

        bytes memory claim = _claim(address(reg), address(vault));

        uint256[] memory bonds = new uint256[](1);
        bonds[0] = id;
        bytes memory validShare = _shareProof(bonds, new address[](0));
        assertTrue(verifier.isFalsified(claim, validShare));

        RegistrySolvencyFalsifier.CommitRef[] memory commits = new RegistrySolvencyFalsifier.CommitRef[](1);
        commits[0] = RegistrySolvencyFalsifier.CommitRef({hunter: hunter, commitHash: h});
        bytes memory validEth = _ethProof(commits, new address[](0));
        assertTrue(verifier.isFalsified(claim, validEth));

        // Truncated / short proofs
        assertFalse(verifier.isFalsified(claim, ""));
        assertFalse(verifier.isFalsified(claim, hex"01"));
        assertFalse(verifier.isFalsified(claim, new bytes(32)));
        assertFalse(verifier.isFalsified(claim, new bytes(159)));
        assertFalse(verifier.isFalsified(claim, new bytes(160)));

        // Unknown kinds & dirty upper bits on kind
        assertFalse(
            verifier.isFalsified(
                claim, abi.encode(uint256(0), uint256(96), uint256(128), uint256(0), uint256(0))
            )
        );
        assertFalse(
            verifier.isFalsified(
                claim, abi.encode(uint256(3), uint256(96), uint256(128), uint256(0), uint256(0))
            )
        );
        assertFalse(
            verifier.isFalsified(claim, bytes.concat(bytes32((uint256(1) << 8) | 1), _slice(validShare, 32)))
        );
        assertFalse(
            verifier.isFalsified(claim, bytes.concat(bytes32((uint256(1) << 8) | 2), _slice(validEth, 32)))
        );

        // Share mode: bad first offset (!= 96), aliased second offset (96), truncated before holdersLen, trailing bytes
        assertFalse(
            verifier.isFalsified(
                claim, abi.encode(uint256(1), uint256(128), uint256(160), uint256(1), id, uint256(0))
            )
        );
        assertFalse(
            verifier.isFalsified(claim, abi.encode(uint256(1), uint256(96), uint256(96), uint256(1), id))
        );
        assertFalse(
            verifier.isFalsified(claim, abi.encode(uint256(1), uint256(96), uint256(160), uint256(1), id))
        );
        assertFalse(verifier.isFalsified(claim, bytes.concat(validShare, hex"00")));
        assertFalse(verifier.isFalsified(claim, bytes.concat(validShare, bytes32(0))));

        // ETH mode: bad first offset (!= 96), aliased second offset (96), truncated before holdersLen, trailing bytes
        assertFalse(
            verifier.isFalsified(
                claim, abi.encode(uint256(2), uint256(128), uint256(192), uint256(1), hunter, h, uint256(0))
            )
        );
        assertFalse(
            verifier.isFalsified(
                claim, abi.encode(uint256(2), uint256(96), uint256(96), uint256(1), hunter, h)
            )
        );
        assertFalse(
            verifier.isFalsified(
                claim, abi.encode(uint256(2), uint256(96), uint256(192), uint256(1), hunter, h)
            )
        );
        assertFalse(verifier.isFalsified(claim, bytes.concat(validEth, hex"00")));
        assertFalse(verifier.isFalsified(claim, bytes.concat(validEth, bytes32(0))));
    }

    function testFuzz_malformedProof_neverReverts(bytes calldata rawProof) public view {
        // Must never revert for any arbitrary calldata bytes
        verifier.isFalsified(_claim(address(reg), address(vault)), rawProof);
        verifier.isFalsified(_claim(address(reg), address(0)), rawProof);
    }

    function _slice(bytes memory src, uint256 start) internal pure returns (bytes memory out) {
        out = new bytes(src.length - start);
        for (uint256 i; i < out.length; ++i) {
            out[i] = src[start + i];
        }
    }

    /*//////////////////////////////////////////////////////////////
              LIVE END-TO-END DOGFOOD BONDS ON POPPERREGISTRY
    //////////////////////////////////////////////////////////////*/

    function test_e2e_dogfoodBond_shareAndEthSolvency_fullLifecycle() public {
        // 1. Deploy live dogfood bond pinned to (reg, vault) plus a companion active bond.
        uint256 dogfoodId = _createDogfoodBond(address(vault), PRINCIPAL);
        uint256 otherBondId = _createDummyBond(vault, PRINCIPAL);

        // 2. Generate live shareCredits (FEE_SINK + claimant) and ethCredits (forfeited commit).
        vault.simulateYield(5_000 * ONE);
        vm.warp(block.timestamp + 30 days);
        vm.prank(claimant);
        reg.harvestYield(otherBondId);

        {
            bytes32 oldCommit = _commit(otherBondId, hunter2, "expired", bytes32(uint256(99)));
            vm.warp(block.timestamp + reg.COMMIT_MATURITY() + reg.REVEAL_WINDOW() + 1);
            reg.resolveCommit(otherBondId, hunter2, oldCommit);
            assertGt(reg.shareCredits(address(vault), sink), 0);
            assertGt(reg.shareCredits(address(vault), claimant), 0);
            assertEq(reg.ethCredits(reg.BURN_ADDRESS()), DEPOSIT);
        }

        // 3. Build complete share witness (all active bonds + all shareCredit holders).
        bytes memory shareProof;
        {
            uint256[] memory bondIds = new uint256[](2);
            bondIds[0] = dogfoodId;
            bondIds[1] = otherBondId;
            address[] memory shareHolders = new address[](2);
            shareHolders[0] = claimant;
            shareHolders[1] = sink;
            _sortAddresses(shareHolders);
            shareProof = _shareProof(bondIds, shareHolders);
        }

        // 4. Commit share challenge AND an ETH challenge that includes hunter2's live commit + hunter's own commit.
        bytes32 shareSalt = keccak256("share-salt");
        bytes32 hunterShareCommitHash = _commit(dogfoodId, hunter, shareProof, shareSalt);

        bytes memory ethProof;
        bytes32 ethSalt = keccak256("eth-salt");
        {
            bytes32 h2Live = _commit(dogfoodId, hunter2, "other-live", bytes32(uint256(77)));

            RegistrySolvencyFalsifier.CommitRef[] memory ethCommits =
                new RegistrySolvencyFalsifier.CommitRef[](2);
            ethCommits[0] =
                RegistrySolvencyFalsifier.CommitRef({hunter: hunter, commitHash: hunterShareCommitHash});
            ethCommits[1] = RegistrySolvencyFalsifier.CommitRef({hunter: hunter2, commitHash: h2Live});
            _sortCommits(ethCommits);

            address[] memory ethHolders = new address[](2);
            ethHolders[0] = reg.BURN_ADDRESS();
            ethHolders[1] = hunter;
            _sortAddresses(ethHolders);
            ethProof = _ethProof(ethCommits, ethHolders);
            _commit(dogfoodId, hunter, ethProof, ethSalt);
        }

        vm.warp(block.timestamp + reg.COMMIT_MATURITY() + 1);

        // 5. While PopperRegistry is solvent, BOTH reveals revert NotFalsified (never VerifierCallFailed!).
        vm.prank(hunter);
        vm.expectRevert(IPopperRegistry.NotFalsified.selector);
        reg.revealAndFalsify(dogfoodId, shareProof, shareSalt);

        vm.prank(hunter);
        vm.expectRevert(IPopperRegistry.NotFalsified.selector);
        reg.revealAndFalsify(dogfoodId, ethProof, ethSalt);

        // 6. Simulate a 1-wei vault share insolvency and verify clean slashing under VERIFIER_GAS & 500k tx budget.
        uint256 dogfoodShares = reg.getBond(dogfoodId).shares;
        _drainShares(vault, 1);

        vm.cool(address(reg));
        vm.cool(address(verifier));
        vm.cool(address(vault));

        uint256 intrinsic = _calldataIntrinsicGas(
            abi.encodeCall(IPopperRegistry.revealAndFalsify, (dogfoodId, shareProof, shareSalt))
        );

        uint256 g0 = gasleft();
        vm.prank(hunter);
        reg.revealAndFalsify(dogfoodId, shareProof, shareSalt);
        uint256 execGas = g0 - gasleft();
        uint256 totalTxGas = intrinsic + execGas;

        console2.log("E2E Share Insolvency Dogfood Reveal exec gas:", execGas);
        console2.log("E2E Share Insolvency Dogfood Reveal total tx gas:", totalTxGas);
        assertLt(
            totalTxGas + LIVE_COLD_ACCOUNT_MARGIN, REVEAL_TX_BUDGET, "share reveal must fit < 500k tx gas"
        );

        IPopperRegistry.Bond memory b = reg.getBond(dogfoodId);
        assertEq(uint256(b.state), uint256(IPopperRegistry.BondState.FALSIFIED));
        assertEq(b.shares, 0);
        // Hunter received 92% of dogfoodShares (100% - 3% fee - 5% burn tranche) + deposit refund
        uint256 expectedFee = (dogfoodShares * 300) / 10_000;
        uint256 expectedTranche = (dogfoodShares * 500) / 10_000;
        assertEq(reg.shareCredits(address(vault), hunter), dogfoodShares - expectedFee - expectedTranche);
        assertEq(reg.ethCredits(hunter), DEPOSIT);
    }

    function test_e2e_dogfoodBond_ethOnlyVaultZero_slashesOnOneWeiDeficit() public {
        // Dogfood bond with pinned vault == address(0): ETH-solvency-only!
        uint256 dogfoodId = _createDogfoodBond(address(0), PRINCIPAL);

        // Create a share proof and drain shares -> MUST still revert NotFalsified because vault == address(0).
        bytes memory shareProof;
        bytes32 shareSalt = keccak256("eth-only-share-salt");
        bytes32 hShare;
        {
            uint256[] memory bondIds = new uint256[](1);
            bondIds[0] = dogfoodId;
            shareProof = _shareProof(bondIds, new address[](0));
            hShare = _commit(dogfoodId, hunter, shareProof, shareSalt);
        }

        // Create an ETH witness covering hunter's own prior commit + hunter2's live commit.
        bytes memory ethProof;
        bytes32 ethSalt = keccak256("eth-only-eth-salt");
        {
            bytes32 h2 = _commit(dogfoodId, hunter2, "h2", bytes32(uint256(42)));
            RegistrySolvencyFalsifier.CommitRef[] memory commits =
                new RegistrySolvencyFalsifier.CommitRef[](2);
            commits[0] = RegistrySolvencyFalsifier.CommitRef({hunter: hunter, commitHash: hShare});
            commits[1] = RegistrySolvencyFalsifier.CommitRef({hunter: hunter2, commitHash: h2});
            _sortCommits(commits);
            ethProof = _ethProof(commits, new address[](0));
            _commit(dogfoodId, hunter, ethProof, ethSalt);
        }

        vm.warp(block.timestamp + reg.COMMIT_MATURITY() + 1);

        // Even with 1-wei share drain, vault==0 bond rejects share proof!
        _drainShares(vault, 1);
        vm.prank(hunter);
        vm.expectRevert(IPopperRegistry.NotFalsified.selector);
        reg.revealAndFalsify(dogfoodId, shareProof, shareSalt);

        // While ETH is solvent (balance == 3 * DEPOSIT, witness == 2 * DEPOSIT), ETH proof reverts NotFalsified.
        vm.prank(hunter);
        vm.expectRevert(IPopperRegistry.NotFalsified.selector);
        reg.revealAndFalsify(dogfoodId, ethProof, ethSalt);

        // Simulate ETH insolvency so 2 * DEPOSIT > balance (1 wei below witness sum)
        vm.deal(address(reg), 2 * DEPOSIT - 1);

        vm.cool(address(reg));
        vm.cool(address(verifier));
        uint256 intrinsic = _calldataIntrinsicGas(
            abi.encodeCall(IPopperRegistry.revealAndFalsify, (dogfoodId, ethProof, ethSalt))
        );

        uint256 g0 = gasleft();
        vm.prank(hunter);
        reg.revealAndFalsify(dogfoodId, ethProof, ethSalt);
        uint256 execGas = g0 - gasleft();
        uint256 totalTxGas = intrinsic + execGas;

        console2.log("E2E ETH-Only Dogfood Reveal exec gas:", execGas);
        console2.log("E2E ETH-Only Dogfood Reveal total tx gas:", totalTxGas);
        assertLt(totalTxGas + LIVE_COLD_ACCOUNT_MARGIN, REVEAL_TX_BUDGET, "ETH reveal must fit < 500k tx gas");
        assertEq(uint256(reg.getBond(dogfoodId).state), uint256(IPopperRegistry.BondState.FALSIFIED));
    }

    /*//////////////////////////////////////////////////////////////
                      COLD-STATE GAS BENCHMARKS
    //////////////////////////////////////////////////////////////*/

    function test_bench_coldGas_shareInsolvency_1_8_16Items() public {
        // Create 4 active bonds + 12 distinct shareCredit holders (by creating & settling 12 small bonds from
        // distinct claimants) so we can benchmark 1-item, 8-item (4 bonds + 4 credits), and 16-item (4 bonds + 12 credits)
        // on real PopperRegistry with fully cold storage (`vm.cool`).
        uint256[] memory activeIds = new uint256[](4);
        for (uint256 i; i < 4; ++i) {
            activeIds[i] = _createDummyBond(vault, PRINCIPAL);
        }

        address[] memory creditHolders = new address[](12);
        for (uint256 i; i < 12; ++i) {
            address c = address(uint160(0x10000 + i));
            creditHolders[i] = c;
            usd.mint(c, ONE);
            vm.startPrank(c);
            usd.approve(address(reg), ONE);
            uint256 sid = reg.createBond(
                IPopperRegistry.CreateParams({
                    vault: IERC4626(address(vault)),
                    verifier: IFalsifier(address(dummyVerifier)),
                    claimParams: abi.encode(keccak256(abi.encode("c", i))),
                    specHash: keccak256("s"),
                    uri: "",
                    unbondingPeriod: UNBOND,
                    trancheBps: 0,
                    commitDepositWei: DEPOSIT,
                    assets: ONE,
                    minShares: 0
                })
            );
            reg.initiateUnbond(sid);
            vm.stopPrank();
        }
        vm.warp(block.timestamp + UNBOND + 1);
        for (uint256 i; i < 12; ++i) {
            reg.settle(5 + i);
        }

        // Drain all shares so 1-item, 8-item, and 16-item witnesses all evaluate true (worst-case full loops).
        _drainShares(vault, vault.balanceOf(address(reg)));
        bytes memory claim = _claim(address(reg), address(vault));

        // 1-item share witness: 1 bond
        uint256[] memory b1 = new uint256[](1);
        b1[0] = activeIds[0];
        uint256 g1 = _measureColdVerifier(claim, _shareProof(b1, new address[](0)), true);

        // 8-item share witness: 4 bonds + 4 creditHolders
        address[] memory h4 = new address[](4);
        for (uint256 i; i < 4; ++i) {
            h4[i] = creditHolders[i];
        }
        uint256 g8 = _measureColdVerifier(claim, _shareProof(activeIds, h4), true);

        // 16-item share witness: 4 bonds + 12 creditHolders
        uint256 g16 = _measureColdVerifier(claim, _shareProof(activeIds, creditHolders), true);

        console2.log("Cold Share 1-item  (1B + 0C)  gas:", g1);
        console2.log("Cold Share 8-item  (4B + 4C)  gas:", g8);
        console2.log("Cold Share 16-item (4B + 12C) gas:", g16);

        assertLt(g1 + LIVE_COLD_ACCOUNT_MARGIN, VERIFIER_CAP, "share 1-item cold gas");
        assertLt(g8 + LIVE_COLD_ACCOUNT_MARGIN, VERIFIER_CAP, "share 8-item cold gas");
        assertLt(g16 + LIVE_COLD_ACCOUNT_MARGIN, VERIFIER_CAP, "share 16-item cold gas");
    }

    function test_bench_coldGas_ethInsolvency_1_8_16Items() public {
        uint256 id = _createDummyBond(vault, PRINCIPAL);

        // Create 8 distinct ethCredit holders by falsifying a helper bond so each hunter's commit refunds to them.
        uint256 settleBondId = _createDummyBond(vault, PRINCIPAL);
        address[] memory creditHolders = new address[](8);
        bytes32[] memory refundHashes = new bytes32[](8);
        for (uint256 i; i < 8; ++i) {
            address h = address(uint160(0x20000 + i));
            creditHolders[i] = h;
            vm.deal(h, 1 ether);
            refundHashes[i] = _commit(settleBondId, h, "r", bytes32(i + 1));
        }
        bytes32 winSalt = bytes32(uint256(999));
        _commit(settleBondId, hunter, "secret", winSalt);
        vm.warp(block.timestamp + reg.COMMIT_MATURITY() + 1);
        vm.prank(hunter);
        reg.revealAndFalsify(settleBondId, "secret", winSalt);
        for (uint256 i; i < 8; ++i) {
            reg.resolveCommit(settleBondId, creditHolders[i], refundHashes[i]);
            assertEq(reg.ethCredits(creditHolders[i]), DEPOSIT);
        }

        // Create 8 live commits on `id`
        RegistrySolvencyFalsifier.CommitRef[] memory liveCommits =
            new RegistrySolvencyFalsifier.CommitRef[](8);
        for (uint256 i; i < 8; ++i) {
            address h = address(uint160(0x30000 + i));
            vm.deal(h, 1 ether);
            bytes32 ch = _commit(id, h, "live", bytes32(i + 1));
            liveCommits[i] = RegistrySolvencyFalsifier.CommitRef({hunter: h, commitHash: ch});
        }

        // Drain all ETH so all witnesses evaluate true (full loops)
        vm.deal(address(reg), 0);
        bytes memory claim = _claim(address(reg), address(0));

        // 1-item ETH witness: 1 commit
        RegistrySolvencyFalsifier.CommitRef[] memory c1 = new RegistrySolvencyFalsifier.CommitRef[](1);
        c1[0] = liveCommits[0];
        uint256 g1 = _measureColdVerifier(claim, _ethProof(c1, new address[](0)), true);

        // 8-item ETH witness: 4 commits + 4 ethCredits
        RegistrySolvencyFalsifier.CommitRef[] memory c4 = new RegistrySolvencyFalsifier.CommitRef[](4);
        address[] memory h4 = new address[](4);
        for (uint256 i; i < 4; ++i) {
            c4[i] = liveCommits[i];
            h4[i] = creditHolders[i];
        }
        uint256 g8 = _measureColdVerifier(claim, _ethProof(c4, h4), true);

        // 16-item ETH witness: 8 commits + 8 ethCredits
        uint256 g16 = _measureColdVerifier(claim, _ethProof(liveCommits, creditHolders), true);

        console2.log("Cold ETH   1-item  (1C + 0E)  gas:", g1);
        console2.log("Cold ETH   8-item  (4C + 4E)  gas:", g8);
        console2.log("Cold ETH   16-item (8C + 8E)  gas:", g16);

        assertLt(g1 + LIVE_COLD_ACCOUNT_MARGIN, VERIFIER_CAP, "ETH 1-item cold gas");
        assertLt(g8 + LIVE_COLD_ACCOUNT_MARGIN, VERIFIER_CAP, "ETH 8-item cold gas");
        assertLt(g16 + LIVE_COLD_ACCOUNT_MARGIN, VERIFIER_CAP, "ETH 16-item cold gas");
    }

    function _measureColdVerifier(bytes memory claim, bytes memory proof, bool expected)
        internal
        returns (uint256 gasUsed)
    {
        vm.cool(address(verifier));
        vm.cool(address(reg));
        vm.cool(address(vault));

        uint256 g0 = gasleft();
        bool res = verifier.isFalsified(claim, proof);
        gasUsed = g0 - gasleft();
        assertEq(res, expected);
    }

    /*//////////////////////////////////////////////////////////////
                             FUZZ TESTS
    //////////////////////////////////////////////////////////////*/

    function testFuzz_shareSolvencyInvariant(
        uint8 rawBonds,
        uint8 rawCredits,
        uint64[6] memory rawAmounts,
        uint256 drainSeed
    ) public {
        uint256 nBonds = bound(rawBonds, 1, 5);
        uint256 nCredits = bound(rawCredits, 0, 5);

        uint256[] memory bondIds = new uint256[](nBonds);
        uint256 expectedLiabilities;

        for (uint256 i; i < nBonds; ++i) {
            uint256 amt = bound(rawAmounts[i], ONE, 10_000 * ONE);
            bondIds[i] = _createDummyBond(vault, amt);
            expectedLiabilities += reg.getBond(bondIds[i]).shares;
        }

        address[] memory holders = new address[](nCredits);
        if (nCredits > 0) {
            for (uint256 i; i < nCredits; ++i) {
                address c = address(uint160(0x50000 + i));
                holders[i] = c;
                uint256 amt = bound(rawAmounts[(i + 1) % 6], ONE, 5_000 * ONE);
                usd.mint(c, amt);
                vm.startPrank(c);
                usd.approve(address(reg), amt);
                uint256 sid = reg.createBond(
                    IPopperRegistry.CreateParams({
                        vault: IERC4626(address(vault)),
                        verifier: IFalsifier(address(dummyVerifier)),
                        claimParams: abi.encode(keccak256(abi.encode("fc", i))),
                        specHash: keccak256("f"),
                        uri: "",
                        unbondingPeriod: UNBOND,
                        trancheBps: 0,
                        commitDepositWei: DEPOSIT,
                        assets: amt,
                        minShares: 0
                    })
                );
                reg.initiateUnbond(sid);
                vm.stopPrank();
            }
            vm.warp(block.timestamp + UNBOND + 1);
            for (uint256 i; i < nCredits; ++i) {
                reg.settle(nBonds + 1 + i);
                expectedLiabilities += reg.shareCredits(address(vault), holders[i]);
            }
        }

        bytes memory claim = _claim(address(reg), address(vault));
        bytes memory proof = _shareProof(bondIds, holders);

        // Solvent state must ALWAYS return false
        assertEq(vault.balanceOf(address(reg)), expectedLiabilities);
        assertFalse(verifier.isFalsified(claim, proof));

        // Duplicate / swap mutations on solvent state must ALWAYS return false
        if (nBonds >= 2) {
            uint256[] memory swapped = new uint256[](nBonds);
            for (uint256 i; i < nBonds; ++i) {
                swapped[i] = bondIds[i];
            }
            (swapped[0], swapped[1]) = (swapped[1], swapped[0]);
            assertFalse(verifier.isFalsified(claim, _shareProof(swapped, holders)));

            uint256[] memory dup = new uint256[](nBonds);
            for (uint256 i; i < nBonds; ++i) {
                dup[i] = bondIds[i];
            }
            dup[1] = dup[0];
            assertFalse(verifier.isFalsified(claim, _shareProof(dup, holders)));
        }

        // Drain 1..expectedLiabilities shares -> valid proof MUST return true, mutations MUST still return false!
        uint256 drain = bound(drainSeed, 1, expectedLiabilities);
        _drainShares(vault, drain);
        assertTrue(verifier.isFalsified(claim, proof));

        if (nCredits >= 2) {
            address[] memory dupH = new address[](nCredits);
            for (uint256 i; i < nCredits; ++i) {
                dupH[i] = holders[i];
            }
            dupH[1] = dupH[0];
            assertFalse(verifier.isFalsified(claim, _shareProof(bondIds, dupH)));
        }
    }

    function testFuzz_ethSolvencyInvariant(uint8 rawCommits, uint8 rawCredits, uint256 deficitSeed) public {
        uint256 nCommits = bound(rawCommits, 1, 5);
        uint256 nCredits = bound(rawCredits, 0, 5);

        uint256 id = _createDummyBond(vault, PRINCIPAL);
        uint256 settleBondId = _createDummyBond(vault, PRINCIPAL);

        address[] memory holders = new address[](nCredits);
        if (nCredits > 0) {
            bytes32[] memory rHashes = new bytes32[](nCredits);
            for (uint256 i; i < nCredits; ++i) {
                address h = address(uint160(0x60000 + i));
                holders[i] = h;
                vm.deal(h, 1 ether);
                rHashes[i] = _commit(settleBondId, h, "r", bytes32(i + 1));
            }
            bytes32 winSalt = bytes32(uint256(777));
            _commit(settleBondId, hunter, "secret", winSalt);
            vm.warp(block.timestamp + reg.COMMIT_MATURITY() + 1);
            vm.prank(hunter);
            reg.revealAndFalsify(settleBondId, "secret", winSalt);
            for (uint256 i; i < nCredits; ++i) {
                reg.resolveCommit(settleBondId, holders[i], rHashes[i]);
            }
            // Withdraw hunter's refunded deposit so registry ETH equals exact witness sum
            vm.prank(hunter);
            reg.withdrawEth(hunter, DEPOSIT);
        }

        RegistrySolvencyFalsifier.CommitRef[] memory commits =
            new RegistrySolvencyFalsifier.CommitRef[](nCommits);
        for (uint256 i; i < nCommits; ++i) {
            address h = address(uint160(0x70000 + i));
            vm.deal(h, 1 ether);
            bytes32 ch = _commit(id, h, "live", bytes32(i + 1));
            commits[i] = RegistrySolvencyFalsifier.CommitRef({hunter: h, commitHash: ch});
        }

        uint256 expectedLiabilities = (nCommits + nCredits) * DEPOSIT;
        assertEq(address(reg).balance, expectedLiabilities);

        bytes memory claim = _claim(address(reg), address(0));
        bytes memory proof = _ethProof(commits, holders);

        // Solvent -> false
        assertFalse(verifier.isFalsified(claim, proof));

        // Deficit 1..expectedLiabilities -> true
        uint256 deficit = bound(deficitSeed, 1, expectedLiabilities);
        vm.deal(address(reg), expectedLiabilities - deficit);
        assertTrue(verifier.isFalsified(claim, proof));

        // Duplicate / swap mutations must STILL return false even under deficit
        if (nCommits >= 2) {
            RegistrySolvencyFalsifier.CommitRef[] memory swapped =
                new RegistrySolvencyFalsifier.CommitRef[](nCommits);
            for (uint256 i; i < nCommits; ++i) {
                swapped[i] = commits[i];
            }
            (swapped[0], swapped[1]) = (swapped[1], swapped[0]);
            assertFalse(verifier.isFalsified(claim, _ethProof(swapped, holders)));

            swapped[0] = commits[0];
            swapped[1] = commits[0];
            assertFalse(verifier.isFalsified(claim, _ethProof(swapped, holders)));
        }
    }
}
