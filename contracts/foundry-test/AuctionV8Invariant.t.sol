// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Test.sol";
import {EtherPhunksAuctionHouseV2} from "../contracts/V2MainnetUpgrade/EtherPhunksAuctionHouseV2.sol";
import {EtherPhunksAuctionHouseV8} from "../contracts/V2MainnetUpgrade/EtherPhunksAuctionHouseV8.sol";
import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";
import {BurnOnRefund, BombOnRefund, RevertOnRefund} from "./AuctionV8.t.sol";

contract AuctionV8Handler is Test {
    EtherPhunksAuctionHouseV8 public h;
    address public owner;
    address[] public bidders;
    uint256 public nextItem = 1;
    uint256 public bids; uint256 public settles; uint256 public withdraws;

    constructor(EtherPhunksAuctionHouseV8 h_, address owner_, address[] memory b) {
        h = h_; owner = owner_; bidders = b;
    }

    function deposit() external {
        vm.prank(owner);
        (bool ok, ) = address(h).call(abi.encodePacked(keccak256(abi.encode(nextItem++))));
        require(ok, "deposit");
    }

    function bid(uint256 who, uint256 extraBps) external {
        (, uint256 amount, uint256 start, uint256 end, address cur, bool settled,) = h.auction();
        if (start == 0 || settled || block.timestamp >= end) return;
        address b = bidders[who % bidders.length];
        if (b == cur) return;
        uint256 minNext = cur == address(0) ? h.reservePrice() : amount + amount * h.minBidIncrementPercentage() / 100;
        uint256 value = minNext + minNext * bound(extraBps, 0, 5000) / 10000;
        vm.prank(b, b);
        h.createBid{value: value}();                     // must never revert for a valid bid
        bids++;
    }

    function settleAndCreate(uint256 warp) external {
        vm.warp(block.timestamp + bound(warp, 0, 2 days));
        (,, uint256 start, uint256 end,, bool settled,) = h.auction();
        if (start != 0 && !settled && block.timestamp < end) return;
        if (h.poolSize() == 0 && (start == 0 || settled)) return;
        h.settleAndCreate();
        settles++;
    }

    function withdraw(uint256 who) external {
        address b = bidders[who % bidders.length];
        if (h.pendingReturns(b) == 0 || b.code.length != 0) return;   // only wallets that can receive
        vm.prank(b);
        h.withdraw();
        withdraws++;
    }
}

/// forge-config: default.invariant.fail-on-revert = true
/// forge-config: default.invariant.runs = 300
/// forge-config: default.invariant.depth = 60
contract AuctionV8InvariantTest is Test {
    EtherPhunksAuctionHouseV8 h;
    AuctionV8Handler handler;
    address owner = address(0xA0);
    address payable treasury = payable(address(0x7EA5));

    function setUp() public {
        vm.roll(1_000);
        vm.startPrank(owner);
        h = EtherPhunksAuctionHouseV8(payable(address(new ERC1967Proxy(address(new EtherPhunksAuctionHouseV8()),
            abi.encodeCall(EtherPhunksAuctionHouseV2.initialize, (86400, 300, 5, 0.1 ether, address(0), treasury))))));
        vm.stopPrank();
        address[] memory b = new address[](5);
        b[0] = address(0xB0); b[1] = address(0xB1); b[2] = address(0xB2); b[3] = address(0xB3); b[4] = address(0xB4);
        vm.etch(b[2], type(BurnOnRefund).runtimeCode);
        vm.etch(b[3], type(BombOnRefund).runtimeCode);
        vm.etch(b[4], type(RevertOnRefund).runtimeCode);
        for (uint256 i; i < 5; ++i) vm.deal(b[i], 1e30);
        handler = new AuctionV8Handler(h, owner, b);
        targetContract(address(handler));
    }

    /// The house always holds exactly what it owes: the live bid + every escrowed refund.
    function invariant_balance_equals_liabilities() public view {
        assertEq(address(h).balance, h.totalCommittedETH() + h.totalPendingReturns());
    }

    /// The live bid is the only committed ETH.
    function invariant_committed_is_live_bid() public view {
        (, uint256 amount,,,, bool settled,) = h.auction();
        assertEq(h.totalCommittedETH(), settled ? 0 : amount);
    }

    function afterInvariant() external view {
        console.log("bids", handler.bids());
        console.log("settles", handler.settles());
        console.log("withdraws", handler.withdraws());
    }
}
