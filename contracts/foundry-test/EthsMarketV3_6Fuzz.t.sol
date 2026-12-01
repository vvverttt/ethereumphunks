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

/// Property fuzzing for V3_6 (audit H1 fix).
contract EthsMarketV3_6FuzzTest is Test {
    EtherPhunksMarketV3_6 m;

    function setUp() public {
        vm.etch(address(0xBEEF), hex"00"); // points stand-in
        m = _deployV36();
        address payable[] memory rs = new address payable[](1);
        uint256[] memory sh = new uint256[](1);
        rs[0] = payable(address(0x7E57)); sh[0] = 10000;
        vm.startPrank(m.owner());
        m.setRoyaltyBps(500);
        m.setRoyaltyReceivers(rs, sh);
        vm.stopPrank();
    }

    function _eoa(address a, uint salt) internal pure returns (address) {
        return address(uint160(uint256(keccak256(abi.encode(a, salt)))) | uint160(1 << 150));
    }

    /// A hash whose first 4 bytes equal one of the market's function selectors is routed to
    /// that function instead of the fallback (no real collection hash collides; audit ASM-7).
    /// The fuzzer finds selectors in the bytecode, so skip those inputs.
    function _dep(address who, bytes32 id) internal {
        vm.assume(address(m).code.length > 0);
        vm.prank(who); (bool ok,) = address(m).call(abi.encodePacked(id));
        vm.assume(ok && !m.userEthscriptionDefinitelyNotStored(who, id));
    }

    /// Whatever a fake depositor does (relist at any price, delist, withdraw its fake
    /// record), a buy naming the real seller succeeds and pays exactly that seller.
    function testFuzz_buy_always_pays_real_seller(
        bytes32 id, address s0, address a0, address b0, uint96 price, uint96 attackPrice, uint8 action
    ) public {
        address seller = _eoa(s0, 1); address attacker = _eoa(a0, 2); address buyer = _eoa(b0, 3);
        vm.assume(seller != attacker && buyer != seller && buyer != attacker);
        _dep(seller, id); _dep(attacker, id);
        vm.roll(block.number + 6);
        vm.prank(seller); m.offerPhunkForSale(id, price);

        vm.startPrank(attacker);
        if (action % 4 == 0) m.offerPhunkForSale(id, attackPrice);
        else if (action % 4 == 1) m.phunkNoLongerForSale(id);
        else if (action % 4 == 2) m.withdrawPhunk(id);
        else { m.offerPhunkForSaleToAddress(id, attackPrice, buyer); }
        vm.stopPrank();

        bytes32[] memory ids = new bytes32[](1); ids[0] = id;
        uint[] memory ps = new uint[](1); ps[0] = price;
        address[] memory ss = new address[](1); ss[0] = seller;
        vm.deal(buyer, price);
        vm.prank(buyer);
        m.batchBuyPhunkFrom{value: price}(ids, ps, ss);

        uint royalty = uint(price) * 500 / 10000;
        assertEq(m.pendingWithdrawals(seller), uint(price) - royalty, "seller paid");
        assertEq(m.pendingWithdrawals(attacker), 0, "attacker never credited");
    }

    /// A fake depositor's delist/withdraw never removes the real seller's offer.
    function testFuzz_fake_depositor_cannot_remove_real_offer(bytes32 id, address s0, address a0, uint96 price) public {
        address seller = _eoa(s0, 1); address attacker = _eoa(a0, 2);
        vm.assume(seller != attacker);
        _dep(seller, id); _dep(attacker, id);
        vm.prank(seller); m.offerPhunkForSale(id, price);
        vm.prank(attacker); m.phunkNoLongerForSale(id);
        vm.roll(block.number + 6);
        vm.prank(attacker); m.withdrawPhunk(id);
        (bool forSale,,, uint v,) = m.getOffer(seller, id);
        assertTrue(forSale); assertEq(v, price);
    }

    /// Batch with a fake listing on every item still buys every item from its real seller.
    function testFuzz_batch_with_fakes_pays_every_real_seller(uint8 n, address a0) public {
        n = uint8(bound(n, 1, 10));
        address attacker = _eoa(a0, 9); address buyer = address(0xB0B);
        bytes32[] memory ids = new bytes32[](n); uint[] memory ps = new uint[](n); address[] memory ss = new address[](n);
        uint total;
        for (uint i; i < n; i++) {
            ids[i] = keccak256(abi.encode("item", i)); ss[i] = _eoa(address(uint160(i + 100)), 1); ps[i] = 0.01 ether * (i + 1);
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
}

/// Invariant run: random sellers, fake depositors, front-running relists, buys, delists,
/// withdraws. Ghost-tracks what every buyer intended. Properties:
///   I1 no buy ever credits anyone except the seller the buyer named
///   I2 contract ETH >= everything it owes (pendingWithdrawals of all actors + open bids)
///   I3 an attacker (fake depositor only) never accrues any balance
contract EthsMarketV3_6Handler is Test {
    EtherPhunksMarketV3_6 public m;
    address[] public sellers; address public attacker = address(0xA77);
    address public buyer = address(0xB0B);
    bytes32[] public ids;
    uint public badPayouts;

    constructor(EtherPhunksMarketV3_6 _m) {
        m = _m;
        for (uint i; i < 3; i++) sellers.push(address(uint160(0x5E1100 + i)));
        for (uint i; i < 5; i++) ids.push(keccak256(abi.encode("h", i)));
    }

    function _dep(address who, bytes32 id) internal {
        vm.prank(who); (bool ok,) = address(m).call(abi.encodePacked(id)); ok;
    }

    function realDepositAndList(uint s, uint i, uint96 price) external {
        address seller = sellers[s % 3]; bytes32 id = ids[i % 5];
        _dep(seller, id);
        vm.roll(block.number + 6);
        vm.prank(seller); try m.offerPhunkForSale(id, price) {} catch {}
    }

    function attackerHijack(uint i, uint96 price) external {
        bytes32 id = ids[i % 5];
        _dep(attacker, id);
        vm.roll(block.number + 6);
        vm.prank(attacker); try m.offerPhunkForSale(id, price) {} catch {}
        vm.prank(attacker); try m.phunkNoLongerForSale(id) {} catch {}
    }

    function buy(uint i, uint s) external {
        bytes32 id = ids[i % 5]; address named = sellers[s % 3];
        (bool forSale,,, uint price,) = m.getOffer(named, id);
        if (!forSale) return;
        bytes32[] memory a = new bytes32[](1); a[0] = id;
        uint[] memory p = new uint[](1); p[0] = price;
        address[] memory ss = new address[](1); ss[0] = named;
        vm.deal(buyer, price);
        uint before = m.pendingWithdrawals(named);
        uint atkBefore = m.pendingWithdrawals(attacker);
        vm.prank(buyer);
        try m.batchBuyPhunkFrom{value: price}(a, p, ss) {
            if (m.pendingWithdrawals(named) - before != price) badPayouts++;   // royalty 0 here
            if (m.pendingWithdrawals(attacker) != atkBefore) badPayouts++;
        } catch {}
    }

    function bid(uint i, uint s, uint96 v) external {
        if (v == 0) return;
        vm.deal(buyer, v);
        vm.prank(buyer); try m.enterBid{value: v}(ids[i % 5], sellers[s % 3]) {} catch {}
    }

    function sellerWithdraw(uint s, uint i) external {
        vm.prank(sellers[s % 3]); try m.withdrawPhunk(ids[i % 5]) {} catch {}
    }

    function cashOut(uint s) external {
        address who = s % 4 == 3 ? buyer : sellers[s % 3];
        vm.prank(who); try m.withdraw() {} catch {}
    }

    function owed() external view returns (uint t) {
        for (uint i; i < 3; i++) t += m.pendingWithdrawals(sellers[i]);
        t += m.pendingWithdrawals(buyer) + m.pendingWithdrawals(attacker);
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
        h = new EthsMarketV3_6Handler(m);
        targetContract(address(h));
    }

    function invariant_I1_only_named_seller_paid() public view { assertEq(h.badPayouts(), 0); }
    function invariant_I2_solvent() public view { assertGe(address(m).balance, h.owed()); }
    function invariant_I3_attacker_never_paid() public view { assertEq(m.pendingWithdrawals(h.attacker()), 0); }
}
