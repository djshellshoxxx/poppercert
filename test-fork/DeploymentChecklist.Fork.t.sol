// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {IERC4626} from "@openzeppelin/contracts/interfaces/IERC4626.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

import {PopperRegistry} from "../src/PopperRegistry.sol";
import {IPopperRegistry} from "../src/interfaces/IPopperRegistry.sol";
import {IFalsifier} from "../src/interfaces/IFalsifier.sol";
import {CanaryPreimageFalsifier} from "../src/falsifiers/CanaryPreimageFalsifier.sol";
import {KeyCompromiseFalsifier} from "../src/falsifiers/KeyCompromiseFalsifier.sol";
import {SignedReleaseFalsifier} from "../src/falsifiers/SignedReleaseFalsifier.sol";
import {OnChainInvariantFalsifier} from "../src/falsifiers/OnChainInvariantFalsifier.sol";
import {MerkleLib} from "../src/libraries/MerkleLib.sol";
import {SafeCalls} from "../src/libraries/SafeCalls.sol";

import {MockERC20} from "../test/mocks/MockERC20.sol";
import {MockVault} from "../test/mocks/MockVault.sol";
import {CapBurnVerifier} from "../test/mocks/adv/CapBurnVerifier.sol";
import {Push0Probe, ForkOpcodeLib, ForkGroth16Verifier} from "./ForkHelpers.sol";

/// @title DeploymentChecklistForkTest
/// @notice Opt-in local-EVM fork suite for deployment-checklist observations. Results do not prove target-chain
///         opcode execution or gas pricing; those checks require execution by the target chain itself.
///         The suite exercises:
///         - Shanghai `PUSH0` opcode execution and core size/constant checks
///         - Precompile `0x01` (`ecrecover`) via `KeyCompromiseFalsifier` and `SignedReleaseFalsifier`
///         - Precompiles `0x06`/`0x07`/`0x08` (BN254 Groth16, 1/2/5 pubInputs) under `VERIFIER_GAS = 300_000`
///         - EIP-7702 delegation designator (`0xef0100...`) rejection
///         - `500,000` tx gas limit reveal check against a cap-burning verifier + fail-closed OOG/floor checks
///         - Real ERC-4626 vault view gas under Foundry's local EVM and full unbond/settle & slash lifecycles
/// @dev Fork-dependent tests skip unless `FORK_RPC_URL` is set. The harvest-outcome regression tests run offline
///      without RPC; they validate handling of success, `NothingToHarvest`, and unexpected errors.
///      `FOUNDRY_PROFILE=fork FORK_RPC_URL="$RPC_URL" [FORK_VAULT="$VAULT"] [FORK_BLOCK_NUMBER=N] forge test -vv`
contract DeploymentChecklistForkTest is Test {
    using SafeERC20 for IERC20;

    uint256 internal constant MIN_DEP = 0.005 ether;
    uint256 internal constant MAX_DEP = 1 ether;
    uint256 internal constant VERIFIER_GAS = 300_000;
    uint256 internal constant VAULT_VIEW_GAS = 500_000;
    uint256 internal constant REVEAL_TX_LIMIT = 500_000;
    uint256 internal constant LIVE_COLD_ACCOUNT_MARGIN = 5_000;
    uint256 internal constant COMMIT_MATURITY = 10 minutes;
    uint256 internal constant UNBONDING = 14 days;
    uint256 internal constant ONE = 1e6;

    PopperRegistry internal reg;
    CanaryPreimageFalsifier internal canary;
    KeyCompromiseFalsifier internal keyComp;
    SignedReleaseFalsifier internal signedRel;
    OnChainInvariantFalsifier internal invariantV;

    IERC4626 internal vault;
    IERC20 internal asset;
    MockVault internal localVault;
    MockERC20 internal localAsset;
    bool internal usingEnvVault;
    uint256 internal stakeAssets;

    address internal sink = makeAddr("fork_sink");
    address internal claimant = makeAddr("fork_claimant");
    address internal hunter = makeAddr("fork_hunter");
    address internal payer = makeAddr("fork_payer");

    uint256 internal constant SIGNER_PK = 0xA11CE5EED1234567890ABCDEF1234567890ABCDEF1234567890ABCDEF1234567;
    address internal signer;
    bytes32 internal constant SALT = bytes32(uint256(0xF024BEEF));
    bytes32 internal constant SPEC_HASH = keccak256("fork-checklist-spec");

    function setUp() public {
        string memory rpcUrl = vm.envOr("FORK_RPC_URL", string(""));
        if (bytes(rpcUrl).length == 0) {
            return;
        }

        uint256 forkBlock = vm.envOr("FORK_BLOCK_NUMBER", uint256(0));
        if (forkBlock > 0) {
            vm.createSelectFork(rpcUrl, forkBlock);
        } else {
            vm.createSelectFork(rpcUrl);
        }

        signer = vm.addr(SIGNER_PK);
        reg = new PopperRegistry(sink, MIN_DEP, MAX_DEP);
        canary = new CanaryPreimageFalsifier();
        keyComp = new KeyCompromiseFalsifier();
        signedRel = new SignedReleaseFalsifier();
        invariantV = new OnChainInvariantFalsifier();

        vm.deal(hunter, 10 ether);
        vm.deal(claimant, 10 ether);
        vm.deal(payer, 10 ether);

        address envVault = vm.envOr("FORK_VAULT", address(0));
        if (envVault != address(0)) {
            usingEnvVault = true;
            vault = IERC4626(envVault);
            asset = IERC20(vault.asset());
            uint8 dec = 18;
            try IERC20Metadata(address(asset)).decimals() returns (uint8 d) {
                dec = d;
            } catch {}
            uint256 defaultStake = dec <= 36 ? 100 * (10 ** uint256(dec)) : 1e18;
            uint256 requested = vm.envOr("FORK_STAKE_ASSETS", defaultStake);
            uint256 maxDep = vault.maxDeposit(address(reg));
            stakeAssets = maxDep > 0 && requested > maxDep ? maxDep : requested;
            require(stakeAssets > 0, "fork vault stake must be > 0");
        } else {
            usingEnvVault = false;
            localAsset = new MockERC20("Fork USD", "fUSD", 6);
            localVault = new MockVault(localAsset, 3);
            vault = IERC4626(address(localVault));
            asset = IERC20(address(localAsset));
            stakeAssets = 1_000_000 * ONE;

            // Seed third-party vault liquidity so share pricing matches a non-empty ERC-4626 vault.
            localAsset.mint(payer, 5_000_000 * ONE);
            vm.startPrank(payer);
            localAsset.approve(address(localVault), 5_000_000 * ONE);
            localVault.deposit(5_000_000 * ONE, payer);
            vm.stopPrank();
        }
    }

    modifier requiresFork() {
        if (bytes(vm.envOr("FORK_RPC_URL", string(""))).length == 0) vm.skip(true);
        _;
    }

    /*//////////////////////////////////////////////////////////////
                       §1: OPCODES & PRECOMPILES
    //////////////////////////////////////////////////////////////*/

    function test_fork_section1_push0AndCoreDeployment() public requiresFork {
        bytes memory code = address(reg).code;
        assertEq(code.length, 21_361, "frozen PopperRegistry runtime bytecode length");
        assertLt(code.length, 24_576, "EIP-170 runtime ceiling");
        assertTrue(ForkOpcodeLib.containsPush0Opcode(code), "runtime contains Shanghai PUSH0 (0x5f)");

        Push0Probe probe = new Push0Probe();
        assertTrue(ForkOpcodeLib.containsPush0Opcode(address(probe).code), "probe contains PUSH0");
        assertEq(probe.ping(), 0, "PUSH0 executes on forked EVM");

        assertEq(reg.VERIFIER_GAS(), VERIFIER_GAS);
        assertEq(reg.VAULT_VIEW_GAS(), VAULT_VIEW_GAS);
        assertEq(reg.COMMIT_MATURITY(), COMMIT_MATURITY);
        assertEq(reg.REVEAL_WINDOW(), 24 hours);
        assertEq(reg.MIN_COMMIT_DEPOSIT(), MIN_DEP);
        assertEq(reg.MAX_COMMIT_DEPOSIT(), MAX_DEP);
        assertEq(reg.FEE_SINK(), sink);
    }

    function test_fork_section1_ecrecover0x01_underVerifierGas() public requiresFork {
        // Direct precompile 0x01 check with a real signature.
        bytes32 digest = keccak256("popper-fork-ecrecover-probe");
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(SIGNER_PK, digest);
        uint256 gPre = gasleft();
        address rec = ecrecover(digest, v, r, s);
        uint256 preGas = gPre - gasleft();
        assertEq(rec, signer, "precompile 0x01 ecrecover mismatch");
        assertLt(preGas, 20_000, "ecrecover precompile gas sanity");
        emit log_named_uint("fork precompile 0x01 gas", preGas);

        // KeyCompromiseFalsifier: valid sig -> true, bad sig -> false, both well inside VERIFIER_GAS.
        bytes32 tag = keccak256("fork-key-tag");
        bytes memory keyClaim = abi.encode(signer, tag);
        bytes32 keyDigest = keyComp.digestOf(signer, tag);
        bytes memory goodKeyProof = _packSig(keyDigest, SIGNER_PK);
        bytes memory badKeyProof = _packSig(keyDigest, SIGNER_PK + 1);

        vm.cool(address(keyComp));
        uint256 g0 = gasleft();
        assertTrue(keyComp.isFalsified(keyClaim, goodKeyProof), "KeyCompromise valid sig");
        uint256 keyGas = g0 - gasleft();
        assertLt(keyGas + LIVE_COLD_ACCOUNT_MARGIN, VERIFIER_GAS * 80 / 100, "KeyCompromise >=20% headroom");
        assertFalse(keyComp.isFalsified(keyClaim, badKeyProof), "KeyCompromise wrong sig rejected");
        emit log_named_uint("fork KeyCompromise cold isFalsified gas", keyGas);

        // Full 500k tx-budget reveal for KeyCompromiseFalsifier.
        uint256 keyBondId = _createBond(IFalsifier(address(keyComp)), keyClaim, 1500, stakeAssets);
        _commitAndMature(keyBondId, goodKeyProof, SALT);
        _revealAt500kBudget(keyBondId, goodKeyProof, SALT, address(keyComp));

        // SignedReleaseFalsifier: depth-32 Merkle proof + valid sig -> true, bad sig -> false.
        bytes32 nameHash = keccak256("popper-fork-artifact");
        bytes32 verHash = keccak256("1.0.0");
        bytes32 expectedHash = keccak256("good-release-bin");
        bytes32 signedHash = keccak256("deviating-release-bin");
        bytes32 leaf = MerkleLib.leafHash(abi.encode(nameHash, verHash, expectedHash));
        bytes32[] memory siblings = new bytes32[](32);
        bytes32 cur = leaf;
        for (uint256 i; i < 32; ++i) {
            bytes32 sib = keccak256(abi.encodePacked("fork-sib", i));
            siblings[i] = sib;
            cur = MerkleLib.nodeHash(cur, sib);
        }
        bytes memory relClaim = abi.encode(signer, cur);
        bytes32 relDigest = signedRel.digestOf(nameHash, verHash, signedHash);
        bytes memory goodRelProof =
            abi.encode(nameHash, verHash, signedHash, expectedHash, _packSig(relDigest, SIGNER_PK), siblings);
        bytes memory badRelProof = abi.encode(
            nameHash, verHash, signedHash, expectedHash, _packSig(relDigest, SIGNER_PK + 1), siblings
        );

        vm.cool(address(signedRel));
        g0 = gasleft();
        assertTrue(signedRel.isFalsified(relClaim, goodRelProof), "SignedRelease valid sig + depth-32 proof");
        uint256 relGas = g0 - gasleft();
        assertLt(relGas + LIVE_COLD_ACCOUNT_MARGIN, VERIFIER_GAS * 80 / 100, "SignedRelease >=20% headroom");
        assertFalse(signedRel.isFalsified(relClaim, badRelProof), "SignedRelease wrong sig rejected");
        emit log_named_uint("fork SignedRelease depth-32 cold isFalsified gas", relGas);

        uint256 relBondId = _createBond(IFalsifier(address(signedRel)), relClaim, 1500, stakeAssets);
        _commitAndMature(relBondId, goodRelProof, bytes32(uint256(SALT) + 1));
        _revealAt500kBudget(relBondId, goodRelProof, bytes32(uint256(SALT) + 1), address(signedRel));
    }

    function test_fork_section1_bn254Precompiles0x06_0x07_0x08_underVerifierGas() public requiresFork {
        // Direct probes of precompiles 0x06 (ecAdd), 0x07 (ecMul), 0x08 (ecPairing).
        {
            uint256[4] memory addIn = [uint256(1), 2, 1, 2];
            bool ok;
            uint256 rx;
            uint256 ry;
            assembly ("memory-safe") {
                ok := staticcall(gas(), 0x06, addIn, 0x80, 0x00, 0x40)
                rx := mload(0x00)
                ry := mload(0x20)
            }
            assertTrue(ok && (rx != 0 || ry != 0), "precompile 0x06 ecAdd");
        }
        {
            uint256[3] memory mulIn = [uint256(1), 2, 2];
            bool ok;
            uint256 rx;
            uint256 ry;
            assembly ("memory-safe") {
                ok := staticcall(gas(), 0x07, mulIn, 0x60, 0x00, 0x40)
                rx := mload(0x00)
                ry := mload(0x20)
            }
            assertTrue(ok && (rx != 0 || ry != 0), "precompile 0x07 ecMul");
        }
        {
            uint256[6] memory pairIn;
            bool ok;
            uint256 out;
            assembly ("memory-safe") {
                ok := staticcall(gas(), 0x08, pairIn, 0xc0, 0x00, 0x20)
                out := mload(0x00)
            }
            assertTrue(ok && out == 1, "precompile 0x08 ecPairing identity");
        }

        ForkGroth16Verifier g16 = new ForkGroth16Verifier();
        uint256[3] memory ks = [uint256(1), 2, 5]; // 1-input, SP1-class 2-input, RISC0-class 5-input
        for (uint256 idx; idx < ks.length; ++idx) {
            uint256 k = ks[idx];
            (bytes memory claim, bytes memory proof) = _makeGroth16Vector(g16, k);

            vm.cool(address(g16));
            uint256 g0 = gasleft();
            assertTrue(g16.isFalsified(claim, proof), "BN254 Groth16 proof valid");
            uint256 gasUsed = g0 - gasleft();
            assertLt(gasUsed + LIVE_COLD_ACCOUNT_MARGIN, VERIFIER_GAS, "Groth16 fits VERIFIER_GAS");
            emit log_named_uint(string(abi.encodePacked("fork Groth16 k=", vm.toString(k), " gas")), gasUsed);

            uint256 id = _createBond(IFalsifier(address(g16)), claim, 1500, stakeAssets);
            bytes32 salt = bytes32(uint256(SALT) + 10 + idx);
            _commitAndMature(id, proof, salt);
            _revealAt500kBudget(id, proof, salt, address(g16));
        }
    }

    function test_fork_section1_eip7702DelegationRejected() public requiresFork {
        address delegated = makeAddr("eip7702_delegated_verifier");
        vm.etch(delegated, abi.encodePacked(hex"ef0100", address(canary)));

        _fundAndApprove(claimant, address(reg), stakeAssets);
        vm.prank(claimant);
        vm.expectRevert(IPopperRegistry.DelegatedVerifier.selector);
        reg.createBond(
            IPopperRegistry.CreateParams({
                vault: vault,
                verifier: IFalsifier(delegated),
                claimParams: abi.encode(keccak256("x")),
                specHash: SPEC_HASH,
                uri: "ipfs://fork-7702",
                unbondingPeriod: uint40(UNBONDING),
                trancheBps: 0,
                commitDepositWei: uint96(MIN_DEP),
                assets: stakeAssets,
                minShares: 0
            })
        );
    }

    /*//////////////////////////////////////////////////////////////
              §2: 500K REVEAL GAS & REAL VAULT LIFECYCLE
    //////////////////////////////////////////////////////////////*/

    function test_fork_section2_revealGas500k_capBurningVerifier_andFailClosed() public requiresFork {
        CapBurnVerifier capBurn = new CapBurnVerifier(true);
        bytes memory proof = "fork-cap-burn-proof";
        bytes memory claim = abi.encode(keccak256(proof));
        uint256 id = _createBond(IFalsifier(address(capBurn)), claim, 1500, stakeAssets);
        bytes32 h = _commitAndMature(id, proof, SALT);

        // 1. Below SafeCalls gas floor -> reverts InsufficientGas with zero state change.
        bytes32 beforeFp = _fingerprint(id, h);
        vm.cool(address(reg));
        vm.cool(address(capBurn));
        vm.prank(hunter);
        (bool ok, bytes memory ret) =
            address(reg).call{gas: 310_000}(abi.encodeCall(reg.revealAndFalsify, (id, proof, SALT)));
        assertFalse(ok, "310k below floor must fail");
        assertEq(ret.length, 4);
        assertEq(bytes4(ret), SafeCalls.InsufficientGas.selector);
        assertEq(_fingerprint(id, h), beforeFp, "zero state change below floor");

        // 2. Inside empty-data OOG window (400k) -> fails closed with empty data and zero state change.
        vm.cool(address(reg));
        vm.cool(address(capBurn));
        vm.prank(hunter);
        (ok, ret) = address(reg).call{gas: 400_000}(abi.encodeCall(reg.revealAndFalsify, (id, proof, SALT)));
        assertFalse(ok, "400k OOG window must fail closed");
        assertEq(ret.length, 0, "bare OOG empty revert data");
        assertEq(_fingerprint(id, h), beforeFp, "zero state change at 400k");

        // 3. Exact 500,000 transaction gas limit succeeds and credits hunter, sink, and burn address.
        bytes memory cd = abi.encodeCall(PopperRegistry.revealAndFalsify, (id, proof, SALT));
        uint256 txCallGas = REVEAL_TX_LIMIT - _intrinsicGas(cd);
        vm.cool(address(reg));
        vm.cool(address(capBurn));
        vm.prank(hunter);
        (ok, ret) = address(reg).call{gas: txCallGas}(cd);
        assertTrue(ok, "500k tx gas limit must reveal cap-burning verifier");
        assertEq(ret.length, 0);
        assertEq(uint256(reg.getBond(id).state), uint256(IPopperRegistry.BondState.FALSIFIED));
        assertGt(reg.shareCredits(address(vault), hunter), 0);
        assertGt(reg.shareCredits(address(vault), sink), 0);
        assertGt(reg.shareCredits(address(vault), reg.BURN_ADDRESS()), 0);
        assertEq(reg.ethCredits(hunter), MIN_DEP);
    }

    function test_fork_section2_realVault_viewGasAndUnbondSettleLifecycle() public requiresFork {
        bytes memory claim = abi.encode(keccak256("fork-unbond-secret"));
        uint256 id = _createBond(IFalsifier(address(canary)), claim, 0, stakeAssets);
        uint256 s0 = reg.getBond(id).shares;
        assertGt(s0, 0);
        assertEq(asset.allowance(address(reg), address(vault)), 0, "zero residual allowance after createBond");

        // Cold view-gas checks against VAULT_VIEW_GAS = 500,000.
        _assertColdViewGas(abi.encodeCall(IERC4626.asset, ()), "vault.asset()");
        _assertColdViewGas(abi.encodeCall(IERC4626.convertToAssets, (s0)), "vault.convertToAssets()");
        _assertColdViewGas(abi.encodeCall(IERC4626.convertToShares, (stakeAssets)), "vault.convertToShares()");
        _assertColdViewGas(abi.encodeCall(IERC4626.previewWithdraw, (stakeAssets)), "vault.previewWithdraw()");

        // topUp (third-party payer).
        uint256 topUpAmt = stakeAssets / 10;
        if (topUpAmt > 0) {
            _fundAndApprove(payer, address(reg), topUpAmt);
            vm.prank(payer);
            uint256 added = reg.topUp(id, topUpAmt, 0);
            assertGt(added, 0);
            assertEq(asset.allowance(address(reg), address(vault)), 0, "zero residual allowance after topUp");
        }

        // Simulate yield on local mock vault (or advance time on live FORK_VAULT) and test skimYield + harvestYield.
        skip(30 days);
        if (!usingEnvVault) {
            localAsset.mint(address(localVault), 50_000 * ONE);
        }
        reg.skimYield(id);
        IPopperRegistry.Bond memory bAfterSkim = reg.getBond(id);
        uint256 hSharesWithdrawn;
        if (bAfterSkim.baselineAssets > bAfterSkim.principalAssets) {
            emit log_string("Harvest diagnostic: recognized yield after skim");
            vm.prank(claimant);
            (bool harvestOk, bytes memory harvestResult) =
                address(reg).call(abi.encodeCall(reg.harvestYield, (id)));
            (bool harvested, uint256 hShares) = this.requireHarvestOutcome(harvestOk, harvestResult);
            if (harvested) {
                emit log_string("Harvest diagnostic: recognized yield harvested");
                assertGe(vault.convertToAssets(reg.getBond(id).shares), reg.getBond(id).principalAssets);
                vm.prank(claimant);
                reg.withdrawShares(address(vault), claimant, hShares);
                hSharesWithdrawn = hShares;
            } else {
                emit log_string("Harvest diagnostic: rounding (NothingToHarvest)");
            }
        } else {
            emit log_string("Harvest diagnostic: no recognized yield after skim");
        }

        // Unbond -> settle -> withdrawShares -> redeem.
        vm.prank(claimant);
        reg.initiateUnbond(id);
        skip(UNBONDING + 1);
        reg.settle(id);
        assertEq(uint256(reg.getBond(id).state), uint256(IPopperRegistry.BondState.WITHDRAWN));

        uint256 credit = reg.shareCredits(address(vault), claimant);
        assertGt(credit, 0);
        vm.prank(claimant);
        reg.withdrawShares(address(vault), claimant, credit);
        assertEq(vault.balanceOf(claimant), hSharesWithdrawn + credit);
        vm.prank(claimant);
        uint256 redeemed = vault.redeem(credit, claimant, claimant);
        assertGt(redeemed, 0);
        _assertShareLedger(id);
    }

    function test_fork_section2_realVault_slashLifecycleAt500kGas() public requiresFork {
        bytes memory proof = "fork-canary-slash-secret";
        bytes memory claim = abi.encode(keccak256(proof));
        uint256 id = _createBond(IFalsifier(address(canary)), claim, 500, stakeAssets);
        uint256 shares = reg.getBond(id).shares;
        assertGt(shares, 0);

        _commitAndMature(id, proof, SALT);
        _revealAt500kBudget(id, proof, SALT, address(canary));

        uint256 expectedFee = (shares * 300) / 10_000;
        uint256 expectedTranche = (shares * 500) / 10_000;
        uint256 expectedHunter = shares - expectedFee - expectedTranche;

        assertEq(reg.shareCredits(address(vault), sink), expectedFee);
        assertEq(reg.shareCredits(address(vault), reg.BURN_ADDRESS()), expectedTranche);
        assertEq(reg.shareCredits(address(vault), hunter), expectedHunter);
        assertEq(reg.ethCredits(hunter), MIN_DEP);

        // Pull hunter shares, hunter ETH deposit, and sweep protocol fees to FEE_SINK.
        vm.startPrank(hunter);
        reg.withdrawShares(address(vault), hunter, expectedHunter);
        reg.withdrawEth(hunter, MIN_DEP);
        vm.stopPrank();
        reg.sweepFees(address(vault));

        assertEq(vault.balanceOf(hunter), expectedHunter);
        assertEq(vault.balanceOf(sink), expectedFee);
        assertEq(reg.ethCredits(hunter), 0);
        assertEq(asset.allowance(address(reg), address(vault)), 0);
        _assertShareLedger(id);
    }

    /*//////////////////////////////////////////////////////////////
                               HELPERS
    //////////////////////////////////////////////////////////////*/

    function test_harvestOutcome_successWithShares_isAccepted() public view {
        (bool harvested, uint256 shares) = this.requireHarvestOutcome(true, abi.encode(uint256(123)));
        assert(harvested && shares == 123);
    }

    function test_harvestOutcome_exactNothingToHarvest_isAccepted() public view {
        (bool harvested, uint256 shares) = this.requireHarvestOutcome(
            false, abi.encodeWithSelector(IPopperRegistry.NothingToHarvest.selector)
        );
        assert(!harvested && shares == 0);
    }

    function test_harvestOutcome_unexpectedVaultFailure_reverts() public {
        vm.expectRevert("unexpected harvest result");
        this.requireHarvestOutcome(false, abi.encodeWithSelector(IPopperRegistry.VaultCallFailed.selector));
    }

    function test_harvestOutcome_emptyAndTrailingRevertData_revert() public {
        vm.expectRevert("unexpected harvest result");
        this.requireHarvestOutcome(false, bytes(""));
        vm.expectRevert("unexpected harvest result");
        this.requireHarvestOutcome(
            false, abi.encodeWithSelector(IPopperRegistry.NothingToHarvest.selector, uint256(1))
        );
    }

    function test_harvestOutcome_malformedAndZeroShareSuccess_revert() public {
        vm.expectRevert("malformed harvest return");
        this.requireHarvestOutcome(true, hex"01");
        vm.expectRevert("harvest returned zero shares");
        this.requireHarvestOutcome(true, abi.encode(uint256(0)));
    }

    function requireHarvestOutcome(bool callSucceeded, bytes memory result)
        external
        pure
        returns (bool harvested, uint256 shares)
    {
        if (callSucceeded) {
            require(result.length == 32, "malformed harvest return");
            shares = abi.decode(result, (uint256));
            require(shares > 0, "harvest returned zero shares");
            return (true, shares);
        }

        require(
            result.length == 4 && bytes4(result) == IPopperRegistry.NothingToHarvest.selector,
            "unexpected harvest result"
        );
        return (false, 0);
    }

    function _fundAndApprove(address who, address spender, uint256 amount) internal {
        if (usingEnvVault) {
            deal(address(asset), who, asset.balanceOf(who) + amount);
        } else {
            localAsset.mint(who, amount);
        }
        vm.prank(who);
        asset.forceApprove(spender, amount);
    }

    function _createBond(IFalsifier verifier, bytes memory claimParams, uint16 trancheBps, uint256 assets)
        internal
        returns (uint256 id)
    {
        _fundAndApprove(claimant, address(reg), assets);
        vm.prank(claimant);
        id = reg.createBond(
            IPopperRegistry.CreateParams({
                vault: vault,
                verifier: verifier,
                claimParams: claimParams,
                specHash: SPEC_HASH,
                uri: "ipfs://fork-checklist",
                unbondingPeriod: uint40(UNBONDING),
                trancheBps: trancheBps,
                commitDepositWei: uint96(MIN_DEP),
                assets: assets,
                minShares: 0
            })
        );
    }

    function _commitAndMature(uint256 id, bytes memory proof, bytes32 salt) internal returns (bytes32 h) {
        bytes32 digest = keccak256(abi.encodePacked(salt, proof));
        h = reg.commitHashOf(id, hunter, digest, salt);
        vm.prank(hunter);
        reg.commitChallenge{value: MIN_DEP}(id, h);
        skip(COMMIT_MATURITY);
    }

    function _revealAt500kBudget(uint256 id, bytes memory proof, bytes32 salt, address verifier) internal {
        bytes memory cd = abi.encodeCall(PopperRegistry.revealAndFalsify, (id, proof, salt));
        uint256 callGas = REVEAL_TX_LIMIT - _intrinsicGas(cd);
        vm.cool(address(reg));
        vm.cool(verifier);
        vm.prank(hunter);
        (bool ok,) = address(reg).call{gas: callGas}(cd);
        assertTrue(ok, "reveal must succeed within 500k tx gas limit");
        assertEq(uint256(reg.getBond(id).state), uint256(IPopperRegistry.BondState.FALSIFIED));
    }

    function _assertColdViewGas(bytes memory callData, string memory label) internal {
        vm.cool(address(vault));
        uint256 g0 = gasleft();
        (bool ok,) = address(vault).staticcall(callData);
        uint256 used = g0 - gasleft();
        assertTrue(ok, string(abi.encodePacked(label, " staticcall failed")));
        assertLt(used, VAULT_VIEW_GAS, string(abi.encodePacked(label, " exceeds VAULT_VIEW_GAS")));
        emit log_named_uint(string(abi.encodePacked("fork ", label, " cold gas")), used);
    }

    function _assertShareLedger(uint256 id) internal view {
        address v = address(vault);
        uint256 owed = reg.getBond(id).shares + reg.shareCredits(v, claimant) + reg.shareCredits(v, sink)
            + reg.shareCredits(v, hunter) + reg.shareCredits(v, reg.BURN_ADDRESS());
        assertEq(vault.balanceOf(address(reg)), owed, "share ledger != registry balance");
    }

    function _fingerprint(uint256 id, bytes32 h) internal view returns (bytes32) {
        return keccak256(abi.encode(reg.getBond(id), reg.getCommit(hunter, h), address(reg).balance));
    }

    function _intrinsicGas(bytes memory data) internal pure returns (uint256 gas) {
        gas = 21_000;
        for (uint256 i; i < data.length; ++i) {
            gas += data[i] == 0 ? 4 : 16;
        }
    }

    function _packSig(bytes32 digest, uint256 pk) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, digest);
        return abi.encodePacked(r, s, v);
    }

    function _makeGroth16Vector(ForkGroth16Verifier g16, uint256 k)
        internal
        view
        returns (bytes memory claim, bytes memory proof)
    {
        uint256[] memory pubInputs = new uint256[](k);
        uint256[5] memory icScalars =
            [g16.IC1_SCALAR(), g16.IC2_SCALAR(), g16.IC3_SCALAR(), g16.IC4_SCALAR(), g16.IC5_SCALAR()];
        uint256 vkxScalar = g16.IC0_SCALAR();
        for (uint256 i; i < k; ++i) {
            uint256 s = i + 7;
            pubInputs[i] = s;
            vkxScalar = addmod(vkxScalar, mulmod(s, icScalars[i], g16.R()), g16.R());
        }
        uint256[2] memory a;
        uint256[2] memory c;
        {
            uint256 cScalar = 19;
            uint256 aScalar = addmod(addmod(g16.ALPHA_SCALAR(), vkxScalar, g16.R()), cScalar, g16.R());
            (a[0], a[1]) = g16.ecMulG1(aScalar);
            (c[0], c[1]) = g16.ecMulG1(cScalar);
        }
        uint256[4] memory b = [g16.G2_X1(), g16.G2_X2(), g16.G2_Y1(), g16.G2_Y2()];

        claim = abi.encode(keccak256(abi.encode(pubInputs)));
        proof = abi.encode(a, b, c, pubInputs);
    }
}
