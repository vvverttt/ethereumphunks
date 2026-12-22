// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Script, console2} from "forge-std/Script.sol";
import {StateLibrary} from "v4-core/libraries/StateLibrary.sol";
import {IPoolManager} from "v4-core/interfaces/IPoolManager.sol";
import {PoolIdLibrary} from "v4-core/types/PoolId.sol";
import {PoolKey} from "v4-core/types/PoolKey.sol";
import {CarlLaunch, IPositionManagerLite} from "./CarlLaunch.sol";
import {CarlToken} from "../src/CarlToken.sol";

/// Step 2 (after the sale, once the pool's ETH is known): writes the owner's ONE launch batch as a Safe
/// Transaction Builder file, then rehearses it on the fork as the owner (nothing is sent).
///
///   CARL_OWNER=0x... POOL_ETH_WEI=20000000000000000000 FOUNDRY_PROFILE=carlpool \
///     forge script carlpool/script/BuildCarlLaunch.s.sol --fork-url https://eth.drpc.org
///
/// Optional: POOL_CARL_WEI (default 67 CARL), CARL_NAME/CARL_SYMBOL (must match the deploy),
/// LAUNCH_DEADLINE (unix seconds, default now + 7 days: the batch and the Permit2 approval expire then).
/// Output: carlpool/launch/carl-pool-launch.safe.json (import in Safe -> Apps -> Transaction Builder).
contract BuildCarlLaunch is Script {
    using StateLibrary for IPoolManager;
    using PoolIdLibrary for PoolKey;

    function run() external {
        address owner = vm.envAddress("CARL_OWNER");
        string memory name = vm.envOr("CARL_NAME", string("Carl"));
        string memory symbol = vm.envOr("CARL_SYMBOL", string("CARL"));
        uint256 ethAmount = vm.envUint("POOL_ETH_WEI");
        uint256 carlAmount = vm.envOr("POOL_CARL_WEI", uint256(67 ether));
        uint256 deadline = vm.envOr("LAUNCH_DEADLINE", block.timestamp + 7 days);

        address token = CarlLaunch.tokenAddress(name, symbol, owner);
        (, address hook) = CarlLaunch.mineHookSalt(token, owner);
        require(token.code.length > 0 && hook.code.length > 0, "deploy token + hook first (DeployCarl.s.sol)");

        CarlLaunch.Call[] memory calls = CarlLaunch.launchCalls(token, hook, owner, ethAmount, carlAmount, deadline);
        _writeSafeJson(calls, ethAmount, carlAmount);

        // price summary
        console2.log("token:", token);
        console2.log("hook :", hook);
        console2.log("pool ETH (wei):", ethAmount);
        console2.log("pool CARL (wei):", carlAmount);
        console2.log("opening price, wei of ETH per 1 CARL:", ethAmount * 1e18 / carlAmount);
        console2.log("opening market cap of all 367, wei:", ethAmount * 367 ether / carlAmount);

        // rehearsal as the owner (state is the fork's; funds topped up only for the rehearsal if short)
        if (owner.balance < ethAmount) {
            console2.log("REHEARSAL NOTE: owner has less ETH than POOL_ETH_WEI; topping up on the fork only");
            vm.deal(owner, ethAmount + 1 ether);
        }
        require(CarlToken(token).balanceOf(owner) >= carlAmount, "owner lacks the pool's CARL");
        uint256 tokenId = IPositionManagerLite(CarlLaunch.POSITION_MANAGER).nextTokenId();
        for (uint256 i; i < calls.length; ++i) {
            vm.prank(owner);
            (bool ok, bytes memory ret) = calls[i].to.call{value: calls[i].value}(calls[i].data);
            if (!ok) {
                console2.log("REHEARSAL FAILED at call", i, calls[i].label);
                assembly { revert(add(ret, 32), mload(ret)) }
            }
        }
        PoolKey memory key = CarlLaunch.poolKey(token, hook);
        (uint160 sqrtP,,,) = CarlLaunch.POOL_MANAGER.getSlot0(key.toId());
        require(sqrtP == CarlLaunch.sqrtPriceFor(ethAmount, carlAmount), "price");
        require(IPositionManagerLite(CarlLaunch.POSITION_MANAGER).ownerOf(tokenId) == owner, "LP NFT owner");
        console2.log("rehearsal OK, LP NFT id would be:", tokenId);
    }

    function _writeSafeJson(CarlLaunch.Call[] memory calls, uint256 ethAmount, uint256 carlAmount) internal {
        string memory txs;
        for (uint256 i; i < calls.length; ++i) {
            txs = string.concat(
                txs,
                i == 0 ? "" : ",",
                '{"to":"', vm.toString(calls[i].to),
                '","value":"', vm.toString(calls[i].value),
                '","data":"', vm.toString(calls[i].data),
                '","contractMethod":null,"contractInputsValues":null}'
            );
        }
        string memory json = string.concat(
            '{"version":"1.0","chainId":"1","createdAt":', vm.toString(block.timestamp * 1000),
            ',"meta":{"name":"CARL pool launch","description":"Approve CARL to Permit2, approve PositionManager, initialize the ETH/CARL v4 pool (CarlFeeHook), add ',
            vm.toString(ethAmount), ' wei ETH + ', vm.toString(carlAmount),
            ' wei CARL full range. Run as ONE batch."},"transactions":[', txs, "]}"
        );
        vm.writeFile("carlpool/launch/carl-pool-launch.safe.json", json);
        console2.log("wrote carlpool/launch/carl-pool-launch.safe.json");
    }
}
