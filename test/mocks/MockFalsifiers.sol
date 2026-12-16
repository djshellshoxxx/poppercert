// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IFalsifier} from "../../src/interfaces/IFalsifier.sol";

/// @dev TEST ONLY. Falsified iff keccak256(proof) == abi.decode(claimParams, (bytes32)). Deterministic, stateless.
contract HashPreimageFalsifier is IFalsifier {
    function isFalsified(bytes calldata claimParams, bytes calldata proof) external pure returns (bool) {
        return keccak256(proof) == abi.decode(claimParams, (bytes32));
    }
}

/// @dev TEST ONLY. "Theater" verifier (SPEC 5.3): can never be falsified.
contract AlwaysFalseFalsifier is IFalsifier {
    function isFalsified(bytes calldata, bytes calldata) external pure returns (bool) {
        return false;
    }
}

/// @dev TEST ONLY. Always falsified.
contract AlwaysTrueFalsifier is IFalsifier {
    function isFalsified(bytes calldata, bytes calldata) external pure returns (bool) {
        return true;
    }
}

/// @dev TEST ONLY. Reverts on every call.
contract RevertingFalsifier is IFalsifier {
    function isFalsified(bytes calldata, bytes calldata) external pure returns (bool) {
        revert("nope");
    }
}

/// @dev TEST ONLY. Burns all forwarded gas.
contract GasBurnFalsifier is IFalsifier {
    function isFalsified(bytes calldata, bytes calldata) external view returns (bool) {
        while (gasleft() > 0) {}
        return true;
    }
}

/// @dev TEST ONLY. Returns a 1 MiB returndata blob (returndata bomb) instead of one bool word.
contract ReturndataBombFalsifier {
    function isFalsified(bytes calldata, bytes calldata) external pure returns (bytes memory) {
        return new bytes(1 << 20);
    }
}

/// @dev TEST ONLY. Returns a non-canonical bool word (2).
contract NonCanonicalBoolFalsifier {
    fallback() external {
        assembly {
            mstore(0, 2)
            return(0, 32)
        }
    }
}
