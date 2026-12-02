// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Test.sol";
import {QuantumPhunksMarketMultiV4} from "../contracts/QuantumPhunksMarketMultiV4.sol";

interface IUUPS { function upgradeToAndCall(address, bytes calldata) external payable; }
interface IV67 {
    function ownerOf(uint256) external view returns (address);
    function setApprovalForAll(address, bool) external;
    function transferFrom(address, address, uint256) external;
}

/// MAINNET-FORK REHEARSAL of the QP market upgrade (opt-in: RUN_FORK=1, MAINNET_RPC=<url>).
/// Lists real V67 tokens on the LIVE V2 code, upgrades the live UUPS proxy 0xe977 to V4 at a
/// pinned block, and proves: config and balances preserved, the pre-upgrade listing is still
/// buyable, and a revoked approval no longer fails a sweep.
contract MarketV4ForkTest is Test {
    address constant MARKET = 0xe977EaD9f08cC450FBb54B8f80D2E92b27714b44;
    address constant V67 = 0x67B850C3C8790cc7ec76261b65fde60eFb6F1fe3;
    address constant QP = 0x19d57A31b982d3d75c16358795A4D19c803e4A72;
    address constant TEAM = 0x988D066A0fad76a89DDc87bBF16e92E1187A477c;   // team-stock holder
    bytes32 constant IMPL_SLOT = 0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc;
    uint256 constant BLOCK = 26_539_796;

    QuantumPhunksMarketMultiV4 m;
    bool on;
    address bob = address(0xB0B);

    function setUp() public {
        on = vm.envOr("RUN_FORK", uint256(0)) == 1;
        if (!on) return;
        vm.createSelectFork(vm.envOr("MAINNET_RPC", string("https://eth.drpc.org")), BLOCK);
        m = QuantumPhunksMarketMultiV4(payable(MARKET));
        vm.deal(bob, 100 ether);
    }

    function _upgrade() internal {
        address impl = address(new QuantumPhunksMarketMultiV4());
        vm.prank(QP);
        IUUPS(MARKET).upgradeToAndCall(impl, "");
        assertEq(address(uint160(uint256(vm.load(MARKET, IMPL_SLOT)))), impl);
    }

    function _listOnLive(address seller, uint256 id, uint256 price) internal {
        vm.startPrank(seller);
        IV67(V67).setApprovalForAll(MARKET, true);
        m.offerPhunkForSale(V67, id, price);          // runs the LIVE V2 code (not upgraded yet)
        vm.stopPrank();
    }

    function test_fork_preupgrade_listing_survives_and_sells() public {
        if (!on) return;
        assertEq(IV67(V67).ownerOf(5961), QP);
        _listOnLive(QP, 5961, 0.2 ether);
        uint256 pendQP0 = m.pendingWithdrawals(QP);
        bool allowed0 = m.allowedCollections(V67);
        address owner0 = m.owner();
        uint256 bal0 = MARKET.balance;

        _upgrade();

        assertEq(m.owner(), owner0);
        assertEq(m.allowedCollections(V67), allowed0);
        assertEq(m.pendingWithdrawals(QP), pendQP0);
        assertEq(MARKET.balance, bal0);
        assertEq(m.lowPriceThreshold(), 0, "V3 fee off until configured");
        (bool forSale, address seller, uint256 price,) = m.offers(V67, 5961);
        assertTrue(forSale); assertEq(seller, QP); assertEq(price, 0.2 ether);
        assertTrue(m.isOfferLive(V67, 5961), "pre-upgrade listing still live (nonce 0, no epoch)");

        vm.prank(bob);
        m.buyPhunk{value: 0.2 ether}(V67, 5961);
        assertEq(IV67(V67).ownerOf(5961), bob);
        // QP is seller AND royalty receiver: gets the whole 0.2
        assertEq(m.pendingWithdrawals(QP) - pendQP0, 0.2 ether);
    }

    function test_fork_revoked_approval_no_longer_kills_sweep() public {
        if (!on) return;
        _listOnLive(QP, 5961, 0.1 ether);
        _listOnLive(TEAM, 9, 0.1 ether);
        _upgrade();
        vm.prank(TEAM);
        IV67(V67).setApprovalForAll(MARKET, false);   // griefer / careless seller

        address[] memory cs = new address[](2); cs[0] = V67; cs[1] = V67;
        uint256[] memory ids = new uint256[](2); ids[0] = 9; ids[1] = 5961;
        uint256[] memory ps = new uint256[](2); ps[0] = 0.1 ether; ps[1] = 0.1 ether;
        vm.prank(bob);
        m.buyPhunkBatch{value: 0.2 ether}(cs, ids, ps);
        assertEq(IV67(V67).ownerOf(5961), bob, "approved item bought");
        assertEq(IV67(V67).ownerOf(9), TEAM, "unapproved item skipped, not reverted");
        assertEq(m.pendingWithdrawals(bob), 0.1 ether, "its price refunded");
    }

    function test_fork_cancelAllOffers_and_clear() public {
        if (!on) return;
        _listOnLive(TEAM, 12, 0.1 ether);
        _listOnLive(TEAM, 15, 0.1 ether);
        _upgrade();
        vm.prank(TEAM);
        m.cancelAllOffers();
        assertFalse(m.isOfferLive(V67, 12));
        assertFalse(m.isOfferLive(V67, 15));
        m.clearStaleOffer(V67, 12);
        (bool forSale,,,) = m.offers(V67, 12);
        assertFalse(forSale);
    }
}
