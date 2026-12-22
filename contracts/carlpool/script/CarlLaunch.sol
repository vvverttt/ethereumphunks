// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {IPoolManager} from "v4-core/interfaces/IPoolManager.sol";
import {IHooks} from "v4-core/interfaces/IHooks.sol";
import {Hooks} from "v4-core/libraries/Hooks.sol";
import {LPFeeLibrary} from "v4-core/libraries/LPFeeLibrary.sol";
import {TickMath} from "v4-core/libraries/TickMath.sol";
import {FullMath} from "v4-core/libraries/FullMath.sol";
import {PoolKey} from "v4-core/types/PoolKey.sol";
import {Currency} from "v4-core/types/Currency.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

import {CarlToken} from "../src/CarlToken.sol";
import {CarlFeeHook} from "../src/CarlFeeHook.sol";

interface IPermit2Approve {
    function approve(address token, address spender, uint160 amount, uint48 expiration) external;
}

interface IPositionManagerLite {
    function modifyLiquidities(bytes calldata unlockData, uint256 deadline) external payable;
    function nextTokenId() external view returns (uint256);
    function ownerOf(uint256 id) external view returns (address);
    function getPositionLiquidity(uint256 tokenId) external view returns (uint128);
}

/// Everything the CARL launch needs, in one place, so the deploy script, the launch-batch script and the
/// fork rehearsal all build exactly the same addresses and calldata.
///
/// Flow:
///   1. anyone deploys CarlToken + CarlFeeHook through the standard CREATE2 deployer (no privileges involved:
///      all 367 CARL go to OWNER, the hook's initializer is OWNER, nothing else is configurable)
///   2. OWNER (the Safe) runs ONE batch: approve CARL to Permit2, Permit2-approve the PositionManager,
///      PoolManager.initialize (must come from OWNER, the hook checks it), mint the full-range position
///      to OWNER with ETH attached; leftover ETH is swept back to OWNER.
///   3. later, OWNER collects fees with collectCalls (the LP NFT stays with OWNER).
library CarlLaunch {
    IPoolManager internal constant POOL_MANAGER = IPoolManager(0x000000000004444c5dc75cB358380D2e3dE08A90);
    address internal constant POSITION_MANAGER = 0xbD216513d74C8cf14cf4747E6AaA6420FF64ee9e;
    address internal constant PERMIT2 = 0x000000000022D473030F116dDEE9F6B43aC78BA3;
    address internal constant CREATE2_DEPLOYER = 0x4e59b44847b379578588920cA78FbF26c0B4956C;

    uint160 internal constant HOOK_FLAGS = uint160(Hooks.BEFORE_INITIALIZE_FLAG | Hooks.BEFORE_SWAP_FLAG);
    int24 internal constant TICK_SPACING = 60;
    int24 internal constant TICK_LOWER = -887220; // full range for spacing 60
    int24 internal constant TICK_UPPER = 887220;
    bytes32 internal constant TOKEN_SALT = keccak256("CARL token v1");

    // PositionManager action codes (v4-periphery Actions.sol)
    uint8 internal constant DECREASE_LIQUIDITY = 0x01;
    uint8 internal constant MINT_POSITION = 0x02;
    uint8 internal constant SETTLE_PAIR = 0x0d;
    uint8 internal constant TAKE_PAIR = 0x11;
    uint8 internal constant SWEEP = 0x14;

    struct Call {
        address to;
        uint256 value;
        bytes data;
        string label;
    }

    // ---------------------------------------------------------------- addresses

    function create2Address(bytes32 salt, bytes32 initHash) internal pure returns (address) {
        return address(uint160(uint256(keccak256(abi.encodePacked(bytes1(0xff), CREATE2_DEPLOYER, salt, initHash)))));
    }

    function tokenInitCode(string memory name, string memory symbol, address owner) internal pure returns (bytes memory) {
        return abi.encodePacked(type(CarlToken).creationCode, abi.encode(name, symbol, owner));
    }

    function tokenAddress(string memory name, string memory symbol, address owner) internal pure returns (address) {
        return create2Address(TOKEN_SALT, keccak256(tokenInitCode(name, symbol, owner)));
    }

    function hookInitCode(address carl, address owner) internal pure returns (bytes memory) {
        return abi.encodePacked(type(CarlFeeHook).creationCode, abi.encode(POOL_MANAGER, carl, owner));
    }

    /// First salt whose CREATE2 address carries exactly the hook's two permission bits.
    function mineHookSalt(address carl, address owner) internal pure returns (bytes32 salt, address hook) {
        bytes32 h = keccak256(hookInitCode(carl, owner));
        for (uint256 i; i < 2_000_000; ++i) {
            hook = create2Address(bytes32(i), h);
            if (uint160(hook) & Hooks.ALL_HOOK_MASK == HOOK_FLAGS) return (bytes32(i), hook);
        }
        revert("no salt");
    }

    function poolKey(address carl, address hook) internal pure returns (PoolKey memory) {
        return PoolKey({
            currency0: Currency.wrap(address(0)),
            currency1: Currency.wrap(carl),
            fee: LPFeeLibrary.DYNAMIC_FEE_FLAG,
            tickSpacing: TICK_SPACING,
            hooks: IHooks(hook)
        });
    }

    // ---------------------------------------------------------------- price + liquidity

    /// Opening price so that ethAmount and carlAmount go in together at full range (CARL per ETH = carl/eth).
    function sqrtPriceFor(uint256 ethAmount, uint256 carlAmount) internal pure returns (uint160) {
        return uint160(Math.sqrt(FullMath.mulDiv(carlAmount, 1 << 192, ethAmount)));
    }

    /// Full-range liquidity that needs at most ethAmount ETH and carlAmount CARL at sqrtP (a hair under, so the
    /// PositionManager's round-up never exceeds the caps).
    function liquidityFor(uint160 sqrtP, uint256 ethAmount, uint256 carlAmount) internal pure returns (uint128) {
        uint256 q96 = 1 << 96;
        uint256 a = TickMath.getSqrtPriceAtTick(TICK_LOWER);
        uint256 b = TickMath.getSqrtPriceAtTick(TICK_UPPER);
        uint256 l0 = FullMath.mulDiv(ethAmount, FullMath.mulDiv(sqrtP, b, q96), b - sqrtP);
        uint256 l1 = FullMath.mulDiv(carlAmount, q96, sqrtP - a);
        uint256 l = l0 < l1 ? l0 : l1;
        l = l - l / 1e7 - 1;
        require(l <= type(uint128).max, "liquidity");
        return uint128(l);
    }

    // ---------------------------------------------------------------- calls

    /// The owner's one launch batch (4 calls). Run it as ONE Safe transaction: initialize and the first
    /// liquidity must land together, otherwise someone can push the empty pool's price in between (the caps
    /// below then make the mint revert, so nothing is lost, but the launch would have to be redone).
    function launchCalls(
        address carl,
        address hook,
        address owner,
        uint256 ethAmount,
        uint256 carlAmount,
        uint256 deadline
    ) internal pure returns (Call[] memory calls) {
        PoolKey memory key = poolKey(carl, hook);
        uint160 sqrtP = sqrtPriceFor(ethAmount, carlAmount);
        uint128 liq = liquidityFor(sqrtP, ethAmount, carlAmount);

        calls = new Call[](4);
        calls[0] = Call(carl, 0, abi.encodeCall(IERC20.approve, (PERMIT2, carlAmount)), "CARL approve Permit2");
        calls[1] = Call(
            PERMIT2,
            0,
            abi.encodeCall(IPermit2Approve.approve, (carl, POSITION_MANAGER, uint160(carlAmount), uint48(deadline))),
            "Permit2 approve PositionManager"
        );
        calls[2] = Call(
            address(POOL_MANAGER), 0, abi.encodeCall(IPoolManager.initialize, (key, sqrtP)), "PoolManager initialize"
        );

        bytes memory actions = abi.encodePacked(MINT_POSITION, SETTLE_PAIR, SWEEP);
        bytes[] memory params = new bytes[](3);
        params[0] = abi.encode(
            key, TICK_LOWER, TICK_UPPER, uint256(liq), uint128(ethAmount), uint128(carlAmount), owner, bytes("")
        );
        params[1] = abi.encode(key.currency0, key.currency1);
        params[2] = abi.encode(key.currency0, owner); // unused ETH back to the owner
        calls[3] = Call(
            POSITION_MANAGER,
            ethAmount,
            abi.encodeCall(IPositionManagerLite.modifyLiquidities, (abi.encode(actions, params), deadline)),
            "PositionManager mint full-range position"
        );
    }

    /// Collect the position's fees (ETH from buys, CARL from sells) to the owner; liquidity untouched.
    function collectCall(address carl, uint256 tokenId, address owner, uint256 deadline)
        internal
        pure
        returns (Call memory)
    {
        bytes memory actions = abi.encodePacked(DECREASE_LIQUIDITY, TAKE_PAIR);
        bytes[] memory params = new bytes[](2);
        params[0] = abi.encode(tokenId, uint256(0), uint128(0), uint128(0), bytes(""));
        params[1] = abi.encode(Currency.wrap(address(0)), Currency.wrap(carl), owner);
        return Call(
            POSITION_MANAGER,
            0,
            abi.encodeCall(IPositionManagerLite.modifyLiquidities, (abi.encode(actions, params), deadline)),
            "PositionManager collect fees"
        );
    }
}
