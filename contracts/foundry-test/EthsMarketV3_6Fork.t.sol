// SPDX-License-Identifier: MIT
pragma solidity 0.8.20;

import "forge-std/Test.sol";
import {EtherPhunksMarketV3_6} from "../contracts/V2MainnetUpgrade/EtherPhunksMarketV3_6.sol";

interface IProxyAdminV5 {
    function upgradeAndCall(address proxy, address impl, bytes calldata data) external payable;
    function owner() external view returns (address);
}

/// Mainnet-fork rehearsal of the real V3_5 -> V3_6 upgrade of the ethscriptions market
/// 0xa48a…0BfA through its ProxyAdmin, then the H1 attack and honest buys on every live
/// listing (49, from the site DB 2026-12-01). Opt-in: RUN_FORK=1 forge test --mc EthsMarketV3_6Fork
contract EthsMarketV3_6Fork is Test {
    address constant MARKET = 0xa48a43186612B179C0bc68Ea34B4932549a70BfA;
    IProxyAdminV5 constant ADMIN = IProxyAdminV5(0x1E0fE955Ee24d5766E76cE69810496dc30A11c26);
    bytes32 constant IMPL_SLOT = 0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc;
    uint256 constant BLOCK = 26535248;
    EtherPhunksMarketV3_6 m = EtherPhunksMarketV3_6(payable(MARKET));
    bytes32[] ids; uint[] prices; address[] sellers;
    bool live;

    function setUp() public {
        if (!vm.envOr("RUN_FORK", false)) return;
        live = true;
        vm.createSelectFork(vm.envOr("MAINNET_RPC", string("https://ethereum-rpc.publicnode.com")), BLOCK);
        ids.push(0x68187bef9bfc2667f977fcfa5786024307b377a90c35c445e878e8655e1d42cc); prices.push(8008134999999999954124800); sellers.push(address(bytes20(hex"f1aa941d56041d47a9a18e99609a047707fe96c7")));
        ids.push(0xf2fccb5665a3378357c3ff5bad4d2fe4c92d9e224753974bd08a3cbe6dae905b); prices.push(67000000000000000); sellers.push(address(bytes20(hex"19d57a31b982d3d75c16358795a4d19c803e4a72")));
        ids.push(0x756ef1a7ed11f7ec79d7f2bce695dd81855a48db4a515989285fe29453ebdcfb); prices.push(67000000000000000); sellers.push(address(bytes20(hex"19d57a31b982d3d75c16358795a4d19c803e4a72")));
        ids.push(0xe9007bd94fcf4f45c6e4783f35518d4157cc8bc7d73bea397f1a2a5657d9846d); prices.push(67000000000000000); sellers.push(address(bytes20(hex"19d57a31b982d3d75c16358795a4d19c803e4a72")));
        ids.push(0x2aa75bfade52e9387873ef04294cf9571e82b57a84d7159b1fbac7657013b7a1); prices.push(67000000000000000); sellers.push(address(bytes20(hex"19d57a31b982d3d75c16358795a4d19c803e4a72")));
        ids.push(0x36b8f4d7fde9feb73b4be34aa97872c6ae5ab9cb65c8cd2e3b04f6689ed4bb31); prices.push(67000000000000000); sellers.push(address(bytes20(hex"19d57a31b982d3d75c16358795a4d19c803e4a72")));
        ids.push(0x64881bb077c8311e4cf9ddb5ed40309125a55f8fc76758bb3f4b06574507eeb9); prices.push(67000000000000000); sellers.push(address(bytes20(hex"19d57a31b982d3d75c16358795a4d19c803e4a72")));
        ids.push(0x759d2a1fe784b00e811aa38c153c19eaa6716972c3a821b9224caa8e66e0d43f); prices.push(67000000000000000); sellers.push(address(bytes20(hex"19d57a31b982d3d75c16358795a4d19c803e4a72")));
        ids.push(0x748f48115a56017406eda5d46fed70f3d76d4a9c46d2c8c26088821a95cf02ad); prices.push(67000000000000000); sellers.push(address(bytes20(hex"19d57a31b982d3d75c16358795a4d19c803e4a72")));
        ids.push(0x73ecd80b2656af58f95f21085a54ddfa76bcbd7179de623fdf95b5cf22fba04c); prices.push(67000000000000000); sellers.push(address(bytes20(hex"19d57a31b982d3d75c16358795a4d19c803e4a72")));
        ids.push(0xf0470c1081325f6f8ad47d3b7e5758ce87541228401a23ba151a9d30094d2573); prices.push(67000000000000000); sellers.push(address(bytes20(hex"19d57a31b982d3d75c16358795a4d19c803e4a72")));
        ids.push(0x2beae32f42b659f86f2e9fb519965f84690730971af47eab63062ce3a89ff09b); prices.push(67000000000000000); sellers.push(address(bytes20(hex"19d57a31b982d3d75c16358795a4d19c803e4a72")));
        ids.push(0x2a35cc9ecbf7b1a3e8759976677c062c5b7887e65b4a26ab5f9f49050ccfd160); prices.push(67000000000000000); sellers.push(address(bytes20(hex"19d57a31b982d3d75c16358795a4d19c803e4a72")));
        ids.push(0x423148798e01fbd829dd0a269b1b734f118ac2d467b1eb57423c774de679ef84); prices.push(67000000000000000); sellers.push(address(bytes20(hex"19d57a31b982d3d75c16358795a4d19c803e4a72")));
        ids.push(0xf798ab78c569f13f15a2c69df10ac69a5d26bf49c507ae1805cdcbfc8b017329); prices.push(67000000000000000); sellers.push(address(bytes20(hex"19d57a31b982d3d75c16358795a4d19c803e4a72")));
        ids.push(0x0b510ba3dc1385da1e8e4f028b742fc4422f941ae39f84127308847708f796f9); prices.push(67000000000000000); sellers.push(address(bytes20(hex"19d57a31b982d3d75c16358795a4d19c803e4a72")));
        ids.push(0xd0c16a3e98bd29ce232cfb0cbbc83dead74b2038a5da8fc9078583608d8141c4); prices.push(67000000000000000); sellers.push(address(bytes20(hex"19d57a31b982d3d75c16358795a4d19c803e4a72")));
        ids.push(0xdabdb3a4540ae68e78246d4db2c4a9b264f1eec41a2966f6c0f7810d9dfb3433); prices.push(67000000000000000); sellers.push(address(bytes20(hex"19d57a31b982d3d75c16358795a4d19c803e4a72")));
        ids.push(0x499d735806529f3687c1ee445ef9775c32e6362330814b9c6d49d44cbcfcd4db); prices.push(67000000000000000); sellers.push(address(bytes20(hex"19d57a31b982d3d75c16358795a4d19c803e4a72")));
        ids.push(0x4dfa74dc7bd32f1062c1202cab0caadc8506f24e07c13573983e45eda26f62b1); prices.push(67000000000000000); sellers.push(address(bytes20(hex"19d57a31b982d3d75c16358795a4d19c803e4a72")));
        ids.push(0x2f4b634548f80b4b2cea97428be9748c7405fb1d7d44a458c8ab99bfc6a3bd1d); prices.push(67000000000000000); sellers.push(address(bytes20(hex"19d57a31b982d3d75c16358795a4d19c803e4a72")));
        ids.push(0xb8de7eb76400c55d79459bc20165bc2b21d18e38da52e91730c230fa064bf777); prices.push(67000000000000000); sellers.push(address(bytes20(hex"19d57a31b982d3d75c16358795a4d19c803e4a72")));
        ids.push(0x21ddbe9218b04a69fff3efb0d988e3dd04649efbd69a49f7538d9d7bc67be86a); prices.push(67000000000000000); sellers.push(address(bytes20(hex"19d57a31b982d3d75c16358795a4d19c803e4a72")));
        ids.push(0x2a51d1619b3f3beb62ff965d015b8f0bc40a3635e59dbb118e07901134b797d1); prices.push(36700000000000000); sellers.push(address(bytes20(hex"19d57a31b982d3d75c16358795a4d19c803e4a72")));
        ids.push(0xa807fafe854777edafd8a14e8e52a4003d929548c841c605e93bcee6057fad76); prices.push(36700000000000000); sellers.push(address(bytes20(hex"19d57a31b982d3d75c16358795a4d19c803e4a72")));
        ids.push(0xc199914462322ece7e8d2bfecf3a98e43b41c2d100c2ce75e6a3ab4eec91c63b); prices.push(36700000000000000); sellers.push(address(bytes20(hex"19d57a31b982d3d75c16358795a4d19c803e4a72")));
        ids.push(0xfe25931b5d591e8be5a018ad76f2c9a82ba27d041125d02d98566db6b880058f); prices.push(36700000000000000); sellers.push(address(bytes20(hex"19d57a31b982d3d75c16358795a4d19c803e4a72")));
        ids.push(0xa69fe315a1de151a1917c4ea6fb1a413b8cfced52f122bb772f6efbad2f7cd2a); prices.push(36700000000000000); sellers.push(address(bytes20(hex"19d57a31b982d3d75c16358795a4d19c803e4a72")));
        ids.push(0xbb46fd2fd1e7387de65f7a6bb1ead50933dc6e6194561734933972375a9f2cc6); prices.push(36700000000000000); sellers.push(address(bytes20(hex"19d57a31b982d3d75c16358795a4d19c803e4a72")));
        ids.push(0x60d294e60c5b70190f2c4df26c978e6a174967f2aba48bb2c3ba453d40b8a0e0); prices.push(36700000000000000); sellers.push(address(bytes20(hex"19d57a31b982d3d75c16358795a4d19c803e4a72")));
        ids.push(0x53a6bc287c1552cd8fa9bae2d169d15a7222af58a2955008a44d0920fec8c16f); prices.push(36700000000000000); sellers.push(address(bytes20(hex"19d57a31b982d3d75c16358795a4d19c803e4a72")));
        ids.push(0xf6f11843a0deaee8e0b8321ba4896262dfd7894c95e8f7bbaf090e63f80781f5); prices.push(36700000000000000); sellers.push(address(bytes20(hex"19d57a31b982d3d75c16358795a4d19c803e4a72")));
        ids.push(0xa3460cbe71ce835e2fbe2a00d20bf772e612b6da9114f9044bc0051779c5ef08); prices.push(36700000000000000); sellers.push(address(bytes20(hex"19d57a31b982d3d75c16358795a4d19c803e4a72")));
        ids.push(0x8a45269a47bb7c7b148f903420569479bb4746f24470974933493367021cc19c); prices.push(36700000000000000); sellers.push(address(bytes20(hex"19d57a31b982d3d75c16358795a4d19c803e4a72")));
        ids.push(0xc637d7fe542fbe3b8e0738d346a496032e2e486eacad11457cbf9039f96a0a02); prices.push(36700000000000000); sellers.push(address(bytes20(hex"19d57a31b982d3d75c16358795a4d19c803e4a72")));
        ids.push(0x489a0a6d0fa67d34743a21d52d96ea4ad2fed78a31f612e92f5aaaa4db42799d); prices.push(36700000000000000); sellers.push(address(bytes20(hex"19d57a31b982d3d75c16358795a4d19c803e4a72")));
        ids.push(0x3bb9e83eb7741c8a8e19a91fb8e4dea7650da109cc45412942e9e81b79ea3d3f); prices.push(67000000000000000); sellers.push(address(bytes20(hex"19d57a31b982d3d75c16358795a4d19c803e4a72")));
        ids.push(0x450788b43af718c94f354c20c44b658529ac9b47d2d2332cf2a158d084398991); prices.push(67000000000000000); sellers.push(address(bytes20(hex"19d57a31b982d3d75c16358795a4d19c803e4a72")));
        ids.push(0xedeec0667336f3f0bccb3e1576abb265a21a192e584ed0d09e2b290b00b09be1); prices.push(67000000000000000); sellers.push(address(bytes20(hex"19d57a31b982d3d75c16358795a4d19c803e4a72")));
        ids.push(0x812a8ce44d70dc687d57a53f62f82e72202896f34549dd45a82f0be2848a7930); prices.push(67000000000000000); sellers.push(address(bytes20(hex"19d57a31b982d3d75c16358795a4d19c803e4a72")));
        ids.push(0x206dea0b785593f8f909ead57ed6782daeebe1a2d9d8d9bb0a1a9c26f33fdf50); prices.push(67000000000000000); sellers.push(address(bytes20(hex"19d57a31b982d3d75c16358795a4d19c803e4a72")));
        ids.push(0x58b7e10d9fcdbac337a5bf76341a6942632aaa647f8581ac6bf7e28fd218d34f); prices.push(67000000000000000); sellers.push(address(bytes20(hex"19d57a31b982d3d75c16358795a4d19c803e4a72")));
        ids.push(0x3a436d96f730a00e9c22824b3a5a80429c942167f328c921820db66973d03365); prices.push(67000000000000000); sellers.push(address(bytes20(hex"19d57a31b982d3d75c16358795a4d19c803e4a72")));
        ids.push(0x04a82b5314b010dbdeee88f4118f5651b0e6810cce210d442f58cbef7132fdb6); prices.push(67000000000000000); sellers.push(address(bytes20(hex"19d57a31b982d3d75c16358795a4d19c803e4a72")));
        ids.push(0x918127783c233f6de7435d36bdb9469141204eb0b3c514c9d3429bad265c8b19); prices.push(67000000000000000); sellers.push(address(bytes20(hex"19d57a31b982d3d75c16358795a4d19c803e4a72")));
        ids.push(0x2184315ddb6a1b7743dd0acef953ab1db91192faa006ef1d71a5f6cf9823903a); prices.push(67000000000000000); sellers.push(address(bytes20(hex"19d57a31b982d3d75c16358795a4d19c803e4a72")));
        ids.push(0x4f324a468ab18b4d8f42af0e95e4c9be2915d117293e5f008851b1662d3eed85); prices.push(67000000000000000); sellers.push(address(bytes20(hex"19d57a31b982d3d75c16358795a4d19c803e4a72")));
        ids.push(0x726cdbf27864ada235afc330dfd5b9c6e22c52cea0410e3dd63b6fa24432d11b); prices.push(67000000000000000); sellers.push(address(bytes20(hex"19d57a31b982d3d75c16358795a4d19c803e4a72")));
        ids.push(0x153825a28f7f028b1773c641c40390a29ef7568a69cae181477d54f5c4241d8e); prices.push(67000000000000000); sellers.push(address(bytes20(hex"19d57a31b982d3d75c16358795a4d19c803e4a72")));
    }

    function _upgrade() internal returns (address impl) {
        impl = address(new EtherPhunksMarketV3_6());
        vm.prank(ADMIN.owner());
        ADMIN.upgradeAndCall(MARKET, impl, "");
        assertEq(address(uint160(uint256(vm.load(MARKET, IMPL_SLOT)))), impl, "impl swapped");
    }

    function test_fork_upgrade_preserves_state_and_blocks_H1_on_every_listing() public {
        if (!live) return;
        // ---- snapshot state the upgrade must not touch
        uint bal = MARKET.balance;
        uint ver = m.contractVersion(); uint bps = m.royaltyBps(); address own = m.owner(); bool paused = m.paused();
        uint[] memory owed = new uint[](sellers.length);
        uint listedBefore;
        for (uint i; i < ids.length; i++) {
            owed[i] = m.pendingWithdrawals(sellers[i]);
            (bool f,, address s, uint p,) = m.phunksOfferedForSale(ids[i]);
            if (f && s == sellers[i] && p == prices[i]) listedBefore++;
        }

        _upgrade();

        assertEq(MARKET.balance, bal); assertEq(m.contractVersion(), ver); assertEq(m.royaltyBps(), bps);
        assertEq(m.owner(), own); assertEq(m.paused(), paused); assertTrue(m.supportsBatchBuyFrom());
        for (uint i; i < ids.length; i++) assertEq(m.pendingWithdrawals(sellers[i]), owed[i], "owed preserved");

        address attacker = address(uint160(uint256(0xA77AC000000000000000000000000000000000)));
        address buyer = address(uint160(uint256(0xB0B000000000000000000000000000000000)));
        uint blocked; uint honest; uint skipped;
        for (uint i; i < ids.length; i++) {
            (bool f,, address s, uint p,) = m.phunksOfferedForSale(ids[i]);
            if (!(f && s == sellers[i] && p == prices[i])) { skipped++; continue; }
            bytes32[] memory a = new bytes32[](1); a[0] = ids[i];
            uint[] memory pp = new uint[](1); pp[0] = p;
            address[] memory ss = new address[](1); ss[0] = s;

            uint snap = vm.snapshotState();
            // attack: fake deposit + front-run overwrite
            vm.prank(attacker); (bool ok,) = MARKET.call(abi.encodePacked(ids[i])); require(ok);
            vm.roll(block.number + 6);
            // a fake depositor cannot delist the real seller's listing
            vm.prank(attacker); vm.expectRevert(EtherPhunksMarketV3_6.NotListingSeller.selector);
            m.phunkNoLongerForSale(ids[i]);
            vm.prank(attacker); m.offerPhunkForSale(ids[i], p);
            vm.deal(buyer, p);
            vm.prank(buyer);
            vm.expectRevert(abi.encodeWithSelector(EtherPhunksMarketV3_6.SellerChanged.selector, ids[i], s, attacker));
            m.batchBuyPhunkFrom{value: p}(a, pp, ss);
            assertEq(m.pendingWithdrawals(attacker), 0);
            blocked++;
            vm.revertToState(snap);

            // honest buy still works and pays the real seller (price - royalty)
            snap = vm.snapshotState();
            // royalty receiver is quantumphunks.eth (100%), which is also a seller of some items
            address rr = 0x19d57A31b982d3d75c16358795A4D19c803e4A72;
            uint before = m.pendingWithdrawals(s);
            uint rrBefore = m.pendingWithdrawals(rr);
            vm.deal(buyer, p);
            vm.prank(buyer); m.batchBuyPhunkFrom{value: p}(a, pp, ss);
            uint royalty = (p * bps) / 10000;
            if (s == rr) {
                assertEq(m.pendingWithdrawals(s) - before, p, "seller+royalty paid");
            } else {
                assertEq(m.pendingWithdrawals(s) - before, p - royalty, "seller paid");
                assertEq(m.pendingWithdrawals(rr) - rrBefore, royalty, "royalty paid");
            }
            (f,,,,) = m.phunksOfferedForSale(ids[i]); assertFalse(f);
            honest++;
            vm.revertToState(snap);
        }

        // old entrypoint is retired
        vm.deal(buyer, 1 ether);
        vm.prank(buyer); vm.expectRevert(EtherPhunksMarketV3_6.UseBatchBuyPhunkFrom.selector);
        m.batchBuyPhunk{value: 0}(new bytes32[](0), new uint[](0));

        emit log_named_uint("live listings before upgrade", listedBefore);
        emit log_named_uint("attacks blocked", blocked);
        emit log_named_uint("honest buys ok", honest);
        emit log_named_uint("skipped (not live)", skipped);
        assertEq(blocked, listedBefore); assertEq(honest, listedBefore);
    }

    /// Fuzz on the fork: random live listing, random attack price.
    function testFuzz_fork_attack_always_blocked(uint256 seed, uint96 attackPrice) public {
        if (!live) return;
        _upgrade();
        uint i = seed % ids.length;
        (bool f,, address s, uint p,) = m.phunksOfferedForSale(ids[i]);
        vm.assume(f && s == sellers[i]);
        address attacker = address(uint160(uint256(0xA77AC000000000000000000000000000000000)));
        address buyer = address(uint160(uint256(0xB0B000000000000000000000000000000000)));
        vm.prank(attacker); (bool ok,) = MARKET.call(abi.encodePacked(ids[i])); require(ok);
        vm.roll(block.number + 6);
        vm.prank(attacker); m.offerPhunkForSale(ids[i], attackPrice);
        bytes32[] memory a = new bytes32[](1); a[0] = ids[i];
        uint[] memory pp = new uint[](1); pp[0] = p;
        address[] memory ss = new address[](1); ss[0] = s;
        vm.deal(buyer, p);
        vm.prank(buyer);
        try m.batchBuyPhunkFrom{value: p}(a, pp, ss) { fail(); } catch {}
        assertEq(buyer.balance, p); assertEq(m.pendingWithdrawals(attacker), 0);
    }
}
