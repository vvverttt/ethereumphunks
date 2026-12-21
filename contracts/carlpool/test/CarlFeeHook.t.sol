// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Test} from "forge-std/Test.sol";
import {PoolManager} from "v4-core/PoolManager.sol";
import {IPoolManager} from "v4-core/interfaces/IPoolManager.sol";
import {IHooks} from "v4-core/interfaces/IHooks.sol";
import {Hooks} from "v4-core/libraries/Hooks.sol";
import {LPFeeLibrary} from "v4-core/libraries/LPFeeLibrary.sol";
import {TickMath} from "v4-core/libraries/TickMath.sol";
import {PoolKey} from "v4-core/types/PoolKey.sol";
import {Currency} from "v4-core/types/Currency.sol";
import {BalanceDelta} from "v4-core/types/BalanceDelta.sol";
import {PoolSwapTest} from "v4-core/test/PoolSwapTest.sol";
import {PoolModifyLiquidityTest} from "v4-core/test/PoolModifyLiquidityTest.sol";

import {CarlToken} from "../src/CarlToken.sol";
import {CarlFeeHook} from "../src/CarlFeeHook.sol";

/// Hook pool vs two plain static-fee reference pools (3.67% and 1.67%, no hook) with identical liquidity:
/// every buy on the hook pool must equal a buy on the 3.67% pool, every sell must equal a sell on the 1.67% pool.
contract CarlFeeHookTest is Test {
    uint160 constant FLAGS = uint160(Hooks.BEFORE_INITIALIZE_FLAG | Hooks.BEFORE_SWAP_FLAG);
    int24 constant SPACING = 60;
    int24 constant LOWER = -887220; // full range for spacing 60
    int24 constant UPPER = 887220;
    int24 constant START_TICK = 12060; // ~3.33 CARL per ETH (1 CARL ~ 0.3 ETH)
    int256 constant LIQ = 10 ether;

    PoolManager manager;
    PoolSwapTest swapRouter;
    PoolModifyLiquidityTest lpRouter;
    CarlToken carl;
    CarlFeeHook hook;

    PoolKey hookKey;
    PoolKey buyRefKey;  // static 3.67%, no hook
    PoolKey sellRefKey; // static 1.67%, no hook

    receive() external payable {}

    function setUp() public {
        manager = new PoolManager(address(this));
        swapRouter = new PoolSwapTest(manager);
        lpRouter = new PoolModifyLiquidityTest(manager);
        carl = new CarlToken("Carl", "CARL", address(this));

        address hookAddr = address(FLAGS | (uint160(0xCA41) << 144)); // any address whose low 14 bits == FLAGS
        deployCodeTo("CarlFeeHook.sol:CarlFeeHook", abi.encode(manager, address(carl), address(this)), hookAddr);
        hook = CarlFeeHook(hookAddr);

        carl.approve(address(swapRouter), type(uint256).max);
        carl.approve(address(lpRouter), type(uint256).max);
        vm.deal(address(this), 10_000 ether);

        hookKey = _key(LPFeeLibrary.DYNAMIC_FEE_FLAG, IHooks(hookAddr));
        buyRefKey = _key(36_700, IHooks(address(0)));
        sellRefKey = _key(16_700, IHooks(address(0)));
        uint160 p = TickMath.getSqrtPriceAtTick(START_TICK);
        manager.initialize(hookKey, p);
        manager.initialize(buyRefKey, p);
        manager.initialize(sellRefKey, p);
        _addLiquidity(hookKey);
        _addLiquidity(buyRefKey);
        _addLiquidity(sellRefKey);
    }

    // ---------------------------------------------------------------- helpers

    function _key(uint24 fee, IHooks h) internal view returns (PoolKey memory) {
        return PoolKey(Currency.wrap(address(0)), Currency.wrap(address(carl)), fee, SPACING, h);
    }

    function _addLiquidity(PoolKey memory key) internal {
        lpRouter.modifyLiquidity{value: 100 ether}(key, IPoolManager.ModifyLiquidityParams(LOWER, UPPER, LIQ, 0), "");
    }

    function _swap(PoolKey memory key, bool buy, int256 amountSpecified) internal returns (BalanceDelta d) {
        uint256 value = buy ? 50 ether : 0;
        d = swapRouter.swap{value: value}(
            key,
            IPoolManager.SwapParams(
                buy, amountSpecified, buy ? TickMath.MIN_SQRT_PRICE + 1 : TickMath.MAX_SQRT_PRICE - 1
            ),
            PoolSwapTest.TestSettings(false, false),
            ""
        );
    }

    /// fees owed to the LP position: poke with liquidityDelta 0
    function _pokeFees(PoolKey memory key) internal returns (BalanceDelta) {
        return lpRouter.modifyLiquidity(key, IPoolManager.ModifyLiquidityParams(LOWER, UPPER, 0, 0), "");
    }

    // ---------------------------------------------------------------- setup / token

    function test_token_fixed_supply_no_admin() public view {
        assertEq(carl.totalSupply(), 367 ether);
        assertEq(carl.name(), "Carl");
        assertEq(carl.symbol(), "CARL");
    }

    function test_token_has_no_mint_or_owner() public {
        (bool ok,) = address(carl).call(abi.encodeWithSignature("mint(address,uint256)", address(this), 1));
        assertFalse(ok);
        (ok,) = address(carl).call(abi.encodeWithSignature("owner()"));
        assertFalse(ok);
        (ok,) = address(carl).call(abi.encodeWithSignature("burn(address,uint256)", address(this), 1));
        assertFalse(ok);
    }

    function test_token_zero_recipient_reverts() public {
        vm.expectRevert(CarlToken.ZeroRecipient.selector);
        new CarlToken("Carl", "CARL", address(0));
    }

    function test_hook_fixed_values() public view {
        assertEq(hook.BUY_FEE(), 36_700);
        assertEq(hook.SELL_FEE(), 16_700);
        assertEq(address(hook.poolManager()), address(manager));
        assertEq(Currency.unwrap(hook.carl()), address(carl));
        assertEq(hook.initializer(), address(this));
        assertTrue(hook.poolCreated());
        assertEq(hook.feeFor(true), 36_700);
        assertEq(hook.feeFor(false), 16_700);
    }

    function test_hook_has_no_admin_functions() public {
        bytes[4] memory calls = [
            abi.encodeWithSignature("owner()"),
            abi.encodeWithSignature("setFee(uint24)", uint24(1)),
            abi.encodeWithSignature("transferOwnership(address)", address(1)),
            abi.encodeWithSignature("upgradeTo(address)", address(1))
        ];
        for (uint256 i; i < calls.length; ++i) {
            (bool ok,) = address(hook).call(calls[i]);
            assertFalse(ok);
        }
    }

    function test_hook_zero_addresses_revert() public {
        address a = address(FLAGS | (uint160(0xD00D) << 144));
        vm.expectRevert(CarlFeeHook.ZeroAddress.selector);
        deployCodeTo("CarlFeeHook.sol:CarlFeeHook", abi.encode(manager, address(carl), address(0)), a);
        vm.expectRevert(CarlFeeHook.ZeroAddress.selector);
        deployCodeTo("CarlFeeHook.sol:CarlFeeHook", abi.encode(manager, address(0), address(this)), a);
        vm.expectRevert(CarlFeeHook.ZeroAddress.selector);
        deployCodeTo("CarlFeeHook.sol:CarlFeeHook", abi.encode(address(0), address(carl), address(this)), a);
    }

    function test_hook_wrong_address_bits_reverts() public {
        // deployed with `new` at an ordinary address: permission bits don't match -> constructor reverts
        vm.expectRevert();
        new CarlFeeHook(manager, address(carl), address(this));
    }

    function test_hook_deploys_via_mined_create2_salt() public {
        bytes memory init = abi.encodePacked(
            type(CarlFeeHook).creationCode, abi.encode(manager, address(carl), address(this))
        );
        bytes32 h = keccak256(init);
        uint256 salt;
        address a;
        for (; salt < 400_000; ++salt) {
            a = vm.computeCreate2Address(bytes32(salt), h, address(this));
            if (uint160(a) & Hooks.ALL_HOOK_MASK == FLAGS && a.code.length == 0) break;
        }
        CarlFeeHook mined = new CarlFeeHook{salt: bytes32(salt)}(manager, address(carl), address(this));
        assertEq(address(mined), a);
    }

    // ---------------------------------------------------------------- access control

    function test_callbacks_only_pool_manager(address caller) public {
        vm.assume(caller != address(manager));
        IPoolManager.SwapParams memory sp = IPoolManager.SwapParams(true, -1 ether, TickMath.MIN_SQRT_PRICE + 1);
        vm.startPrank(caller);
        vm.expectRevert(CarlFeeHook.NotPoolManager.selector);
        hook.beforeSwap(caller, hookKey, sp, "");
        vm.expectRevert(CarlFeeHook.NotPoolManager.selector);
        hook.beforeInitialize(caller, hookKey, TickMath.getSqrtPriceAtTick(0));
        vm.stopPrank();
    }

    function test_unused_callbacks_revert() public {
        IPoolManager.ModifyLiquidityParams memory mp = IPoolManager.ModifyLiquidityParams(LOWER, UPPER, 1, 0);
        IPoolManager.SwapParams memory sp = IPoolManager.SwapParams(true, -1, TickMath.MIN_SQRT_PRICE + 1);
        vm.startPrank(address(manager));
        vm.expectRevert(CarlFeeHook.HookNotImplemented.selector);
        hook.afterInitialize(address(this), hookKey, 1, 0);
        vm.expectRevert(CarlFeeHook.HookNotImplemented.selector);
        hook.beforeAddLiquidity(address(this), hookKey, mp, "");
        vm.expectRevert(CarlFeeHook.HookNotImplemented.selector);
        hook.afterAddLiquidity(address(this), hookKey, mp, BalanceDelta.wrap(0), BalanceDelta.wrap(0), "");
        vm.expectRevert(CarlFeeHook.HookNotImplemented.selector);
        hook.beforeRemoveLiquidity(address(this), hookKey, mp, "");
        vm.expectRevert(CarlFeeHook.HookNotImplemented.selector);
        hook.afterRemoveLiquidity(address(this), hookKey, mp, BalanceDelta.wrap(0), BalanceDelta.wrap(0), "");
        vm.expectRevert(CarlFeeHook.HookNotImplemented.selector);
        hook.afterSwap(address(this), hookKey, sp, BalanceDelta.wrap(0), "");
        vm.expectRevert(CarlFeeHook.HookNotImplemented.selector);
        hook.beforeDonate(address(this), hookKey, 1, 1, "");
        vm.expectRevert(CarlFeeHook.HookNotImplemented.selector);
        hook.afterDonate(address(this), hookKey, 1, 1, "");
        vm.stopPrank();
    }

    // ---------------------------------------------------------------- pool creation rules

    function _freshHook() internal returns (CarlFeeHook h) {
        address a = address(FLAGS | (uint160(0xBEEF) << 144));
        deployCodeTo("CarlFeeHook.sol:CarlFeeHook", abi.encode(manager, address(carl), address(this)), a);
        h = CarlFeeHook(a);
    }

    function test_only_one_pool_ever() public {
        PoolKey memory k2 = hookKey;
        k2.tickSpacing = 200; // a different pool id, same hook
        vm.expectRevert();
        manager.initialize(k2, TickMath.getSqrtPriceAtTick(0));
    }

    function test_only_initializer_creates_pool(address other) public {
        vm.assume(other != address(this) && other != address(0));
        CarlFeeHook h = _freshHook();
        PoolKey memory k = _key(LPFeeLibrary.DYNAMIC_FEE_FLAG, IHooks(address(h)));
        vm.prank(other);
        vm.expectRevert();
        manager.initialize(k, TickMath.getSqrtPriceAtTick(START_TICK));
        assertFalse(h.poolCreated());
        manager.initialize(k, TickMath.getSqrtPriceAtTick(START_TICK)); // the initializer can
        assertTrue(h.poolCreated());
    }

    function test_rejects_static_fee_pool() public {
        CarlFeeHook h = _freshHook();
        vm.expectRevert();
        manager.initialize(_key(36_700, IHooks(address(h))), TickMath.getSqrtPriceAtTick(0));
    }

    function test_rejects_other_token() public {
        CarlFeeHook h = _freshHook();
        CarlToken other = new CarlToken("X", "X", address(this));
        PoolKey memory k = PoolKey(
            Currency.wrap(address(0)), Currency.wrap(address(other)), LPFeeLibrary.DYNAMIC_FEE_FLAG, SPACING, IHooks(address(h))
        );
        vm.expectRevert();
        manager.initialize(k, TickMath.getSqrtPriceAtTick(0));
    }

    function test_rejects_non_eth_pair() public {
        CarlFeeHook h = _freshHook();
        CarlToken other = new CarlToken("X", "X", address(this));
        (address a, address b) = address(other) < address(carl) ? (address(other), address(carl)) : (address(carl), address(other));
        PoolKey memory k =
            PoolKey(Currency.wrap(a), Currency.wrap(b), LPFeeLibrary.DYNAMIC_FEE_FLAG, SPACING, IHooks(address(h)));
        vm.expectRevert();
        manager.initialize(k, TickMath.getSqrtPriceAtTick(0));
    }

    // ---------------------------------------------------------------- fees: equal to plain static pools

    function testFuzz_buy_exact_in_equals_367_pool(uint256 ethIn) public {
        ethIn = bound(ethIn, 1e9, 20 ether);
        BalanceDelta a = _swap(hookKey, true, -int256(ethIn));
        BalanceDelta b = _swap(buyRefKey, true, -int256(ethIn));
        assertEq(a.amount0(), b.amount0(), "eth in");
        assertEq(a.amount1(), b.amount1(), "carl out");
    }

    function testFuzz_buy_exact_out_equals_367_pool(uint256 carlOut) public {
        carlOut = bound(carlOut, 1e9, 10 ether);
        BalanceDelta a = _swap(hookKey, true, int256(carlOut));
        BalanceDelta b = _swap(buyRefKey, true, int256(carlOut));
        assertEq(a.amount0(), b.amount0(), "eth in");
        assertEq(a.amount1(), b.amount1(), "carl out");
    }

    function testFuzz_sell_exact_in_equals_167_pool(uint256 carlIn) public {
        carlIn = bound(carlIn, 1e9, 20 ether);
        BalanceDelta a = _swap(hookKey, false, -int256(carlIn));
        BalanceDelta b = _swap(sellRefKey, false, -int256(carlIn));
        assertEq(a.amount0(), b.amount0(), "eth out");
        assertEq(a.amount1(), b.amount1(), "carl in");
    }

    function testFuzz_sell_exact_out_equals_167_pool(uint256 ethOut) public {
        ethOut = bound(ethOut, 1e9, 2 ether);
        BalanceDelta a = _swap(hookKey, false, int256(ethOut));
        BalanceDelta b = _swap(sellRefKey, false, int256(ethOut));
        assertEq(a.amount0(), b.amount0(), "eth out");
        assertEq(a.amount1(), b.amount1(), "carl in");
    }

    // ---------------------------------------------------------------- fees: where they go

    function testFuzz_buy_fee_is_367pct_of_eth_and_goes_to_lp(uint256 ethIn) public {
        ethIn = bound(ethIn, 1e12, 20 ether);
        _swap(hookKey, true, -int256(ethIn));
        BalanceDelta fees = _pokeFees(hookKey);
        uint256 expected = ethIn * 36_700 / 1_000_000;
        // the LP's share is the fee minus at most a few wei of rounding (fee growth is per unit of liquidity)
        assertApproxEqAbs(uint256(int256(fees.amount0())), expected, 2, "eth fee");
        assertEq(fees.amount1(), 0, "no carl fee on buys");
    }

    function testFuzz_sell_fee_is_167pct_of_carl_and_goes_to_lp(uint256 carlIn) public {
        carlIn = bound(carlIn, 1e12, 20 ether);
        _swap(hookKey, false, -int256(carlIn));
        BalanceDelta fees = _pokeFees(hookKey);
        uint256 expected = carlIn * 16_700 / 1_000_000;
        assertApproxEqAbs(uint256(int256(fees.amount1())), expected, 2, "carl fee");
        assertEq(fees.amount0(), 0, "no eth fee on sells");
    }

    function testFuzz_fees_over_many_trades(uint256 seed) public {
        uint256 ethInTotal;
        uint256 carlInTotal;
        for (uint256 i; i < 10; ++i) {
            seed = uint256(keccak256(abi.encode(seed, i)));
            bool buy = seed & 1 == 0;
            uint256 amt = bound(seed >> 8, 1e12, 2 ether);
            BalanceDelta d = _swap(hookKey, buy, -int256(amt));
            if (buy) ethInTotal += uint256(int256(-d.amount0()));
            else carlInTotal += uint256(int256(-d.amount1()));
        }
        BalanceDelta fees = _pokeFees(hookKey);
        assertApproxEqAbs(uint256(int256(fees.amount0())), ethInTotal * 36_700 / 1_000_000, 20, "eth fees");
        assertApproxEqAbs(uint256(int256(fees.amount1())), carlInTotal * 16_700 / 1_000_000, 20, "carl fees");
    }

    function test_hook_never_holds_funds() public {
        _swap(hookKey, true, -1 ether);
        _swap(hookKey, false, -1 ether);
        assertEq(address(hook).balance, 0);
        assertEq(carl.balanceOf(address(hook)), 0);
    }
}
