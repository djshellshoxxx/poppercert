// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {console2} from "forge-std/console2.sol";
import {IERC4626} from "@openzeppelin/contracts/interfaces/IERC4626.sol";

import {PopperRegistry} from "../src/PopperRegistry.sol";
import {IPopperRegistry} from "../src/interfaces/IPopperRegistry.sol";
import {IFalsifier} from "../src/interfaces/IFalsifier.sol";
import {SafeCalls} from "../src/libraries/SafeCalls.sol";
import {RegistrySolvencyFalsifier} from "../extensions/RegistrySolvencyFalsifier.sol";

import {MockERC20} from "../test/mocks/MockERC20.sol";
import {MockVault} from "../test/mocks/MockVault.sol";
import {HashPreimageFalsifier} from "../test/mocks/MockFalsifiers.sol";
import {Misbehave, FailMode} from "../test/mocks/adv/Misbehave.sol";

/// @dev TEST ONLY. Hostile vault whose `balanceOf` supports both standard `FailMode` modes and an in-budget 96 KiB
///      (`0x18000`) return bomb that actually returns within `BALANCE_CALL_GAS = 50_000`.
contract HostileBalanceVault is Misbehave {
    FailMode public mode;
    bool public inBudgetBomb;
    uint256 public fixedBalance;

    function setMode(FailMode m) external {
        mode = m;
        inBudgetBomb = false;
    }

    function setInBudgetBomb() external {
        mode = FailMode.NONE;
        inBudgetBomb = true;
    }

    function setFixedBalance(uint256 bal) external {
        mode = FailMode.NONE;
        inBudgetBomb = false;
        fixedBalance = bal;
    }

    function balanceOf(address) external view returns (uint256) {
        if (inBudgetBomb) {
            // 96 KiB (3,072 words): memory expansion costs ~27,648 gas, fitting well inside BALANCE_CALL_GAS = 50,000.
            assembly {
                return(0, 0x18000)
            }
        }
        _misbehave(mode);
        return fixedBalance;
    }
}

/// @dev TEST ONLY. Minimal honest-ABI mock registry to exercise uint256 overflow latching and 64/65-item bounds
///      (large amounts exceed real `PopperRegistry.MAX_AMOUNT = type(uint128).max`).
contract MockSolvencyRegistry {
    mapping(uint256 => IPopperRegistry.Bond) private _bonds;
    mapping(address => mapping(address => uint256)) private _shareCredits;
    mapping(bytes32 => IPopperRegistry.Commit) private _commits;
    mapping(address => uint256) private _ethCredits;

    receive() external payable {}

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
        return _bonds[bondId];
    }

    function shareCredits(address vault, address account) external view returns (uint256) {
        return _shareCredits[vault][account];
    }

    function getCommit(address hunter, bytes32 commitHash)
        external
        view
        returns (IPopperRegistry.Commit memory)
    {
        return _commits[keccak256(abi.encode(hunter, commitHash))];
    }

    function ethCredits(address account) external view returns (uint256) {
        return _ethCredits[account];
    }
}

/// @dev TEST ONLY. Hostile raw-returndata registry exercising every H-01 failure mode across all 4 `IPopperRegistry`
///      views (`getBond`, `shareCredits`, `getCommit`, `ethCredits`) without ABI-encoding guardrails.
contract HostileRegistry {
    enum RawMode {
        HONEST,
        REVERT,
        EMPTY,
        SHORT_31,
        LONG_64,
        IN_BUDGET_BOMB,
        BURN_GAS,
        BOND_SHORT_767,
        BOND_BAD_OUTER_OFFSET,
        BOND_INVALID_STATE,
        BOND_BAD_CLAIM_OFFSET,
        BOND_CLAIM_LEN_OVERFLOW,
        BOND_CLAIM_LEN_MAX,
        BOND_CLAIM_TRAILING_BYTES,
        BOND_DIRTY_VAULT,
        COMMIT_SHORT_64,
        COMMIT_LONG_128,
        COMMIT_DIRTY_DEPOSIT,
        COMMIT_DIRTY_COMMITTED_AT
    }

    address public expectedVault;
    RawMode public mode;

    constructor(address expectedVault_) {
        expectedVault = expectedVault_;
    }

    function setMode(RawMode m) external {
        mode = m;
    }

    fallback() external {
        RawMode m = mode;
        bytes4 sel = bytes4(msg.data[0:4]);

        if (m == RawMode.REVERT) revert("hostile-reg");
        if (m == RawMode.EMPTY) {
            assembly {
                return(0, 0)
            }
        }
        if (m == RawMode.SHORT_31) {
            assembly {
                mstore(0, 1)
                return(1, 31)
            }
        }
        if (m == RawMode.LONG_64) {
            assembly {
                mstore(0, 100)
                mstore(0x20, 0)
                return(0, 64)
            }
        }
        if (m == RawMode.IN_BUDGET_BOMB) {
            assembly {
                return(0, 0x18000)
            }
        }
        if (m == RawMode.BURN_GAS) {
            assembly {
                for {} 1 {} {}
            }
        }

        if (sel == IPopperRegistry.shareCredits.selector || sel == IPopperRegistry.ethCredits.selector) {
            assembly {
                mstore(0, 100)
                return(0, 0x20)
            }
        }

        if (sel == IPopperRegistry.getCommit.selector) {
            if (m == RawMode.COMMIT_SHORT_64) {
                assembly {
                    mstore(0, 1)
                    mstore(0x20, 100)
                    return(0, 0x40)
                }
            }
            if (m == RawMode.COMMIT_LONG_128) {
                assembly {
                    mstore(0, 1)
                    mstore(0x20, 100)
                    mstore(0x40, 1)
                    mstore(0x60, 0)
                    return(0, 0x80)
                }
            }
            uint256 depWord = m == RawMode.COMMIT_DIRTY_DEPOSIT ? (uint256(1) << 96) | 100 : 100;
            uint256 tsWord = m == RawMode.COMMIT_DIRTY_COMMITTED_AT ? (uint256(1) << 40) | 1 : 1;
            assembly {
                mstore(0, 1)
                mstore(0x20, depWord)
                mstore(0x40, tsWord)
                return(0, 0x60)
            }
        }

        if (sel == IPopperRegistry.getBond.selector) {
            uint256 retSize = m == RawMode.BOND_SHORT_767
                ? 0x2ff
                : (m == RawMode.BOND_CLAIM_TRAILING_BYTES ? 0x320 : 0x300);
            uint256 outerOff = m == RawMode.BOND_BAD_OUTER_OFFSET ? 0x40 : 0x20;
            uint256 stateWord = m == RawMode.BOND_INVALID_STATE ? 5 : 1;
            uint256 claimOff = m == RawMode.BOND_BAD_CLAIM_OFFSET ? 0x2a0 : 0x2c0;
            uint256 claimLen = m == RawMode.BOND_CLAIM_LEN_OVERFLOW
                ? 64
                : (m == RawMode.BOND_CLAIM_LEN_MAX ? type(uint256).max : 0);
            uint256 vaultWord = m == RawMode.BOND_DIRTY_VAULT
                ? (uint256(1) << 160) | uint256(uint160(expectedVault))
                : uint256(uint160(expectedVault));
            assembly {
                let ptr := mload(0x40)
                mstore(ptr, outerOff)
                mstore(add(ptr, 0x40), stateWord)
                mstore(add(ptr, 0x180), vaultWord)
                mstore(add(ptr, 0x240), 100)
                mstore(add(ptr, 0x2c0), claimOff)
                mstore(add(ptr, 0x2e0), claimLen)
                return(ptr, retSize)
            }
        }
        revert("unknown-sel");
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
        return _createBondWithClaimParams(v, assets, abi.encode(keccak256("secret")));
    }

    function _createBondWithClaimParams(MockVault v, uint256 assets, bytes memory cp)
        internal
        returns (uint256 id)
    {
        usd.mint(claimant, assets);
        vm.startPrank(claimant);
        usd.approve(address(reg), assets);
        id = reg.createBond(
            IPopperRegistry.CreateParams({
                vault: IERC4626(address(v)),
                verifier: IFalsifier(address(dummyVerifier)),
                claimParams: cp,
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

    function _slice(bytes memory src, uint256 start) internal pure returns (bytes memory out) {
        out = new bytes(src.length - start);
        for (uint256 i; i < out.length; ++i) {
            out[i] = src[start + i];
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

        // Walk executable opcodes (skipping PUSH1..PUSH32 immediate bytes) and verify zero forbidden or stateful
        // opcodes: SLOAD (0x54), SSTORE (0x55), TLOAD (0x5c), TSTORE (0x5d), CREATE (0xf0), CALL (0xf1),
        // CALLCODE (0xf2), DELEGATECALL (0xf4), CREATE2 (0xf5), SELFDESTRUCT (0xff).
        uint256 i;
        while (i < code.length) {
            uint8 op = uint8(code[i]);
            assertTrue(op != 0x54, "unexpected SLOAD: verifier must be stateless");
            assertTrue(op != 0x55, "unexpected SSTORE: verifier must be stateless");
            assertTrue(op != 0x5c, "unexpected TLOAD: verifier must be stateless");
            assertTrue(op != 0x5d, "unexpected TSTORE: verifier must be stateless");
            assertTrue(op != 0xf0, "forbidden CREATE opcode");
            assertTrue(op != 0xf1, "forbidden CALL opcode");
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

    /// @dev Cross-checks exact `IPopperRegistry.getBond` raw ABI offsets used by `_staticBondVaultAndShares` against
    ///      real `PopperRegistry` returns for `claimParams` lengths 0, 32, 64, and 2048.
    function test_getBondAbiOffsetsMatchRealPopperRegistry() public {
        uint256[4] memory lens = [uint256(0), uint256(32), uint256(64), uint256(2048)];
        for (uint256 k; k < lens.length; ++k) {
            bytes memory cp = new bytes(lens[k]);
            if (lens[k] > 0) cp[0] = 0xab;
            uint256 id = _createBondWithClaimParams(vault, PRINCIPAL, cp);
            IPopperRegistry.Bond memory b = reg.getBond(id);

            (bool ok, bytes memory raw) =
                address(reg).staticcall(abi.encodeCall(IPopperRegistry.getBond, (id)));
            assertTrue(ok);
            uint256 expectedSize = 0x300 + ((lens[k] + 31) & ~uint256(31));
            assertEq(raw.length, expectedSize, "raw Bond ABI length");

            uint256 outerOff;
            uint256 stateWord;
            uint256 vaultWord;
            uint256 sharesWord;
            uint256 claimOff;
            uint256 claimLen;
            assembly {
                let data := add(raw, 0x20)
                outerOff := mload(data)
                stateWord := mload(add(data, 0x40))
                vaultWord := mload(add(data, 0x180))
                sharesWord := mload(add(data, 0x240))
                claimOff := mload(add(data, 0x2c0))
                claimLen := mload(add(data, 0x2e0))
            }
            assertEq(outerOff, 0x20);
            assertEq(stateWord, uint256(IPopperRegistry.BondState.ACTIVE));
            assertEq(vaultWord, uint256(uint160(address(vault))));
            assertEq(sharesWord, b.shares);
            assertEq(claimOff, 0x2c0);
            assertEq(claimLen, lens[k]);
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

        // Dirty upper 12 bytes in registry word
        bytes memory dirtyReg = abi.encode(
            (uint256(1) << 160) | uint256(uint160(address(reg))), uint256(uint160(address(vault)))
        );
        assertFalse(verifier.validateClaim(dirtyReg));

        bytes memory dirtyRegMsb =
            abi.encode((uint256(1) << 255) | uint256(uint160(address(reg))), uint256(0));
        assertFalse(verifier.validateClaim(dirtyRegMsb));

        // Dirty upper 12 bytes in vault word (non-zero vault and zero-low-160-bits vault)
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
                // Bounds checked above (`rWord <= type(uint160).max`, `vWord <= type(uint160).max`).
                // forge-lint: disable-next-line(unsafe-typecast)
                address r = address(uint160(rWord));
                // forge-lint: disable-next-line(unsafe-typecast)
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
                    DOCUMENTED LIMITS (README, NATSPEC)
    //////////////////////////////////////////////////////////////*/

    /// @dev SOLV-4: `validateClaim` checks that `registry` is a contract, not that it is a `PopperRegistry`. A claim
    ///      that names another contract passes the lint and can never be falsified.
    function test_limit_validateClaim_acceptsContractsThatAreNotARegistry() public {
        uint256[] memory ids = new uint256[](1);
        ids[0] = _createDummyBond(vault, PRINCIPAL);
        _drainShares(vault, 1); // the real registry is insolvent
        bytes memory proof = _shareProof(ids, new address[](0));
        assertTrue(verifier.isFalsified(_claim(address(reg), address(vault)), proof));

        address[3] memory notRegistries = [address(usd), address(vault), address(verifier)];
        for (uint256 i; i < notRegistries.length; ++i) {
            bytes memory claim = _claim(notRegistries[i], address(vault));
            assertTrue(verifier.validateClaim(claim));
            assertFalse(verifier.isFalsified(claim, proof));
        }
    }

    /// @dev SOLV-1: the witness is public state, so blinding the commitment hides nothing. Whoever keeps a mature commit
    ///      standing on a predictable witness reveals first when the shortfall appears; the hunter who found it gets
    ///      nothing. The bond is slashed either way.
    function test_limit_standingCommitOnPublicWitness_beatsHunter() public {
        uint256 id = _createDogfoodBond(address(vault), PRINCIPAL);
        uint256[] memory ids = new uint256[](1);
        ids[0] = id;
        address[] memory holders = new address[](1);
        holders[0] = sink; // no credit yet: accepted, and there for later
        bytes memory proof = _shareProof(ids, holders);

        _commit(id, hunter2, proof, bytes32(uint256(1))); // while the registry is solvent
        skip(20 hours);
        _drainShares(vault, reg.getBond(id).shares / 2);
        _commit(id, hunter, proof, bytes32(uint256(2))); // the hunter reacts in the same second

        vm.prank(hunter2);
        reg.revealAndFalsify(id, proof, bytes32(uint256(1)));
        skip(reg.COMMIT_MATURITY());
        vm.prank(hunter);
        vm.expectRevert(IPopperRegistry.NotSlashable.selector);
        reg.revealAndFalsify(id, proof, bytes32(uint256(2)));
        assertGt(reg.shareCredits(address(vault), hunter2), 0);
        assertEq(reg.shareCredits(address(vault), hunter), 0);
    }

    /// @dev SOLV-2, share mode: permissionless calls move liabilities from listed bonds to share credits while the
    ///      registry stays short. A witness that also lists every account they can move to keeps its sum.
    function test_limit_liabilityMigration_shareWitnessNeedsZeroCreditHolders() public {
        uint256[] memory ids = new uint256[](2);
        ids[0] = _createDummyBond(vault, PRINCIPAL);
        ids[1] = _createDummyBond(vault, PRINCIPAL);
        bytes32 salt = bytes32(uint256(3));
        bytes32 digest = keccak256(abi.encodePacked(salt, bytes("secret")));
        vm.startPrank(claimant);
        reg.initiateUnbond(ids[0]);
        vm.stopPrank();
        vault.simulateYield(PRINCIPAL / 10);
        skip(UNBOND + 1);
        bytes32 h = reg.commitHashOf(ids[1], hunter2, digest, salt);
        vm.prank(hunter2);
        reg.commitChallenge{value: DEPOSIT}(ids[1], h); // a live commit on a listed bond
        _drainShares(vault, (reg.getBond(ids[0]).shares + reg.getBond(ids[1]).shares) / 1000);

        bytes memory claim = _claim(address(reg), address(vault));
        address[] memory holders = new address[](4);
        holders[0] = sink;
        holders[1] = reg.BURN_ADDRESS();
        holders[2] = claimant;
        holders[3] = hunter2;
        _sortAddresses(holders);
        bytes memory bare = _shareProof(ids, new address[](0));
        bytes memory padded = _shareProof(ids, holders);
        for (uint256 i; i < holders.length; ++i) {
            assertEq(reg.shareCredits(address(vault), holders[i]), 0); // `bare` is complete at this point
        }
        assertTrue(verifier.isFalsified(claim, bare));
        assertTrue(verifier.isFalsified(claim, padded));

        reg.skimYield(ids[1]); // to FEE_SINK
        assertFalse(verifier.isFalsified(claim, bare));
        assertTrue(verifier.isFalsified(claim, padded));

        reg.settle(ids[0]); // the whole bond, to its claimant
        assertEq(reg.getBond(ids[0]).shares, 0);
        assertTrue(verifier.isFalsified(claim, padded));

        skip(reg.COMMIT_MATURITY());
        vm.prank(hunter2);
        reg.revealAndFalsify(ids[1], "secret", salt); // to the hunter, FEE_SINK and BURN_ADDRESS
        assertEq(reg.getBond(ids[1]).shares, 0);
        assertTrue(verifier.isFalsified(claim, padded));
    }

    /// @dev SOLV-2, ETH mode: `resolveCommit` moves an expired deposit to `ethCredits[BURN_ADDRESS]`.
    function test_limit_liabilityMigration_ethWitnessNeedsBurnAddress() public {
        uint256 id = _createDummyBond(vault, PRINCIPAL);
        RegistrySolvencyFalsifier.CommitRef[] memory commits = new RegistrySolvencyFalsifier.CommitRef[](1);
        commits[0] = RegistrySolvencyFalsifier.CommitRef(hunter2, _commit(id, hunter2, "junk", bytes32(0)));
        skip(uint256(reg.COMMIT_MATURITY()) + reg.REVEAL_WINDOW() + 1);
        vm.deal(address(reg), DEPOSIT / 2);

        bytes memory claim = _claim(address(reg), address(0));
        address[] memory holders = new address[](1);
        holders[0] = reg.BURN_ADDRESS();
        bytes memory bare = _ethProof(commits, new address[](0));
        bytes memory padded = _ethProof(commits, holders);
        assertTrue(verifier.isFalsified(claim, bare));

        reg.resolveCommit(id, hunter2, commits[0].commitHash);
        assertFalse(verifier.isFalsified(claim, bare));
        assertTrue(verifier.isFalsified(claim, padded));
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

    /// @dev Every ordering/duplicate/zero/dirty-bit check is non-vacuous: removing any single check would cause
    ///      `isFalsified` to return `true` on the tested state.
    function test_shareMode_rejectsDuplicatesUnsortedZeroBondAndDirtyBits_nonVacuous() public {
        bytes memory claim = _claim(address(reg), address(vault));

        // 1. Solvent single-bond double-count attack: balance == b1.shares, so [1, 1] would sum to 2 * b1.shares > B!
        uint256 id1 = _createDummyBond(vault, PRINCIPAL);
        uint256[] memory dupBonds = new uint256[](2);
        dupBonds[0] = id1;
        dupBonds[1] = id1;
        assertEq(vault.balanceOf(address(reg)), reg.getBond(id1).shares);
        assertFalse(verifier.isFalsified(claim, _shareProof(dupBonds, new address[](0))));

        // 2. Solvent single-credit double-count & dirty-bit double-count attacks: settle id1 so balance == credit(claimant).
        uint256 snap = vm.snapshotState();
        vm.prank(claimant);
        reg.initiateUnbond(id1);
        vm.warp(block.timestamp + UNBOND + 1);
        reg.settle(id1);
        assertEq(vault.balanceOf(address(reg)), reg.shareCredits(address(vault), claimant));

        address[] memory dupHolders = new address[](2);
        dupHolders[0] = claimant;
        dupHolders[1] = claimant;
        assertFalse(verifier.isFalsified(claim, _shareProof(new uint256[](0), dupHolders)));

        // Dirty upper bits: [uint160(claimant), (1 << 160) | uint160(claimant)] is ascending as uint256 words and
        // would sum to 2 * credit(claimant) > B if upper bits were truncated!
        uint256[] memory dirtyHolderWords = new uint256[](2);
        dirtyHolderWords[0] = uint256(uint160(claimant));
        dirtyHolderWords[1] = (uint256(1) << 160) | uint256(uint160(claimant));
        assertFalse(verifier.isFalsified(claim, abi.encode(uint8(1), new uint256[](0), dirtyHolderWords)));
        vm.revertToState(snap);

        // 3. Fully insolvent state (balance == 0): establish valid baselines returning TRUE, then verify every single
        //    ordering / zero / duplicate / dirty-bit violation returns FALSE (non-vacuous!).
        uint256 id2 = _createDummyBond(vault, PRINCIPAL);
        vault.simulateYield(5_000 * ONE);
        vm.warp(block.timestamp + 30 days);
        vm.prank(claimant);
        reg.harvestYield(id1);
        _drainShares(vault, vault.balanceOf(address(reg)));
        assertEq(vault.balanceOf(address(reg)), 0);

        uint256[] memory oneBond = new uint256[](1);
        oneBond[0] = id1;
        assertTrue(verifier.isFalsified(claim, _shareProof(oneBond, new address[](0))));

        {
            uint256[] memory sortedBonds = new uint256[](2);
            sortedBonds[0] = id1;
            sortedBonds[1] = id2;
            assertTrue(verifier.isFalsified(claim, _shareProof(sortedBonds, new address[](0))));

            // Duplicate bondId [id1, id1] -> false (baseline [id1] is true!)
            assertFalse(verifier.isFalsified(claim, _shareProof(dupBonds, new address[](0))));

            // Unsorted bondIds [id2, id1] -> false (baseline [id1, id2] is true!)
            uint256[] memory unsortedBonds = new uint256[](2);
            unsortedBonds[0] = id2;
            unsortedBonds[1] = id1;
            assertFalse(verifier.isFalsified(claim, _shareProof(unsortedBonds, new address[](0))));

            // Zero bondId [0, id1] -> false (baseline [id1] is true!)
            uint256[] memory zeroBond = new uint256[](2);
            zeroBond[0] = 0;
            zeroBond[1] = id1;
            assertFalse(verifier.isFalsified(claim, _shareProof(zeroBond, new address[](0))));
        }

        {
            address[] memory sortedHolders = new address[](2);
            sortedHolders[0] = claimant;
            sortedHolders[1] = sink;
            _sortAddresses(sortedHolders);
            assertTrue(verifier.isFalsified(claim, _shareProof(new uint256[](0), sortedHolders)));

            // Duplicate zero creditHolders [0, 0] paired with valid [id1] -> false (baseline [id1] is true!)
            address[] memory dupZeroHolders = new address[](2);
            dupZeroHolders[0] = address(0);
            dupZeroHolders[1] = address(0);
            assertFalse(verifier.isFalsified(claim, _shareProof(oneBond, dupZeroHolders)));

            // Duplicate creditHolders [claimant, claimant] -> false (baseline [claimant, sink] is true!)
            assertFalse(verifier.isFalsified(claim, _shareProof(new uint256[](0), dupHolders)));

            // Unsorted creditHolders -> false (baseline sortedHolders is true!)
            address[] memory unsortedHolders = new address[](2);
            unsortedHolders[0] = sortedHolders[1];
            unsortedHolders[1] = sortedHolders[0];
            assertFalse(verifier.isFalsified(claim, _shareProof(new uint256[](0), unsortedHolders)));

            // Dirty upper bits on insolvent state -> false
            assertFalse(verifier.isFalsified(claim, abi.encode(uint8(1), oneBond, dirtyHolderWords)));
        }
    }

    function test_shareMode_rejectsWrongVaultAndNonexistentBond() public {
        uint256 idVault = _createDummyBond(vault, PRINCIPAL);
        uint256 idOther = _createDummyBond(otherVault, PRINCIPAL * 10);

        bytes memory claim = _claim(address(reg), address(vault));

        // Bond from `otherVault` against `vault` -> false (even though otherVault's shares >> vault balance)
        uint256[] memory otherOnly = new uint256[](1);
        otherOnly[0] = idOther;
        assertFalse(verifier.isFalsified(claim, _shareProof(otherOnly, new address[](0))));

        // Drain vault completely so idVault alone returns true, then append wrong-vault / nonexistent bond -> MUST return false!
        _drainShares(vault, vault.balanceOf(address(reg)));
        uint256[] memory idVaultOnly = new uint256[](1);
        idVaultOnly[0] = idVault;
        assertTrue(verifier.isFalsified(claim, _shareProof(idVaultOnly, new address[](0))));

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

        // In-budget 96 KiB return bomb: verify directly that balanceOf returns 0x18000 bytes WITHIN BALANCE_CALL_GAS = 50_000,
        // then confirm verifier fails closed without reverting or expanding memory!
        badVault.setInBudgetBomb();
        (bool directOk, bytes memory bombData) = address(badVault)
        .staticcall{gas: verifier.BALANCE_CALL_GAS()}(
            abi.encodeCall(badVault.balanceOf, (address(mockReg)))
        );
        assertTrue(directOk, "96 KiB bomb must actually return within BALANCE_CALL_GAS");
        assertEq(bombData.length, 0x18000);

        uint256 gBomb0 = gasleft();
        assertFalse(verifier.isFalsified(claim, proof), "in-budget vault bomb must fail closed");
        assertLt(gBomb0 - gasleft(), VERIFIER_CAP);

        // Every other hostile vault failure mode returns false cleanly without reverting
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

    function test_shareMode_insufficientGasRevertsExplicitly() public {
        uint256 id = _createDummyBond(vault, PRINCIPAL);
        _drainShares(vault, 1);
        bytes memory claim = _claim(address(reg), address(vault));
        uint256[] memory bonds = new uint256[](1);
        bonds[0] = id;
        bytes memory proof = _shareProof(bonds, new address[](0));

        // SafeCalls.staticWord requires >= (50_000 * 64) / 63 + 10_000 = 60_793 gas; starving below that must revert
        // InsufficientGas rather than producing a gas-starved false negative.
        vm.expectRevert(SafeCalls.InsufficientGas.selector);
        verifier.isFalsified{gas: 55_000}(claim, proof);
    }

    function test_shareMode_overflowSafetyIncludingCrossSum() public {
        HostileBalanceVault mockVault = new HostileBalanceVault();
        MockSolvencyRegistry mockReg = new MockSolvencyRegistry();
        mockReg.setBond(1, address(mockVault), type(uint256).max);
        mockReg.setBond(2, address(mockVault), 1);
        mockReg.setShareCredit(address(mockVault), address(0x10), type(uint256).max);
        mockReg.setShareCredit(address(mockVault), address(0x20), 1);
        mockReg.setShareCredit(address(mockVault), address(0x30), 5);
        mockVault.setFixedBalance(type(uint256).max);

        bytes memory claim = _claim(address(mockReg), address(mockVault));

        // 1. Bond shares overflow: (2^256 - 1) + 1 > 2^256 - 1 == actualBalance -> true
        uint256[] memory bonds2 = new uint256[](2);
        bonds2[0] = 1;
        bonds2[1] = 2;
        assertTrue(verifier.isFalsified(claim, _shareProof(bonds2, new address[](0))));

        // 2. Share credits overflow + 3rd item keeps overflow latched -> true
        address[] memory holders3 = new address[](3);
        holders3[0] = address(0x10);
        holders3[1] = address(0x20);
        holders3[2] = address(0x30);
        assertTrue(verifier.isFalsified(claim, _shareProof(new uint256[](0), holders3)));

        // 3. Cross-sum overflow: bond2 (1) + credit(0x10) (2^256 - 1) = 2^256 > 2^256 - 1 -> true!
        uint256[] memory bond2Only = new uint256[](1);
        bond2Only[0] = 2;
        address[] memory holder1Only = new address[](1);
        holder1Only[0] = address(0x10);
        assertTrue(verifier.isFalsified(claim, _shareProof(bond2Only, holder1Only)));
    }

    /// @dev Non-vacuous witness-count bounds: all 65 bonds and 65 holders are valid insolvent entries (`balance = 0`).
    function test_shareMode_witnessBounds_nonVacuous() public {
        HostileBalanceVault mockVault = new HostileBalanceVault();
        MockSolvencyRegistry mockReg = new MockSolvencyRegistry();
        mockVault.setFixedBalance(0);
        for (uint160 i = 1; i <= 65; ++i) {
            mockReg.setBond(uint256(i), address(mockVault), 100);
            mockReg.setShareCredit(address(mockVault), address(i), 100);
        }

        bytes memory claim = _claim(address(mockReg), address(mockVault));

        // Empty (0 + 0) -> false
        assertFalse(verifier.isFalsified(claim, _shareProof(new uint256[](0), new address[](0))));

        // 64 bonds -> true; 65 valid bonds -> false (proves MAX_WITNESS_ITEMS is the sole rejecting guard!)
        uint256[] memory bonds64 = new uint256[](64);
        uint256[] memory bonds65 = new uint256[](65);
        address[] memory holders63 = new address[](63);
        address[] memory holders64 = new address[](64);
        address[] memory holders65 = new address[](65);
        for (uint160 i; i < 65; ++i) {
            bonds65[i] = uint256(i) + 1;
            holders65[i] = address(i + 1);
            if (i < 64) {
                bonds64[i] = uint256(i) + 1;
                holders64[i] = address(i + 1);
            }
            if (i < 63) {
                holders63[i] = address(i + 1);
            }
        }

        assertTrue(verifier.isFalsified(claim, _shareProof(bonds64, new address[](0))));
        assertFalse(verifier.isFalsified(claim, _shareProof(bonds65, new address[](0))));

        // 64 holders -> true; 65 valid holders -> false
        assertTrue(verifier.isFalsified(claim, _shareProof(new uint256[](0), holders64)));
        assertFalse(verifier.isFalsified(claim, _shareProof(new uint256[](0), holders65)));

        // Mixed 1 + 63 = 64 -> true; 1 + 64 = 65 -> false
        uint256[] memory oneBond = new uint256[](1);
        oneBond[0] = 1;
        assertTrue(verifier.isFalsified(claim, _shareProof(oneBond, holders63)));
        assertFalse(verifier.isFalsified(claim, _shareProof(oneBond, holders64)));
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

    function test_ethMode_sameHunterAscendingOrderingAndDirtyDoubleCount() public {
        uint256 id = _createDummyBond(vault, PRINCIPAL);
        bytes memory claim = _claim(address(reg), address(0));

        // 1. Solvent single-commit dirty-hunter double-count attack:
        //    balance == DEPOSIT; craft [(uint160(hunter), hA), ((1<<160)|uint160(hunter), hA)] which is strictly
        //    ascending as raw words and would double-count DEPOSIT (2*DEPOSIT > DEPOSIT) if upper bits were truncated!
        bytes32 hA = _commit(id, hunter, "a", bytes32(uint256(1)));
        assertEq(address(reg).balance, DEPOSIT);
        bytes memory dirtyDoubleCommit = abi.encode(
            uint256(2),
            uint256(96),
            uint256(256), // 128 + 2 * 64
            uint256(2),
            uint256(uint160(hunter)),
            hA,
            (uint256(1) << 160) | uint256(uint160(hunter)),
            hA,
            uint256(0)
        );
        assertFalse(verifier.isFalsified(claim, dirtyDoubleCommit));

        // 2. Add second commit by same hunter + commit by hunter2; set balance = 2*DEPOSIT - 1 so any 2 valid commits
        //    return true (non-vacuous!).
        bytes32 hB = _commit(id, hunter, "b", bytes32(uint256(2)));
        bytes32 hLow = hA < hB ? hA : hB;
        bytes32 hHigh = hA < hB ? hB : hA;
        assertTrue(hLow < hHigh);
        bytes32 hOther = _commit(id, hunter2, "c", bytes32(uint256(3)));

        vm.deal(address(reg), 2 * DEPOSIT - 1);

        // Same hunter, ascending commitHash -> true
        RegistrySolvencyFalsifier.CommitRef[] memory ascSame = new RegistrySolvencyFalsifier.CommitRef[](2);
        ascSame[0] = RegistrySolvencyFalsifier.CommitRef({hunter: hunter, commitHash: hLow});
        ascSame[1] = RegistrySolvencyFalsifier.CommitRef({hunter: hunter, commitHash: hHigh});
        assertTrue(verifier.isFalsified(claim, _ethProof(ascSame, new address[](0))));

        {
            // Same hunter, duplicate (hunter, commitHash) -> false
            RegistrySolvencyFalsifier.CommitRef[] memory dupSame =
                new RegistrySolvencyFalsifier.CommitRef[](2);
            dupSame[0] = RegistrySolvencyFalsifier.CommitRef({hunter: hunter, commitHash: hLow});
            dupSame[1] = RegistrySolvencyFalsifier.CommitRef({hunter: hunter, commitHash: hLow});
            assertFalse(verifier.isFalsified(claim, _ethProof(dupSame, new address[](0))));

            // Same hunter, descending commitHash -> false
            RegistrySolvencyFalsifier.CommitRef[] memory descSame =
                new RegistrySolvencyFalsifier.CommitRef[](2);
            descSame[0] = RegistrySolvencyFalsifier.CommitRef({hunter: hunter, commitHash: hHigh});
            descSame[1] = RegistrySolvencyFalsifier.CommitRef({hunter: hunter, commitHash: hLow});
            assertFalse(verifier.isFalsified(claim, _ethProof(descSame, new address[](0))));
        }

        {
            // Different hunters: ascending hunter allowed even when first hash > second hash -> true
            RegistrySolvencyFalsifier.CommitRef[] memory crossAsc =
                new RegistrySolvencyFalsifier.CommitRef[](2);
            if (hunter < hunter2) {
                crossAsc[0] = RegistrySolvencyFalsifier.CommitRef({hunter: hunter, commitHash: hHigh});
                crossAsc[1] = RegistrySolvencyFalsifier.CommitRef({hunter: hunter2, commitHash: hOther});
            } else {
                crossAsc[0] = RegistrySolvencyFalsifier.CommitRef({hunter: hunter2, commitHash: hOther});
                crossAsc[1] = RegistrySolvencyFalsifier.CommitRef({hunter: hunter, commitHash: hLow});
            }
            assertTrue(verifier.isFalsified(claim, _ethProof(crossAsc, new address[](0))));

            // Different hunters: descending hunter -> false
            RegistrySolvencyFalsifier.CommitRef[] memory crossDesc =
                new RegistrySolvencyFalsifier.CommitRef[](2);
            crossDesc[0] = crossAsc[1];
            crossDesc[1] = crossAsc[0];
            assertFalse(verifier.isFalsified(claim, _ethProof(crossDesc, new address[](0))));
        }

        {
            // Dirty upper bits in commits[0].hunter -> false
            bytes memory dirtyCommitProof = _ethProof(ascSame, new address[](0));
            dirtyCommitProof[128] = 0x01;
            assertFalse(verifier.isFalsified(claim, dirtyCommitProof));

            // Duplicate / unsorted creditHolders paired with valid insolvent ascSame -> false (non-vacuous!)
            address[] memory dupHolders = new address[](2);
            dupHolders[0] = hunter;
            dupHolders[1] = hunter;
            assertFalse(verifier.isFalsified(claim, _ethProof(ascSame, dupHolders)));

            address[] memory unsortedHolders = new address[](2);
            unsortedHolders[0] = hunter > hunter2 ? hunter : hunter2;
            unsortedHolders[1] = hunter > hunter2 ? hunter2 : hunter;
            assertFalse(verifier.isFalsified(claim, _ethProof(ascSame, unsortedHolders)));
        }
    }

    function test_ethMode_resolvedCommitIgnoredAndOverflowSafety() public {
        MockSolvencyRegistry mockReg = new MockSolvencyRegistry();
        bytes memory claim = _claim(address(mockReg), address(0));

        // A commit with committedAt == 0 MUST contribute 0 even if deposit is non-zero
        mockReg.setCommit(hunter, bytes32(uint256(1)), 1, 1 ether, 0);
        RegistrySolvencyFalsifier.CommitRef[] memory c1 = new RegistrySolvencyFalsifier.CommitRef[](1);
        c1[0] = RegistrySolvencyFalsifier.CommitRef({hunter: hunter, commitHash: bytes32(uint256(1))});
        assertFalse(verifier.isFalsified(claim, _ethProof(c1, new address[](0))));

        // Including a resolved commit alongside a live commit does not break the witness
        mockReg.setCommit(hunter, bytes32(uint256(2)), 1, 1, 123);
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

        // Cross-sum overflow: live commit (1 wei) + ethCredits[0x10] (2^256 - 1) = 2^256 > 2^256 - 1 -> true!
        RegistrySolvencyFalsifier.CommitRef[] memory liveOne = new RegistrySolvencyFalsifier.CommitRef[](1);
        liveOne[0] = RegistrySolvencyFalsifier.CommitRef({hunter: hunter, commitHash: bytes32(uint256(2))});
        address[] memory maxHolder = new address[](1);
        maxHolder[0] = address(0x10);
        assertTrue(verifier.isFalsified(claim, _ethProof(liveOne, maxHolder)));
    }

    /// @dev Non-vacuous ETH witness bounds: all 65 commits and 65 holders are valid insolvent entries (`balance = 0`).
    function test_ethMode_witnessBounds_nonVacuous() public {
        MockSolvencyRegistry mockReg = new MockSolvencyRegistry();
        for (uint160 i = 1; i <= 65; ++i) {
            mockReg.setCommit(address(i), bytes32(uint256(1)), 1, 100, 1);
            mockReg.setEthCredit(address(i), 100);
        }
        bytes memory claim = _claim(address(mockReg), address(0));

        // Empty (0 + 0) -> false
        assertFalse(
            verifier.isFalsified(
                claim, _ethProof(new RegistrySolvencyFalsifier.CommitRef[](0), new address[](0))
            )
        );

        RegistrySolvencyFalsifier.CommitRef[] memory commits64 = new RegistrySolvencyFalsifier.CommitRef[](64);
        RegistrySolvencyFalsifier.CommitRef[] memory commits65 = new RegistrySolvencyFalsifier.CommitRef[](65);
        address[] memory holders63 = new address[](63);
        address[] memory holders64 = new address[](64);
        address[] memory holders65 = new address[](65);
        for (uint160 i; i < 65; ++i) {
            RegistrySolvencyFalsifier.CommitRef memory r = RegistrySolvencyFalsifier.CommitRef({
                hunter: address(i + 1), commitHash: bytes32(uint256(1))
            });
            commits65[i] = r;
            holders65[i] = address(i + 1);
            if (i < 64) {
                commits64[i] = r;
                holders64[i] = address(i + 1);
            }
            if (i < 63) {
                holders63[i] = address(i + 1);
            }
        }

        // 64 commits -> true; 65 valid commits -> false
        assertTrue(verifier.isFalsified(claim, _ethProof(commits64, new address[](0))));
        assertFalse(verifier.isFalsified(claim, _ethProof(commits65, new address[](0))));

        // 64 holders -> true; 65 valid holders -> false
        assertTrue(
            verifier.isFalsified(claim, _ethProof(new RegistrySolvencyFalsifier.CommitRef[](0), holders64))
        );
        assertFalse(
            verifier.isFalsified(claim, _ethProof(new RegistrySolvencyFalsifier.CommitRef[](0), holders65))
        );

        // Mixed 1 + 63 = 64 -> true; 1 + 64 = 65 -> false
        RegistrySolvencyFalsifier.CommitRef[] memory oneCommit = new RegistrySolvencyFalsifier.CommitRef[](1);
        oneCommit[0] = commits64[0];
        assertTrue(verifier.isFalsified(claim, _ethProof(oneCommit, holders63)));
        assertFalse(verifier.isFalsified(claim, _ethProof(oneCommit, holders64)));
    }

    /*//////////////////////////////////////////////////////////////
              H-01: HOSTILE REGISTRY RAW-RETURN MATRIX
    //////////////////////////////////////////////////////////////*/

    function test_hostileRegistry_allFourViewsFailClosedWithoutReverting() public {
        HostileBalanceVault okVault = new HostileBalanceVault();
        okVault.setFixedBalance(0);
        HostileRegistry badReg = new HostileRegistry(address(okVault));
        bytes memory claim = _claim(address(badReg), address(okVault));

        uint256[] memory oneBond = new uint256[](1);
        oneBond[0] = 1;
        address[] memory oneHolder = new address[](1);
        oneHolder[0] = address(0x10);
        RegistrySolvencyFalsifier.CommitRef[] memory oneCommit = new RegistrySolvencyFalsifier.CommitRef[](1);
        oneCommit[0] = RegistrySolvencyFalsifier.CommitRef({hunter: hunter, commitHash: bytes32(uint256(1))});

        bytes memory bondProof = _shareProof(oneBond, new address[](0));
        bytes memory shareCredProof = _shareProof(new uint256[](0), oneHolder);
        bytes memory commitProof = _ethProof(oneCommit, new address[](0));
        bytes memory ethCredProof = _ethProof(new RegistrySolvencyFalsifier.CommitRef[](0), oneHolder);

        // Baseline: HONEST returns TRUE on all 4 views (non-vacuous!)
        badReg.setMode(HostileRegistry.RawMode.HONEST);
        assertTrue(verifier.isFalsified(claim, bondProof));
        assertTrue(verifier.isFalsified(claim, shareCredProof));
        assertTrue(verifier.isFalsified(claim, commitProof));
        assertTrue(verifier.isFalsified(claim, ethCredProof));

        // Common raw failure modes across ALL 4 registry views (including in-budget 96 KiB bomb and BURN_GAS inside 300k!)
        HostileRegistry.RawMode[6] memory commonBad = [
            HostileRegistry.RawMode.REVERT,
            HostileRegistry.RawMode.EMPTY,
            HostileRegistry.RawMode.SHORT_31,
            HostileRegistry.RawMode.LONG_64,
            HostileRegistry.RawMode.IN_BUDGET_BOMB,
            HostileRegistry.RawMode.BURN_GAS
        ];
        for (uint256 i; i < commonBad.length; ++i) {
            badReg.setMode(commonBad[i]);
            assertFalse(verifier.isFalsified{gas: VERIFIER_CAP}(claim, bondProof), "getBond common fail");
            assertFalse(
                verifier.isFalsified{gas: VERIFIER_CAP}(claim, shareCredProof), "shareCredits common fail"
            );
            assertFalse(verifier.isFalsified{gas: VERIFIER_CAP}(claim, commitProof), "getCommit common fail");
            assertFalse(
                verifier.isFalsified{gas: VERIFIER_CAP}(claim, ethCredProof), "ethCredits common fail"
            );
        }

        // Bond-specific ABI corruption modes
        HostileRegistry.RawMode[8] memory bondBad = [
            HostileRegistry.RawMode.BOND_SHORT_767,
            HostileRegistry.RawMode.BOND_BAD_OUTER_OFFSET,
            HostileRegistry.RawMode.BOND_INVALID_STATE,
            HostileRegistry.RawMode.BOND_BAD_CLAIM_OFFSET,
            HostileRegistry.RawMode.BOND_CLAIM_LEN_OVERFLOW,
            HostileRegistry.RawMode.BOND_CLAIM_LEN_MAX,
            HostileRegistry.RawMode.BOND_CLAIM_TRAILING_BYTES,
            HostileRegistry.RawMode.BOND_DIRTY_VAULT
        ];
        for (uint256 i; i < bondBad.length; ++i) {
            badReg.setMode(bondBad[i]);
            assertFalse(verifier.isFalsified{gas: VERIFIER_CAP}(claim, bondProof), "getBond ABI fail");
        }

        // Commit-specific ABI corruption modes
        HostileRegistry.RawMode[4] memory commitBad = [
            HostileRegistry.RawMode.COMMIT_SHORT_64,
            HostileRegistry.RawMode.COMMIT_LONG_128,
            HostileRegistry.RawMode.COMMIT_DIRTY_DEPOSIT,
            HostileRegistry.RawMode.COMMIT_DIRTY_COMMITTED_AT
        ];
        for (uint256 i; i < commitBad.length; ++i) {
            badReg.setMode(commitBad[i]);
            assertFalse(verifier.isFalsified{gas: VERIFIER_CAP}(claim, commitProof), "getCommit ABI fail");
        }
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

        // Truncated / short / exact-160 empty proofs
        assertFalse(verifier.isFalsified(claim, ""));
        assertFalse(verifier.isFalsified(claim, hex"01"));
        assertFalse(verifier.isFalsified(claim, new bytes(31)));
        assertFalse(verifier.isFalsified(claim, new bytes(32)));
        assertFalse(verifier.isFalsified(claim, new bytes(159)));
        assertFalse(verifier.isFalsified(claim, new bytes(160)));
        // Exact 160-byte valid-header empty proofs for both kinds
        assertFalse(
            verifier.isFalsified(
                claim, abi.encode(uint256(1), uint256(96), uint256(128), uint256(0), uint256(0))
            )
        );
        assertFalse(
            verifier.isFalsified(
                claim, abi.encode(uint256(2), uint256(96), uint256(128), uint256(0), uint256(0))
            )
        );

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

        // Share mode: bad offsets, type(uint256).max offsets/lengths, aliasing, truncation, trailing bytes
        assertFalse(
            verifier.isFalsified(
                claim, abi.encode(uint256(1), uint256(128), uint256(160), uint256(1), id, uint256(0))
            )
        );
        assertFalse(
            verifier.isFalsified(
                claim, abi.encode(uint256(1), type(uint256).max, uint256(128), uint256(0), uint256(0))
            )
        );
        assertFalse(
            verifier.isFalsified(
                claim, abi.encode(uint256(1), uint256(96), type(uint256).max, uint256(0), uint256(0))
            )
        );
        assertFalse(
            verifier.isFalsified(
                claim, abi.encode(uint256(1), uint256(96), uint256(128), type(uint256).max, uint256(0))
            )
        );
        assertFalse(
            verifier.isFalsified(
                claim, abi.encode(uint256(1), uint256(96), uint256(128), uint256(0), type(uint256).max)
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

        // ETH mode: bad offsets, type(uint256).max offsets/lengths, aliasing, truncation, trailing bytes
        assertFalse(
            verifier.isFalsified(
                claim, abi.encode(uint256(2), uint256(128), uint256(192), uint256(1), hunter, h, uint256(0))
            )
        );
        assertFalse(
            verifier.isFalsified(
                claim, abi.encode(uint256(2), type(uint256).max, uint256(128), uint256(0), uint256(0))
            )
        );
        assertFalse(
            verifier.isFalsified(
                claim, abi.encode(uint256(2), uint256(96), type(uint256).max, uint256(0), uint256(0))
            )
        );
        assertFalse(
            verifier.isFalsified(
                claim, abi.encode(uint256(2), uint256(96), uint256(128), type(uint256).max, uint256(0))
            )
        );
        assertFalse(
            verifier.isFalsified(
                claim, abi.encode(uint256(2), uint256(96), uint256(128), uint256(0), type(uint256).max)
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

    function testFuzz_malformedProof_neverRevertsAndReturnsFalseOnSolventRegistry(bytes calldata rawProof)
        public
        view
    {
        // On a solvent registry, arbitrary proof bytes must NEVER revert AND must ALWAYS return false.
        assertFalse(verifier.isFalsified(_claim(address(reg), address(vault)), rawProof));
        assertFalse(verifier.isFalsified(_claim(address(reg), address(0)), rawProof));
    }

    function testFuzz_structuredMalformedProofs_neverRevertAndReturnFalse(
        bool isEth,
        uint256 w1,
        uint256 w2,
        uint256 w3,
        uint256 w4,
        bytes calldata tail
    ) public {
        // Make registry insolvent so a valid encoding would return true; mutate header words around valid kind 1/2.
        uint256 id = _createDummyBond(vault, PRINCIPAL);
        _commit(id, hunter, "x", bytes32(uint256(1)));
        _drainShares(vault, vault.balanceOf(address(reg)));
        vm.deal(address(reg), 0);

        // Exclude the exact single canonical valid 1-bond/1-commit header if fuzz happens to hit it.
        vm.assume(w1 != 96 || w3 > 64 || w4 > 64 || tail.length != 32);
        bytes memory mutated = bytes.concat(abi.encode(isEth ? uint256(2) : uint256(1), w1, w2, w3, w4), tail);
        assertFalse(verifier.isFalsified(_claim(address(reg), address(vault)), mutated));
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

        // 4. Commit share challenge AND an ETH challenge including hunter2's live commit + hunter's own share commit.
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
        uint256 expectedFee = (dogfoodShares * 300) / 10_000;
        uint256 expectedTranche = (dogfoodShares * 500) / 10_000;
        assertEq(reg.shareCredits(address(vault), hunter), dogfoodShares - expectedFee - expectedTranche);
        assertEq(reg.ethCredits(hunter), DEPOSIT);
    }

    /// @dev Proves `KIND_ETH_INSOLVENCY` slashes a dual-mode `(reg, vault != address(0))` dogfood bond end-to-end.
    function test_e2e_dogfoodBond_dualModeWithVault_slashesOnEthInsolvency() public {
        uint256 dogfoodId = _createDogfoodBond(address(vault), PRINCIPAL);
        bytes32 h1 = _commit(dogfoodId, hunter, "other-commit", bytes32(uint256(11)));
        bytes32 h2 = _commit(dogfoodId, hunter2, "h2-commit", bytes32(uint256(22)));

        bytes memory ethProof;
        bytes32 ethSalt = keccak256("dual-eth-salt");
        {
            RegistrySolvencyFalsifier.CommitRef[] memory commits =
                new RegistrySolvencyFalsifier.CommitRef[](2);
            commits[0] = RegistrySolvencyFalsifier.CommitRef({hunter: hunter, commitHash: h1});
            commits[1] = RegistrySolvencyFalsifier.CommitRef({hunter: hunter2, commitHash: h2});
            _sortCommits(commits);
            ethProof = _ethProof(commits, new address[](0));
            _commit(dogfoodId, hunter, ethProof, ethSalt);
        }

        vm.warp(block.timestamp + reg.COMMIT_MATURITY() + 1);
        assertEq(address(reg).balance, 3 * DEPOSIT);

        // Deficit of DEPOSIT + 1 wei -> witness (2 * DEPOSIT) > balance (2 * DEPOSIT - 1) -> slashes dual-mode bond!
        vm.deal(address(reg), 2 * DEPOSIT - 1);

        vm.cool(address(reg));
        vm.cool(address(verifier));
        uint256 intrinsic = _calldataIntrinsicGas(
            abi.encodeCall(IPopperRegistry.revealAndFalsify, (dogfoodId, ethProof, ethSalt))
        );
        uint256 g0 = gasleft();
        vm.prank(hunter);
        reg.revealAndFalsify(dogfoodId, ethProof, ethSalt);
        uint256 totalTxGas = intrinsic + (g0 - gasleft());

        console2.log("E2E Dual-Mode (vault!=0) ETH Reveal total tx gas:", totalTxGas);
        assertLt(totalTxGas + LIVE_COLD_ACCOUNT_MARGIN, REVEAL_TX_BUDGET);
        assertEq(uint256(reg.getBond(dogfoodId).state), uint256(IPopperRegistry.BondState.FALSIFIED));
    }

    /// @dev Demonstrates the ETH commit-deposit self-buffering floor on an ETH-only (`vault == address(0)`) dogfood
    ///      bond: `NotFalsified` at 0-wei, 1-wei, and exact `DEPOSIT` shortfall, then cleanly slashes at `DEPOSIT + 1`.
    function test_e2e_dogfoodBond_ethOnlyVaultZero_enforcesDepositFloorAndSlashesAboveIt() public {
        uint256 dogfoodId = _createDogfoodBond(address(0), PRINCIPAL);

        bytes memory shareProof;
        bytes32 shareSalt = keccak256("eth-only-share-salt");
        bytes32 hShare;
        {
            uint256[] memory bondIds = new uint256[](1);
            bondIds[0] = dogfoodId;
            shareProof = _shareProof(bondIds, new address[](0));
            hShare = _commit(dogfoodId, hunter, shareProof, shareSalt);
        }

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
        assertEq(address(reg).balance, 3 * DEPOSIT);

        // Even with 1-wei share drain, vault==0 bond rejects share proof!
        _drainShares(vault, 1);
        vm.prank(hunter);
        vm.expectRevert(IPopperRegistry.NotFalsified.selector);
        reg.revealAndFalsify(dogfoodId, shareProof, shareSalt);

        // 1. Exact solvent (3 * DEPOSIT): reverts NotFalsified.
        vm.prank(hunter);
        vm.expectRevert(IPopperRegistry.NotFalsified.selector);
        reg.revealAndFalsify(dogfoodId, ethProof, ethSalt);

        // 2. 1-wei shortfall (3 * DEPOSIT - 1): buffered by hunter's own reveal commit deposit -> reverts NotFalsified!
        vm.deal(address(reg), 3 * DEPOSIT - 1);
        vm.prank(hunter);
        vm.expectRevert(IPopperRegistry.NotFalsified.selector);
        reg.revealAndFalsify(dogfoodId, ethProof, ethSalt);

        // 3. Exact DEPOSIT shortfall (2 * DEPOSIT == witness sum): still buffered -> reverts NotFalsified!
        vm.deal(address(reg), 2 * DEPOSIT);
        vm.prank(hunter);
        vm.expectRevert(IPopperRegistry.NotFalsified.selector);
        reg.revealAndFalsify(dogfoodId, ethProof, ethSalt);

        // 4. Shortfall of DEPOSIT + 1 wei (balance = 2 * DEPOSIT - 1): witness exceeds balance -> slashes cleanly!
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

    function test_bench_coldGas_shareInsolvency_1_8_16ItemsAndCeilings() public {
        // 8 compact active bonds (ids 1..8) + 1 max-2048B claimParams bond (id 9) + 64 settled shareCredit holders.
        uint256[] memory bonds8 = new uint256[](8);
        for (uint256 i; i < 8; ++i) {
            bonds8[i] = _createDummyBond(vault, PRINCIPAL);
        }

        bytes memory maxCp = new bytes(reg.MAX_CLAIM_PARAMS());
        for (uint256 i; i < maxCp.length; ++i) {
            maxCp[i] = 0x42;
        }
        uint256 maxBondId = _createBondWithClaimParams(vault, PRINCIPAL, maxCp);

        address[] memory holders64 = new address[](64);
        for (uint160 i; i < 64; ++i) {
            address c = address(uint160(0x10000) + i);
            holders64[i] = c;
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
        for (uint256 i; i < 64; ++i) {
            reg.settle(10 + i);
        }

        _drainShares(vault, vault.balanceOf(address(reg)));
        bytes memory claim = _claim(address(reg), address(vault));

        {
            uint256[] memory b1 = new uint256[](1);
            b1[0] = bonds8[0];
            _assertColdGasUnderCap(
                "Cold Share 1-item   (1B + 0C)    gas:", claim, _shareProof(b1, new address[](0)), false
            );
        }
        {
            uint256[] memory b4 = new uint256[](4);
            address[] memory h4 = new address[](4);
            address[] memory h12 = new address[](12);
            for (uint256 i; i < 12; ++i) {
                h12[i] = holders64[i];
                if (i < 4) {
                    b4[i] = bonds8[i];
                    h4[i] = holders64[i];
                }
            }
            _assertColdGasUnderCap("Cold Share 8-item   (4B + 4C)    gas:", claim, _shareProof(b4, h4), false);
            _assertColdGasUnderCap(
                "Cold Share 16-item  (4B + 12C)   gas:", claim, _shareProof(b4, h12), false
            );
        }
        _assertColdGasUnderCap(
            "Cold Share 8-bonds  (8B + 0C)    gas:", claim, _shareProof(bonds8, new address[](0)), true
        );
        {
            uint256[] memory bMax = new uint256[](1);
            bMax[0] = maxBondId;
            _assertColdGasUnderCap(
                "Cold Share 1-maxB   (1x2048B)    gas:", claim, _shareProof(bMax, new address[](0)), false
            );
        }
        _assertColdGasUnderCap(
            "Cold Share 64-creds (0B + 64C)   gas:", claim, _shareProof(new uint256[](0), holders64), true
        );
    }

    function test_bench_coldGas_ethInsolvency_1_8_16ItemsAnd64Credits() public {
        uint256 id = _createDummyBond(vault, PRINCIPAL);
        uint256 settleBondId = _createDummyBond(vault, PRINCIPAL);

        // Create 64 distinct ethCredit holders by falsifying `settleBondId` so each hunter's commit refunds to them.
        address[] memory holders64 = new address[](64);
        {
            bytes32[] memory refundHashes = new bytes32[](64);
            for (uint160 i; i < 64; ++i) {
                address h = address(uint160(0x20000) + i);
                holders64[i] = h;
                vm.deal(h, 1 ether);
                refundHashes[i] = _commit(settleBondId, h, "r", bytes32(uint256(i) + 1));
            }
            bytes32 winSalt = bytes32(uint256(999));
            _commit(settleBondId, hunter, "secret", winSalt);
            vm.warp(block.timestamp + reg.COMMIT_MATURITY() + 1);
            vm.prank(hunter);
            reg.revealAndFalsify(settleBondId, "secret", winSalt);
            for (uint256 i; i < 64; ++i) {
                reg.resolveCommit(settleBondId, holders64[i], refundHashes[i]);
            }
        }

        // Create 8 live commits on `id`
        RegistrySolvencyFalsifier.CommitRef[] memory live8 = new RegistrySolvencyFalsifier.CommitRef[](8);
        for (uint160 i; i < 8; ++i) {
            address h = address(uint160(0x30000) + i);
            vm.deal(h, 1 ether);
            bytes32 ch = _commit(id, h, "live", bytes32(uint256(i) + 1));
            live8[i] = RegistrySolvencyFalsifier.CommitRef({hunter: h, commitHash: ch});
        }

        vm.deal(address(reg), 0);
        bytes memory claim = _claim(address(reg), address(0));

        {
            RegistrySolvencyFalsifier.CommitRef[] memory c1 = new RegistrySolvencyFalsifier.CommitRef[](1);
            c1[0] = live8[0];
            _assertColdGasUnderCap(
                "Cold ETH   1-item   (1C + 0E)    gas:", claim, _ethProof(c1, new address[](0)), false
            );
        }
        {
            RegistrySolvencyFalsifier.CommitRef[] memory c4 = new RegistrySolvencyFalsifier.CommitRef[](4);
            address[] memory h4 = new address[](4);
            address[] memory h8 = new address[](8);
            for (uint256 i; i < 8; ++i) {
                h8[i] = holders64[i];
                if (i < 4) {
                    c4[i] = live8[i];
                    h4[i] = holders64[i];
                }
            }
            _assertColdGasUnderCap("Cold ETH   8-item   (4C + 4E)    gas:", claim, _ethProof(c4, h4), false);
            _assertColdGasUnderCap(
                "Cold ETH   16-item  (8C + 8E)    gas:", claim, _ethProof(live8, h8), false
            );
        }
        _assertColdGasUnderCap(
            "Cold ETH   64-creds (0C + 64E)   gas:",
            claim,
            _ethProof(new RegistrySolvencyFalsifier.CommitRef[](0), holders64),
            true
        );
    }

    function _assertColdGasUnderCap(
        string memory label,
        bytes memory claim,
        bytes memory proof,
        bool nearCeiling
    ) internal {
        uint256 used = _measureColdVerifier(claim, proof, true);
        console2.log(label, used);
        // `forge coverage` disables the optimizer (inflating verifier > 5 KB and registry > 22 KB, adding ~25-35%
        // gas overhead); enforce tight near-ceiling assertions strictly on optimized builds (4,764 B verifier,
        // 21,361 B PopperRegistry).
        if (!nearCeiling || (address(verifier).code.length <= 5_000 && address(reg).code.length <= 22_000)) {
            assertLt(used + LIVE_COLD_ACCOUNT_MARGIN, VERIFIER_CAP, label);
        }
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
            for (uint160 i; i < nCredits; ++i) {
                address c = address(uint160(0x50000) + i);
                holders[i] = c;
                uint256 amt = bound(rawAmounts[(uint256(i) + 1) % 6], ONE, 5_000 * ONE);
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

        // Drain 1..expectedLiabilities shares -> valid proof MUST return true, mutations MUST STILL return false!
        uint256 drain = bound(drainSeed, 1, expectedLiabilities);
        _drainShares(vault, drain);
        assertTrue(verifier.isFalsified(claim, proof));

        // Non-vacuous order & duplicate mutations on the insolvent state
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

        if (nCredits >= 2) {
            address[] memory dupH = new address[](nCredits);
            address[] memory swappedH = new address[](nCredits);
            for (uint256 i; i < nCredits; ++i) {
                dupH[i] = holders[i];
                swappedH[i] = holders[i];
            }
            dupH[1] = dupH[0];
            (swappedH[0], swappedH[1]) = (swappedH[1], swappedH[0]);
            assertFalse(verifier.isFalsified(claim, _shareProof(bondIds, dupH)));
            assertFalse(verifier.isFalsified(claim, _shareProof(bondIds, swappedH)));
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
            for (uint160 i; i < nCredits; ++i) {
                address h = address(uint160(0x60000) + i);
                holders[i] = h;
                vm.deal(h, 1 ether);
                rHashes[i] = _commit(settleBondId, h, "r", bytes32(uint256(i) + 1));
            }
            bytes32 winSalt = bytes32(uint256(777));
            _commit(settleBondId, hunter, "secret", winSalt);
            vm.warp(block.timestamp + reg.COMMIT_MATURITY() + 1);
            vm.prank(hunter);
            reg.revealAndFalsify(settleBondId, "secret", winSalt);
            for (uint256 i; i < nCredits; ++i) {
                reg.resolveCommit(settleBondId, holders[i], rHashes[i]);
            }
            vm.prank(hunter);
            reg.withdrawEth(hunter, DEPOSIT);
        }

        RegistrySolvencyFalsifier.CommitRef[] memory commits =
            new RegistrySolvencyFalsifier.CommitRef[](nCommits);
        for (uint160 i; i < nCommits; ++i) {
            address h = address(uint160(0x70000) + i);
            vm.deal(h, 1 ether);
            bytes32 ch = _commit(id, h, "live", bytes32(uint256(i) + 1));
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
