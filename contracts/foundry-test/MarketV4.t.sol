// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Test.sol";
import {ERC721} from "@openzeppelin/contracts/token/ERC721/ERC721.sol";
import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";
import {QuantumPhunksMarketMultiV2} from "../contracts/QuantumPhunksMarketMultiV2.sol";
import {QuantumPhunksMarketMultiV3} from "../contracts/QuantumPhunksMarketMultiV3.sol";
import {QuantumPhunksMarketMultiV4} from "../contracts/QuantumPhunksMarketMultiV4.sol";

/// ERC-721 like the live collections (5% ERC-2981), optionally with the per-token transfer
/// counter the V67 NFT upgrade adds.
contract CountingColl is ERC721 {
    address public t;
    mapping(uint256 => uint256) public transferCount;
    constructor(address _t) ERC721("m", "M") { t = _t; }
    function mint(address to, uint256 id) external { _mint(to, id); }
    function royaltyInfo(uint256, uint256 p) external view returns (address, uint256) { return (t, (p * 500) / 10000); }
    function hasTrait(uint256, string calldata, string calldata) external pure returns (bool) { return true; }
    function _update(address to, uint256 id, address auth) internal override returns (address from) {
        from = super._update(to, id, auth);
        if (from != address(0)) transferCount[id]++;
    }
}

contract MarketV4Test is Test {
    QuantumPhunksMarketMultiV3 v3;
    QuantumPhunksMarketMultiV4 v4;
    CountingColl coll;
    address treasury = address(0x7EA5);
    address alice = address(0xA11CE);
    address bob = address(0xB0B);
    address carol = address(0xCA201);

    function setUp() public {
        coll = new CountingColl(treasury);
        v3 = QuantumPhunksMarketMultiV3(payable(address(new ERC1967Proxy(address(new QuantumPhunksMarketMultiV3()),
            abi.encodeCall(QuantumPhunksMarketMultiV2.initialize, (address(this)))))));
        v4 = QuantumPhunksMarketMultiV4(payable(address(new ERC1967Proxy(address(new QuantumPhunksMarketMultiV4()),
            abi.encodeCall(QuantumPhunksMarketMultiV2.initialize, (address(this)))))));
        v3.setCollectionAllowed(address(coll), true);
        v4.setCollectionAllowed(address(coll), true);
        v4.setTransferCountEnabled(address(coll), true);
        for (uint256 i = 1; i <= 10; ++i) coll.mint(alice, i);
        vm.startPrank(alice);
        coll.setApprovalForAll(address(v3), true);
        coll.setApprovalForAll(address(v4), true);
        vm.stopPrank();
        vm.deal(bob, 1000 ether);
    }

    function _list(address m, uint256 id, uint256 price) internal {
        vm.prank(alice);
        QuantumPhunksMarketMultiV2(m).offerPhunkForSale(address(coll), id, price);
    }

    function _roundTrip(uint256 id) internal {            // token leaves alice and comes back
        vm.prank(alice); coll.transferFrom(alice, carol, id);
        vm.prank(carol); coll.transferFrom(carol, alice, id);
    }

    function _sweep(address m, uint256[] memory ids, uint256 price) internal returns (bool ok) {
        address[] memory cs = new address[](ids.length);
        uint256[] memory ps = new uint256[](ids.length);
        for (uint256 i; i < ids.length; ++i) { cs[i] = address(coll); ps[i] = price; }
        vm.prank(bob);
        (ok, ) = m.call{value: price * ids.length}(abi.encodeWithSignature("buyPhunkBatch(address[],uint256[],uint256[])", cs, ids, ps));
    }

    // ───────────── stale listing revival ─────────────

    function test_V3_old_listing_revives_after_round_trip() public {
        _list(address(v3), 1, 0.1 ether);
        _roundTrip(1);
        vm.prank(bob);
        v3.buyPhunk{value: 0.1 ether}(address(coll), 1);           // sold at the forgotten price
        assertEq(coll.ownerOf(1), bob, "V3 baseline: stale listing executed");
    }

    function test_V4_old_listing_dead_after_round_trip() public {
        _list(address(v4), 1, 0.1 ether);
        assertTrue(v4.isOfferLive(address(coll), 1));
        _roundTrip(1);
        assertFalse(v4.isOfferLive(address(coll), 1), "moved since listing");
        vm.prank(bob);
        vm.expectRevert(QuantumPhunksMarketMultiV4.OfferNotLive.selector);
        v4.buyPhunk{value: 0.1 ether}(address(coll), 1);
        uint256[] memory ids = new uint256[](1); ids[0] = 1;
        assertFalse(_sweep(address(v4), ids, 0.1 ether), "sweep skips it (nothing bought)");
        // anyone can clear it; re-listing makes it live again
        v4.clearStaleOffer(address(coll), 1);
        (bool forSale,,,) = v4.offers(address(coll), 1);
        assertFalse(forSale);
        _list(address(v4), 1, 0.2 ether);
        vm.prank(bob);
        v4.buyPhunk{value: 0.2 ether}(address(coll), 1);
        assertEq(coll.ownerOf(1), bob);
    }

    function test_V4_without_counter_cancelAllOffers_and_clear_while_away() public {
        v4.setTransferCountEnabled(address(coll), false);         // collection without the counter
        _list(address(v4), 2, 0.1 ether);
        _list(address(v4), 3, 0.1 ether);
        // while the token is away anyone can clear it
        vm.prank(alice); coll.transferFrom(alice, carol, 2);
        vm.prank(address(0xDEAD));
        v4.clearStaleOffer(address(coll), 2);
        vm.prank(carol); coll.transferFrom(carol, alice, 2);
        assertFalse(v4.isOfferLive(address(coll), 2), "cleared for good");
        // and the seller can kill every listing at once
        vm.prank(alice);
        v4.cancelAllOffers();
        assertFalse(v4.isOfferLive(address(coll), 3));
        vm.prank(bob);
        vm.expectRevert(QuantumPhunksMarketMultiV4.OfferNotLive.selector);
        v4.buyPhunk{value: 0.1 ether}(address(coll), 3);
    }

    function test_clearStaleOffer_refuses_a_live_listing() public {
        _list(address(v4), 4, 0.1 ether);
        vm.expectRevert(QuantumPhunksMarketMultiV4.OfferNotLive.selector);
        v4.clearStaleOffer(address(coll), 4);
    }

    // ───────────── one revoked approval used to fail the whole sweep ─────────────

    function test_V3_revoked_approval_reverts_whole_sweep_V4_skips_it() public {
        for (uint256 id = 5; id <= 7; ++id) { _list(address(v3), id, 0.1 ether); _list(address(v4), id, 0.1 ether); }
        // id 6's seller revokes approval (or is a griefer listing a token it never approved)
        vm.startPrank(alice);
        coll.setApprovalForAll(address(v3), false);
        coll.setApprovalForAll(address(v4), false);
        coll.approve(address(v3), 5); // single-token approval still honoured where given
        vm.stopPrank();
        uint256[] memory ids = new uint256[](3); ids[0] = 5; ids[1] = 6; ids[2] = 7;
        assertFalse(_sweep(address(v3), ids, 0.1 ether), "V3: one unapproved item kills the sweep");

        vm.prank(alice); coll.approve(address(v4), 5);
        assertTrue(_sweep(address(v4), ids, 0.1 ether), "V4: sweep goes through");
        assertEq(coll.ownerOf(5), bob, "approved item bought");
        assertEq(coll.ownerOf(6), alice, "unapproved items skipped");
        assertEq(v4.pendingWithdrawals(bob), 0.2 ether, "unspent budget refunded");
    }

    // ───────────── nothing else changed ─────────────

    function test_V4_keeps_V3_low_price_fee_and_payout() public {
        v4.setDefaultLowPriceFee();
        _list(address(v4), 8, 0.05 ether);
        vm.prank(bob);
        v4.buyPhunk{value: 0.05 ether}(address(coll), 8);
        assertEq(v4.pendingWithdrawals(treasury), 0.05 ether * 6700 / 10000);
        assertEq(v4.pendingWithdrawals(alice), 0.05 ether - 0.05 ether * 6700 / 10000);
    }

    function test_setTransferCountEnabled_rejects_collection_without_counter() public {
        CountingColl dummy = new CountingColl(treasury);
        v4.setTransferCountEnabled(address(dummy), true);         // has it: fine
        vm.expectRevert();
        v4.setTransferCountEnabled(address(0xBEEF), true);        // no code: refuses
    }

    // ───────────── fuzz: any mix of listings, moves, approvals ─────────────

    function testFuzz_sweep_never_reverts_on_bad_items_and_balances(uint256 seed) public {
        uint256[] memory ids = new uint256[](8);
        for (uint256 i; i < 8; ++i) {
            uint256 id = i + 1;
            ids[i] = id;
            _list(address(v4), id, 0.1 ether);
            uint256 r = uint256(keccak256(abi.encode(seed, i))) % 4;
            if (r == 1) _roundTrip(id);                                     // stale
            else if (r == 2) { vm.prank(alice); coll.transferFrom(alice, carol, id); }   // gone
        }
        if (seed % 3 == 0) { vm.prank(alice); coll.setApprovalForAll(address(v4), false); }

        uint256 bal0 = address(v4).balance;
        bool ok = _sweep(address(v4), ids, 0.1 ether);
        if (!ok) return;                                                    // nothing was buyable
        uint256 bought;
        for (uint256 i; i < 8; ++i) if (coll.ownerOf(ids[i]) == bob) bought++;
        assertGt(bought, 0);
        assertEq(address(v4).balance - bal0, 0.8 ether, "all ETH held");
        uint256 owed = v4.pendingWithdrawals(alice) + v4.pendingWithdrawals(treasury) + v4.pendingWithdrawals(bob);
        assertEq(owed, 0.8 ether, "seller + royalty + refund == paid");
        assertEq(v4.pendingWithdrawals(bob), 0.1 ether * (8 - bought));
    }
}
