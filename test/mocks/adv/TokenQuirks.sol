// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {SimpleERC20} from "../SimpleERC20.sol";

/// @dev TEST ONLY. Token and vault quirks that every mainnet integrator meets and that the registry must survive:
///      tokens that return nothing (USDT-style), tokens that return `false` instead of reverting, vaults that pull less
///      than they were approved for (leftover allowance), and vaults whose SHARE token returns no data on transfer.
///      Nothing here is hostile in the sense of the other adv mocks; it is all "legal in the wild".
///
///      Why they exist: every other mock token returns `true`, so replacing OpenZeppelin `SafeERC20` by raw
///      `transfer` / `transferFrom` / `approve` calls, or deleting the allowance reset after the deposit, left the whole
///      suite green. These mocks make each of those regressions fail a test (see Registry.TokenQuirks.t.sol).

/// @dev ERC-20 surface WITHOUT return values. A call through it never decodes returndata, so one interface drives both
///      returning and non-returning tokens.
interface INoRetToken {
    function transfer(address, uint256) external;
    function transferFrom(address, address, uint256) external;
    function approve(address, uint256) external;
    function balanceOf(address) external view returns (uint256);
    function allowance(address, address) external view returns (uint256);
    function mint(address, uint256) external;
}

/// @dev USDT on mainnet: `transfer`, `transferFrom` and `approve` return NOTHING (a high-level `bool` call reverts when
///      decoding the empty returndata), and `approve(spender, v)` reverts when both `v` and the current allowance are
///      non-zero. Callers must use `SafeERC20` (`forceApprove`) or they brick on it.
contract UsdtLike {
    string public constant name = "Usdt Like";
    string public constant symbol = "USDTL";
    uint8 public constant decimals = 6;
    uint256 public totalSupply;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    event Transfer(address indexed from, address indexed to, uint256 value);
    event Approval(address indexed owner, address indexed spender, uint256 value);

    function mint(address to, uint256 amount) external {
        totalSupply += amount;
        balanceOf[to] += amount;
        emit Transfer(address(0), to, amount);
    }

    /// @dev No return value; non-zero -> non-zero reverts (the classic USDT race-condition guard).
    function approve(address spender, uint256 value) external {
        require(value == 0 || allowance[msg.sender][spender] == 0, "usdt: nonzero->nonzero approve");
        allowance[msg.sender][spender] = value;
        emit Approval(msg.sender, spender, value);
    }

    /// @dev No return value.
    function transfer(address to, uint256 amount) external {
        _move(msg.sender, to, amount);
    }

    /// @dev No return value.
    function transferFrom(address from, address to, uint256 amount) external {
        uint256 a = allowance[from][msg.sender];
        if (a != type(uint256).max) {
            require(a >= amount, "allowance");
            allowance[from][msg.sender] = a - amount;
        }
        _move(from, to, amount);
    }

    function _move(address from, address to, uint256 amount) private {
        require(balanceOf[from] >= amount, "balance");
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
        emit Transfer(from, to, amount);
    }
}

/// @dev A standard token that RETURNS `false` instead of reverting when told to refuse: `transferFrom` and/or
///      `approve` do nothing and report failure. Some older tokens do exactly this.
contract FalseReturnToken is SimpleERC20 {
    bool public refuseTransferFrom;
    bool public refuseApprove;

    constructor() SimpleERC20("False Return", "FALSE", 6) {}

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    function setRefuse(bool onTransferFrom, bool onApprove) external {
        refuseTransferFrom = onTransferFrom;
        refuseApprove = onApprove;
    }

    function transferFrom(address from, address to, uint256 amount) public override returns (bool) {
        if (refuseTransferFrom) return false;
        return super.transferFrom(from, to, amount);
    }

    function approve(address spender, uint256 amount) public override returns (bool) {
        if (refuseApprove) return false;
        return super.approve(spender, amount);
    }
}

/// @dev 1:1 ERC-4626 subset (everything the registry calls: asset, balanceOf, deposit, convertToAssets,
///      convertToShares, previewWithdraw, share `transfer`). No price movement, no fees. The asset is pulled through
///      `INoRetToken`, so it works with returning and non-returning assets alike. Subclasses choose how much a deposit
///      pulls and what their share `transfer` returns.
abstract contract QuirkVault {
    address public immutable asset;
    uint256 public totalSupply;
    mapping(address => uint256) public balanceOf;

    constructor(address asset_) {
        asset = asset_;
    }

    function convertToAssets(uint256 shares) external pure returns (uint256) {
        return shares;
    }

    function convertToShares(uint256 assets) external pure returns (uint256) {
        return assets;
    }

    function previewWithdraw(uint256 assets) external pure returns (uint256) {
        return assets;
    }

    /// @dev Pulls `_pulled(assets)` (never more than the approval) and mints that many shares 1:1.
    function deposit(uint256 assets, address receiver) external returns (uint256 shares) {
        shares = _pulled(assets);
        INoRetToken(asset).transferFrom(msg.sender, address(this), shares);
        totalSupply += shares;
        balanceOf[receiver] += shares;
    }

    function _pulled(uint256 assets) internal view virtual returns (uint256);

    function _moveShares(address to, uint256 amount) internal {
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
    }
}

/// @dev Pulls `short` asset units LESS than it was approved for (default 1): the registry is left holding the
///      difference as stray dust, and an allowance of `short` unless it resets the approval. `pullLater` is the attack
///      this guards against: a vault (or anyone it relays for) that spends the registry's leftover allowance later.
contract PartialPullVault is QuirkVault {
    uint256 public immutable short;

    constructor(address asset_, uint256 short_) QuirkVault(asset_) {
        short = short_;
    }

    function _pulled(uint256 assets) internal view override returns (uint256) {
        return assets - short;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        _moveShares(to, amount);
        return true;
    }

    /// @dev Spends whatever allowance `from` left this vault, as a hostile vault would.
    function pullLater(address from, address to, uint256 amount) external {
        INoRetToken(asset).transferFrom(from, to, amount);
    }
}

/// @dev Honest pull; the SHARE token's `transfer` returns NO data (an old-style / non-compliant share token). The
///      registry must push shares with `SafeERC20`, or `withdrawShares` / `sweepFees` revert decoding empty returndata.
contract NoReturnShareVault is QuirkVault {
    constructor(address asset_) QuirkVault(asset_) {}

    function _pulled(uint256 assets) internal pure override returns (uint256) {
        return assets;
    }

    /// @dev No return value on purpose.
    function transfer(address to, uint256 amount) external {
        _moveShares(to, amount);
    }
}

/// @dev Honest pull; the SHARE token's `transfer` returns `false` and moves nothing. `SafeERC20` must turn that into a
///      revert (`SafeERC20FailedOperation(vault)`), not let the credit be zeroed against a transfer that never happened.
contract FalseShareVault is QuirkVault {
    constructor(address asset_) QuirkVault(asset_) {}

    function _pulled(uint256 assets) internal pure override returns (uint256) {
        return assets;
    }

    function transfer(address, uint256) external pure returns (bool) {
        return false;
    }
}
