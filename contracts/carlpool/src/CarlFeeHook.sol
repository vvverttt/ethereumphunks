// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {IHooks} from "v4-core/interfaces/IHooks.sol";
import {IPoolManager} from "v4-core/interfaces/IPoolManager.sol";
import {Hooks} from "v4-core/libraries/Hooks.sol";
import {LPFeeLibrary} from "v4-core/libraries/LPFeeLibrary.sol";
import {PoolKey} from "v4-core/types/PoolKey.sol";
import {Currency} from "v4-core/types/Currency.sol";
import {BalanceDelta} from "v4-core/types/BalanceDelta.sol";
import {BeforeSwapDelta, BeforeSwapDeltaLibrary} from "v4-core/types/BeforeSwapDelta.sol";

/// @title CarlFeeHook - direction-based LP fee for ONE native-ETH / CARL Uniswap v4 pool.
/// @notice Buys (ETH in, CARL out) pay 3.67%, charged on the ETH going in.
///         Sells (CARL in, ETH out) pay 1.67%, charged on the CARL going in.
///         The fee is the pool's normal LP fee, so it goes to the liquidity providers (the multisig's position)
///         like on any Uniswap pool. The hook only picks the rate.
///
/// What this hook deliberately does NOT do:
///   - hold, take, send or account for any tokens (no delta-returning flags; it never touches balances)
///   - call any other contract
///   - have an owner, admin, setter, pause or upgrade path: both rates, CARL and the initializer are fixed at deploy
///   - read prices, oracles or balances
///
/// Safety: every callback is PoolManager-only. Only `initializer` can create the pool, only once, and only as
/// native ETH / CARL with the dynamic-fee flag and this hook, so nobody can attach it to another pool or
/// front-run the pool's creation at a bad price. All other callbacks revert (their permission bits are off,
/// so the PoolManager never calls them anyway).
contract CarlFeeHook is IHooks {
    using Hooks for IHooks;

    uint24 public constant BUY_FEE = 36_700;  // 3.67% in hundredths of a bip (1_000_000 = 100%)
    uint24 public constant SELL_FEE = 16_700; // 1.67%

    IPoolManager public immutable poolManager;
    Currency public immutable carl;
    address public immutable initializer;

    bool public poolCreated;

    error NotPoolManager();
    error NotInitializer();
    error PoolAlreadyCreated();
    error WrongPool();
    error HookNotImplemented();
    error ZeroAddress();

    modifier onlyPoolManager() {
        if (msg.sender != address(poolManager)) revert NotPoolManager();
        _;
    }

    constructor(IPoolManager poolManager_, address carl_, address initializer_) {
        if (address(poolManager_) == address(0) || carl_ == address(0) || initializer_ == address(0)) revert ZeroAddress();
        poolManager = poolManager_;
        carl = Currency.wrap(carl_);
        initializer = initializer_;
        // reverts unless this contract was deployed at an address whose low bits are exactly these permissions
        Hooks.validateHookPermissions(IHooks(address(this)), getHookPermissions());
    }

    function getHookPermissions() public pure returns (Hooks.Permissions memory p) {
        p.beforeInitialize = true;
        p.beforeSwap = true;
    }

    /// @notice The fee a swap in this direction pays. zeroForOne = ETH -> CARL = buy.
    function feeFor(bool zeroForOne) public pure returns (uint24) {
        return zeroForOne ? BUY_FEE : SELL_FEE;
    }

    function beforeInitialize(address sender, PoolKey calldata key, uint160)
        external
        onlyPoolManager
        returns (bytes4)
    {
        if (sender != initializer) revert NotInitializer();
        if (poolCreated) revert PoolAlreadyCreated();
        if (
            !key.currency0.isAddressZero()                   // native ETH is always currency0
                || Currency.unwrap(key.currency1) != Currency.unwrap(carl)
                || key.fee != LPFeeLibrary.DYNAMIC_FEE_FLAG
                || address(key.hooks) != address(this)
        ) revert WrongPool();
        poolCreated = true;
        return IHooks.beforeInitialize.selector;
    }

    function beforeSwap(address, PoolKey calldata, IPoolManager.SwapParams calldata params, bytes calldata)
        external
        view
        onlyPoolManager
        returns (bytes4, BeforeSwapDelta, uint24)
    {
        // Only this hook's single pool can call here: the PoolManager only calls the hook of the pool being
        // swapped, and beforeInitialize let exactly one pool be created with this hook.
        return (
            IHooks.beforeSwap.selector,
            BeforeSwapDeltaLibrary.ZERO_DELTA,
            feeFor(params.zeroForOne) | LPFeeLibrary.OVERRIDE_FEE_FLAG
        );
    }

    // ---- not used: permission bits are off, so the PoolManager never calls these ----

    function afterInitialize(address, PoolKey calldata, uint160, int24) external pure returns (bytes4) {
        revert HookNotImplemented();
    }

    function beforeAddLiquidity(address, PoolKey calldata, IPoolManager.ModifyLiquidityParams calldata, bytes calldata)
        external
        pure
        returns (bytes4)
    {
        revert HookNotImplemented();
    }

    function afterAddLiquidity(
        address,
        PoolKey calldata,
        IPoolManager.ModifyLiquidityParams calldata,
        BalanceDelta,
        BalanceDelta,
        bytes calldata
    ) external pure returns (bytes4, BalanceDelta) {
        revert HookNotImplemented();
    }

    function beforeRemoveLiquidity(
        address,
        PoolKey calldata,
        IPoolManager.ModifyLiquidityParams calldata,
        bytes calldata
    ) external pure returns (bytes4) {
        revert HookNotImplemented();
    }

    function afterRemoveLiquidity(
        address,
        PoolKey calldata,
        IPoolManager.ModifyLiquidityParams calldata,
        BalanceDelta,
        BalanceDelta,
        bytes calldata
    ) external pure returns (bytes4, BalanceDelta) {
        revert HookNotImplemented();
    }

    function afterSwap(address, PoolKey calldata, IPoolManager.SwapParams calldata, BalanceDelta, bytes calldata)
        external
        pure
        returns (bytes4, int128)
    {
        revert HookNotImplemented();
    }

    function beforeDonate(address, PoolKey calldata, uint256, uint256, bytes calldata) external pure returns (bytes4) {
        revert HookNotImplemented();
    }

    function afterDonate(address, PoolKey calldata, uint256, uint256, bytes calldata) external pure returns (bytes4) {
        revert HookNotImplemented();
    }
}
