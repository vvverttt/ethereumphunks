// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Test} from "forge-std/Test.sol";
import {IPoolManager} from "v4-core/interfaces/IPoolManager.sol";
import {StateLibrary} from "v4-core/libraries/StateLibrary.sol";
import {TickMath} from "v4-core/libraries/TickMath.sol";
import {PoolKey} from "v4-core/types/PoolKey.sol";
import {PoolIdLibrary} from "v4-core/types/PoolId.sol";
import {PoolSwapTest} from "v4-core/test/PoolSwapTest.sol";

import {CarlLaunch, IPositionManagerLite} from "../script/CarlLaunch.sol";
import {CarlToken} from "../src/CarlToken.sol";
import {CarlFeeHook} from "../src/CarlFeeHook.sol";

/// The whole launch, rehearsed on a mainnet fork against the REAL PoolManager, PositionManager and Permit2,
/// with the exact calldata the Safe will sign (CarlLaunch.launchCalls / collectCall).
/// Run: FORK_URL=https://eth.drpc.org FOUNDRY_PROFILE=carlpool forge test --match-contract CarlLaunchFork -vv
contract CarlLaunchForkTest is Test {
    using StateLibrary for IPoolManager;
    using PoolIdLibrary for PoolKey;

    IPositionManagerLite constant POSM = IPositionManagerLite(CarlLaunch.POSITION_MANAGER);
    uint256 constant POOL_ETH = 20 ether;
    uint256 constant POOL_CARL = 67 ether;

    address owner = makeAddr("carlSafe");
    address buyer = makeAddr("buyer");
    CarlToken carl;
    CarlFeeHook hook;
    PoolKey key;
    PoolSwapTest router;
    bool forked;

    function setUp() public {
        string memory url = vm.envOr("FORK_URL", string(""));
        if (bytes(url).length == 0) return;
        vm.createSelectFork(url);
        forked = true;

        // deploy exactly as DeployCarl.s.sol does, from a random wallet
        address deployer = makeAddr("anyDeployer");
        address t = CarlLaunch.tokenAddress("Carl", "CARL", owner);
        (bytes32 salt, address h) = CarlLaunch.mineHookSalt(t, owner);
        vm.startPrank(deployer);
        (bool ok1,) = CarlLaunch.CREATE2_DEPLOYER.call(
            abi.encodePacked(CarlLaunch.TOKEN_SALT, CarlLaunch.tokenInitCode("Carl", "CARL", owner))
        );
        (bool ok2,) = CarlLaunch.CREATE2_DEPLOYER.call(abi.encodePacked(salt, CarlLaunch.hookInitCode(t, owner)));
        vm.stopPrank();
        assertTrue(ok1 && ok2, "deploys");
        carl = CarlToken(t);
        hook = CarlFeeHook(h);
        key = CarlLaunch.poolKey(t, h);
        router = new PoolSwapTest(CarlLaunch.POOL_MANAGER);

        assertEq(carl.balanceOf(owner), 367 ether, "all 367 to owner");
        assertEq(carl.balanceOf(deployer), 0, "deployer gets nothing");
        assertEq(hook.initializer(), owner);
        vm.deal(owner, 30 ether);
        vm.deal(buyer, 10 ether);
    }

    function _launch() internal returns (uint256 tokenId) {
        tokenId = POSM.nextTokenId();
        CarlLaunch.Call[] memory calls =
            CarlLaunch.launchCalls(address(carl), address(hook), owner, POOL_ETH, POOL_CARL, block.timestamp + 1 days);
        for (uint256 i; i < calls.length; ++i) {
            vm.prank(owner);
            (bool ok, bytes memory ret) = calls[i].to.call{value: calls[i].value}(calls[i].data);
            if (!ok) assembly { revert(add(ret, 32), mload(ret)) }
        }
    }

    function _swap(address who, bool buy, uint256 amountIn) internal {
        vm.startPrank(who);
        if (!buy) carl.approve(address(router), amountIn);
        router.swap{value: buy ? amountIn : 0}(
            key,
            IPoolManager.SwapParams({
                zeroForOne: buy,
                amountSpecified: -int256(amountIn),
                sqrtPriceLimitX96: buy ? TickMath.MIN_SQRT_PRICE + 1 : TickMath.MAX_SQRT_PRICE - 1
            }),
            PoolSwapTest.TestSettings({takeClaims: false, settleUsingBurn: false}),
            ""
        );
        vm.stopPrank();
    }

    function test_launch_batch_on_real_v4() public {
        if (!forked) return;
        uint256 ethBefore = owner.balance;
        uint256 tokenId = _launch();

        // pool opened at the intended price, position owned by the owner
        (uint160 sqrtP,,,) = CarlLaunch.POOL_MANAGER.getSlot0(key.toId());
        assertEq(sqrtP, CarlLaunch.sqrtPriceFor(POOL_ETH, POOL_CARL), "opening price");
        assertTrue(hook.poolCreated());
        assertEq(POSM.ownerOf(tokenId), owner, "LP NFT to owner");
        assertGt(POSM.getPositionLiquidity(tokenId), 0);

        // what went in: ~20 ETH and ~67 CARL (a hair under), 300 CARL left with the owner for the turtles
        uint256 ethIn = ethBefore - owner.balance;
        uint256 carlIn = 367 ether - carl.balanceOf(owner);
        assertApproxEqRel(ethIn, POOL_ETH, 1e11, "ETH in");   // within 0.00001%
        assertApproxEqRel(carlIn, POOL_CARL, 1e11, "CARL in");
        assertLe(ethIn, POOL_ETH);
        assertLe(carlIn, POOL_CARL);
        assertGe(carl.balanceOf(owner), 300 ether, "turtle backing stays with owner");
        assertEq(address(POSM).balance, 0, "no ETH left in PositionManager");
        assertEq(carl.balanceOf(address(POSM)), 0, "no CARL left in PositionManager");

        // trade, then collect: the owner (only LP) gets 3.67% of buys in ETH, 1.67% of sells in CARL
        _swap(buyer, true, 1 ether);
        uint256 got = carl.balanceOf(buyer);
        assertGt(got, 0);
        _swap(buyer, false, got / 2);

        uint256 e0 = owner.balance;
        uint256 c0 = carl.balanceOf(owner);
        CarlLaunch.Call memory c = CarlLaunch.collectCall(address(carl), tokenId, owner, block.timestamp + 1 days);
        vm.prank(owner);
        (bool ok,) = c.to.call(c.data);
        assertTrue(ok, "collect");
        uint256 feeEth = owner.balance - e0;
        uint256 feeCarl = carl.balanceOf(owner) - c0;
        emit log_named_decimal_uint("ETH fees from a 1 ETH buy", feeEth, 18);
        emit log_named_decimal_uint("CARL fees from selling", feeCarl, 18);
        assertApproxEqAbs(feeEth, 0.0367 ether, 10, "3.67% of the buy, in ETH");
        assertApproxEqAbs(feeCarl, (got / 2) * 167 / 10_000, 10, "1.67% of the sell, in CARL");
        assertGt(POSM.getPositionLiquidity(tokenId), 0, "liquidity untouched by collecting");
    }

    function test_nobody_else_can_open_the_pool() public {
        if (!forked) return;
        uint160 p = CarlLaunch.sqrtPriceFor(POOL_ETH, POOL_CARL);
        vm.prank(buyer);
        vm.expectRevert();
        CarlLaunch.POOL_MANAGER.initialize(key, p);
        // and not through the PositionManager either (sender to the hook would be the PositionManager)
        // (PositionManager.initializePool swallows the revert and returns type(int24).max, so check the state)
        vm.prank(buyer);
        (bool ok, bytes memory ret) = CarlLaunch.POSITION_MANAGER.call(
            abi.encodeWithSignature("initializePool((address,address,uint24,int24,address),uint160)", key, p)
        );
        if (ok) assertEq(abi.decode(ret, (int24)), type(int24).max, "initializePool reported failure");
        assertFalse(hook.poolCreated());
        (uint160 sqrtP,,,) = CarlLaunch.POOL_MANAGER.getSlot0(key.toId());
        assertEq(sqrtP, 0, "pool still not created");
    }

    function test_launch_runs_once() public {
        if (!forked) return;
        _launch();
        CarlLaunch.Call[] memory calls =
            CarlLaunch.launchCalls(address(carl), address(hook), owner, POOL_ETH, POOL_CARL, block.timestamp + 1 days);
        vm.prank(owner);
        (bool ok,) = calls[2].to.call(calls[2].data);
        assertFalse(ok, "second initialize refused");
    }

    /// Why the launch must be ONE batch: if initialize and the mint were separate transactions, someone could
    /// push the empty pool's price in between. The mint's amount caps then make it revert (no loss), but the
    /// launch would be stuck until the price is pushed back.
    function test_split_launch_is_griefable_but_loses_nothing() public {
        if (!forked) return;
        CarlLaunch.Call[] memory calls =
            CarlLaunch.launchCalls(address(carl), address(hook), owner, POOL_ETH, POOL_CARL, block.timestamp + 1 days);
        for (uint256 i; i < 3; ++i) {
            vm.prank(owner);
            (bool ok,) = calls[i].to.call(calls[i].data);
            assertTrue(ok);
        }
        // attacker moves the empty pool's price for free
        vm.prank(buyer);
        router.swap{value: 1}(
            key,
            IPoolManager.SwapParams({zeroForOne: true, amountSpecified: -1, sqrtPriceLimitX96: TickMath.getSqrtPriceAtTick(0)}),
            PoolSwapTest.TestSettings({takeClaims: false, settleUsingBurn: false}),
            ""
        );
        (uint160 moved,,,) = CarlLaunch.POOL_MANAGER.getSlot0(key.toId());
        assertTrue(moved != CarlLaunch.sqrtPriceFor(POOL_ETH, POOL_CARL), "price moved");
        uint256 ethBefore = owner.balance;
        vm.prank(owner);
        (bool minted,) = calls[3].to.call{value: calls[3].value}(calls[3].data);
        assertFalse(minted, "mint refused at the wrong price");
        assertEq(owner.balance, ethBefore, "nothing lost");
        assertEq(carl.balanceOf(owner), 367 ether, "nothing lost");
    }
}
