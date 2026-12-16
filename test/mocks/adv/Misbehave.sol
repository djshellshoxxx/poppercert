// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/*
 * ADVERSARIAL MOCKS (test/mocks/adv). TEST ONLY. Every contract here is hostile or broken on purpose and must
 * never be deployed. All are dependency-free (no OpenZeppelin ERC20/ERC4626: they need `mcopy`, the build targets
 * Shanghai).
 *
 *   Misbehave.sol         FailMode + `_misbehave`: one place that defines how a callee fails (revert, burn all gas,
 *                         352 KiB returndata bomb, 31 / 64 / 0 byte returns, non-canonical or zero words).
 *   ReentrancyProbe.sol   Abstract hook. When armed it calls EVERY state-changing PopperRegistry function once,
 *                         records whether each call died with ReentrancyGuardReentrantCall, then lets the outer
 *                         call continue. Inherited by the vault, asset and ETH-receiver mocks.
 *   AdvAsset.sol          ERC-20 asset: fee-on-transfer (tax), reentrant transferFrom/approve hooks, unrestricted mint.
 *   AdvVault.sol          Configurable ERC-4626-ish vault: offset-0 inflation surface, entry fee, lying deposit()
 *                         return, asset() override, failing/gas-burning/bomb views (per view), spoofed or fixed
 *                         convertToAssets (inflate, 2^255), taxed / rebasing / blocklisting share token,
 *                         reentrant deposit() and transfer().
 *   AdvVerifiers.sol      MisbehavingVerifier (raw returndata / gas / revert modes), CallerDependentVerifier
 *                         (msg.sender), OriginGatedVerifier (tx.origin), SwitchVerifier (mutable owner switch),
 *                         ReentrantVerifier (tries to mutate the registry from inside the STATICCALL).
 *   AdvReceivers.sol      Actor (generic account that can act as hunter/claimant and receive ETH; probes the registry
 *                         from inside receive() when `hookReceive` is set), RevertingReceiver, GasBurnReceiver.
 *   SafeCallsHarness.sol  External wrapper so SafeCalls' reverts and gas floor can be driven directly.
 *   AdvHelpers.sol        Shared test fixture (`AdvBase`) used by the four Registry.* suites.
 *
 * MUTATION NOTES. The four suites were checked by hand-applied single-token mutations of src/PopperRegistry.sol and
 * src/libraries/SafeCalls.sol (every comparison flipped at its boundary, every revert guard removed, every ledger
 * `+=` turned into `=`, every constant bumped by one, nonReentrant removed from each of the 13 entry points, event
 * arguments swapped, the commit hash stripped of chainid / registry / hunter / bond / salt, the SafeCalls gas floor
 * and returndata length check removed). Each mutant is killed by at least one test, except four equivalent ones:
 * `cur <= base` -> `cur < base` and `s <= reserved` -> `s < reserved` (the next line returns the same result), and
 * `deadline > challengeDeadline` / `deadline > holdUntil` -> `>=` (assigning an equal value).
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
