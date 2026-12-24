// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {IERC4626} from "@openzeppelin/contracts/interfaces/IERC4626.sol";

import {PopperRegistry} from "../src/PopperRegistry.sol";
import {IPopperRegistry} from "../src/interfaces/IPopperRegistry.sol";
import {IFalsifier} from "../src/interfaces/IFalsifier.sol";
import {SafeCalls} from "../src/libraries/SafeCalls.sol";
import {PopperTrustGateLib, PopperTrustGate} from "../extensions/PopperTrustGate.sol";

import {MockERC20} from "../test/mocks/MockERC20.sol";
import {MockVault} from "../test/mocks/MockVault.sol";
import {HashPreimageFalsifier, AlwaysFalseFalsifier} from "../test/mocks/MockFalsifiers.sol";
import {AdvVault} from "../test/mocks/adv/AdvVault.sol";
import {FailMode} from "../test/mocks/adv/Misbehave.sol";

/// @dev External harness so tests can verify `PopperTrustGateLib.enforce` reverts with exact custom errors
///      and compare library behavior 1:1 with the stateless `PopperTrustGate` contract.
contract TrustGateLibHarness {
    function evaluate(IPopperRegistry reg, uint256 bondId, PopperTrustGateLib.Policy memory policy)
        external
        view
        returns (bool ok, uint256 failMask)
    {
        return PopperTrustGateLib.evaluate(reg, bondId, policy);
    }

    function enforce(IPopperRegistry reg, uint256 bondId, PopperTrustGateLib.Policy memory policy)
        external
        view
    {
        PopperTrustGateLib.enforce(reg, bondId, policy);
    }
}

contract PopperTrustGateTest is Test {
    PopperRegistry internal reg;
    PopperTrustGate internal gate;
    TrustGateLibHarness internal libHarness;

    MockERC20 internal usd;
    MockVault internal vault;
    MockVault internal otherVault;
    HashPreimageFalsifier internal verifier;
    AlwaysFalseFalsifier internal otherVerifier;

    address internal claimant = makeAddr("claimant");
    address internal hunter = makeAddr("hunter");
    address internal sink = makeAddr("sink");

    uint256 internal constant ONE = 1e6;
    uint256 internal constant PRINCIPAL = 100_000 * ONE;
    uint96 internal constant DEPOSIT = 0.01 ether;
    bytes internal constant PROOF = "black-swan-proof";

    function setUp() public {
        reg = new PopperRegistry(sink, 0.001 ether, 1 ether);
        gate = new PopperTrustGate();
        libHarness = new TrustGateLibHarness();

        usd = new MockERC20("Mock USD", "mUSD", 6);
        vault = new MockVault(usd, 3);
        otherVault = new MockVault(usd, 3);
        verifier = new HashPreimageFalsifier();
        otherVerifier = new AlwaysFalseFalsifier();

        vm.deal(claimant, 10 ether);
        vm.deal(hunter, 10 ether);
    }

    /*//////////////////////////////////////////////////////////////
                                HELPERS
    //////////////////////////////////////////////////////////////*/

    function _createBond(IERC4626 v, IFalsifier ver, uint40 unbond, uint16 tranche, uint256 assets)
        internal
        returns (uint256 id)
    {
        usd.mint(claimant, assets);
        vm.startPrank(claimant);
        usd.approve(address(reg), assets);
        id = reg.createBond(
            IPopperRegistry.CreateParams({
                vault: v,
                verifier: ver,
                claimParams: abi.encode(keccak256(PROOF)),
                specHash: keccak256("spec"),
                uri: "ipfs://spec",
                unbondingPeriod: unbond,
                trancheBps: tranche,
                commitDepositWei: DEPOSIT,
                assets: assets,
                minShares: 0
            })
        );
        vm.stopPrank();
    }

    function _defaultBond() internal returns (uint256) {
        return _createBond(IERC4626(address(vault)), IFalsifier(address(verifier)), 30 days, 500, PRINCIPAL);
    }

    function _strictPolicy(uint256 minPrincipal, uint256 minLive, uint256 minScd)
        internal
        view
        returns (PopperTrustGateLib.Policy memory)
    {
        return PopperTrustGateLib.Policy({
            requiredVault: address(vault),
            expectedVerifierCodehash: address(verifier).codehash,
            minPrincipalAssets: minPrincipal,
            minLiveSlashableAssets: minLive,
            minSurvivalCapitalSeconds: minScd,
            minUnbondingPeriod: 30 days,
            maxTrancheBps: 500,
            requireActive: true,
            requireUnchallenged: true,
            requireVerifierIntact: true,
            expectedClaimHash: bytes32(0),
            expectedSpecHash: bytes32(0),
            requiredClaimant: address(0),
            maxCommitDepositWei: 0
        });
    }

    function _permissivePolicy() internal pure returns (PopperTrustGateLib.Policy memory) {
        return PopperTrustGateLib.Policy({
            requiredVault: address(0),
            expectedVerifierCodehash: bytes32(0),
            minPrincipalAssets: 0,
            minLiveSlashableAssets: 0,
            minSurvivalCapitalSeconds: 0,
            minUnbondingPeriod: 0,
            maxTrancheBps: 10_000,
            requireActive: false,
            requireUnchallenged: false,
            requireVerifierIntact: false,
            expectedClaimHash: bytes32(0),
            expectedSpecHash: bytes32(0),
            requiredClaimant: address(0),
            maxCommitDepositWei: 0
        });
    }

    function _assertEvalAndEnforce(uint256 bondId, PopperTrustGateLib.Policy memory p, uint256 expectedMask)
        internal
    {
        (bool okGate, uint256 maskGate) = gate.evaluate(reg, bondId, p);
        (bool okLib, uint256 maskLib) = libHarness.evaluate(reg, bondId, p);

        assertEq(maskGate, expectedMask, "gate failMask mismatch");
        assertEq(maskLib, expectedMask, "lib failMask mismatch");
        assertEq(okGate, expectedMask == 0, "gate ok mismatch");
        assertEq(okLib, expectedMask == 0, "lib ok mismatch");

        if (expectedMask == 0) {
            gate.enforce(reg, bondId, p);
            libHarness.enforce(reg, bondId, p);
        } else {
            vm.expectRevert(
                abi.encodeWithSelector(PopperTrustGateLib.TrustGateFailed.selector, bondId, expectedMask)
            );
            gate.enforce(reg, bondId, p);

            vm.expectRevert(
                abi.encodeWithSelector(PopperTrustGateLib.TrustGateFailed.selector, bondId, expectedMask)
            );
            libHarness.enforce(reg, bondId, p);
        }
    }

    function _commit(uint256 id, bytes32 salt) internal returns (bytes32 h) {
        bytes32 digest = keccak256(abi.encodePacked(salt, PROOF));
        h = reg.commitHashOf(id, hunter, digest, salt);
        vm.prank(hunter);
        reg.commitChallenge{value: DEPOSIT}(id, h);
    }

    /*//////////////////////////////////////////////////////////////
                            CONSTANTS & ZERO
    //////////////////////////////////////////////////////////////*/

    function test_constants_mirrorLibraryAndAreDistinctPowersOfTwo() public view {
        uint256[12] memory bits = [
            gate.FAIL_NOT_ACTIVE(),
            gate.FAIL_NOT_OPEN(),
            gate.FAIL_VAULT_MISMATCH(),
            gate.FAIL_VERIFIER_CODEHASH(),
            gate.FAIL_VERIFIER_CHANGED(),
            gate.FAIL_PRINCIPAL_LOW(),
            gate.FAIL_LIVE_UNAVAILABLE(),
            gate.FAIL_LIVE_LOW(),
            gate.FAIL_SCD_LOW(),
            gate.FAIL_UNBONDING_LOW(),
            gate.FAIL_TRANCHE_HIGH(),
            gate.FAIL_CHALLENGED()
        ];
        uint256 seen;
        for (uint256 i; i < bits.length; ++i) {
            assertEq(bits[i], uint256(1) << i);
            assertEq(seen & bits[i], 0);
            seen |= bits[i];
        }
        assertEq(gate.FAIL_NOT_ACTIVE(), PopperTrustGateLib.FAIL_NOT_ACTIVE);
        assertEq(gate.FAIL_NOT_OPEN(), PopperTrustGateLib.FAIL_NOT_OPEN);
        assertEq(gate.FAIL_VAULT_MISMATCH(), PopperTrustGateLib.FAIL_VAULT_MISMATCH);
        assertEq(gate.FAIL_VERIFIER_CODEHASH(), PopperTrustGateLib.FAIL_VERIFIER_CODEHASH);
        assertEq(gate.FAIL_VERIFIER_CHANGED(), PopperTrustGateLib.FAIL_VERIFIER_CHANGED);
        assertEq(gate.FAIL_PRINCIPAL_LOW(), PopperTrustGateLib.FAIL_PRINCIPAL_LOW);
        assertEq(gate.FAIL_LIVE_UNAVAILABLE(), PopperTrustGateLib.FAIL_LIVE_UNAVAILABLE);
        assertEq(gate.FAIL_LIVE_LOW(), PopperTrustGateLib.FAIL_LIVE_LOW);
        assertEq(gate.FAIL_SCD_LOW(), PopperTrustGateLib.FAIL_SCD_LOW);
        assertEq(gate.FAIL_UNBONDING_LOW(), PopperTrustGateLib.FAIL_UNBONDING_LOW);
        assertEq(gate.FAIL_TRANCHE_HIGH(), PopperTrustGateLib.FAIL_TRANCHE_HIGH);
        assertEq(gate.FAIL_CHALLENGED(), PopperTrustGateLib.FAIL_CHALLENGED);
    }

    function test_zeroRegistry_reverts() public {
        PopperTrustGateLib.Policy memory p = _permissivePolicy();
        vm.expectRevert(PopperTrustGateLib.ZeroAddress.selector);
        gate.evaluate(IPopperRegistry(address(0)), 1, p);
        vm.expectRevert(PopperTrustGateLib.ZeroAddress.selector);
        gate.enforce(IPopperRegistry(address(0)), 1, p);
        vm.expectRevert(PopperTrustGateLib.ZeroAddress.selector);
        libHarness.evaluate(IPopperRegistry(address(0)), 1, p);
        vm.expectRevert(PopperTrustGateLib.ZeroAddress.selector);
        libHarness.enforce(IPopperRegistry(address(0)), 1, p);
    }

    /*//////////////////////////////////////////////////////////////
                           HAPPY PATH & STATES
    //////////////////////////////////////////////////////////////*/

    function test_happyPath_strictPolicyPasses() public {
        uint256 id = _defaultBond();
        skip(10 days);
        IPopperRegistry.Bond memory b = reg.getBond(id);
        (, uint256 live) = reg.slashableAssets(id);
        uint256 scd = reg.survivalCapitalSeconds(id);

        PopperTrustGateLib.Policy memory p = _strictPolicy(b.principalAssets, live, scd);
        _assertEvalAndEnforce(id, p, 0);
    }

    function test_state_unbonding_respectsRequireActive() public {
        uint256 id = _defaultBond();
        vm.prank(claimant);
        reg.initiateUnbond(id);

        PopperTrustGateLib.Policy memory p = _strictPolicy(0, 0, 0);
        p.requireActive = true;
        _assertEvalAndEnforce(id, p, gate.FAIL_NOT_ACTIVE());

        p.requireActive = false;
        _assertEvalAndEnforce(id, p, 0);
    }

    function test_state_none_alwaysFailsNotOpen() public {
        PopperTrustGateLib.Policy memory p = _permissivePolicy();
        _assertEvalAndEnforce(999, p, gate.FAIL_NOT_OPEN());

        p.requireActive = true;
        _assertEvalAndEnforce(999, p, gate.FAIL_NOT_OPEN() | gate.FAIL_NOT_ACTIVE());

        // Non-existent bond with live check enabled reports FAIL_LIVE_UNAVAILABLE as well.
        // The new rule wants a pinned vault for it, and a missing bond has no vault.
        p.requireActive = false;
        p.minLiveSlashableAssets = 1;
        p.requiredVault = address(vault);
        _assertEvalAndEnforce(
            999, p, gate.FAIL_NOT_OPEN() | gate.FAIL_LIVE_UNAVAILABLE() | gate.FAIL_VAULT_MISMATCH()
        );
    }

    /// @dev Regression (M-2): `NONE` bonds must set `FAIL_VERIFIER_CHANGED` when `requireVerifierIntact` is true
    ///      deterministically across chains, regardless of whether `address(0)` is empty (`codehash == 0`) or funded
    ///      (`codehash == keccak256("")`, as on Mainnet/L2s where ETH has been burned to `address(0)`).
    function test_state_none_requireVerifierIntact_chainStateIndependent() public {
        PopperTrustGateLib.Policy memory p = _permissivePolicy();
        p.requireVerifierIntact = true;

        uint256 expected = gate.FAIL_NOT_OPEN() | gate.FAIL_VERIFIER_CHANGED();
        assertEq(address(0).codehash, bytes32(0));
        _assertEvalAndEnforce(999, p, expected);

        vm.deal(address(0), 1);
        assertEq(address(0).codehash, keccak256(""));
        _assertEvalAndEnforce(999, p, expected);
    }

    function test_state_falsified_alwaysFailsNotOpen() public {
        uint256 id = _defaultBond();
        bytes32 salt = bytes32(uint256(42));
        _commit(id, salt);
        skip(reg.COMMIT_MATURITY());
        vm.prank(hunter);
        reg.revealAndFalsify(id, PROOF, salt);

        PopperTrustGateLib.Policy memory p = _permissivePolicy();
        _assertEvalAndEnforce(id, p, gate.FAIL_NOT_OPEN());

        p.requireActive = true;
        _assertEvalAndEnforce(id, p, gate.FAIL_NOT_OPEN() | gate.FAIL_NOT_ACTIVE());

        // Shares are 0 after falsification, so requiring live assets also sets FAIL_LIVE_LOW.
        p.requireActive = false;
        p.minLiveSlashableAssets = 1;
        p.requiredVault = address(vault);
        _assertEvalAndEnforce(id, p, gate.FAIL_NOT_OPEN() | gate.FAIL_LIVE_LOW());
    }

    function test_state_withdrawn_alwaysFailsNotOpen() public {
        uint256 id = _defaultBond();
        vm.prank(claimant);
        reg.initiateUnbond(id);
        skip(30 days + 1);
        reg.settle(id);

        PopperTrustGateLib.Policy memory p = _permissivePolicy();
        _assertEvalAndEnforce(id, p, gate.FAIL_NOT_OPEN());

        p.requireActive = true;
        _assertEvalAndEnforce(id, p, gate.FAIL_NOT_OPEN() | gate.FAIL_NOT_ACTIVE());
    }

    /*//////////////////////////////////////////////////////////////
                        INDIVIDUAL POLICY BITS
    //////////////////////////////////////////////////////////////*/

    function test_bit_vaultMismatch() public {
        uint256 id = _defaultBond();
        PopperTrustGateLib.Policy memory p = _permissivePolicy();

        p.requiredVault = address(vault);
        _assertEvalAndEnforce(id, p, 0);

        p.requiredVault = address(otherVault);
        _assertEvalAndEnforce(id, p, gate.FAIL_VAULT_MISMATCH());
    }

    function test_bit_verifierCodehash() public {
        uint256 id = _defaultBond();
        PopperTrustGateLib.Policy memory p = _permissivePolicy();

        p.expectedVerifierCodehash = address(verifier).codehash;
        _assertEvalAndEnforce(id, p, 0);

        p.expectedVerifierCodehash = address(otherVerifier).codehash;
        _assertEvalAndEnforce(id, p, gate.FAIL_VERIFIER_CODEHASH());
    }

    function test_bit_verifierChanged() public {
        uint256 id = _defaultBond();
        bytes32 originalHash = address(verifier).codehash;

        PopperTrustGateLib.Policy memory p = _permissivePolicy();
        p.expectedVerifierCodehash = originalHash;
        p.requireVerifierIntact = true;
        _assertEvalAndEnforce(id, p, 0);

        // Mutate live verifier bytecode: snapshotted codehash still matches, intact check fails.
        vm.etch(address(verifier), hex"600160005260206000f3");
        _assertEvalAndEnforce(id, p, gate.FAIL_VERIFIER_CHANGED());

        // When requireVerifierIntact is false, only snapshotted hash matters.
        p.requireVerifierIntact = false;
        _assertEvalAndEnforce(id, p, 0);

        // Wiping bytecode completely also triggers FAIL_VERIFIER_CHANGED.
        vm.etch(address(verifier), "");
        p.requireVerifierIntact = true;
        _assertEvalAndEnforce(id, p, gate.FAIL_VERIFIER_CHANGED());
    }

    function test_bit_principalLow_andTopUp() public {
        uint256 id = _defaultBond();
        uint256 nominal = reg.getBond(id).principalAssets;

        PopperTrustGateLib.Policy memory p = _permissivePolicy();
        p.requiredVault = address(vault);
        p.minPrincipalAssets = nominal;
        _assertEvalAndEnforce(id, p, 0);

        p.minPrincipalAssets = nominal + 1;
        _assertEvalAndEnforce(id, p, gate.FAIL_PRINCIPAL_LOW());

        // Top up restores compliance.
        usd.mint(claimant, 10_000 * ONE);
        vm.startPrank(claimant);
        usd.approve(address(reg), 10_000 * ONE);
        reg.topUp(id, 10_000 * ONE, 0);
        vm.stopPrank();
        _assertEvalAndEnforce(id, p, 0);
    }

    function test_bit_liveLow_onVaultDrawdownAndYield() public {
        uint256 id = _defaultBond();
        (, uint256 live0) = reg.slashableAssets(id);

        PopperTrustGateLib.Policy memory p = _permissivePolicy();
        p.requiredVault = address(vault);
        p.minPrincipalAssets = reg.getBond(id).principalAssets;
        p.minLiveSlashableAssets = live0;
        _assertEvalAndEnforce(id, p, 0);

        // Vault loses 10% -> nominal principal still passes, live slashable fails.
        vault.simulateLoss(10_000 * ONE);
        _assertEvalAndEnforce(id, p, gate.FAIL_LIVE_LOW());

        // Skipping live check (minLiveSlashableAssets == 0) ignores drawdown.
        p.minLiveSlashableAssets = 0;
        _assertEvalAndEnforce(id, p, 0);

        // Vault recovers + earns extra yield.
        vault.simulateYield(20_000 * ONE);
        (, uint256 liveHigh) = reg.slashableAssets(id);
        p.minLiveSlashableAssets = liveHigh;
        _assertEvalAndEnforce(id, p, 0);

        p.minLiveSlashableAssets = liveHigh + 1;
        _assertEvalAndEnforce(id, p, gate.FAIL_LIVE_LOW());
    }

    function test_bit_liveUnavailable_onFailingVaultViews() public {
        AdvVault advVault = new AdvVault(address(usd), 6, 3);
        uint256 id =
            _createBond(IERC4626(address(advVault)), IFalsifier(address(verifier)), 14 days, 0, PRINCIPAL);

        PopperTrustGateLib.Policy memory p = _permissivePolicy();
        p.requiredVault = address(advVault);
        p.minLiveSlashableAssets = 1;
        _assertEvalAndEnforce(id, p, 0);

        FailMode[4] memory modes = [FailMode.REVERT, FailMode.BURN_GAS, FailMode.BOMB, FailMode.SHORT_31];
        for (uint256 i; i < modes.length; ++i) {
            advVault.setFail(advVault.BIT_CTA(), modes[i]);
            _assertEvalAndEnforce(id, p, gate.FAIL_LIVE_UNAVAILABLE());
        }

        // Setting minLiveSlashableAssets == 0 avoids the vault view call entirely.
        p.minLiveSlashableAssets = 0;
        _assertEvalAndEnforce(id, p, 0);
    }

    function test_bit_scdLow_andUnbondingFreeze() public {
        uint256 id = _defaultBond();
        uint256 nominal = reg.getBond(id).principalAssets;

        PopperTrustGateLib.Policy memory p = _permissivePolicy();
        p.requiredVault = address(vault);
        p.minSurvivalCapitalSeconds = 1;
        _assertEvalAndEnforce(id, p, gate.FAIL_SCD_LOW());

        skip(10 days);
        uint256 scd10 = nominal * 10 days;
        p.minSurvivalCapitalSeconds = scd10;
        _assertEvalAndEnforce(id, p, 0);

        p.minSurvivalCapitalSeconds = scd10 + 1;
        _assertEvalAndEnforce(id, p, gate.FAIL_SCD_LOW());

        // Freeze via unbond: additional elapsed time must NOT increase SCD.
        vm.prank(claimant);
        reg.initiateUnbond(id);
        skip(20 days);
        _assertEvalAndEnforce(id, p, gate.FAIL_SCD_LOW());

        p.minSurvivalCapitalSeconds = scd10;
        _assertEvalAndEnforce(id, p, 0);
    }

    function test_bit_unbondingLow() public {
        uint256 id = _defaultBond(); // 30 days
        PopperTrustGateLib.Policy memory p = _permissivePolicy();

        p.minUnbondingPeriod = 30 days;
        _assertEvalAndEnforce(id, p, 0);

        p.minUnbondingPeriod = 30 days + 1;
        _assertEvalAndEnforce(id, p, gate.FAIL_UNBONDING_LOW());
    }

    function test_bit_trancheHigh() public {
        uint256 id = _defaultBond(); // trancheBps = 500
        PopperTrustGateLib.Policy memory p = _permissivePolicy();

        p.maxTrancheBps = 10_000;
        _assertEvalAndEnforce(id, p, 0);

        p.maxTrancheBps = 500;
        _assertEvalAndEnforce(id, p, 0);

        p.maxTrancheBps = 499;
        _assertEvalAndEnforce(id, p, gate.FAIL_TRANCHE_HIGH());

        p.maxTrancheBps = 0;
        _assertEvalAndEnforce(id, p, gate.FAIL_TRANCHE_HIGH());
    }

    function test_bit_challenged_andExpiry() public {
        uint256 id = _defaultBond();
        PopperTrustGateLib.Policy memory p = _permissivePolicy();
        p.requireUnchallenged = true;
        _assertEvalAndEnforce(id, p, 0);

        _commit(id, bytes32(uint256(1)));
        _assertEvalAndEnforce(id, p, gate.FAIL_CHALLENGED());

        // When requireUnchallenged is false, active challenge is ignored.
        p.requireUnchallenged = false;
        _assertEvalAndEnforce(id, p, 0);

        // Once the commit's reveal window expires, isChallenged returns false again.
        p.requireUnchallenged = true;
        skip(reg.COMMIT_MATURITY() + reg.REVEAL_WINDOW() + 1);
        _assertEvalAndEnforce(id, p, 0);
    }

    /*//////////////////////////////////////////////////////////////
                         CLAIM-BINDING FIELDS
    //////////////////////////////////////////////////////////////*/

    function test_claimBindingConstants_appendedAfterExistingBits() public view {
        assertEq(gate.FAIL_CLAIM_HASH(), 1 << 12);
        assertEq(gate.FAIL_SPEC_HASH(), 1 << 13);
        assertEq(gate.FAIL_CLAIMANT_MISMATCH(), 1 << 14);
        assertEq(gate.FAIL_COMMIT_DEPOSIT_HIGH(), 1 << 15);
        assertEq(gate.FAIL_CLAIM_HASH(), PopperTrustGateLib.FAIL_CLAIM_HASH);
        assertEq(gate.FAIL_SPEC_HASH(), PopperTrustGateLib.FAIL_SPEC_HASH);
        assertEq(gate.FAIL_CLAIMANT_MISMATCH(), PopperTrustGateLib.FAIL_CLAIMANT_MISMATCH);
        assertEq(gate.FAIL_COMMIT_DEPOSIT_HIGH(), PopperTrustGateLib.FAIL_COMMIT_DEPOSIT_HIGH);
    }

    function test_vaultUnpinnedConstant_appendedAfterExistingBits() public view {
        assertEq(gate.FAIL_VAULT_UNPINNED(), 1 << 16);
        assertEq(gate.FAIL_VAULT_UNPINNED(), PopperTrustGateLib.FAIL_VAULT_UNPINNED);
    }

    /// @dev GATE-3: each economic minimum alone, set to a value the bond meets, fails without a pinned vault and passes
    ///      with it. `evaluate` and `enforce` of the gate and of the library agree.
    function test_bit_vaultUnpinned_eachMinimumAlone() public {
        uint256 id = _defaultBond();
        skip(1 days);
        for (uint256 i; i < 3; ++i) {
            PopperTrustGateLib.Policy memory p = _permissivePolicy();
            if (i == 0) p.minPrincipalAssets = 1;
            if (i == 1) p.minLiveSlashableAssets = 1;
            if (i == 2) p.minSurvivalCapitalSeconds = 1;
            _assertEvalAndEnforce(id, p, gate.FAIL_VAULT_UNPINNED());
            p.requiredVault = address(vault);
            _assertEvalAndEnforce(id, p, 0);
            p.requiredVault = address(otherVault); // pinned, but to another vault: only the mismatch bit
            _assertEvalAndEnforce(id, p, gate.FAIL_VAULT_MISMATCH());
        }
    }

    /// @dev The other checks still run and add their own bits.
    function test_bit_vaultUnpinned_combinesWithTheMinimumItself() public {
        uint256 id = _defaultBond();
        PopperTrustGateLib.Policy memory p = _permissivePolicy();
        p.minPrincipalAssets = PRINCIPAL + 1;
        p.minLiveSlashableAssets = PRINCIPAL + 1;
        p.minSurvivalCapitalSeconds = 1; // same block: nothing accrued
        _assertEvalAndEnforce(
            id,
            p,
            gate.FAIL_VAULT_UNPINNED() | gate.FAIL_PRINCIPAL_LOW() | gate.FAIL_LIVE_LOW()
                | gate.FAIL_SCD_LOW()
        );
    }

    /// @dev Only the three economic minimums need a vault: a policy without them passes unpinned, whatever else it sets.
    function test_vaultUnpinned_policyWithoutEconomicMinimumsStillPasses() public {
        uint256 id = _defaultBond();
        IPopperRegistry.Bond memory b = reg.getBond(id);
        _assertEvalAndEnforce(id, _permissivePolicy(), 0);
        PopperTrustGateLib.Policy memory p = _strictPolicy(0, 0, 0);
        p.requiredVault = address(0);
        p.expectedClaimHash = keccak256(b.claimParams);
        p.expectedSpecHash = b.specHash;
        p.requiredClaimant = b.claimant;
        p.maxCommitDepositWei = b.commitDepositWei;
        _assertEvalAndEnforce(id, p, 0);
    }

    /// @dev Another party's bond on the same vault, verifier and terms, but with its own claim, spec and deposit.
    function _junkBond() internal returns (uint256 id) {
        usd.mint(hunter, PRINCIPAL);
        vm.startPrank(hunter);
        usd.approve(address(reg), PRINCIPAL);
        id = reg.createBond(
            IPopperRegistry.CreateParams({
                vault: IERC4626(address(vault)),
                verifier: IFalsifier(address(verifier)),
                claimParams: abi.encode(bytes32(uint256(0xdead))), // a hash nobody has a preimage for
                specHash: keccak256("another spec"),
                uri: "",
                unbondingPeriod: 30 days,
                trancheBps: 500,
                commitDepositWei: 1 ether,
                assets: PRINCIPAL,
                minShares: 0
            })
        );
        vm.stopPrank();
    }

    /// @dev GATE-1: the ten original fields cannot tell a vendor's claim from a junk claim checked by the same
    ///      verifier. The claim-binding fields can, and each one sets only its own bit.
    function test_claimBinding_rejectsJunkClaimOnApprovedVerifier() public {
        uint256 vendor = _defaultBond();
        uint256 junk = _junkBond();
        skip(10 days);

        PopperTrustGateLib.Policy memory p = _strictPolicy(PRINCIPAL, PRINCIPAL - 1, PRINCIPAL * 10 days);
        _assertEvalAndEnforce(vendor, p, 0);
        _assertEvalAndEnforce(junk, p, 0); // no claim field set: the codehash alone accepts any claim

        IPopperRegistry.Bond memory b = reg.getBond(vendor);
        p.expectedClaimHash = keccak256(b.claimParams);
        p.expectedSpecHash = b.specHash;
        p.requiredClaimant = b.claimant;
        p.maxCommitDepositWei = b.commitDepositWei;
        _assertEvalAndEnforce(vendor, p, 0);
        _assertEvalAndEnforce(
            junk,
            p,
            gate.FAIL_CLAIM_HASH() | gate.FAIL_SPEC_HASH() | gate.FAIL_CLAIMANT_MISMATCH()
                | gate.FAIL_COMMIT_DEPOSIT_HIGH()
        );
    }

    function test_bit_claimBinding_eachFieldAlone() public {
        uint256 id = _defaultBond();
        PopperTrustGateLib.Policy memory p = _permissivePolicy();
        p.expectedClaimHash = keccak256(abi.encode(keccak256("another claim")));
        _assertEvalAndEnforce(id, p, gate.FAIL_CLAIM_HASH());

        p = _permissivePolicy();
        p.expectedSpecHash = keccak256("another spec");
        _assertEvalAndEnforce(id, p, gate.FAIL_SPEC_HASH());

        p = _permissivePolicy();
        p.requiredClaimant = hunter;
        _assertEvalAndEnforce(id, p, gate.FAIL_CLAIMANT_MISMATCH());

        // Inclusive bound, like the other thresholds.
        p = _permissivePolicy();
        p.maxCommitDepositWei = DEPOSIT;
        _assertEvalAndEnforce(id, p, 0);
        p.maxCommitDepositWei = DEPOSIT - 1;
        _assertEvalAndEnforce(id, p, gate.FAIL_COMMIT_DEPOSIT_HIGH());
    }

    /*//////////////////////////////////////////////////////////////
                    DOCUMENTED LIMITS (README, NATSPEC)
    //////////////////////////////////////////////////////////////*/

    /// @dev GATE-3: every economic minimum is free to satisfy with a token and vault the claimant made itself. Without a
    ///      pinned vault the gate refuses the policy itself; with one it refuses the bond.
    function test_bit_vaultUnpinned_refusesMinimumsMetByWorthlessVault() public {
        MockERC20 worthless = new MockERC20("Worthless", "WTH", 6);
        MockVault ownVault = new MockVault(worthless, 3);
        uint256 amount = 1e30;
        worthless.mint(hunter, amount);
        vm.startPrank(hunter);
        worthless.approve(address(reg), amount);
        uint256 id = reg.createBond(
            IPopperRegistry.CreateParams({
                vault: IERC4626(address(ownVault)),
                verifier: IFalsifier(address(verifier)),
                claimParams: abi.encode(keccak256(PROOF)),
                specHash: keccak256("spec"),
                uri: "",
                unbondingPeriod: 30 days,
                trancheBps: 500,
                commitDepositWei: DEPOSIT,
                assets: amount,
                minShares: 0
            })
        );
        vm.stopPrank();
        skip(1);

        PopperTrustGateLib.Policy memory p =
            _strictPolicy(100_000_000 * ONE, 100_000_000 * ONE, 5_000_000 * ONE * 1 days);
        p.requiredVault = address(0);
        _assertEvalAndEnforce(id, p, gate.FAIL_VAULT_UNPINNED());
        p.requiredVault = address(vault);
        _assertEvalAndEnforce(id, p, gate.FAIL_VAULT_MISMATCH());
    }

    function _evaluateWithGas(uint256 id, PopperTrustGateLib.Policy memory p, uint256 gasLimit)
        internal
        returns (bool success, bytes memory ret)
    {
        vm.cool(address(reg));
        vm.cool(address(vault));
        (success, ret) = address(gate).call{gas: gasLimit}(abi.encodeCall(gate.evaluate, (reg, id, p)));
    }

    /// @dev GATE-4: with live valuation on, a caller below the floor gets `InsufficientGas`, never a mask, and the
    ///      floor grows with `claimParams` (measured on anvil: ~572k at 64 bytes, ~716k at the 2048-byte maximum).
    ///      The recommended 800k is enough even at the maximum with a vault that burns its whole view budget.
    function test_limit_liveValuationGasFloor_growsWithClaimParams() public {
        bytes memory big = new bytes(2048);
        for (uint256 i; i < big.length; ++i) {
            big[i] = 0x42;
        }
        AdvVault advVault = new AdvVault(address(usd), 6, 3);
        address[2] memory vaults = [address(vault), address(advVault)];
        uint256[2] memory ids;
        for (uint256 i; i < 2; ++i) {
            usd.mint(claimant, PRINCIPAL);
            vm.startPrank(claimant);
            usd.approve(address(reg), PRINCIPAL);
            ids[i] = reg.createBond(
                IPopperRegistry.CreateParams({
                    vault: IERC4626(vaults[i]),
                    verifier: IFalsifier(address(verifier)),
                    claimParams: big,
                    specHash: keccak256("spec"),
                    uri: "",
                    unbondingPeriod: 30 days,
                    trancheBps: 500,
                    commitDepositWei: DEPOSIT,
                    assets: PRINCIPAL,
                    minShares: 0
                })
            );
            vm.stopPrank();
        }
        uint256 small =
            _createBond(IERC4626(address(vault)), IFalsifier(address(verifier)), 30 days, 500, PRINCIPAL);
        skip(1);

        PopperTrustGateLib.Policy memory p = _strictPolicy(1, 1, 1);
        p.expectedSpecHash = keccak256("spec");
        p.requiredClaimant = claimant;
        p.maxCommitDepositWei = DEPOSIT;

        // 600k: enough for a compact claim, not for the largest one.
        (bool success, bytes memory ret) = _evaluateWithGas(small, p, 600_000);
        assertTrue(success);
        assertEq(ret, abi.encode(true, uint256(0)));
        (success, ret) = _evaluateWithGas(ids[0], p, 600_000);
        assertFalse(success);
        assertEq(ret, abi.encodeWithSelector(SafeCalls.InsufficientGas.selector));

        // 800k: enough for the largest claim, also when the vault burns the whole 500k view budget.
        p.expectedClaimHash = keccak256(big);
        (success, ret) = _evaluateWithGas(ids[0], p, 800_000);
        assertTrue(success);
        assertEq(ret, abi.encode(true, uint256(0)));
        advVault.setFail(advVault.BIT_CTA(), FailMode.BURN_GAS);
        p.requiredVault = address(advVault);
        (success, ret) = _evaluateWithGas(ids[1], p, 800_000);
        assertTrue(success);
        assertEq(ret, abi.encode(false, gate.FAIL_LIVE_UNAVAILABLE()));
    }

    /*//////////////////////////////////////////////////////////////
                           COMBINED BITMASKS
    //////////////////////////////////////////////////////////////*/

    function test_combinedMask_allOpenBondFailuresSimultaneously() public {
        uint256 id = _defaultBond();
        // Commit challenge, then start unbonding, then break verifier bytecode.
        _commit(id, bytes32(uint256(77)));
        vm.prank(claimant);
        reg.initiateUnbond(id);
        vm.etch(address(verifier), hex"6000");

        PopperTrustGateLib.Policy memory p = PopperTrustGateLib.Policy({
            requiredVault: address(otherVault),
            expectedVerifierCodehash: address(otherVerifier).codehash,
            minPrincipalAssets: PRINCIPAL * 2,
            minLiveSlashableAssets: PRINCIPAL * 2,
            minSurvivalCapitalSeconds: 1,
            minUnbondingPeriod: 60 days,
            maxTrancheBps: 100,
            requireActive: true,
            requireUnchallenged: true,
            requireVerifierIntact: true,
            expectedClaimHash: bytes32(0),
            expectedSpecHash: bytes32(0),
            requiredClaimant: address(0),
            maxCommitDepositWei: 0
        });

        uint256 expected = gate.FAIL_NOT_ACTIVE() | gate.FAIL_VAULT_MISMATCH() | gate.FAIL_VERIFIER_CODEHASH()
            | gate.FAIL_VERIFIER_CHANGED() | gate.FAIL_PRINCIPAL_LOW() | gate.FAIL_LIVE_LOW()
            | gate.FAIL_SCD_LOW() | gate.FAIL_UNBONDING_LOW() | gate.FAIL_TRANCHE_HIGH()
            | gate.FAIL_CHALLENGED();

        _assertEvalAndEnforce(id, p, expected);
    }

    function test_combinedMask_closedBondWithUnavailableVaultView() public {
        AdvVault advVault = new AdvVault(address(usd), 6, 3);
        uint256 id =
            _createBond(IERC4626(address(advVault)), IFalsifier(address(verifier)), 14 days, 1000, PRINCIPAL);

        vm.prank(claimant);
        reg.initiateUnbond(id);
        skip(14 days + 1);
        reg.settle(id);

        advVault.setFail(advVault.BIT_CTA(), FailMode.REVERT);
        vm.etch(address(verifier), hex"60ff");

        PopperTrustGateLib.Policy memory p = PopperTrustGateLib.Policy({
            requiredVault: address(vault),
            expectedVerifierCodehash: address(otherVerifier).codehash,
            minPrincipalAssets: PRINCIPAL * 2,
            minLiveSlashableAssets: 1,
            minSurvivalCapitalSeconds: 1,
            minUnbondingPeriod: 30 days,
            maxTrancheBps: 500,
            requireActive: true,
            requireUnchallenged: true,
            requireVerifierIntact: true,
            expectedClaimHash: bytes32(0),
            expectedSpecHash: bytes32(0),
            requiredClaimant: address(0),
            maxCommitDepositWei: 0
        });

        uint256 expected = gate.FAIL_NOT_ACTIVE() | gate.FAIL_NOT_OPEN() | gate.FAIL_VAULT_MISMATCH()
            | gate.FAIL_VERIFIER_CODEHASH() | gate.FAIL_VERIFIER_CHANGED() | gate.FAIL_PRINCIPAL_LOW()
            | gate.FAIL_LIVE_UNAVAILABLE() | gate.FAIL_SCD_LOW() | gate.FAIL_UNBONDING_LOW()
            | gate.FAIL_TRANCHE_HIGH();

        _assertEvalAndEnforce(id, p, expected);
    }

    /*//////////////////////////////////////////////////////////////
                              FUZZ TESTS
    //////////////////////////////////////////////////////////////*/

    struct FuzzInput {
        uint64 assets;
        uint40 unbondPeriod;
        uint16 trancheBps;
        uint32 elapsed;
        uint8 mode;
        uint8 policyMode;
        bool doChallenge;
        bool breakVerifier;
        bool reqActive;
        bool reqUnchallenged;
        bool reqIntact;
        uint64 minPrincipal;
        uint64 minLive;
        uint128 minScd;
        uint40 minUnbond;
        uint16 maxTranche;
        uint8 bindMode;
    }

    function _oracleMask(uint256 id, PopperTrustGateLib.Policy memory p)
        internal
        view
        returns (uint256 expected)
    {
        IPopperRegistry.Bond memory b = reg.getBond(id);
        if (b.state != IPopperRegistry.BondState.ACTIVE && b.state != IPopperRegistry.BondState.UNBONDING) {
            expected |= gate.FAIL_NOT_OPEN();
        }
        if (p.requireActive && b.state != IPopperRegistry.BondState.ACTIVE) {
            expected |= gate.FAIL_NOT_ACTIVE();
        }
        if (p.requiredVault != address(0) && address(b.vault) != p.requiredVault) {
            expected |= gate.FAIL_VAULT_MISMATCH();
        }
        if (
            p.requiredVault == address(0)
                && p.minPrincipalAssets + p.minLiveSlashableAssets + p.minSurvivalCapitalSeconds != 0
        ) expected |= gate.FAIL_VAULT_UNPINNED();
        if (p.expectedVerifierCodehash != bytes32(0) && b.verifierCodehash != p.expectedVerifierCodehash) {
            expected |= gate.FAIL_VERIFIER_CODEHASH();
        }
        if (
            p.requireVerifierIntact
                && (b.verifierCodehash == bytes32(0) || address(b.verifier).codehash != b.verifierCodehash)
        ) {
            expected |= gate.FAIL_VERIFIER_CHANGED();
        }
        if (b.principalAssets < p.minPrincipalAssets) expected |= gate.FAIL_PRINCIPAL_LOW();
        if (p.minLiveSlashableAssets != 0) {
            (bool okLive, uint256 liveAssets) = reg.slashableAssets(id);
            if (!okLive) expected |= gate.FAIL_LIVE_UNAVAILABLE();
            else if (liveAssets < p.minLiveSlashableAssets) expected |= gate.FAIL_LIVE_LOW();
        }
        if (p.minSurvivalCapitalSeconds != 0 && reg.survivalCapitalSeconds(id) < p.minSurvivalCapitalSeconds)
        {
            expected |= gate.FAIL_SCD_LOW();
        }
        if (b.unbondingPeriod < p.minUnbondingPeriod) expected |= gate.FAIL_UNBONDING_LOW();
        if (b.trancheBps > p.maxTrancheBps) expected |= gate.FAIL_TRANCHE_HIGH();
        if (p.requireUnchallenged && reg.isChallenged(id)) expected |= gate.FAIL_CHALLENGED();
        if (p.expectedClaimHash != 0 && keccak256(b.claimParams) != p.expectedClaimHash) {
            expected |= gate.FAIL_CLAIM_HASH();
        }
        if (p.expectedSpecHash != 0 && b.specHash != p.expectedSpecHash) expected |= gate.FAIL_SPEC_HASH();
        if (p.requiredClaimant != address(0) && b.claimant != p.requiredClaimant) {
            expected |= gate.FAIL_CLAIMANT_MISMATCH();
        }
        if (p.maxCommitDepositWei != 0 && b.commitDepositWei > p.maxCommitDepositWei) {
            expected |= gate.FAIL_COMMIT_DEPOSIT_HIGH();
        }
    }

    function _pickVault(uint8 sel) internal view returns (address) {
        uint8 m = sel % 3;
        if (m == 0) return address(0);
        if (m == 1) return address(vault);
        return address(otherVault);
    }

    function _pickCodehash(uint8 sel, bytes32 originalCodehash) internal pure returns (bytes32) {
        uint8 m = sel % 3;
        if (m == 0) return bytes32(0);
        if (m == 1) return originalCodehash;
        return bytes32(uint256(1));
    }

    function _word(address a) internal pure returns (bytes32) {
        return bytes32(uint256(uint160(a)));
    }

    function testFuzz_evaluate_matchesIndependentOracle(FuzzInput memory f) public {
        bytes32 originalVerifierHash = address(verifier).codehash;
        uint8 stateMode = f.mode % 5;
        uint256 id;

        if (stateMode == 4) {
            // NONE bond (optionally with funded address(0) to exercise chain-state independence).
            if (f.breakVerifier) vm.deal(address(0), 1);
            id = 999;
        } else {
            uint256 assets = bound(uint256(f.assets), 1000 * ONE, 1_000_000 * ONE);
            uint40 unbondPeriod = uint40(bound(f.unbondPeriod, reg.MIN_UNBONDING(), reg.MAX_UNBONDING()));
            uint16 trancheBps = uint16(bound(f.trancheBps, 0, reg.MAX_TRANCHE_BPS()));
            uint32 elapsed = uint32(bound(f.elapsed, 0, 120 days));

            id = _createBond(
                IERC4626(address(vault)), IFalsifier(address(verifier)), unbondPeriod, trancheBps, assets
            );

            if (elapsed > 0) skip(elapsed);
            if (f.doChallenge) _commit(id, bytes32(uint256(9)));

            if (stateMode == 1) {
                vm.prank(claimant);
                reg.initiateUnbond(id);
            } else if (stateMode == 2) {
                bytes32 salt = bytes32(uint256(10));
                _commit(id, salt);
                skip(reg.COMMIT_MATURITY());
                vm.prank(hunter);
                reg.revealAndFalsify(id, PROOF, salt);
            } else if (stateMode == 3) {
                vm.prank(claimant);
                reg.initiateUnbond(id);
                skip(uint256(unbondPeriod) + reg.COMMIT_MATURITY() + reg.REVEAL_WINDOW() + 1);
                reg.settle(id);
            }

            if (f.breakVerifier) vm.etch(address(verifier), hex"6001");
        }

        PopperTrustGateLib.Policy memory p = PopperTrustGateLib.Policy({
            requiredVault: _pickVault(f.policyMode),
            expectedVerifierCodehash: _pickCodehash(f.policyMode >> 2, originalVerifierHash),
            minPrincipalAssets: bound(uint256(f.minPrincipal), 0, 2_000_000 * ONE),
            minLiveSlashableAssets: bound(uint256(f.minLive), 0, 2_000_000 * ONE),
            minSurvivalCapitalSeconds: bound(uint256(f.minScd), 0, uint256(1_000_000 * ONE) * 150 days),
            minUnbondingPeriod: f.minUnbond,
            maxTrancheBps: f.maxTranche,
            requireActive: f.reqActive,
            requireUnchallenged: f.reqUnchallenged,
            requireVerifierIntact: f.reqIntact,
            // base-3 digits of bindMode: 0 = skip, 1 = match, 2 = mismatch
            expectedClaimHash: _pickCodehash(f.bindMode, keccak256(abi.encode(keccak256(PROOF)))),
            expectedSpecHash: _pickCodehash(f.bindMode / 3, keccak256("spec")),
            requiredClaimant: address(uint160(uint256(_pickCodehash(f.bindMode / 9, _word(claimant))))),
            maxCommitDepositWei: [uint96(0), DEPOSIT, DEPOSIT - 1][f.bindMode / 27 % 3]
        });

        _assertEvalAndEnforce(id, p, _oracleMask(id, p));
    }
}
