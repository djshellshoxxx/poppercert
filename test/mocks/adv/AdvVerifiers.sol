// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IFalsifier} from "../../../src/interfaces/IFalsifier.sol";
import {IPopperRegistry} from "../../../src/interfaces/IPopperRegistry.sol";
import {Misbehave, FailMode} from "./Misbehave.sol";

/// @dev TEST ONLY. Answers `true` (word 1) to any call unless `mode` makes it fail in a hostile way first.
///      Runtime code is identical for every mode (the mode lives in storage), so flipping the mode never changes
///      the registry's pinned codehash.
contract MisbehavingVerifier is Misbehave {
    FailMode public mode;

    constructor(FailMode m) {
        mode = m;
    }

    function setMode(FailMode m) external {
        mode = m;
    }

    fallback() external {
        _misbehave(mode);
        assembly {
            mstore(0, 1)
            return(0, 32)
        }
    }
}

/// @dev TEST ONLY. Caller-dependent: reports "falsified" only when `msg.sender` is NOT the registry. Looks
///      falsifiable to any external `eth_call` and is unfalsifiable through the registry (clients lint with
///      `from = verifier`, design D13).
contract CallerDependentVerifier is IFalsifier {
    address public immutable registry;

    constructor(address registry_) {
        registry = registry_;
    }

    function isFalsified(bytes calldata, bytes calldata) external view returns (bool) {
        return msg.sender != registry;
    }
}

/// @dev TEST ONLY. `tx.origin`-gated: only transactions originated by `insider` can falsify. Insider-only claim.
contract OriginGatedVerifier is IFalsifier {
    address public immutable insider;

    constructor(address insider_) {
        insider = insider_;
    }

    function isFalsified(bytes calldata, bytes calldata) external view returns (bool) {
        return tx.origin == insider;
    }
}

/// @dev TEST ONLY. Mutable verifier with an owner switch. The registry cannot police mutable verifier state (it
///      pins code, not storage); this documents the residual trust in a verifier's own storage.
contract SwitchVerifier is IFalsifier {
    address public immutable owner;
    bool public on;

    constructor() {
        owner = msg.sender;
    }

    function set(bool v) external {
        require(msg.sender == owner, "owner");
        on = v;
    }

    function isFalsified(bytes calldata, bytes calldata) external view returns (bool) {
        return on;
    }
}

/// @dev TEST ONLY. Tries to mutate the registry from inside the verifier STATICCALL and reports "falsified" only
///      if every one of those attempts failed (they must: STATICCALL cannot change state anywhere in its tree).
///      If any attempt succeeds it returns false, so a successful reveal proves none did.
contract ReentrantVerifier is IFalsifier {
    IPopperRegistry public immutable registry;

    constructor(address registry_) {
        registry = IPopperRegistry(registry_);
    }

    function isFalsified(bytes calldata, bytes calldata) external view returns (bool) {
        address r = address(registry);
        bytes[6] memory cd = [
            abi.encodeCall(IPopperRegistry.skimYield, (1)),
            abi.encodeCall(IPopperRegistry.initiateUnbond, (1)),
            abi.encodeCall(IPopperRegistry.commitChallenge, (1, bytes32(uint256(1)))),
            abi.encodeCall(IPopperRegistry.sweepEth, ()),
            abi.encodeCall(IPopperRegistry.withdrawEth, (address(this), 0)),
            abi.encodeCall(IPopperRegistry.resolveCommit, (1, address(this), bytes32(uint256(1))))
        ];
        for (uint256 i; i < cd.length; ++i) {
            (bool ok,) = r.staticcall(cd[i]);
            if (ok) return false;
        }
        return true;
    }
}

/// @dev TEST ONLY. A verifier that needs (almost) its whole gas allowance to answer `true`: returns
///      `gasleft() >= minGas`. If the registry ever forwarded less than its cap the answer would silently flip to
///      a false negative; the registry's gas floor must make that impossible.
contract GasNeedyVerifier is IFalsifier {
    uint256 public immutable minGas;

    constructor(uint256 minGas_) {
        minGas = minGas_;
    }

    function isFalsified(bytes calldata, bytes calldata) external view returns (bool) {
        return gasleft() >= minGas;
    }
}
