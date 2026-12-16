// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Test.sol";
import {QuantumPhunksMarketMultiV5} from "../contracts/QuantumPhunksMarketMultiV5.sol";

interface IUUPS5 { function upgradeToAndCall(address, bytes calldata) external payable; }
interface INft5 {
    function ownerOf(uint256) external view returns (address);
    function transferFrom(address, address, uint256) external;
}

/// MAINNET-FORK REHEARSAL of the QP market V4 -> V5 upgrade (opt-in: RUN_FORK=1, MAINNET_RPC=<url>).
/// Upgrades the LIVE proxy 0xe977 as quantumphunks.eth at a pinned block and proves: owner, config,
/// balances and the existing live listing (Phunkmas #10468 at 0.167) are untouched and still
/// buyable; batch list of real Phunkmas pieces works and those listings sell through the existing
/// sweep; batch delist works; nobody else can upgrade.
contract MarketV5ForkTest is Test {
    address constant MARKET = 0xe977EaD9f08cC450FBb54B8f80D2E92b27714b44;
    address constant V4_IMPL = 0x66aaa54B33084682A6386874d894436dC45DF9f2;
    address constant V67 = 0x67B850C3C8790cc7ec76261b65fde60eFb6F1fe3;
    address constant PHUNKMAS = 0x677bec0663F66EffEF56C6DC31d64616C29526F9;
    address constant QP = 0x19d57A31b982d3d75c16358795A4D19c803e4A72;
    bytes32 constant IMPL_SLOT = 0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc;
    uint256 constant BLOCK = 26_644_690;

    QuantumPhunksMarketMultiV5 m;
    bool on;
    address bob = address(0xB0B);

    function setUp() public {
        on = vm.envOr("RUN_FORK", uint256(0)) == 1;
        if (!on) return;
        vm.createSelectFork(vm.envOr("MAINNET_RPC", string("https://eth.drpc.org")), BLOCK);
        m = QuantumPhunksMarketMultiV5(payable(MARKET));
        vm.deal(bob, 100 ether);
    }

    function _impl() internal view returns (address) { return address(uint160(uint256(vm.load(MARKET, IMPL_SLOT)))); }

    function _upgrade() internal {
        assertEq(_impl(), V4_IMPL, "live is V4");
        address impl = address(new QuantumPhunksMarketMultiV5());
        vm.prank(QP);
        IUUPS5(MARKET).upgradeToAndCall(impl, "");
        assertEq(_impl(), impl);
    }

    function test_fork_upgrade_preserves_everything_and_old_listing_sells() public {
        if (!on) return;
        (bool s0, address seller0, uint256 p0, address to0) = m.offers(PHUNKMAS, 10468);
        bool live0 = m.isOfferLive(PHUNKMAS, 10468);
        address owner0 = m.owner();
        bool paused0 = m.marketPaused();
        bool a67 = m.allowedCollections(V67);
        bool aPm = m.allowedCollections(PHUNKMAS);
        uint256 thr0 = m.lowPriceThreshold();
        uint256 bps0 = m.lowPriceBps();
        uint256 nonce0 = m.sellerNonce(QP);
        bool tc0 = m.transferCountEnabled(V67);
        uint256 pend0 = m.pendingWithdrawals(QP);
        uint256 bal0 = MARKET.balance;
        address pts0 = m.pointsAddress();
        uint256 ppb0 = m.pointsPerBuy();

        _upgrade();

        (bool s1, address seller1, uint256 p1, address to1) = m.offers(PHUNKMAS, 10468);
        assertEq(s1, s0); assertEq(seller1, seller0); assertEq(p1, p0); assertEq(to1, to0);
        assertEq(m.isOfferLive(PHUNKMAS, 10468), live0);
        assertEq(m.owner(), owner0);
        assertEq(m.marketPaused(), paused0);
        assertEq(m.allowedCollections(V67), a67);
        assertEq(m.allowedCollections(PHUNKMAS), aPm);
        assertEq(m.lowPriceThreshold(), thr0);
        assertEq(m.lowPriceBps(), bps0);
        assertEq(m.sellerNonce(QP), nonce0);
        assertEq(m.transferCountEnabled(V67), tc0);
        assertEq(m.pendingWithdrawals(QP), pend0);
        assertEq(MARKET.balance, bal0);
        assertEq(m.pointsAddress(), pts0);
        assertEq(m.pointsPerBuy(), ppb0);
        assertTrue(m.supportsBatchOffer());

        // the listing made before the upgrade still sells
        if (s0 && live0) {
            vm.prank(bob);
            m.buyPhunk{value: p0}(PHUNKMAS, 10468);
            assertEq(INft5(PHUNKMAS).ownerOf(10468), bob);
        }
    }

    function test_fork_batch_list_real_phunkmas_then_sweep_and_delist() public {
        if (!on) return;
        _upgrade();
        address[] memory cs = new address[](4);
        uint256[] memory ids = new uint256[](4);
        uint256[] memory ps = new uint256[](4);
        ids[0] = 10457; ids[1] = 10458; ids[2] = 10462; ids[3] = 10469;
        for (uint256 i; i < 4; ++i) { cs[i] = PHUNKMAS; ps[i] = 0.1 ether + i; assertEq(INft5(PHUNKMAS).ownerOf(ids[i]), QP); }

        vm.prank(QP);
        uint256 g = gasleft();
        m.batchOfferPhunkForSale(cs, ids, ps);
        emit log_named_uint("gas, 4 real listings in one tx", g - gasleft());
        for (uint256 i; i < 4; ++i) assertTrue(m.isOfferLive(PHUNKMAS, ids[i]));

        // delist the last two in one tx
        address[] memory dc = new address[](2); dc[0] = PHUNKMAS; dc[1] = PHUNKMAS;
        uint256[] memory di = new uint256[](2); di[0] = 10462; di[1] = 10469;
        vm.prank(QP);
        m.batchPhunkNoLongerForSale(dc, di);
        assertFalse(m.isOfferLive(PHUNKMAS, 10462));
        assertFalse(m.isOfferLive(PHUNKMAS, 10469));

        // sweep all four: the two still listed sell, the delisted two are skipped and refunded
        uint256 pend0 = m.pendingWithdrawals(QP);
        vm.prank(bob);
        m.buyPhunkBatch{value: ps[0] + ps[1] + ps[2] + ps[3]}(cs, ids, ps);
        assertEq(INft5(PHUNKMAS).ownerOf(10457), bob);
        assertEq(INft5(PHUNKMAS).ownerOf(10458), bob);
        assertEq(INft5(PHUNKMAS).ownerOf(10462), QP);
        assertEq(INft5(PHUNKMAS).ownerOf(10469), QP);
        assertEq(m.pendingWithdrawals(bob), ps[2] + ps[3], "skipped items refunded");
        assertGt(m.pendingWithdrawals(QP), pend0, "seller paid");
    }

    function test_fork_batch_list_refuses_tokens_caller_does_not_own() public {
        if (!on) return;
        _upgrade();
        address[] memory cs = new address[](1); cs[0] = PHUNKMAS;
        uint256[] memory ids = new uint256[](1); ids[0] = 10457;   // QP's, not bob's
        uint256[] memory ps = new uint256[](1); ps[0] = 1;
        vm.prank(bob);
        vm.expectRevert();
        m.batchOfferPhunkForSale(cs, ids, ps);
    }

    function test_fork_only_qp_can_upgrade() public {
        if (!on) return;
        address impl = address(new QuantumPhunksMarketMultiV5());
        vm.prank(bob);
        vm.expectRevert();
        IUUPS5(MARKET).upgradeToAndCall(impl, "");
    }
}
