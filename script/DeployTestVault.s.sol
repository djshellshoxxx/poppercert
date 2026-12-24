// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

// TESTNET ONLY. WORTHLESS BY CONSTRUCTION. Anyone can mint the asset for free, so neither token has any value.
// Never import this file from src/ or extensions/.
//
// A dependency-free ERC-4626 is used because OpenZeppelin 5.6.1 ERC4626 needs `mcopy` (Cancun) and would break the
// default Shanghai build if imported under script/.

import {Script, console2} from "forge-std/Script.sol";

error TestnetOnly(uint256 chainId);
error FaucetCapExceeded(uint256 amount);

/// @dev Minimal ERC-20 base. Constructible on anvil (31337) and Base Sepolia (84532) only. No owner, no admin.
abstract contract WorthlessERC20 {
    uint8 public constant decimals = 18;
    string public name;
    string public symbol;
    uint256 public totalSupply;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    event Transfer(address indexed from, address indexed to, uint256 value);
    event Approval(address indexed owner, address indexed spender, uint256 value);

    constructor(string memory name_, string memory symbol_) {
        if (block.chainid != 31337 && block.chainid != 84532) revert TestnetOnly(block.chainid);
        name = name_;
        symbol = symbol_;
    }

    function approve(address spender, uint256 value) external returns (bool) {
        allowance[msg.sender][spender] = value;
        emit Approval(msg.sender, spender, value);
        return true;
    }

    function transfer(address to, uint256 value) external returns (bool) {
        _move(msg.sender, to, value);
        return true;
    }

    function transferFrom(address from, address to, uint256 value) external returns (bool) {
        _spend(from, value);
        _move(from, to, value);
        return true;
    }

    function _spend(address owner, uint256 value) internal {
        if (owner == msg.sender) return;
        uint256 allowed = allowance[owner][msg.sender];
        if (allowed != type(uint256).max) allowance[owner][msg.sender] = allowed - value;
    }

    function _move(address from, address to, uint256 value) internal {
        require(to != address(0), "transfer to zero");
        balanceOf[from] -= value;
        balanceOf[to] += value;
        emit Transfer(from, to, value);
    }

    function _mint(address to, uint256 value) internal {
        require(to != address(0), "mint to zero");
        totalSupply += value;
        balanceOf[to] += value;
        emit Transfer(address(0), to, value);
    }

    function _burn(address from, uint256 value) internal {
        balanceOf[from] -= value;
        totalSupply -= value;
        emit Transfer(from, address(0), value);
    }
}

/// @notice Public-faucet test asset. Minting to the vault itself raises its share price (a stand-in for yield).
///         Anyone can do that at any time; the vault's seed deposit keeps it usable when they do.
contract WorthlessTestToken is WorthlessERC20 {
    uint256 public constant FAUCET_CAP_PER_CALL = 1_000_000e18;

    constructor() WorthlessERC20("WORTHLESS TEST TOKEN (testnet only)", "WORTHLESS") {}

    function faucet(address to, uint256 amount) external {
        if (amount > FAUCET_CAP_PER_CALL) revert FaucetCapExceeded(amount);
        _mint(to, amount);
    }
}

/// @notice ERC-4626 vault over `WorthlessTestToken` with one virtual share and asset. No fees, no strategy.
///         The constructor locks a seed deposit at 0x..dEaD: in an empty vault one public faucet call to the vault
///         would price a share so high that ordinary deposits mint zero shares.
contract WorthlessTestVault is WorthlessERC20 {
    WorthlessTestToken private immutable ASSET;

    event Deposit(address indexed sender, address indexed owner, uint256 assets, uint256 shares);
    event Withdraw(
        address indexed sender,
        address indexed receiver,
        address indexed owner,
        uint256 assets,
        uint256 shares
    );

    constructor(WorthlessTestToken asset_)
        WorthlessERC20("WORTHLESS TEST VAULT (testnet only)", "vWORTHLESS")
    {
        ASSET = asset_;
        uint256 seed = asset_.FAUCET_CAP_PER_CALL();
        asset_.faucet(address(this), seed);
        _mint(address(0xdEaD), seed);
        emit Deposit(msg.sender, address(0xdEaD), seed, seed);
    }

    function asset() external view returns (address) {
        return address(ASSET);
    }

    function totalAssets() public view returns (uint256) {
        return ASSET.balanceOf(address(this));
    }

    function convertToShares(uint256 assets) public view returns (uint256) {
        return assets * (totalSupply + 1) / (totalAssets() + 1);
    }

    function convertToAssets(uint256 shares) public view returns (uint256) {
        return shares * (totalAssets() + 1) / (totalSupply + 1);
    }

    function previewDeposit(uint256 assets) public view returns (uint256) {
        return convertToShares(assets);
    }

    function previewRedeem(uint256 shares) public view returns (uint256) {
        return convertToAssets(shares);
    }

    function previewMint(uint256 shares) public view returns (uint256) {
        return _divUp(shares * (totalAssets() + 1), totalSupply + 1);
    }

    function previewWithdraw(uint256 assets) public view returns (uint256) {
        return _divUp(assets * (totalSupply + 1), totalAssets() + 1);
    }

    function maxDeposit(address) external pure returns (uint256) {
        return type(uint256).max;
    }

    function maxMint(address) external pure returns (uint256) {
        return type(uint256).max;
    }

    function maxRedeem(address owner) external view returns (uint256) {
        return balanceOf[owner];
    }

    function maxWithdraw(address owner) external view returns (uint256) {
        return convertToAssets(balanceOf[owner]);
    }

    function deposit(uint256 assets, address receiver) external returns (uint256 shares) {
        shares = previewDeposit(assets);
        _enter(assets, shares, receiver);
    }

    function mint(uint256 shares, address receiver) external returns (uint256 assets) {
        assets = previewMint(shares);
        _enter(assets, shares, receiver);
    }

    function withdraw(uint256 assets, address receiver, address owner) external returns (uint256 shares) {
        shares = previewWithdraw(assets);
        _exit(assets, shares, receiver, owner);
    }

    function redeem(uint256 shares, address receiver, address owner) external returns (uint256 assets) {
        assets = previewRedeem(shares);
        _exit(assets, shares, receiver, owner);
    }

    function _enter(uint256 assets, uint256 shares, address receiver) private {
        require(ASSET.transferFrom(msg.sender, address(this), assets), "asset transferFrom");
        _mint(receiver, shares);
        emit Deposit(msg.sender, receiver, assets, shares);
    }

    function _exit(uint256 assets, uint256 shares, address receiver, address owner) private {
        _spend(owner, shares);
        _burn(owner, shares);
        require(ASSET.transfer(receiver, assets), "asset transfer");
        emit Withdraw(msg.sender, receiver, owner, assets, shares);
    }

    function _divUp(uint256 a, uint256 b) private pure returns (uint256) {
        return a == 0 ? 0 : (a - 1) / b + 1;
    }
}

/// @title DeployTestVault
/// @notice Deploys the worthless test asset and vault for the testnet soak. Reverts on any chain but 31337 and 84532.
/// @dev `forge script script/DeployTestVault.s.sol:DeployTestVault --rpc-url "$RPC_URL" --account "$DEPLOYER_ACCOUNT"`
///      (dry run; add --broadcast --slow to send). EXPECTED_CHAIN_ID and DEPLOY_SALT behave as in Deploy.s.sol.
///      Author: Popper protocol contributors. Licence: MIT.
contract DeployTestVault is Script {
    function run() external returns (WorthlessTestToken token, WorthlessTestVault vault) {
        if (vm.envExists("EXPECTED_CHAIN_ID")) {
            require(block.chainid == vm.envUint("EXPECTED_CHAIN_ID"), "wrong chain: EXPECTED_CHAIN_ID");
        }
        if (block.chainid != 31337 && block.chainid != 84532) revert TestnetOnly(block.chainid);
        bool useCreate2 = vm.envExists("DEPLOY_SALT");
        bytes32 salt = useCreate2 ? vm.envBytes32("DEPLOY_SALT") : bytes32(0);

        console2.log("chainid", block.chainid);
        console2.log(useCreate2 ? "deploy mode: CREATE2" : "deploy mode: CREATE");

        vm.startBroadcast();
        token = useCreate2 ? new WorthlessTestToken{salt: salt}() : new WorthlessTestToken();
        vault = useCreate2 ? new WorthlessTestVault{salt: salt}(token) : new WorthlessTestVault(token);
        vm.stopBroadcast();

        require(vault.asset() == address(token), "vault asset mismatch");
        console2.log("WorthlessTestToken (TEST_ASSET)", address(token));
        console2.log("WorthlessTestVault (TEST_VAULT)", address(vault));
        console2.log("token and vault codehash");
        console2.logBytes32(address(token).codehash);
        console2.logBytes32(address(vault).codehash);
    }
}
