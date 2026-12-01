// SPDX-License-Identifier: MIT
pragma solidity 0.8.20;

import "forge-std/Test.sol";
import {EtherPhunksMarketV3_2} from "../contracts/V2MainnetUpgrade/EtherPhunksMarketV3_2.sol";
import {EtherPhunksMarketV3_5} from "../contracts/V2MainnetUpgrade/EtherPhunksMarketV3_5.sol";
import {EtherPhunksMarketV3_6} from "../contracts/V2MainnetUpgrade/EtherPhunksMarketV3_6.sol";
import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";

/// Audit H1 + follow-ups. A "fake deposit" = sending a hash you don't own to the fallback
/// (ESIP-2: the contract cannot tell). V3_5: the fake depositor overwrites/deletes the real
/// listing and steals a pending buy. V3_6: offers are per (seller, hash) and buyers name the
/// seller, so the fake depositor can't touch the real listing at all.
contract EthsMarketV3_6Test is Test {
    address seller   = address(0x5E11E2);
    address buyer    = address(0xB0B);
    address attacker = address(0xBAD);
    address bidder   = address(0xB1DDE2);
    bytes32 constant PHUNK = keccak256("phunk-1");
    uint256 constant PRICE = 1 ether;
    bytes32 constant LIST_SIG = keccak256("DEPOSIT_AND_LIST_SIGNATURE");

    EtherPhunksMarketV3_6 m6;
    event PhunkNoLongerForSale(bytes32 indexed phunkId);

    function _deploy(address impl) internal returns (address) {
        return address(new ERC1967Proxy(impl, abi.encodeCall(EtherPhunksMarketV3_2.initialize, (6, address(0xBEEF)))));
    }

    function _deposit(address m, address who, bytes32 id) internal {
        vm.prank(who);
        (bool ok, ) = m.call(abi.encodePacked(id));
        assertTrue(ok, "deposit");
    }

    function setUp() public {
        vm.deal(buyer, 10 ether);
        vm.deal(bidder, 10 ether);
        vm.etch(address(0xBEEF), hex"00"); // points stand-in (_addPoints try/catch reverts on a codeless target)
    }

    function _list(address m) internal {
        _deposit(m, seller, PHUNK);
        _deposit(m, attacker, PHUNK);
        vm.roll(block.number + 6);
        vm.prank(seller);
        EtherPhunksMarketV3_5(payable(m)).offerPhunkForSale(PHUNK, PRICE);
    }

    function _v36() internal { m6 = EtherPhunksMarketV3_6(payable(_deploy(address(new EtherPhunksMarketV3_6())))); _list(address(m6)); }

    function _arrs(address s) internal pure returns (bytes32[] memory ids, uint[] memory ps, address[] memory ss) {
        ids = new bytes32[](1); ids[0] = PHUNK;
        ps = new uint[](1); ps[0] = PRICE;
        ss = new address[](1); ss[0] = s;
    }

    function _forSale(address s) internal view returns (bool f) { (f,,,,) = m6.getOffer(s, PHUNK); }

    // ---- the bug, on the live version -------------------------------------------

    function test_V3_5_frontrunner_takes_buyers_eth() public {
        EtherPhunksMarketV3_5 m = EtherPhunksMarketV3_5(payable(_deploy(address(new EtherPhunksMarketV3_5()))));
        _list(address(m));
        vm.prank(attacker);
        m.offerPhunkForSale(PHUNK, PRICE);                   // front-run overwrite
        (bytes32[] memory ids, uint[] memory ps,) = _arrs(seller);
        vm.prank(buyer);
        m.batchBuyPhunk{value: PRICE}(ids, ps);
        assertEq(m.pendingWithdrawals(attacker), PRICE, "attacker got the ETH");
        assertEq(m.pendingWithdrawals(seller), 0, "real seller got nothing");
    }

    // ---- V3_6: the attack is inert ------------------------------------------------

    function test_V3_6_fake_listing_cannot_touch_real_one_and_buy_succeeds() public {
        _v36();
        vm.prank(attacker);
        m6.offerPhunkForSale(PHUNK, 1 wei);                  // lands in the attacker's own slot

        assertTrue(_forSale(seller), "real listing untouched");
        (bytes32[] memory ids, uint[] memory ps, address[] memory ss) = _arrs(seller);
        vm.prank(buyer);
        m6.batchBuyPhunkFrom{value: PRICE}(ids, ps, ss);    // no revert, no grief
        assertEq(m6.pendingWithdrawals(seller), PRICE, "real seller paid");
        assertEq(m6.pendingWithdrawals(attacker), 0);
    }

    function test_V3_6_fake_depositor_cannot_delist_real_listing() public {
        _v36();
        vm.prank(attacker);
        m6.phunkNoLongerForSale(PHUNK);                      // only clears the attacker's own slot
        vm.prank(attacker);
        m6.withdrawPhunk(PHUNK);
        assertTrue(_forSale(seller), "real listing survives");
    }

    function test_V3_6_naming_wrong_seller_reverts() public {
        _v36();
        (bytes32[] memory ids, uint[] memory ps, address[] memory ss) = _arrs(address(0xDEAD));
        vm.prank(buyer);
        vm.expectRevert(abi.encodeWithSelector(EtherPhunksMarketV3_6.OfferNotAvailable.selector, PHUNK, address(0xDEAD)));
        m6.batchBuyPhunkFrom{value: PRICE}(ids, ps, ss);
    }

    function test_V3_6_single_buyPhunkFrom() public {
        _v36();
        vm.prank(attacker);
        m6.offerPhunkForSale(PHUNK, 1 wei);                  // fake listing, ignored
        vm.prank(buyer); vm.expectRevert("Incorrect Ether amount");
        m6.buyPhunkFrom{value: PRICE + 1}(PHUNK, PRICE, seller);
        vm.prank(buyer);
        m6.buyPhunkFrom{value: PRICE}(PHUNK, PRICE, seller);
        assertEq(m6.pendingWithdrawals(seller), PRICE);
        assertFalse(_forSale(seller));
    }

    function test_V3_6_old_batchBuyPhunk_retired() public {
        _v36();
        (bytes32[] memory ids, uint[] memory ps,) = _arrs(seller);
        vm.prank(buyer);
        vm.expectRevert(EtherPhunksMarketV3_6.UseBatchBuyPhunkFrom.selector);
        m6.batchBuyPhunk{value: PRICE}(ids, ps);
    }

    function test_V3_6_wrong_value_price_and_length_rejected() public {
        _v36();
        (bytes32[] memory ids, uint[] memory ps, address[] memory ss) = _arrs(seller);
        vm.prank(buyer); vm.expectRevert("Incorrect Ether amount");
        m6.batchBuyPhunkFrom{value: PRICE + 1}(ids, ps, ss);
        ps[0] = PRICE - 1;
        vm.prank(buyer); vm.expectRevert("Invalid sale conditions");
        m6.batchBuyPhunkFrom{value: PRICE - 1}(ids, ps, ss);
        vm.prank(buyer); vm.expectRevert("Lengths mismatch");
        m6.batchBuyPhunkFrom{value: PRICE}(ids, ps, new address[](0));
    }

    function test_V3_6_seller_cannot_buy_own() public {
        _v36();
        (bytes32[] memory ids, uint[] memory ps, address[] memory ss) = _arrs(seller);
        vm.deal(seller, PRICE);
        vm.prank(seller); vm.expectRevert("Invalid sale conditions");
        m6.batchBuyPhunkFrom{value: PRICE}(ids, ps, ss);
    }

    function test_V3_6_private_listing_only_for_named_buyer() public {
        _v36();
        vm.prank(seller);
        m6.offerPhunkForSaleToAddress(PHUNK, PRICE, address(0xF00D));
        (bytes32[] memory ids, uint[] memory ps, address[] memory ss) = _arrs(seller);
        vm.prank(buyer); vm.expectRevert("Invalid sale conditions");
        m6.batchBuyPhunkFrom{value: PRICE}(ids, ps, ss);
        vm.deal(address(0xF00D), PRICE);
        vm.prank(address(0xF00D));
        m6.batchBuyPhunkFrom{value: PRICE}(ids, ps, ss);
    }

    // ---- stale offers never revive ------------------------------------------------

    function test_V3_6_withdraw_then_redeposit_kills_old_offer() public {
        _v36();
        vm.prank(seller); m6.withdrawPhunk(PHUNK);
        assertFalse(_forSale(seller));
        _deposit(address(m6), seller, PHUNK);                // back in, new deposit
        vm.roll(block.number + 6);
        assertFalse(_forSale(seller), "old price must not come back");
        (bytes32[] memory ids, uint[] memory ps, address[] memory ss) = _arrs(seller);
        vm.prank(buyer);
        vm.expectRevert(abi.encodeWithSelector(EtherPhunksMarketV3_6.OfferNotAvailable.selector, PHUNK, seller));
        m6.batchBuyPhunkFrom{value: PRICE}(ids, ps, ss);
    }

    // ---- bids ---------------------------------------------------------------------

    function test_V3_6_withdraw_refunds_standing_bid() public {
        _v36();
        vm.prank(bidder); m6.enterBid{value: 2 ether}(PHUNK, seller);
        vm.prank(seller); m6.withdrawPhunk(PHUNK);
        assertEq(m6.pendingWithdrawals(bidder), 2 ether, "orphan refunded");
        (bool has,,,) = m6.bids(seller, PHUNK);
        assertFalse(has);
    }

    function test_V3_6_accepted_bid_blocks_buyout_then_confirm_works() public {
        _v36();
        vm.prank(bidder); m6.enterBid{value: 2 ether}(PHUNK, seller);
        vm.prank(seller); m6.acceptBid(PHUNK, bidder, 2 ether);
        assertFalse(_forSale(seller), "listing hidden while bid accepted");
        (bytes32[] memory ids, uint[] memory ps, address[] memory ss) = _arrs(seller);
        vm.prank(buyer);
        vm.expectRevert(abi.encodeWithSelector(EtherPhunksMarketV3_6.OfferNotAvailable.selector, PHUNK, seller));
        m6.batchBuyPhunkFrom{value: PRICE}(ids, ps, ss);
        vm.roll(block.number + 6);
        vm.prank(bidder); m6.confirmBid(PHUNK, seller);
        assertEq(m6.pendingWithdrawals(seller), 2 ether);
        assertFalse(_forSale(seller), "sold via bid, offer dead");
    }

    function test_V3_6_sale_refunds_standing_bid() public {
        _v36();
        vm.prank(bidder); m6.enterBid{value: 0.5 ether}(PHUNK, seller);
        (bytes32[] memory ids, uint[] memory ps, address[] memory ss) = _arrs(seller);
        vm.prank(buyer); m6.batchBuyPhunkFrom{value: PRICE}(ids, ps, ss);
        assertEq(m6.pendingWithdrawals(bidder), 0.5 ether);
    }

    // ---- fallback -----------------------------------------------------------------

    function test_V3_6_deposit_and_list_via_fallback() public {
        m6 = EtherPhunksMarketV3_6(payable(_deploy(address(new EtherPhunksMarketV3_6()))));
        vm.prank(seller);
        (bool ok,) = address(m6).call(abi.encodePacked(PHUNK, LIST_SIG, bytes32(uint256(PRICE)), bytes32(0)));
        assertTrue(ok);
        assertTrue(_forSale(seller));
    }

    function test_V3_6_fallback_signature_path_needs_128_bytes() public {
        m6 = EtherPhunksMarketV3_6(payable(_deploy(address(new EtherPhunksMarketV3_6()))));
        vm.prank(seller);
        (bool ok,) = address(m6).call(abi.encodePacked(PHUNK, LIST_SIG));            // 64 bytes: price 0 before
        assertFalse(ok);
        vm.prank(seller);
        (ok,) = address(m6).call(abi.encodePacked(PHUNK, LIST_SIG, bytes32(uint256(1)), bytes32(0), PHUNK));
        assertFalse(ok);
    }

    function test_V3_6_bulk_deposit_still_works() public {
        m6 = EtherPhunksMarketV3_6(payable(_deploy(address(new EtherPhunksMarketV3_6()))));
        vm.prank(seller);
        (bool ok,) = address(m6).call(abi.encodePacked(PHUNK, keccak256("phunk-2"), keccak256("phunk-3")));
        assertTrue(ok);
        assertFalse(m6.userEthscriptionDefinitelyNotStored(seller, keccak256("phunk-3")));
    }

    function test_V3_6_impl_cannot_be_initialized() public {
        EtherPhunksMarketV3_6 impl = new EtherPhunksMarketV3_6();
        vm.expectRevert();
        impl.initialize(6, address(0xBEEF));
        assertTrue(impl.supportsBatchBuyFrom());
    }

    // ---- upgrade in place ---------------------------------------------------------

    /// Pre-upgrade (legacy) listings remain buyable by naming their real seller, and
    /// balances/bids carry over.
    function test_upgrade_from_V3_5_preserves_state_and_legacy_listing() public {
        address p = _deploy(address(new EtherPhunksMarketV3_5()));
        _list(p);
        vm.prank(bidder);
        EtherPhunksMarketV3_5(payable(p)).enterBid{value: 2 ether}(PHUNK, seller);

        bytes32 slot = 0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc;
        vm.store(p, slot, bytes32(uint256(uint160(address(new EtherPhunksMarketV3_6())))));
        m6 = EtherPhunksMarketV3_6(payable(p));

        assertTrue(_forSale(seller), "legacy listing visible for its seller");
        assertFalse(_forSale(attacker));
        (bool hasBid,, uint bv,) = m6.bids(seller, PHUNK);
        assertTrue(hasBid); assertEq(bv, 2 ether);
        assertEq(m6.contractVersion(), 6);

        (bytes32[] memory ids, uint[] memory ps, address[] memory ss) = _arrs(seller);
        vm.prank(buyer);
        m6.batchBuyPhunkFrom{value: PRICE}(ids, ps, ss);
        assertEq(m6.pendingWithdrawals(seller), PRICE);
        assertEq(m6.pendingWithdrawals(bidder), 2 ether, "standing bid refunded on sale");
        (bool legacyForSale,,,,) = m6.phunksOfferedForSale(PHUNK);
        assertFalse(legacyForSale, "legacy slot cleared");
    }

    // ---- regressions from the 2026-12-01 V3_6 audit ---------------------------------

    /// F1/C-1/L-1: accepting a bid CANCELS the seller's offer; it must not revive on expiry.
    function test_audit_accept_cancels_offer_no_revival_after_expiry() public {
        _v36();
        vm.prank(bidder); m6.enterBid{value: 0.2 ether}(PHUNK, seller);
        vm.prank(seller); m6.acceptBid(PHUNK, bidder, 0.2 ether);
        vm.roll(block.number + m6.ACCEPTED_BID_EXPIRY_BLOCKS() + 1);
        m6.expireAcceptedBid(PHUNK, seller);
        assertFalse(_forSale(seller), "old offer must stay cancelled");
        (bytes32[] memory ids, uint[] memory ps, address[] memory ss) = _arrs(seller);
        vm.prank(buyer);
        vm.expectRevert(abi.encodeWithSelector(EtherPhunksMarketV3_6.OfferNotAvailable.selector, PHUNK, seller));
        m6.batchBuyPhunkFrom{value: PRICE}(ids, ps, ss);
    }

    /// F2/M-1: withdrawing cancels an ACCEPTED bid too, so the bidder can't confirm at the
    /// old price against a later re-deposit.
    function test_audit_withdraw_cancels_accepted_bid() public {
        _v36();
        vm.prank(bidder); m6.enterBid{value: 0.1 ether}(PHUNK, seller);
        vm.prank(seller); m6.acceptBid(PHUNK, bidder, 0.1 ether);
        vm.roll(block.number + 6);
        vm.prank(seller); m6.withdrawPhunk(PHUNK);
        assertEq(m6.pendingWithdrawals(bidder), 0.1 ether, "bidder refunded");
        (bool has,,,) = m6.bids(seller, PHUNK);
        assertFalse(has, "accepted bid gone");

        // seller re-deposits and lists high; the old bidder can't snipe it
        vm.prank(seller);
        (bool ok,) = address(m6).call(abi.encodePacked(PHUNK, LIST_SIG, bytes32(uint256(5 ether)), bytes32(0)));
        assertTrue(ok);
        vm.roll(block.number + 6);
        vm.prank(bidder); vm.expectRevert("No bid");
        m6.confirmBid(PHUNK, seller);
        assertTrue(_forSale(seller), "new listing visible");
    }

    /// F3/L-1: a stale pre-upgrade listing is cleared when its seller deposits the hash again.
    function test_audit_stale_legacy_listing_cleared_on_redeposit() public {
        address p = _deploy(address(new EtherPhunksMarketV3_5()));
        EtherPhunksMarketV3_5 m5 = EtherPhunksMarketV3_5(payable(p));
        // V3_5 path that leaves a listing behind: accept bid, relist, bidder confirms
        _deposit(p, seller, PHUNK);
        vm.prank(bidder); m5.enterBid{value: 0.1 ether}(PHUNK, seller);
        vm.prank(seller); m5.acceptBid(PHUNK, bidder, 0.1 ether);
        vm.prank(seller); m5.offerPhunkForSale(PHUNK, 0.01 ether);
        vm.roll(block.number + 6);
        vm.prank(bidder); m5.confirmBid(PHUNK, seller);
        (bool staleListed,,,,) = m5.phunksOfferedForSale(PHUNK);
        assertTrue(staleListed, "V3_5 leaves the listing behind");

        bytes32 slot = 0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc;
        vm.store(p, slot, bytes32(uint256(uint160(address(new EtherPhunksMarketV3_6())))));
        m6 = EtherPhunksMarketV3_6(payable(p));

        _deposit(p, seller, PHUNK);                     // seller gets it back and re-escrows
        vm.roll(block.number + 6);
        assertFalse(_forSale(seller), "stale 0.01 ETH price must not revive");
        (staleListed,,,,) = m6.phunksOfferedForSale(PHUNK);
        assertFalse(staleListed, "legacy slot cleared");
    }

    /// I-3: a codeless points address never breaks a sale (try/catch alone reverted).
    function test_audit_codeless_points_does_not_break_sale() public {
        _v36();
        vm.etch(address(0xBEEF), "");                   // points address with no code
        (bytes32[] memory ids, uint[] memory ps, address[] memory ss) = _arrs(seller);
        vm.prank(buyer);
        m6.batchBuyPhunkFrom{value: PRICE}(ids, ps, ss);
        assertEq(m6.pendingWithdrawals(seller), PRICE);
    }

    /// I-3: a gas-burning points contract can't starve a batch (call is gas-capped).
    function test_audit_gas_burning_points_capped() public {
        GasBurnerPoints g = new GasBurnerPoints();
        vm.etch(address(0xBEEF), address(g).code);
        m6 = EtherPhunksMarketV3_6(payable(_deploy(address(new EtherPhunksMarketV3_6()))));
        uint n = 20;
        bytes32[] memory ids = new bytes32[](n); uint[] memory ps = new uint[](n); address[] memory ss = new address[](n);
        for (uint i; i < n; i++) {
            ids[i] = keccak256(abi.encode("burn", i)); ps[i] = 1; ss[i] = seller;
            _deposit(address(m6), seller, ids[i]);
        }
        vm.roll(block.number + 6);
        for (uint i; i < n; i++) { vm.prank(seller); m6.offerPhunkForSale(ids[i], 1); }
        vm.prank(buyer);
        m6.batchBuyPhunkFrom{value: n, gas: 16_000_000}(ids, ps, ss);
        assertEq(m6.pendingWithdrawals(seller), n);
    }

    /// C-2: an address word with dirty upper bits is rejected, not silently truncated.
    function test_audit_dirty_address_word_rejected() public {
        m6 = EtherPhunksMarketV3_6(payable(_deploy(address(new EtherPhunksMarketV3_6()))));
        bytes32 dirtyTo = bytes32(uint256(1) << 200);   // low 160 bits zero -> would be a public listing
        vm.prank(seller);
        (bool ok,) = address(m6).call(abi.encodePacked(PHUNK, LIST_SIG, bytes32(uint256(PRICE)), dirtyTo));
        assertFalse(ok);
    }

    /// Accept emits PhunkNoLongerForSale when it cancels a live offer (indexer stays in sync).
    function test_audit_accept_emits_delist_event() public {
        _v36();
        vm.prank(bidder); m6.enterBid{value: 0.2 ether}(PHUNK, seller);
        vm.expectEmit(true, false, false, false, address(m6));
        emit PhunkNoLongerForSale(PHUNK);
        vm.prank(seller); m6.acceptBid(PHUNK, bidder, 0.2 ether);
    }
}

contract GasBurnerPoints {
    function addPoints(address, uint256) external view {
        while (gasleft() > 5000) {}
    }
}
