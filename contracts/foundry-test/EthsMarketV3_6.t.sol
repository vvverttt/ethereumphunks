// SPDX-License-Identifier: MIT
pragma solidity 0.8.20;

import "forge-std/Test.sol";
import {EtherPhunksMarketV3_2} from "../contracts/V2MainnetUpgrade/EtherPhunksMarketV3_2.sol";
import {EtherPhunksMarketV3_5} from "../contracts/V2MainnetUpgrade/EtherPhunksMarketV3_5.sol";
import {EtherPhunksMarketV3_6} from "../contracts/V2MainnetUpgrade/EtherPhunksMarketV3_6.sol";
import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";

/// H1 (2026-12-01 audit): a "fake deposit" (sending a hash you don't own to the fallback)
/// lets anyone overwrite a real listing; batchBuyPhunk didn't bind the seller, so a
/// front-runner collected the buyer's ETH. These tests run the attack on V3_5 (succeeds)
/// and V3_6 (blocked).
contract EthsMarketV3_6Test is Test {
    address seller   = address(0x5E11E2);
    address buyer    = address(0xB0B);
    address attacker = address(0xBAD);
    bytes32 constant PHUNK = keccak256("phunk-1");
    uint256 constant PRICE = 1 ether;

    function _deploy(address impl) internal returns (address) {
        return address(new ERC1967Proxy(
            impl,
            abi.encodeCall(EtherPhunksMarketV3_2.initialize, (6, address(0xBEEF)))
        ));
    }

    function _deposit(address m, address who, bytes32 id) internal {
        vm.prank(who);
        (bool ok, ) = m.call(abi.encodePacked(id));
        assertTrue(ok, "deposit");
    }

    function setUp() public {
        vm.deal(buyer, 10 ether);
        // points contract stand-in: _addPoints try/catch still reverts on a codeless address
        vm.etch(address(0xBEEF), hex"00");
    }

    function _list(address m) internal {
        _deposit(m, seller, PHUNK);          // the real escrow
        _deposit(m, attacker, PHUNK);        // fake: attacker never owned it
        vm.roll(block.number + 6);           // past the 5-block cooldown
        vm.prank(seller);
        EtherPhunksMarketV3_5(payable(m)).offerPhunkForSale(PHUNK, PRICE);
    }

    // ---- the bug, on the live version -------------------------------------------

    function test_V3_5_frontrunner_takes_buyers_eth() public {
        EtherPhunksMarketV3_5 m = EtherPhunksMarketV3_5(payable(_deploy(address(new EtherPhunksMarketV3_5()))));
        _list(address(m));

        // buyer checked: listed by the real seller. Attacker front-runs:
        vm.prank(attacker);
        m.offerPhunkForSale(PHUNK, PRICE);

        bytes32[] memory ids = new bytes32[](1); ids[0] = PHUNK;
        uint[] memory ps = new uint[](1); ps[0] = PRICE;
        vm.prank(buyer);
        m.batchBuyPhunk{value: PRICE}(ids, ps);

        assertEq(m.pendingWithdrawals(attacker), PRICE, "attacker got the ETH");
        assertEq(m.pendingWithdrawals(seller), 0, "real seller got nothing");
    }

    // ---- V3_6 ---------------------------------------------------------------------

    EtherPhunksMarketV3_6 m6;

    function _v36() internal {
        m6 = EtherPhunksMarketV3_6(payable(_deploy(address(new EtherPhunksMarketV3_6()))));
        _list(address(m6));
    }

    function _arrs(address s) internal pure returns (bytes32[] memory ids, uint[] memory ps, address[] memory ss) {
        ids = new bytes32[](1); ids[0] = PHUNK;
        ps = new uint[](1); ps[0] = PRICE;
        ss = new address[](1); ss[0] = s;
    }

    function test_V3_6_frontrun_reverts_with_seller_changed() public {
        _v36();
        vm.prank(attacker);
        m6.offerPhunkForSale(PHUNK, PRICE);

        (bytes32[] memory ids, uint[] memory ps, address[] memory ss) = _arrs(seller);
        vm.prank(buyer);
        vm.expectRevert(abi.encodeWithSelector(
            EtherPhunksMarketV3_6.SellerChanged.selector, PHUNK, seller, attacker));
        m6.batchBuyPhunkFrom{value: PRICE}(ids, ps, ss);

        assertEq(buyer.balance, 10 ether, "buyer keeps ETH");
    }

    function test_V3_6_honest_buy_pays_real_seller() public {
        _v36();
        (bytes32[] memory ids, uint[] memory ps, address[] memory ss) = _arrs(seller);
        vm.prank(buyer);
        m6.batchBuyPhunkFrom{value: PRICE}(ids, ps, ss);
        assertEq(m6.pendingWithdrawals(seller), PRICE, "no royalty set -> full price");
        (bool forSale,,,,) = m6.phunksOfferedForSale(PHUNK);
        assertFalse(forSale);
    }

    function test_V3_6_old_batchBuyPhunk_retired() public {
        _v36();
        (bytes32[] memory ids, uint[] memory ps,) = _arrs(seller);
        vm.prank(buyer);
        vm.expectRevert(EtherPhunksMarketV3_6.UseBatchBuyPhunkFrom.selector);
        m6.batchBuyPhunk{value: PRICE}(ids, ps);
    }

    function test_V3_6_wrong_value_and_length_rejected() public {
        _v36();
        (bytes32[] memory ids, uint[] memory ps, address[] memory ss) = _arrs(seller);
        vm.prank(buyer);
        vm.expectRevert("Incorrect Ether amount");
        m6.batchBuyPhunkFrom{value: PRICE + 1}(ids, ps, ss);

        address[] memory none = new address[](0);
        vm.prank(buyer);
        vm.expectRevert("Lengths mismatch");
        m6.batchBuyPhunkFrom{value: PRICE}(ids, ps, none);
    }

    function test_V3_6_fake_depositor_cannot_delist_real_listing() public {
        _v36();
        vm.prank(attacker);
        vm.expectRevert(EtherPhunksMarketV3_6.NotListingSeller.selector);
        m6.phunkNoLongerForSale(PHUNK);

        // attacker withdrawing its fake record leaves the real listing intact
        vm.prank(attacker);
        m6.withdrawPhunk(PHUNK);
        (bool forSale,, address s,,) = m6.phunksOfferedForSale(PHUNK);
        assertTrue(forSale);
        assertEq(s, seller);

        // the real seller can still delist
        vm.prank(seller);
        m6.phunkNoLongerForSale(PHUNK);
        (forSale,,,,) = m6.phunksOfferedForSale(PHUNK);
        assertFalse(forSale);
    }

    function test_V3_6_seller_withdraw_clears_own_listing() public {
        _v36();
        vm.prank(seller);
        m6.withdrawPhunk(PHUNK);
        (bool forSale,,,,) = m6.phunksOfferedForSale(PHUNK);
        assertFalse(forSale);
    }

    function test_V3_6_seller_relist_after_hijack_restores() public {
        _v36();
        vm.prank(attacker);
        m6.offerPhunkForSale(PHUNK, 1 wei);
        vm.prank(seller);
        m6.offerPhunkForSale(PHUNK, PRICE);
        (bytes32[] memory ids, uint[] memory ps, address[] memory ss) = _arrs(seller);
        vm.prank(buyer);
        m6.batchBuyPhunkFrom{value: PRICE}(ids, ps, ss);
        assertEq(m6.pendingWithdrawals(seller), PRICE);
    }

    function test_V3_6_impl_cannot_be_initialized() public {
        EtherPhunksMarketV3_6 impl = new EtherPhunksMarketV3_6();
        vm.expectRevert();
        impl.initialize(6, address(0xBEEF));
        assertTrue(impl.supportsBatchBuyFrom());
    }

    /// Upgrade-in-place from V3_5 keeps balances, listings and bids.
    function test_upgrade_from_V3_5_preserves_state() public {
        // V3_5 has no UUPS hook (live proxy is Transparent), so emulate by deploying the
        // proxy on V3_5 and rewriting the ERC-1967 impl slot, as ProxyAdmin.upgradeAndCall does.
        address p = _deploy(address(new EtherPhunksMarketV3_5()));
        _list(p);
        vm.prank(buyer);
        EtherPhunksMarketV3_5(payable(p)).enterBid{value: 2 ether}(PHUNK, seller);

        bytes32 slot = 0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc;
        vm.store(p, slot, bytes32(uint256(uint160(address(new EtherPhunksMarketV3_6())))));
        EtherPhunksMarketV3_6 up = EtherPhunksMarketV3_6(payable(p));

        (bool forSale,, address s, uint v,) = up.phunksOfferedForSale(PHUNK);
        assertTrue(forSale); assertEq(s, seller); assertEq(v, PRICE);
        (bool hasBid,, uint bv,) = up.bids(seller, PHUNK);
        assertTrue(hasBid); assertEq(bv, 2 ether);
        assertEq(up.contractVersion(), 6);
        assertTrue(up.supportsBatchBuyFrom());
    }
}
