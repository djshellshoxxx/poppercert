// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {PopperRegistry} from "../src/PopperRegistry.sol";
import {IPopperRegistry} from "../src/interfaces/IPopperRegistry.sol";
import {IFalsifier} from "../src/interfaces/IFalsifier.sol";
import {IERC4626} from "@openzeppelin/contracts/interfaces/IERC4626.sol";
import {MockERC20} from "./mocks/MockERC20.sol";
import {MockVault} from "./mocks/MockVault.sol";
import {HashPreimageFalsifier} from "./mocks/MockFalsifiers.sol";

/// @dev Shared fixture. Actors: claimant, hunter, sink (FEE_SINK), other.
abstract contract Base is Test {
    PopperRegistry internal reg;
    MockERC20 internal usd;
    MockVault internal vault;
    HashPreimageFalsifier internal verifier;

    address internal claimant = makeAddr("claimant");
    address internal hunter = makeAddr("hunter");
    address internal sink = makeAddr("sink");
    address internal other = makeAddr("other");

    uint256 internal constant MIN_DEP = 0.001 ether;
    uint256 internal constant MAX_DEP = 1 ether;
    uint256 internal constant ONE = 1e6; // 6-decimal "USD"
    bytes internal constant PROOF = "the black swan";

    function setUp() public virtual {
        reg = new PopperRegistry(sink, MIN_DEP, MAX_DEP);
        usd = new MockERC20("Mock USD", "mUSD", 6);
        vault = new MockVault(usd, 3);
        verifier = new HashPreimageFalsifier();
        vm.deal(claimant, 100 ether);
        vm.deal(hunter, 100 ether);
        vm.deal(other, 100 ether);
    }

    function claimParams() internal pure returns (bytes memory) {
        return abi.encode(keccak256(PROOF));
    }

    function params(uint256 assets) internal view returns (IPopperRegistry.CreateParams memory p) {
        p = IPopperRegistry.CreateParams({
            vault: IERC4626(address(vault)),
            verifier: IFalsifier(address(verifier)),
            claimParams: claimParams(),
            specHash: keccak256("spec"),
            uri: "ipfs://spec",
            unbondingPeriod: 14 days,
            trancheBps: 0,
            trancheRecipient: address(0),
            commitDepositWei: uint96(0.01 ether),
            assets: assets,
            minShares: 0
        });
    }

    function createBond(uint256 assets) internal returns (uint256 id) {
        return createBond(params(assets));
    }

    function createBond(IPopperRegistry.CreateParams memory p) internal returns (uint256 id) {
        usd.mint(claimant, p.assets);
        vm.startPrank(claimant);
        usd.approve(address(reg), p.assets);
        id = reg.createBond(p);
        vm.stopPrank();
    }

    /// @dev Full hunter flow: commit, wait for maturity, reveal.
    function falsify(uint256 id, address who, bytes memory proof, bytes32 salt) internal {
        bytes32 h = reg.commitHashOf(id, who, keccak256(proof), salt);
        uint96 dep = reg.getBond(id).commitDepositWei;
        vm.prank(who);
        reg.commitChallenge{value: dep}(id, h);
        skip(reg.COMMIT_MATURITY());
        vm.prank(who);
        reg.revealAndFalsify(id, proof, salt);
    }
}
