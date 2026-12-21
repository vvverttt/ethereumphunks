// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Test} from "forge-std/Test.sol";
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

/// Rehearsal on a mainnet fork against the REAL Uniswap v4 PoolManager, deploying the hook the way it would be
/// deployed for real: through the standard CREATE2 deployer, at a mined salt.
/// Run: FORK_URL=https://eth.drpc.org FOUNDRY_PROFILE=carlpool forge test --match-contract Fork -vv
contract CarlFeeHookForkTest is Test {
    IPoolManager constant PM = IPoolManager(0x000000000004444c5dc75cB358380D2e3dE08A90);
    address constant CREATE2_DEPLOYER = 0x4e59b44847b379578588920cA78FbF26c0B4956C;
    uint160 constant FLAGS = uint160(Hooks.BEFORE_INITIALIZE_FLAG | Hooks.BEFORE_SWAP_FLAG);
    address constant MULTISIG = address(0x5AFE); // stands in for the multisig that creates the pool and holds the LP

    receive() external payable {}

    function test_fork_real_pool_manager() public {
        string memory url = vm.envOr("FORK_URL", string(""));
        if (bytes(url).length == 0) return; // skipped without a fork URL
        vm.createSelectFork(url);
        assertGt(address(PM).code.length, 0, "pool manager");
        assertGt(CREATE2_DEPLOYER.code.length, 0, "create2 deployer");

        CarlToken carl = new CarlToken("Carl", "CARL", address(this));

        bytes memory init = abi.encodePacked(type(CarlFeeHook).creationCode, abi.encode(PM, address(carl), MULTISIG));
        bytes32 h = keccak256(init);
        uint256 salt;
        address predicted;
        for (; salt < 1_000_000; ++salt) {
            predicted = vm.computeCreate2Address(bytes32(salt), h, CREATE2_DEPLOYER);
            if (uint160(predicted) & Hooks.ALL_HOOK_MASK == FLAGS && predicted.code.length == 0) break;
        }
        (bool ok,) = CREATE2_DEPLOYER.call(abi.encodePacked(bytes32(salt), init));
        assertTrue(ok, "create2 deploy");
        CarlFeeHook hook = CarlFeeHook(predicted);
        assertEq(hook.initializer(), MULTISIG);
        emit log_named_uint("mined salt", salt);
        emit log_named_address("hook", predicted);

        PoolKey memory key = PoolKey(
            Currency.wrap(address(0)), Currency.wrap(address(carl)), LPFeeLibrary.DYNAMIC_FEE_FLAG, 60, IHooks(predicted)
        );
        uint160 p = TickMath.getSqrtPriceAtTick(12060);

        // someone else can't create the pool first
        vm.expectRevert();
        PM.initialize(key, p);

        PoolSwapTest swapRouter = new PoolSwapTest(PM);
        PoolModifyLiquidityTest lpRouter = new PoolModifyLiquidityTest(PM);

        carl.transfer(MULTISIG, 67 ether);
        vm.deal(MULTISIG, 100 ether);
        vm.startPrank(MULTISIG);
        PM.initialize(key, p);
        carl.approve(address(lpRouter), type(uint256).max);
        lpRouter.modifyLiquidity{value: 100 ether}(
            key, IPoolManager.ModifyLiquidityParams(-887220, 887220, 30 ether, 0), ""
        );
        vm.stopPrank();
        assertTrue(hook.poolCreated());

        carl.approve(address(swapRouter), type(uint256).max);
        vm.deal(address(this), 10 ether);
        // buy with 1 ETH, sell 1 CARL
        BalanceDelta b = swapRouter.swap{value: 1 ether}(
            key, IPoolManager.SwapParams(true, -1 ether, TickMath.MIN_SQRT_PRICE + 1), PoolSwapTest.TestSettings(false, false), ""
        );
        BalanceDelta s = swapRouter.swap(
            key, IPoolManager.SwapParams(false, -1 ether, TickMath.MAX_SQRT_PRICE - 1), PoolSwapTest.TestSettings(false, false), ""
        );
        emit log_named_decimal_int("buy: ETH in", b.amount0(), 18);
        emit log_named_decimal_int("buy: CARL out", b.amount1(), 18);
        emit log_named_decimal_int("sell: CARL in", s.amount1(), 18);
        emit log_named_decimal_int("sell: ETH out", s.amount0(), 18);

        vm.prank(MULTISIG);
        BalanceDelta fees = lpRouter.modifyLiquidity(key, IPoolManager.ModifyLiquidityParams(-887220, 887220, 0, 0), "");
        emit log_named_decimal_int("LP fees ETH", fees.amount0(), 18);
        emit log_named_decimal_int("LP fees CARL", fees.amount1(), 18);
        // the real PoolManager may charge a protocol fee if governance has set one for this pool; none is set on a new pool
        assertApproxEqAbs(uint256(int256(fees.amount0())), 0.0367 ether, 2, "3.67% of 1 ETH");
        assertApproxEqAbs(uint256(int256(fees.amount1())), 0.0167 ether, 2, "1.67% of 1 CARL");
        assertEq(address(hook).balance, 0);
        assertEq(carl.balanceOf(predicted), 0);
    }
}
