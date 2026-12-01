// SPDX-License-Identifier: MIT
pragma solidity 0.8.20;

import "forge-std/Test.sol";
import {EtherPhunksMarketV3_2} from "../contracts/V2MainnetUpgrade/EtherPhunksMarketV3_2.sol";
import {EtherPhunksMarketV3_6} from "../contracts/V2MainnetUpgrade/EtherPhunksMarketV3_6.sol";
import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";

function _deployV36() returns (EtherPhunksMarketV3_6) {
    return EtherPhunksMarketV3_6(payable(address(new ERC1967Proxy(
        address(new EtherPhunksMarketV3_6()),
        abi.encodeCall(EtherPhunksMarketV3_2.initialize, (6, address(0xBEEF)))
    ))));
}

/// Property fuzzing for V3_6 (audit H1 fix), written to the ETHSKILLS testing guide:
/// properties not mirrors, bound() not assume(), owner-set value math fuzzed over its whole
/// accepted domain incl. the first rejected value.
contract EthsMarketV3_6FuzzTest is Test {
    EtherPhunksMarketV3_6 m;
    address constant R1 = address(0x7E57);
    address constant R2 = address(0x7E58);

    function setUp() public {
        vm.etch(address(0xBEEF), hex"00"); // points stand-in
        m = _deployV36();
        _royalty(500, 10000);
    }

    function _royalty(uint bps, uint shareR1) internal {
        address payable[] memory rs; uint256[] memory sh;
        if (shareR1 == 10000) {
            rs = new address payable[](1); sh = new uint256[](1);
            rs[0] = payable(R1); sh[0] = 10000;
        } else {
            rs = new address payable[](2); sh = new uint256[](2);
            rs[0] = payable(R1); sh[0] = shareR1;
            rs[1] = payable(R2); sh[1] = 10000 - shareR1;
        }
        vm.startPrank(m.owner());
        m.setRoyaltyBps(bps);
        m.setRoyaltyReceivers(rs, sh);
        vm.stopPrank();
    }

    function _eoa(uint seed, uint salt) internal pure returns (address) {
        return address(uint160(uint256(keccak256(abi.encode(seed, salt)))) | uint160(1 << 150));
    }

    /// Hashes are derived with keccak so the fuzzer can't hand us a value whose first 4 bytes
    /// are a market selector (such a calldata would route to that function, not the fallback;
    /// no real collection hash collides — audit ASM-7).
    function _id(uint seed) internal pure returns (bytes32) { return keccak256(abi.encode("eths", seed)); }

    function _dep(address who, bytes32 id) internal {
        vm.prank(who); (bool ok,) = address(m).call(abi.encodePacked(id));
        assertTrue(ok, "deposit");
    }

    function _one(bytes32 id, uint price, address seller) internal pure
        returns (bytes32[] memory ids, uint[] memory ps, address[] memory ss)
    {
        ids = new bytes32[](1); ids[0] = id;
        ps = new uint[](1); ps[0] = price;
        ss = new address[](1); ss[0] = seller;
    }

    /// Whatever a fake depositor does, a buy naming the real seller pays exactly that seller.
    function testFuzz_buy_always_pays_real_seller(uint seed, uint price, uint attackPrice, uint action) public {
        bytes32 id = _id(seed);
        address seller = _eoa(seed, 1); address attacker = _eoa(seed, 2); address buyer = _eoa(seed, 3);
        price = bound(price, 0, 1_000_000 ether);
        attackPrice = bound(attackPrice, 0, 1_000_000 ether);
        _dep(seller, id); _dep(attacker, id);
        vm.roll(block.number + 6);
        vm.prank(seller); m.offerPhunkForSale(id, price);

        vm.startPrank(attacker);
        uint a = bound(action, 0, 3);
        if (a == 0) m.offerPhunkForSale(id, attackPrice);
        else if (a == 1) m.phunkNoLongerForSale(id);
        else if (a == 2) m.withdrawPhunk(id);
        else m.offerPhunkForSaleToAddress(id, attackPrice, buyer);
        vm.stopPrank();

        (bytes32[] memory ids, uint[] memory ps, address[] memory ss) = _one(id, price, seller);
        vm.deal(buyer, price);
        vm.prank(buyer);
        m.batchBuyPhunkFrom{value: price}(ids, ps, ss);

        uint royalty = price * 500 / 10000;
        assertEq(m.pendingWithdrawals(seller), price - royalty, "seller paid");
        assertEq(m.pendingWithdrawals(R1), royalty, "royalty paid");
        assertEq(m.pendingWithdrawals(attacker), 0, "attacker never credited");
        assertEq(address(m).balance, price, "custody == credits");
    }

    /// Owner-set value math over its WHOLE accepted domain: bps 0..1000 and any 1- or
    /// 2-receiver split. Conservation: every wei the buyer paid is either credited to someone
    /// or is rounding dust (< 1 wei per receiver), and custody equals credits + dust exactly.
    function testFuzz_royalty_conservation_full_domain(uint seed, uint bps, uint shareR1, uint price) public {
        bps = bound(bps, 0, 1000);                    // exact upper limit included
        shareR1 = bound(shareR1, 1, 10000);           // 10000 = single receiver
        price = bound(price, 0, 1_000_000 ether);
        _royalty(bps, shareR1);

        bytes32 id = _id(seed); address seller = _eoa(seed, 1); address buyer = _eoa(seed, 3);
        _dep(seller, id);
        vm.roll(block.number + 6);
        vm.prank(seller); m.offerPhunkForSale(id, price);
        (bytes32[] memory ids, uint[] memory ps, address[] memory ss) = _one(id, price, seller);
        vm.deal(buyer, price);
        vm.prank(buyer); m.buyPhunkFrom{value: price}(id, price, seller);
        ids; ps; ss;

        uint royalty = price * bps / 10000;
        uint r1 = m.pendingWithdrawals(R1); uint r2 = m.pendingWithdrawals(R2);
        uint credited = m.pendingWithdrawals(seller) + r1 + r2;
        uint dust = price - credited;
        assertEq(m.pendingWithdrawals(seller), price - royalty, "seller gets price - royalty");
        assertLe(dust, 1, "<= 1 wei rounding dust (2 receivers)");
        assertEq(r1 + r2 + dust, royalty, "royalty fully accounted");
        assertEq(address(m).balance, credited + dust, "custody == credits + dust");
    }

    /// First value beyond the bps domain is rejected; shares must sum to exactly 10000.
    function test_royalty_domain_boundaries() public {
        vm.startPrank(m.owner());
        m.setRoyaltyBps(1000);
        vm.expectRevert("Max 10%");
        m.setRoyaltyBps(1001);
        address payable[] memory rs = new address payable[](2);
        uint256[] memory sh = new uint256[](2);
        rs[0] = payable(R1); rs[1] = payable(R2); sh[0] = 5000; sh[1] = 4999;
        vm.expectRevert("Shares must total 10000");
        m.setRoyaltyReceivers(rs, sh);
        vm.stopPrank();
        vm.prank(address(0xBAD));
        vm.expectRevert();
        m.setRoyaltyBps(0);
    }

    /// A fake depositor's delist/withdraw never removes the real seller's offer.
    function testFuzz_fake_depositor_cannot_remove_real_offer(uint seed, uint price) public {
        price = bound(price, 0, 1_000_000 ether);
        bytes32 id = _id(seed); address seller = _eoa(seed, 1); address attacker = _eoa(seed, 2);
        _dep(seller, id); _dep(attacker, id);
        vm.prank(seller); m.offerPhunkForSale(id, price);
        vm.prank(attacker); m.phunkNoLongerForSale(id);
        vm.roll(block.number + 6);
        vm.prank(attacker); m.withdrawPhunk(id);
        (bool forSale,,, uint v,) = m.getOffer(seller, id);
        assertTrue(forSale); assertEq(v, price);
    }

    /// Batch with a fake listing on every item still buys every item from its real seller.
    function testFuzz_batch_with_fakes_pays_every_real_seller(uint n, uint seed) public {
        n = bound(n, 1, 10);
        seed = bound(seed, 0, type(uint128).max);   // seed + i must not overflow
        address attacker = _eoa(seed, 9); address buyer = address(0xB0B);
        bytes32[] memory ids = new bytes32[](n); uint[] memory ps = new uint[](n); address[] memory ss = new address[](n);
        uint total;
        for (uint i; i < n; i++) {
            ids[i] = _id(seed + i); ss[i] = _eoa(seed + i, 1); ps[i] = 0.01 ether * (i + 1);
            _dep(ss[i], ids[i]); _dep(attacker, ids[i]); total += ps[i];
        }
        vm.roll(block.number + 6);
        for (uint i; i < n; i++) {
            vm.prank(ss[i]); m.offerPhunkForSale(ids[i], ps[i]);
            vm.prank(attacker); m.offerPhunkForSale(ids[i], 1);
        }
        vm.deal(buyer, total);
        vm.prank(buyer);
        m.batchBuyPhunkFrom{value: total}(ids, ps, ss);
        for (uint i; i < n; i++) assertEq(m.pendingWithdrawals(ss[i]), ps[i] - ps[i] * 500 / 10000);
        assertEq(m.pendingWithdrawals(attacker), 0);
    }

    /// The same item twice in one batch: second leg finds no offer and the whole tx reverts.
    function test_batch_same_item_twice_reverts() public {
        bytes32 id = _id(1); address seller = _eoa(1, 1);
        _dep(seller, id); vm.roll(block.number + 6);
        vm.prank(seller); m.offerPhunkForSale(id, 1 ether);
        bytes32[] memory ids = new bytes32[](2); ids[0] = id; ids[1] = id;
        uint[] memory ps = new uint[](2); ps[0] = 1 ether; ps[1] = 1 ether;
        address[] memory ss = new address[](2); ss[0] = seller; ss[1] = seller;
        vm.deal(address(0xB0B), 2 ether);
        vm.prank(address(0xB0B));
        vm.expectRevert(abi.encodeWithSelector(EtherPhunksMarketV3_6.OfferNotAvailable.selector, id, seller));
        m.batchBuyPhunkFrom{value: 2 ether}(ids, ps, ss);
    }
}

/// Stateful run: real sellers, a fake depositor, buys, bids (enter/accept/confirm/expire/
/// withdraw), withdrawals, cash-outs — with royalties split 60/40 so rounding dust exists.
///   I1 a buy credits exactly (price - royalty) to the NAMED seller and nothing to the faker
///   I2 EQUALITY: market ETH == every credit + every open bid + rounding dust (no surplus, no deficit)
///   I3 the fake depositor never accrues a balance
/// afterInvariant checks the run actually reached sales/bids (not vacuous).
contract EthsMarketV3_6Handler is Test {
    EtherPhunksMarketV3_6 public m;
    address[] public sellers; address public attacker = address(0xA77);
    address public buyer = address(0xB0B);
    address public constant R1 = address(0x7E57);
    address public constant R2 = address(0x7E58);
    bytes32[] public ids;
    uint public badPayouts;
    uint public dust;
    uint public sales; uint public bidsConfirmed; uint public bidsEntered; uint public cashOuts;

    constructor(EtherPhunksMarketV3_6 _m) {
        m = _m;
        for (uint i; i < 3; i++) sellers.push(address(uint160(0x5E1100 + i)));
        for (uint i; i < 5; i++) ids.push(keccak256(abi.encode("h", i)));
    }

    function _dep(address who, bytes32 id) internal {
        vm.prank(who); (bool ok,) = address(m).call(abi.encodePacked(id)); ok;
    }

    function _royaltySplit(uint value) internal view returns (uint royalty, uint d) {
        royalty = value * m.royaltyBps() / 10000;
        uint r1 = royalty * 6000 / 10000; uint r2 = royalty * 4000 / 10000;
        d = royalty - r1 - r2;
    }

    function realDepositAndList(uint s, uint i, uint price) external {
        address seller = sellers[bound(s, 0, 2)]; bytes32 id = ids[bound(i, 0, 4)];
        price = bound(price, 1, 50 ether);
        _dep(seller, id);
        vm.roll(block.number + 6);
        vm.prank(seller); try m.offerPhunkForSale(id, price) {} catch {}
    }

    function attackerHijack(uint i, uint price) external {
        bytes32 id = ids[bound(i, 0, 4)];
        _dep(attacker, id);
        vm.roll(block.number + 6);
        vm.prank(attacker); try m.offerPhunkForSale(id, bound(price, 0, 50 ether)) {} catch {}
        vm.prank(attacker); try m.phunkNoLongerForSale(id) {} catch {}
    }

    function buy(uint i, uint s) external {
        bytes32 id = ids[bound(i, 0, 4)];
        // start at a random seller but take the first one with a live offer (higher hit rate)
        address named; uint price; bool forSale;
        for (uint k; k < 3 && !forSale; k++) {
            named = sellers[(bound(s, 0, 2) + k) % 3];
            (forSale,,, price,) = m.getOffer(named, id);
        }
        if (!forSale) return;
        vm.deal(buyer, buyer.balance + price);
        uint before = m.pendingWithdrawals(named);
        uint atkBefore = m.pendingWithdrawals(attacker);
        vm.prank(buyer);
        try m.buyPhunkFrom{value: price}(id, price, named) {
            (uint royalty, uint d) = _royaltySplit(price);
            if (m.pendingWithdrawals(named) - before != price - royalty) badPayouts++;
            if (m.pendingWithdrawals(attacker) != atkBefore) badPayouts++;
            dust += d; sales++;
        } catch {}
    }

    function bid(uint i, uint s, uint v) external {
        v = bound(v, 1, 50 ether);
        bytes32 id = ids[bound(i, 0, 4)];
        // prefer a seller who actually has the item in escrow (so accept/confirm can follow)
        address target = sellers[bound(s, 0, 2)];
        for (uint k; k < 3; k++) {
            address c = sellers[(bound(s, 0, 2) + k) % 3];
            if (!m.userEthscriptionDefinitelyNotStored(c, id)) { target = c; break; }
        }
        vm.deal(buyer, buyer.balance + v);
        vm.prank(buyer); try m.enterBid{value: v}(id, target) { bidsEntered++; } catch {}
    }

    function acceptAndConfirm(uint i, uint s) external {
        bytes32 id = ids[bound(i, 0, 4)];
        address seller; bool has; address bidder; uint v; uint acc;
        for (uint k; k < 3 && !has; k++) {
            seller = sellers[(bound(s, 0, 2) + k) % 3];
            (has, bidder, v, acc) = m.bids(seller, id);
        }
        if (!has) return;
        if (acc == 0) { vm.prank(seller); try m.acceptBid(id, bidder, v) {} catch { return; } }
        vm.roll(block.number + 6);
        bool stored = !m.userEthscriptionDefinitelyNotStored(seller, id);
        vm.prank(bidder);
        try m.confirmBid(id, seller) {
            if (stored) { (, uint d) = _royaltySplit(v); dust += d; bidsConfirmed++; }
        } catch {}
    }

    function expire(uint i, uint s) external {
        vm.roll(block.number + 7201);
        try m.expireAcceptedBid(ids[bound(i, 0, 4)], sellers[bound(s, 0, 2)]) {} catch {}
    }

    function withdrawBid(uint i, uint s) external {
        vm.prank(buyer); try m.withdrawBid(ids[bound(i, 0, 4)], sellers[bound(s, 0, 2)]) {} catch {}
    }

    function sellerWithdraw(uint s, uint i) external {
        vm.roll(block.number + 6);
        vm.prank(sellers[bound(s, 0, 2)]); try m.withdrawPhunk(ids[bound(i, 0, 4)]) {} catch {}
    }

    function cashOut(uint s) external {
        uint k = bound(s, 0, 5);
        address who = k < 3 ? sellers[k] : (k == 3 ? buyer : (k == 4 ? R1 : R2));
        vm.prank(who); try m.withdraw() { cashOuts++; } catch {}
    }

    function owed() external view returns (uint t) {
        for (uint i; i < 3; i++) t += m.pendingWithdrawals(sellers[i]);
        t += m.pendingWithdrawals(buyer) + m.pendingWithdrawals(attacker)
           + m.pendingWithdrawals(R1) + m.pendingWithdrawals(R2);
        for (uint i; i < 5; i++) for (uint s; s < 3; s++) {
            (bool has,, uint v,) = m.bids(sellers[s], ids[i]);
            if (has) t += v;
        }
    }
}

contract EthsMarketV3_6Invariant is Test {
    EthsMarketV3_6Handler h;
    EtherPhunksMarketV3_6 m;

    function setUp() public {
        vm.etch(address(0xBEEF), hex"00");
        m = _deployV36();
        address payable[] memory rs = new address payable[](2);
        uint256[] memory sh = new uint256[](2);
        rs[0] = payable(address(0x7E57)); rs[1] = payable(address(0x7E58)); sh[0] = 6000; sh[1] = 4000;
        vm.startPrank(m.owner());
        m.setRoyaltyBps(500);
        m.setRoyaltyReceivers(rs, sh);
        vm.stopPrank();
        h = new EthsMarketV3_6Handler(m);
        targetContract(address(h));
    }

    function invariant_I1_only_named_seller_paid() public view { assertEq(h.badPayouts(), 0); }
    function invariant_I2_custody_equals_credits_plus_dust() public view {
        assertEq(address(m).balance, h.owed() + h.dust(), "ETH held == ETH owed + rounding dust");
    }
    function invariant_I3_attacker_never_paid() public view { assertEq(m.pendingWithdrawals(h.attacker()), 0); }

    /// Progress report per run (read with -vv): proves the campaign reaches real sales and bids.
    /// Not asserted per run: a short random run can legitimately draw only non-trading calls.
    function afterInvariant() public {
        emit log_named_uint("sales", h.sales());
        emit log_named_uint("bids entered", h.bidsEntered());
        emit log_named_uint("bids confirmed", h.bidsConfirmed());
    }
}

/// Sanity: the invariant handler can really reach every trading state (guards against a
/// vacuous invariant run).
contract EthsMarketV3_6HandlerReach is Test {
    function test_handler_reaches_sale_bid_accept_confirm_expire() public {
        vm.etch(address(0xBEEF), hex"00");
        EtherPhunksMarketV3_6 m = _deployV36();
        address payable[] memory rs = new address payable[](2);
        uint256[] memory sh = new uint256[](2);
        rs[0] = payable(address(0x7E57)); rs[1] = payable(address(0x7E58)); sh[0] = 6000; sh[1] = 4000;
        vm.startPrank(m.owner()); m.setRoyaltyBps(500); m.setRoyaltyReceivers(rs, sh); vm.stopPrank();
        EthsMarketV3_6Handler h = new EthsMarketV3_6Handler(m);

        h.realDepositAndList(0, 0, 1 ether);
        h.attackerHijack(0, 1);
        h.buy(0, 0);
        assertEq(h.sales(), 1, "sale reached");

        h.realDepositAndList(1, 1, 2 ether);
        h.bid(1, 1, 0.5 ether);
        assertEq(h.bidsEntered(), 1, "bid reached");
        h.acceptAndConfirm(1, 1);
        assertEq(h.bidsConfirmed(), 1, "accept + confirm reached");

        h.realDepositAndList(2, 2, 1 ether);
        h.bid(2, 2, 0.3 ether);
        h.sellerWithdraw(2, 2);                          // cancels + refunds the bid
        h.cashOut(3);
        assertEq(h.badPayouts(), 0);
        assertEq(address(m).balance, h.owed() + h.dust(), "custody == credits + dust");
    }
}
