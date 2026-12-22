// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Script, console2} from "forge-std/Script.sol";
import {Currency} from "v4-core/types/Currency.sol";
import {CarlLaunch} from "./CarlLaunch.sol";
import {CarlToken} from "../src/CarlToken.sol";
import {CarlFeeHook} from "../src/CarlFeeHook.sol";

/// Step 1: deploy CarlToken (all 367 to CARL_OWNER) and CarlFeeHook (initializer = CARL_OWNER) through the
/// standard CREATE2 deployer. Any wallet can pay for this: neither contract gives the deployer anything.
///
/// Dry run (no transactions, prints the addresses):
///   CARL_OWNER=0x... FOUNDRY_PROFILE=carlpool forge script carlpool/script/DeployCarl.s.sol --fork-url https://eth.drpc.org
/// Real deploy ONLY on the user's go: add --broadcast and a signer (e.g. --ledger or --interactives 1).
contract DeployCarl is Script {
    function run() external {
        address owner = vm.envAddress("CARL_OWNER");
        string memory name = vm.envOr("CARL_NAME", string("Carl"));
        string memory symbol = vm.envOr("CARL_SYMBOL", string("CARL"));

        require(CarlLaunch.CREATE2_DEPLOYER.code.length > 0, "no CREATE2 deployer on this chain");
        require(address(CarlLaunch.POOL_MANAGER).code.length > 0, "no PoolManager on this chain");

        bytes memory tokenCode = CarlLaunch.tokenInitCode(name, symbol, owner);
        address token = CarlLaunch.tokenAddress(name, symbol, owner);
        (bytes32 hookSalt, address hook) = CarlLaunch.mineHookSalt(token, owner);
        bytes memory hookCode = CarlLaunch.hookInitCode(token, owner);

        console2.log("owner (gets 367 CARL, creates the pool):", owner);
        console2.log("token:", token);
        console2.log("hook :", hook);
        console2.log("hook salt:", uint256(hookSalt));

        vm.startBroadcast();
        if (token.code.length == 0) {
            (bool ok,) = CarlLaunch.CREATE2_DEPLOYER.call(abi.encodePacked(CarlLaunch.TOKEN_SALT, tokenCode));
            require(ok && token.code.length > 0, "token deploy failed");
        } else {
            console2.log("token already deployed, skipping");
        }
        if (hook.code.length == 0) {
            (bool ok,) = CarlLaunch.CREATE2_DEPLOYER.call(abi.encodePacked(hookSalt, hookCode));
            require(ok && hook.code.length > 0, "hook deploy failed");
        } else {
            console2.log("hook already deployed, skipping");
        }
        vm.stopBroadcast();

        // checks: what landed is what we meant
        CarlToken t = CarlToken(token);
        CarlFeeHook k = CarlFeeHook(hook);
        require(t.totalSupply() == 367 ether && t.balanceOf(owner) == 367 ether, "token supply/owner");
        require(keccak256(bytes(t.symbol())) == keccak256(bytes(symbol)), "symbol");
        require(k.initializer() == owner, "hook initializer");
        require(Currency.unwrap(k.carl()) == token, "hook token");
        require(address(k.poolManager()) == address(CarlLaunch.POOL_MANAGER), "hook pool manager");
        require(!k.poolCreated(), "pool already created");
        console2.log("checks OK");
    }
}
