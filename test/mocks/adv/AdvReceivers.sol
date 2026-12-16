// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ReentrancyProbe} from "./ReentrancyProbe.sol";

/// @dev TEST ONLY. A contract account that can act as hunter / claimant / FEE_SINK: `exec` forwards any call.
///      Optionally probes the registry from `receive()`.
contract Actor is ReentrancyProbe {
    bool public hookReceive;

    function setHookReceive(bool v) external {
        hookReceive = v;
    }

    function exec(address target, uint256 value, bytes calldata data) external returns (bytes memory ret) {
        bool ok;
        (ok, ret) = target.call{value: value}(data);
        if (!ok) {
            assembly {
                revert(add(ret, 0x20), mload(ret))
            }
        }
    }

    receive() external payable {
        if (hookReceive) _probe();
    }
}

/// @dev TEST ONLY. Refuses all ETH.
contract RevertingReceiver {
    receive() external payable {
        revert("no eth");
    }
}

/// @dev TEST ONLY. Burns every unit of gas it is given on receive.
contract GasBurnReceiver {
    receive() external payable {
        assembly {
            for {} 1 {} {}
        }
    }
}
