// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Test.sol";
import {EtherPhunksAuctionHouseV2} from "../contracts/V2MainnetUpgrade/EtherPhunksAuctionHouseV2.sol";
import {EtherPhunksAuctionHouseV6} from "../contracts/V2MainnetUpgrade/EtherPhunksAuctionHouseV6.sol";
import {EtherPhunksAuctionHouseV7} from "../contracts/V2MainnetUpgrade/EtherPhunksAuctionHouseV7.sol";
import {EtherPhunksAuctionHouseV8} from "../contracts/V2MainnetUpgrade/EtherPhunksAuctionHouseV8.sol";
import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";

/// Bidder wallets with code (what an EIP-7702 delegation looks like to the auction).
contract RevertOnRefund { receive() external payable { revert("no refunds"); } }
contract BurnOnRefund { receive() external payable { while (true) {} } }
contract BombOnRefund {
    // returns 1 MB of data: copying it into memory costs far more gas than a block has
    fallback() external payable {
        assembly { return(0, 1000000) }
    }
}

contract AuctionV8Test is Test {
    EtherPhunksAuctionHouseV7 v7;
    EtherPhunksAuctionHouseV8 v8;
    address owner = address(0xA0);
    address payable treasury = payable(address(0x7EA5));
    address alice = address(0xA11CE);
    address bob = address(0xB0B);
    address attacker = address(0xA77AC);
    bytes32 constant ITEM = keccak256("item-1");

    function setUp() public {
        vm.roll(1_000);                       // past the ethscriptions 5-block transfer cooldown
        vm.startPrank(owner);
        v7 = EtherPhunksAuctionHouseV7(payable(address(new ERC1967Proxy(address(new EtherPhunksAuctionHouseV7()),
            abi.encodeCall(EtherPhunksAuctionHouseV2.initialize, (86400, 300, 5, 0.1 ether, address(0), treasury))))));
        v8 = EtherPhunksAuctionHouseV8(payable(address(new ERC1967Proxy(address(new EtherPhunksAuctionHouseV8()),
            abi.encodeCall(EtherPhunksAuctionHouseV2.initialize, (86400, 300, 5, 0.1 ether, address(0), treasury))))));
        vm.stopPrank();
        vm.deal(alice, 1000 ether);
        vm.deal(bob, 1000 ether);
        vm.deal(attacker, 1000 ether);
        _start(address(v7));
        _start(address(v8));
    }

    function _start(address house) internal {
        vm.prank(owner);
        (bool ok, ) = house.call(abi.encodePacked(ITEM));             // owner deposit via fallback
        require(ok, "deposit");
        EtherPhunksAuctionHouseV2(payable(house)).settleAndCreate();
    }

    function _bid(address house, address who, uint256 amount) internal returns (bool ok) {
        vm.prank(who, who);                                            // tx.origin == sender: 7702 wallets pass
        (ok, ) = house.call{value: amount, gas: 1_000_000}(abi.encodeWithSignature("createBid()"));
    }

    // ───────────── the bug on the live code, then the fix ─────────────

    function _attackPair(bytes memory code) internal {
        vm.etch(attacker, code);
        assertTrue(_bid(address(v7), attacker, 0.1 ether));
        assertTrue(_bid(address(v8), attacker, 0.1 ether));
        assertFalse(_bid(address(v7), alice, 1 ether), "V7: every outbid fails");
        assertTrue(_bid(address(v8), alice, 1 ether), "V8: outbid goes through");
        assertEq(v8.pendingReturns(attacker), 0.1 ether, "V8: attacker's refund waits for withdraw");
        (, uint256 amount,,, address bidder,,) = v8.auction();
        assertEq(bidder, alice);
        assertEq(amount, 1 ether);
    }

    function test_reverting_bidder_cannot_block_outbids() public {
        // V7 escrowed a plain revert already; V8 must too.
        vm.etch(attacker, type(RevertOnRefund).runtimeCode);
        assertTrue(_bid(address(v8), attacker, 0.1 ether));
        assertTrue(_bid(address(v8), alice, 1 ether));
        assertEq(v8.pendingReturns(attacker), 0.1 ether);
    }

    function test_gas_burning_bidder_blocks_V7_not_V8() public { _attackPair(type(BurnOnRefund).runtimeCode); }
    function test_returndata_bomb_blocks_V7_not_V8() public { _attackPair(type(BombOnRefund).runtimeCode); }

    function test_normal_outbid_refund_still_pushed() public {
        assertTrue(_bid(address(v8), bob, 0.1 ether));
        uint256 before = bob.balance;
        assertTrue(_bid(address(v8), alice, 1 ether));
        assertEq(bob.balance - before, 0.1 ether, "EOA refunded immediately");
        assertEq(v8.pendingReturns(bob), 0);
    }

    function test_emergency_withdraw_with_hostile_bidder() public {
        vm.etch(attacker, type(BombOnRefund).runtimeCode);
        assertTrue(_bid(address(v8), attacker, 0.5 ether));
        vm.prank(owner);
        v8.emergencyWithdrawEthscription(ITEM);                       // completes despite the bomb
        assertEq(v8.pendingReturns(attacker), 0.5 ether);
        assertEq(v8.totalCommittedETH(), 0);
        (,,,,, bool settled,) = v8.auction();
        assertTrue(settled);
    }

    function test_batch_emergency_refuses_live_item() public {
        assertTrue(_bid(address(v8), alice, 0.5 ether));
        bytes32[] memory ids = new bytes32[](1);
        ids[0] = ITEM;
        vm.prank(owner);
        vm.expectRevert(EtherPhunksAuctionHouseV8.LiveAuctionItem.selector);
        v8.emergencyWithdrawEthscriptionBatch(ids);
        // V7 lets it through: the winner would pay for an item that's gone
        assertTrue(_bid(address(v7), alice, 0.5 ether));
        vm.prank(owner);
        v7.emergencyWithdrawEthscriptionBatch(ids);
    }

    function test_blacklisted_can_still_withdraw_own_refund_and_redirect_retired() public {
        vm.etch(attacker, type(RevertOnRefund).runtimeCode);
        assertTrue(_bid(address(v8), attacker, 0.1 ether));
        assertTrue(_bid(address(v8), alice, 1 ether));
        vm.prank(owner);
        v8.setBlacklist(attacker, true);

        vm.prank(owner);
        vm.expectRevert(EtherPhunksAuctionHouseV6.Retired.selector);
        v8.redirectPendingReturns(attacker, payable(owner));
        assertEq(v8.pendingReturns(attacker), 0.1 ether, "owner can't move it");

        vm.etch(attacker, "");                                        // wallet can receive again
        vm.prank(attacker);
        v8.withdraw();
        assertEq(v8.pendingReturns(attacker), 0);
    }

    function test_V7_owner_could_take_a_blacklisted_bidders_refund() public {
        vm.etch(attacker, type(RevertOnRefund).runtimeCode);
        assertTrue(_bid(address(v7), attacker, 0.1 ether));
        assertTrue(_bid(address(v7), alice, 1 ether));
        vm.startPrank(owner);
        v7.setBlacklist(attacker, true);
        v7.redirectPendingReturns(attacker, payable(owner));
        vm.stopPrank();
        assertEq(v7.pendingReturns(owner), 0.1 ether, "V7 baseline: refund moved to owner");
    }

    function test_settle_pays_treasury_and_winner_gets_item() public {
        assertTrue(_bid(address(v8), alice, 1 ether));
        vm.warp(block.timestamp + 86400 + 1);
        v8.settleAuction();
        assertEq(treasury.balance, 1 ether);
        assertEq(v8.totalCommittedETH(), 0);
        assertEq(address(v8).balance, 0);
    }

    function test_retired_list_includes_redirect() public view {
        string[] memory l = v8.retiredFeaturesV8();
        assertEq(l.length, 13);
        assertEq(l[12], "redirectPendingReturns");
    }

    // ───────────── fuzz: any mix of bidder wallets, money always balances ─────────────

    address[] bidders;

    function testFuzz_bidding_war_conserves_eth(uint8[12] memory kinds, uint96 seed) public {
        bidders.push(alice); bidders.push(bob); bidders.push(attacker); bidders.push(address(0xC4));
        vm.etch(attacker, type(BombOnRefund).runtimeCode);
        vm.etch(address(0xC4), type(BurnOnRefund).runtimeCode);
        vm.deal(address(0xC4), 1000 ether);
        _war(kinds, uint256(seed));
        _checkAndSettle();
    }

    function _war(uint8[12] memory kinds, uint256 seed) internal {
        uint256 price = 0.1 ether;
        address last;
        for (uint256 i; i < 12; ++i) {
            address b = bidders[(uint256(kinds[i]) + seed) % 4];
            if (b == last) continue;
            assertTrue(_bid(address(v8), b, price), "a valid higher bid always succeeds");
            last = b;
            price = price * 106 / 100;
        }
    }

    function _checkAndSettle() internal {
        assertEq(address(v8).balance, v8.totalCommittedETH() + v8.totalPendingReturns(), "balance == owed");
        vm.warp(block.timestamp + 86400 + 1);
        v8.settleAuction();
        assertEq(address(v8).balance, v8.totalPendingReturns(), "after settle only refunds remain");
    }
}
