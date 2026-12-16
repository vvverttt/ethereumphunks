// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Test.sol";
import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";
import {QuantumPhunksMarketMultiV2} from "../contracts/QuantumPhunksMarketMultiV2.sol";
import {QuantumPhunksMarketMultiV4} from "../contracts/QuantumPhunksMarketMultiV4.sol";
import {QuantumPhunksMarketMultiV5} from "../contracts/QuantumPhunksMarketMultiV5.sol";
import {CountingColl} from "./MarketV4.t.sol";

contract MarketV5Test is Test {
    QuantumPhunksMarketMultiV5 m;
    CountingColl a;
    CountingColl b2;
    CountingColl notAllowed;
    address treasury = address(0x7EA5);
    address alice = address(0xA11CE);
    address bob = address(0xB0B);
    address carol = address(0xCA201);

    function setUp() public {
        a = new CountingColl(treasury);
        b2 = new CountingColl(treasury);
        notAllowed = new CountingColl(treasury);
        // deploy as V4 then upgrade to V5, the way the live proxy will go
        address proxy = address(new ERC1967Proxy(address(new QuantumPhunksMarketMultiV4()),
            abi.encodeCall(QuantumPhunksMarketMultiV2.initialize, (address(this)))));
        QuantumPhunksMarketMultiV4(payable(proxy)).upgradeToAndCall(address(new QuantumPhunksMarketMultiV5()), "");
        m = QuantumPhunksMarketMultiV5(payable(proxy));
        m.setCollectionAllowed(address(a), true);
        m.setCollectionAllowed(address(b2), true);
        m.setTransferCountEnabled(address(a), true);
        for (uint256 i = 1; i <= 10; ++i) { a.mint(alice, i); b2.mint(alice, i); notAllowed.mint(alice, i); }
        a.mint(carol, 99);
        vm.startPrank(alice);
        a.setApprovalForAll(address(m), true);
        b2.setApprovalForAll(address(m), true);
        vm.stopPrank();
        vm.deal(bob, 1000 ether);
    }

    function _arr(address c, uint256 n) internal pure returns (address[] memory r) {
        r = new address[](n); for (uint256 i; i < n; ++i) r[i] = c;
    }
    function _ids(uint256 from, uint256 n) internal pure returns (uint256[] memory r) {
        r = new uint256[](n); for (uint256 i; i < n; ++i) r[i] = from + i;
    }
    function _prices(uint256 p, uint256 n) internal pure returns (uint256[] memory r) {
        r = new uint256[](n); for (uint256 i; i < n; ++i) r[i] = p + i;
    }

    function test_batch_list_many_across_collections_and_buy() public {
        address[] memory cs = new address[](4);
        cs[0] = address(a); cs[1] = address(a); cs[2] = address(b2); cs[3] = address(b2);
        uint256[] memory ids = new uint256[](4); ids[0] = 1; ids[1] = 2; ids[2] = 1; ids[3] = 5;
        uint256[] memory ps = new uint256[](4); ps[0] = 1 ether; ps[1] = 2 ether; ps[2] = 3 ether; ps[3] = 4 ether;
        vm.prank(alice);
        m.batchOfferPhunkForSale(cs, ids, ps);
        for (uint256 i; i < 4; ++i) {
            (bool s, address seller, uint256 p, address to) = m.offers(cs[i], ids[i]);
            assertTrue(s); assertEq(seller, alice); assertEq(p, ps[i]); assertEq(to, address(0));
            assertTrue(m.isOfferLive(cs[i], ids[i]));
        }
        // a batch-made listing sells like a single-made one, single buy and sweep
        vm.prank(bob); m.buyPhunk{value: 1 ether}(address(a), 1);
        assertEq(a.ownerOf(1), bob);
        address[] memory bcs = new address[](3); bcs[0] = address(a); bcs[1] = address(b2); bcs[2] = address(b2);
        uint256[] memory bids_ = new uint256[](3); bids_[0] = 2; bids_[1] = 1; bids_[2] = 5;
        uint256[] memory bps = new uint256[](3); bps[0] = 2 ether; bps[1] = 3 ether; bps[2] = 4 ether;
        vm.prank(bob); m.buyPhunkBatch{value: 9 ether}(bcs, bids_, bps);
        assertEq(a.ownerOf(2), bob); assertEq(b2.ownerOf(1), bob); assertEq(b2.ownerOf(5), bob);
        // 5% royalty, rest to alice (no low-price fee configured)
        assertEq(m.pendingWithdrawals(alice), 10 ether * 95 / 100);
        assertEq(m.pendingWithdrawals(treasury), 10 ether * 5 / 100);
    }

    function test_batch_list_emits_one_event_per_item() public {
        vm.recordLogs();
        vm.prank(alice);
        m.batchOfferPhunkForSale(_arr(address(a), 5), _ids(1, 5), _prices(1 ether, 5));
        Vm.Log[] memory logs = vm.getRecordedLogs();
        uint256 n;
        bytes32 sig = keccak256("PhunkOffered(address,uint256,uint256,address)");
        for (uint256 i; i < logs.length; ++i) if (logs[i].topics[0] == sig) ++n;
        assertEq(n, 5);
    }

    function test_batch_list_reverts_whole_call_if_one_not_owned() public {
        address[] memory cs = _arr(address(a), 3);
        uint256[] memory ids = new uint256[](3); ids[0] = 1; ids[1] = 99; ids[2] = 3;   // 99 is carol's
        vm.prank(alice);
        vm.expectRevert(QuantumPhunksMarketMultiV2.NotTokenOwner.selector);
        m.batchOfferPhunkForSale(cs, ids, _prices(1 ether, 3));
        (bool s,,,) = m.offers(address(a), 1);
        assertFalse(s, "nothing listed");
    }

    function test_batch_list_cannot_list_someone_elses_token() public {
        vm.prank(bob);
        vm.expectRevert(QuantumPhunksMarketMultiV2.NotTokenOwner.selector);
        m.batchOfferPhunkForSale(_arr(address(a), 1), _ids(1, 1), _prices(1, 1));
    }

    function test_batch_list_rejects_collection_not_allowed() public {
        address[] memory cs = new address[](2); cs[0] = address(a); cs[1] = address(notAllowed);
        vm.prank(alice);
        vm.expectRevert(QuantumPhunksMarketMultiV2.CollectionNotAllowed.selector);
        m.batchOfferPhunkForSale(cs, _ids(1, 2), _prices(1, 2));
    }

    function test_batch_list_rejects_when_paused() public {
        m.setMarketPaused(true);
        vm.prank(alice);
        vm.expectRevert(QuantumPhunksMarketMultiV2.MarketIsPaused.selector);
        m.batchOfferPhunkForSale(_arr(address(a), 1), _ids(1, 1), _prices(1, 1));
    }

    function test_batch_list_rejects_bad_lengths_empty_and_oversize() public {
        vm.startPrank(alice);
        vm.expectRevert(QuantumPhunksMarketMultiV2.BadBatch.selector);
        m.batchOfferPhunkForSale(_arr(address(a), 2), _ids(1, 1), _prices(1, 2));
        vm.expectRevert(QuantumPhunksMarketMultiV2.BadBatch.selector);
        m.batchOfferPhunkForSale(_arr(address(a), 2), _ids(1, 2), _prices(1, 1));
        vm.expectRevert(QuantumPhunksMarketMultiV2.BadBatch.selector);
        m.batchOfferPhunkForSale(new address[](0), new uint256[](0), new uint256[](0));
        vm.expectRevert(QuantumPhunksMarketMultiV2.BadBatch.selector);
        m.batchOfferPhunkForSale(_arr(address(a), 101), _ids(1, 101), _prices(1, 101));
        vm.stopPrank();
    }

    function test_batch_listing_is_bound_like_single_listing() public {
        vm.prank(alice);
        m.batchOfferPhunkForSale(_arr(address(a), 2), _ids(1, 2), _prices(1 ether, 2));
        // token 1 leaves and comes back: listing must be dead (transfer-count binding)
        vm.prank(alice); a.transferFrom(alice, carol, 1);
        vm.prank(carol); a.transferFrom(carol, alice, 1);
        assertFalse(m.isOfferLive(address(a), 1));
        vm.prank(bob);
        vm.expectRevert(QuantumPhunksMarketMultiV4.OfferNotLive.selector);
        m.buyPhunk{value: 1 ether}(address(a), 1);
        // cancelAllOffers kills batch-made listings too
        vm.prank(alice); m.cancelAllOffers();
        assertFalse(m.isOfferLive(address(a), 2));
    }

    function test_relist_after_cancelAll_via_batch_is_live() public {
        vm.prank(alice); m.cancelAllOffers();
        vm.prank(alice);
        m.batchOfferPhunkForSale(_arr(address(b2), 2), _ids(1, 2), _prices(1 ether, 2));
        assertTrue(m.isOfferLive(address(b2), 1));
        assertTrue(m.isOfferLive(address(b2), 2));
    }

    function test_batch_delist() public {
        vm.prank(alice);
        m.batchOfferPhunkForSale(_arr(address(a), 4), _ids(1, 4), _prices(1 ether, 4));
        vm.prank(alice);
        m.batchPhunkNoLongerForSale(_arr(address(a), 3), _ids(1, 3));
        for (uint256 i = 1; i <= 3; ++i) { (bool s,,,) = m.offers(address(a), i); assertFalse(s); }
        (bool s4,,,) = m.offers(address(a), 4);
        assertTrue(s4, "untouched item stays listed");
    }

    function test_batch_delist_only_owner_and_works_while_paused() public {
        vm.prank(alice);
        m.batchOfferPhunkForSale(_arr(address(a), 2), _ids(1, 2), _prices(1 ether, 2));
        vm.prank(bob);
        vm.expectRevert(QuantumPhunksMarketMultiV2.NotTokenOwner.selector);
        m.batchPhunkNoLongerForSale(_arr(address(a), 1), _ids(1, 1));
        m.setMarketPaused(true);
        vm.prank(alice);
        m.batchPhunkNoLongerForSale(_arr(address(a), 2), _ids(1, 2));
        (bool s,,,) = m.offers(address(a), 2);
        assertFalse(s);
    }

    function test_batch_list_100_gas() public {
        for (uint256 i = 101; i <= 200; ++i) a.mint(alice, i);
        vm.prank(alice);
        uint256 g = gasleft();
        m.batchOfferPhunkForSale(_arr(address(a), 100), _ids(101, 100), _prices(1 ether, 100));
        emit log_named_uint("gas for 100 listings", g - gasleft());
        assertLt(g - gasleft(), 10_000_000);
    }

    function testFuzz_batch_list_prices(uint96 p0, uint96 p1) public {
        uint256[] memory ps = new uint256[](2); ps[0] = p0; ps[1] = p1;
        vm.prank(alice);
        m.batchOfferPhunkForSale(_arr(address(b2), 2), _ids(1, 2), ps);
        (, , uint256 q0,) = m.offers(address(b2), 1);
        (, , uint256 q1,) = m.offers(address(b2), 2);
        assertEq(q0, p0); assertEq(q1, p1);
    }

    function test_upgrade_still_owner_only() public {
        address impl = address(new QuantumPhunksMarketMultiV5());
        vm.prank(bob);
        vm.expectRevert();
        m.upgradeToAndCall(impl, "");
    }
}
