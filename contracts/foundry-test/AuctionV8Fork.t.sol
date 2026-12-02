// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Test.sol";
import {EtherPhunksAuctionHouseV8} from "../contracts/V2MainnetUpgrade/EtherPhunksAuctionHouseV8.sol";
import {BombOnRefund} from "./AuctionV8.t.sol";

interface IProxyAdmin {
    function upgradeAndCall(address proxy, address implementation, bytes calldata data) external payable;
    function owner() external view returns (address);
}

/// MAINNET-FORK REHEARSAL of the auction upgrade (opt-in: RUN_FORK=1, MAINNET_RPC=<url>).
/// Upgrades the live transparent proxy 0xc1fA through its real ProxyAdmin at a pinned block,
/// proves state is preserved, then runs a full auction on the upgraded house with a hostile
/// bidder that blocked every outbid on V7.
contract AuctionV8ForkTest is Test {
    address constant HOUSE = 0xc1fA86b53e8e101c93c570f276bC5177832bd031;
    address constant PROXY_ADMIN = 0xd043f41F07e7Bc140e51971f7dd3C33AB35508AD;
    address constant QP = 0x19d57A31b982d3d75c16358795A4D19c803e4A72;
    bytes32 constant ADMIN_SLOT = 0xb53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103;
    bytes32 constant IMPL_SLOT = 0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc;
    uint256 constant BLOCK = 26_539_796;

    EtherPhunksAuctionHouseV8 h;
    bool on;

    function setUp() public {
        on = vm.envOr("RUN_FORK", uint256(0)) == 1;
        if (!on) return;
        vm.createSelectFork(vm.envOr("MAINNET_RPC", string("https://eth.drpc.org")), BLOCK);
        h = EtherPhunksAuctionHouseV8(payable(HOUSE));
    }

    function _upgrade() internal returns (address impl) {
        assertEq(address(uint160(uint256(vm.load(HOUSE, ADMIN_SLOT)))), PROXY_ADMIN, "admin slot");
        assertEq(IProxyAdmin(PROXY_ADMIN).owner(), QP, "ProxyAdmin owned by quantumphunks.eth");
        impl = address(new EtherPhunksAuctionHouseV8());
        vm.prank(QP);
        IProxyAdmin(PROXY_ADMIN).upgradeAndCall(HOUSE, impl, "");
        assertEq(address(uint160(uint256(vm.load(HOUSE, IMPL_SLOT)))), impl);
    }

    function test_fork_upgrade_preserves_state() public {
        if (!on) return;
        (bytes32 hash0, uint256 amt0, uint256 st0, uint256 en0, address bidder0, bool settled0, uint256 id0) = h.auction();
        address owner0 = h.owner();
        address treasury0 = h.treasuryAddress();
        uint256 reserve0 = h.reservePrice();
        uint256 dur0 = h.duration();
        uint8 inc0 = h.minBidIncrementPercentage();
        bool paused0 = h.paused();
        uint256 pool0 = h.poolSize();
        uint256 pend0 = h.totalPendingReturns();
        uint256 comm0 = h.totalCommittedETH();
        uint256 bal0 = HOUSE.balance;

        _upgrade();

        (bytes32 hash1, uint256 amt1, uint256 st1, uint256 en1, address bidder1, bool settled1, uint256 id1) = h.auction();
        assertEq(hash1, hash0); assertEq(amt1, amt0); assertEq(st1, st0); assertEq(en1, en0);
        assertEq(bidder1, bidder0); assertEq(settled1, settled0); assertEq(id1, id0);
        assertEq(h.owner(), owner0);
        assertEq(h.treasuryAddress(), treasury0);
        assertEq(h.reservePrice(), reserve0);
        assertEq(h.duration(), dur0);
        assertEq(h.minBidIncrementPercentage(), inc0);
        assertEq(h.paused(), paused0);
        assertEq(h.poolSize(), pool0);
        assertEq(h.totalPendingReturns(), pend0);
        assertEq(h.totalCommittedETH(), comm0);
        assertEq(HOUSE.balance, bal0);
        assertEq(h.retiredFeaturesV8().length, 13);
    }

    function test_fork_hostile_bidder_cannot_freeze_the_live_house() public {
        if (!on) return;
        _upgrade();
        if (h.paused()) { vm.prank(QP); h.unpause(); }

        bytes32 item = keccak256("fork-item");
        vm.prank(QP);
        (bool ok, ) = HOUSE.call(abi.encodePacked(item));          // owner deposit via fallback
        assertTrue(ok, "deposit");
        vm.roll(block.number + 10);
        h.settleAndCreate();
        (bytes32 live,,,,,,) = h.auction();
        assertEq(live, item, "auction running on the deposited item");

        address attacker = address(0xA77AC);
        address alice = address(0xA11CE);
        vm.etch(attacker, type(BombOnRefund).runtimeCode);
        vm.deal(attacker, 10 ether);
        vm.deal(alice, 10 ether);
        uint256 reserve = h.reservePrice();

        vm.prank(attacker, attacker);
        h.createBid{value: reserve}();
        vm.prank(alice, alice);
        h.createBid{value: reserve * 2}();                           // V7 would revert here
        assertEq(h.pendingReturns(attacker), reserve, "attacker's refund escrowed");

        uint256 tBefore = QP.balance;
        vm.warp(block.timestamp + h.duration() + 1);
        h.settleAuction();
        assertEq(QP.balance - tBefore, reserve * 2, "treasury (quantumphunks.eth) paid");
        assertEq(HOUSE.balance, h.totalPendingReturns(), "only the escrowed refund remains");
    }
}
