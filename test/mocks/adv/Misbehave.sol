// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/*
 * ADVERSARIAL MOCKS (test/mocks/adv). TEST ONLY. Every contract here is hostile, broken or quirky on purpose and
 * must never be deployed. All are dependency-free (no OpenZeppelin ERC20/ERC4626: they need `mcopy`, the build targets
 * Shanghai).
 *
 *   Misbehave.sol         FailMode + `_misbehave`: one place that defines how a callee fails (revert, burn all gas,
 *                         352 KiB returndata bomb, 31 / 64 / 0 byte returns, non-canonical or zero words).
 *   ReentrancyProbe.sol   Abstract hook. When armed it calls EVERY state-changing PopperRegistry function once,
 *                         records whether each call died with ReentrancyGuardReentrantCall, then lets the outer
 *                         call continue. Inherited by the vault, asset and ETH-receiver mocks.
 *   AdvAsset.sol          ERC-20 asset: fee-on-transfer (tax), reentrant transferFrom/approve hooks, unrestricted mint.
 *   AdvVault.sol          Configurable ERC-4626-ish vault: offset-0 inflation surface, entry fee (bps and/or a flat
 *                         amount), over-pulling deposit(), lying deposit() return, asset() override, failing/gas-burning/
 *                         bomb views (per view), spoofed or fixed convertToAssets (inflate, 2^255), taxed / rebasing /
 *                         blocklisting share token, reentrant deposit() and transfer().
 *   AdvVerifiers.sol      MisbehavingVerifier (raw returndata / gas / revert modes), CallerDependentVerifier
 *                         (msg.sender), OriginGatedVerifier (tx.origin), SwitchVerifier (mutable owner switch),
 *                         ReentrantVerifier (tries to mutate the registry from inside the STATICCALL).
 *   CapBurnVerifier.sol   Verifier that spends its whole 300k gas cap before answering true/false (gas-floor pin).
 *   AdvReceivers.sol      Actor (generic account that can act as hunter/claimant and receive ETH; probes the registry
 *                         from inside receive() when `hookReceive` is set), RevertingReceiver, GasBurnReceiver.
 *   TokenQuirks.sol       Legal-in-the-wild quirks: UsdtLike (no return values, strict approve), FalseReturnToken,
 *                         PartialPullVault (pulls less than approved), NoReturnShareVault / FalseShareVault (share
 *                         token returns no data / false on transfer).
 *   SafeCallsHarness.sol  External wrapper so SafeCalls' reverts and gas floor can be driven directly.
 *   AdvHelpers.sol        Shared test fixture (`AdvBase`) used by the Registry.* suites.
 *
 * MUTATION NOTES. No mutation-kill rate is claimed. While the Unit / Boundary / Commit / Adversarial suites were
 * written, hand-applied single-token edits of src/PopperRegistry.sol and src/libraries/SafeCalls.sol (flipped
 * comparison boundaries, removed revert guards, `+=` turned into `=`, constants bumped by one, a commit-hash field
 * dropped, the SafeCalls gas floor or returndata length check removed) were used to find missing assertions, but the
 * mutant list was not kept, so those runs cannot be reproduced from this repository. A later sweep of 73 accounting
 * mutants left survivors, among them dropping the `+ 1` of the D22 deposit-loss check and approving the vault
 * `assets + 1`; a separate check found that replacing SafeERC20 by raw calls, or deleting the post-deposit allowance
 * reset, kept the suites green. Those are now pinned by test/Registry.AccountingPins.t.sol and
 * test/Registry.TokenQuirks.t.sol, whose headers list the mutants each one kills.
 * The reentrancy probe attempts all 12 state-changing, `nonReentrant` entry points (ReentrancyProbe.PROBE_N == 12).
 */

/// @dev How a hostile callee fails. `NONE` means "behave normally" and each mock defines what that is.
enum FailMode {
    NONE,
    REVERT, // revert("adv")
    BURN_GAS, // loop until out of gas
    BOMB, // return 352 KiB of returndata (memory expansion costs ~282k gas: it fits inside the 300k verifier cap)
    SHORT_31, // return 31 bytes
    LONG_64, // return 64 bytes, first word == 1
    EMPTY, // return 0 bytes
    WORD_ZERO, // return the word 0
    WORD_TWO, // return the word 2
    WORD_DIRTY, // return 2^255 | 1 (low bit set, dirty high bits)
    WORD_MAX // return type(uint256).max
}

abstract contract Misbehave {
    /// @dev Does nothing for `NONE`; otherwise ends the current call in the requested hostile way.
    function _misbehave(FailMode m) internal pure {
        if (m == FailMode.NONE) return;
        if (m == FailMode.REVERT) revert("adv");
        if (m == FailMode.BURN_GAS) {
            assembly {
                for {} 1 {} {}
            }
        }
        if (m == FailMode.BOMB) {
            assembly {
                return(0, 0x58000)
            }
        }
        if (m == FailMode.SHORT_31) {
            assembly {
                mstore(0, 1)
                return(1, 31)
            }
        }
        if (m == FailMode.LONG_64) {
            assembly {
                mstore(0, 1)
                mstore(0x20, 1)
                return(0, 64)
            }
        }
        if (m == FailMode.EMPTY) {
            assembly {
                return(0, 0)
            }
        }
        uint256 w;
        if (m == FailMode.WORD_ZERO) w = 0;
        else if (m == FailMode.WORD_TWO) w = 2;
        else if (m == FailMode.WORD_DIRTY) w = (1 << 255) | 1;
        else w = type(uint256).max;
        assembly {
            mstore(0, w)
            return(0, 32)
        }
    }
}
