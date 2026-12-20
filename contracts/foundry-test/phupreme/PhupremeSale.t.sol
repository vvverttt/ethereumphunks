// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Test.sol";
import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";
import {PhilipLotteryV67Erc721Sale} from "../../contracts/PhilipLotteryV67_Sale.sol";

/// Behaves like the live v67 NFT on the lottery path: transferFromLottery = safe transfer, so a contract
/// buyer gets onERC721Received (and can revert it).
contract SaleMockNFT {
    mapping(uint256 => address) public raw;
    address public lottery;
    function setLottery(address l) external { lottery = l; }
    function isImageSet(uint256) external pure returns (bool) { return true; }
    function ownerOfRaw(uint256 id) external view returns (address) { return raw[id]; }
    function ownerOf(uint256 id) external view returns (address) { return raw[id]; }
    function preMintTo(address to, uint256 id) external { raw[id] = to; }
    function mintFromLottery(address to, uint256 id) external {
        require(msg.sender == lottery && raw[id] == address(0), "mint");
        raw[id] = to; _check(to, address(0), id);
    }
    function transferFromLottery(address to, uint256 id) external {
        require(msg.sender == lottery, "not lottery");
        require(raw[id] == lottery, "not held");
        raw[id] = to; _check(to, lottery, id);
    }
    function _check(address to, address from, uint256 id) internal {
        if (to.code.length != 0) {
            bytes4 r = IRecv(to).onERC721Received(msg.sender, from, id, "");
            require(r == IRecv.onERC721Received.selector, "bad receiver");
        }
    }
}
interface IRecv { function onERC721Received(address, address, uint256, bytes calldata) external returns (bytes4); }

contract MockVRF {
    uint256 public nextId = 1;
    function calculateRequestPriceNative(uint32, uint32) external pure returns (uint256) { return 0.001 ether; }
    function requestRandomWordsInNative(uint32, uint16, uint32, bytes calldata) external payable returns (uint256) { return nextId++; }
}

/// Contract buyer: accepts NFTs, refuses ETH (so its refund must be escrowed, not lost or blocking).
contract NoEthBuyer {
    function buy(PhilipLotteryV67Erc721Sale l, uint256[] calldata ids) external payable { l.buy{value: msg.value}(ids); }
    function onERC721Received(address, address, uint256, bytes calldata) external pure returns (bytes4) { return this.onERC721Received.selector; }
    function withdraw(PhilipLotteryV67Erc721Sale l) external { l.withdrawRefund(); }
    receive() external payable { revert("no eth"); }
}
/// Contract buyer that refuses the NFT: the whole buy must revert, nothing changes.
contract RejectNftBuyer {
    function buy(PhilipLotteryV67Erc721Sale l, uint256[] calldata ids) external payable { l.buy{value: msg.value}(ids); }
    function onERC721Received(address, address, uint256, bytes calldata) external pure returns (bytes4) { revert("no"); }
    receive() external payable {}
}
/// Tries to re-enter buy() from the NFT hook.
contract ReenterBuyer {
    PhilipLotteryV67Erc721Sale public l; uint256 public other; bool public tried; bool public reentered;
    function set(PhilipLotteryV67Erc721Sale l_, uint256 other_) external { l = l_; other = other_; }
    function buy(uint256[] calldata ids) external payable { l.buy{value: msg.value}(ids); }
    function onERC721Received(address, address, uint256, bytes calldata) external returns (bytes4) {
        if (!tried) {
            tried = true;
            uint256[] memory ids = new uint256[](1); ids[0] = other;
            try l.buy{value: 0}(ids) { reentered = true; } catch {}
        }
        return this.onERC721Received.selector;
    }
    receive() external payable {}
}

/// Stand-in for delegate.xyz v2 (etched at its real address in tests).
contract MockDelegateRegistry {
    mapping(address => mapping(address => bool)) public all;                       // to => from
    mapping(address => mapping(address => mapping(address => bool))) public forContract; // to => from => contract
    function setAll(address to, address from, bool v) external { all[to][from] = v; }
    function setContract(address to, address from, address c, bool v) external { forContract[to][from][c] = v; }
    function checkDelegateForContract(address to, address from, address c, bytes32) external view returns (bool) {
        return all[to][from] || forContract[to][from][c];
    }
}

contract PhupremeSaleBase is Test {
    PhilipLotteryV67Erc721Sale l;
    SaleMockNFT nft;
    MockVRF vrf;
    address payable treasury = payable(address(0x7EA));
    address alice = address(0xA11CE);
    address bob = address(0xB0B);

    // classes like the real plan: 1 regular, 2 Dysto, 3 plain turtle (tiered), 4 1/1 turtle
    uint96 constant P1 = 0.00367 ether;
    uint96 constant P2 = 0.0067 ether;
    uint96 constant P3 = 0.0167 ether;
    uint96 constant STEP3 = 0.01 ether;
    uint96 constant P4 = 0.067 ether;
    uint24 constant TIER = 5;     // small tier for tests (real: 1194)
    uint256 constant HELD = 200;  // ids 1..200 held by the lottery

    function setUp() public virtual {
        nft = new SaleMockNFT();
        vrf = new MockVRF();
        l = PhilipLotteryV67Erc721Sale(payable(address(new ERC1967Proxy(
            address(new PhilipLotteryV67Erc721Sale()),
            abi.encodeCall(PhilipLotteryV67Erc721Sale.initialize, (address(nft), treasury))))));
        nft.setLottery(address(l));
        for (uint256 id = 1; id <= HELD; ++id) nft.preMintTo(address(l), id);
        // ids 1-50 class 1, 51-100 class 2, 101-180 class 3, 181-200 class 4
        _setClasses(1, 50, 1); _setClasses(51, 100, 2); _setClasses(101, 180, 3); _setClasses(181, 200, 4);
        l.setSaleClass(1, P1, 0, 0, 0);
        l.setSaleClass(2, P2, 0, 0, 0);
        l.setSaleClass(3, P3, STEP3, TIER, 2);
        l.setSaleClass(4, P4, 0, 0, 0);
        l.setSaleOpen(true);
        vm.deal(alice, 1e30);
        vm.deal(bob, 1000 ether);
    }

    mapping(uint256 => uint256) internal _words;
    uint256[] internal _touched;
    function _setClasses(uint256 from, uint256 to, uint256 cls) internal {
        delete _touched;
        for (uint256 id = from; id <= to; ++id) {
            uint256 w = id >> 6; uint256 sh = (id & 63) << 2;
            _words[w] = (_words[w] & ~(uint256(0xF) << sh)) | (cls << sh);
        }
        uint256 a = from >> 6; uint256 b = to >> 6;
        uint256[] memory idx = new uint256[](b - a + 1);
        uint256[] memory ws = new uint256[](b - a + 1);
        for (uint256 w = a; w <= b; ++w) { idx[w - a] = w; ws[w - a] = _words[w]; }
        l.setClassWords(idx, ws);
    }

    function _ids1(uint256 a) internal pure returns (uint256[] memory r) { r = new uint256[](1); r[0] = a; }
    function _range(uint256 from, uint256 n) internal pure returns (uint256[] memory r) {
        r = new uint256[](n); for (uint256 i; i < n; ++i) r[i] = from + i;
    }
    function _quote(uint256[] memory ids) internal view returns (uint256 t) {
        // replicate tier logic off-chain: walk the ids in order
        uint256[16] memory soldNow;
        for (uint256 c = 1; c <= 4; ++c) { (, , , , uint24 s) = l.saleClasses(c); soldNow[c] = s; }
        for (uint256 i; i < ids.length; ++i) {
            uint256 c = l.classOf(ids[i]);
            (uint96 p, uint96 st, uint24 ts, uint8 ms, ) = l.saleClasses(c);
            uint256 steps = ts == 0 ? 0 : soldNow[c] / ts; if (steps > ms) steps = ms;
            uint256 exact = l.levelPrices(c, steps);
            t += exact != 0 ? exact : uint256(p) + steps * uint256(st);
            soldNow[c]++;
        }
    }
    function _solvent() internal view {
        assertGe(address(l).balance, l.totalPendingRefunds() + l.totalCommittedETH(), "insolvent");
    }
}

contract PhupremeSaleTest is PhupremeSaleBase {
    event Sold(address indexed buyer, uint256 indexed tokenId, uint256 cls, uint256 price);

    function test_classes_and_prices() public view {
        assertEq(l.classOf(1), 1); assertEq(l.classOf(50), 1);
        assertEq(l.classOf(51), 2); assertEq(l.classOf(101), 3); assertEq(l.classOf(200), 4);
        assertEq(l.classOf(201), 0); assertEq(l.classOf(0), 0);
        assertEq(l.priceOf(1), P1); assertEq(l.priceOf(51), P2); assertEq(l.priceOf(101), P3); assertEq(l.priceOf(181), P4);
        assertEq(l.priceOf(201), 0, "class 0 not for sale");
    }

    function test_buy_one_each_class() public {
        uint256[] memory ids = new uint256[](4); ids[0] = 1; ids[1] = 51; ids[2] = 101; ids[3] = 181;
        uint256 total = uint256(P1) + P2 + P3 + P4;
        vm.expectEmit(true, true, false, true); emit Sold(alice, 1, 1, P1);
        vm.prank(alice, alice); uint256 paid = l.buy{value: total}(ids);
        assertEq(paid, total);
        for (uint256 i; i < 4; ++i) { assertEq(nft.raw(ids[i]), alice); assertTrue(l.reserved(ids[i])); assertEq(l.priceOf(ids[i]), 0); }
        assertEq(l.pendingRefunds(treasury), total, "treasury credited");
        assertEq(address(l).balance, total);
        _solvent();
    }

    function test_tiers_step_and_cap() public {
        // class 3: 5 at 0.0167, 5 at 0.0267, then 0.0367 forever (maxSteps 2)
        uint256 base = 101;
        for (uint256 i; i < 20; ++i) {
            uint256 expect = i < 5 ? P3 : i < 10 ? P3 + STEP3 : P3 + 2 * STEP3;
            assertEq(l.priceOf(base + i), expect, "tier price");
            vm.prank(alice, alice); l.buy{value: expect}(_ids1(base + i));
        }
        (, , , , uint24 sold) = l.saleClasses(3);
        assertEq(sold, 20);
    }

    function test_tier_changes_inside_one_batch() public {
        uint256[] memory ids = _range(101, 12);   // 5 @P3, 5 @P3+S, 2 @P3+2S
        uint256 expect = 5 * uint256(P3) + 5 * (P3 + STEP3) + 2 * (P3 + 2 * STEP3);
        assertEq(_quote(ids), expect);
        vm.prank(alice, alice); vm.expectRevert(PhilipLotteryV67Erc721Sale.InvalidPayment.selector);
        l.buy{value: expect - 1}(ids);
        vm.prank(alice, alice); assertEq(l.buy{value: expect}(ids), expect);
    }

    function test_excess_refunded() public {
        uint256 before = alice.balance;
        vm.prank(alice, alice); l.buy{value: 1 ether}(_ids1(1));
        assertEq(alice.balance, before - P1, "only the price is kept");
        assertEq(l.pendingRefunds(alice), 0);
        _solvent();
    }

    function test_refund_escrowed_when_buyer_refuses_eth() public {
        NoEthBuyer b = new NoEthBuyer(); vm.deal(address(b), 1 ether);
        vm.prank(address(b), address(b)); b.buy{value: 1 ether}(l, _ids1(1));
        assertEq(nft.raw(1), address(b));
        assertEq(l.pendingRefunds(address(b)), 1 ether - P1, "excess escrowed, not lost");
        _solvent();
    }

    function test_nft_refusal_reverts_everything() public {
        RejectNftBuyer b = new RejectNftBuyer();
        vm.deal(address(b), 1 ether);
        vm.prank(address(b), address(b));
        vm.expectRevert(bytes("no"));   // the buyer's own hook refusal bubbles up
        b.buy{value: P1}(l, _ids1(1));
        assertEq(nft.raw(1), address(l)); assertFalse(l.reserved(1)); assertEq(l.pendingRefunds(treasury), 0);
        (, , , , uint24 sold) = l.saleClasses(1); assertEq(sold, 0);
    }

    function test_reentry_blocked() public {
        ReenterBuyer b = new ReenterBuyer(); b.set(l, 2);
        vm.deal(address(b), 1 ether); vm.prank(address(b), address(b)); b.buy{value: P1}(_ids1(1));
        assertTrue(b.tried()); assertFalse(b.reentered(), "re-entry must fail");
        assertEq(nft.raw(2), address(l));
    }

    function test_reverts() public {
        vm.startPrank(alice, alice);
        vm.expectRevert(PhilipLotteryV67Erc721Sale.InvalidQuantity.selector); l.buy{value: 0}(new uint256[](0));
        vm.expectRevert(PhilipLotteryV67Erc721Sale.InvalidQuantity.selector); l.buy{value: 100 ether}(_range(1, 51));
        vm.expectRevert(abi.encodeWithSelector(PhilipLotteryV67Erc721Sale.NotForSale.selector, 201)); l.buy{value: 1 ether}(_ids1(201)); // class 0
        vm.expectRevert(abi.encodeWithSelector(PhilipLotteryV67Erc721Sale.NotForSale.selector, 10001)); l.buy{value: 1 ether}(_ids1(10001));
        uint256[] memory dup = new uint256[](2); dup[0] = 3; dup[1] = 3;
        vm.expectRevert(abi.encodeWithSelector(PhilipLotteryV67Erc721Sale.NotForSale.selector, 3)); l.buy{value: 1 ether}(dup);
        vm.expectRevert(PhilipLotteryV67Erc721Sale.InvalidPayment.selector); l.buy{value: P1 - 1}(_ids1(1));
        vm.stopPrank();
        // not held by the lottery (class set, but owned elsewhere)
        _setClasses(300, 300, 1); nft.preMintTo(bob, 300);
        vm.prank(alice, alice); vm.expectRevert(abi.encodeWithSelector(PhilipLotteryV67Erc721Sale.NotForSale.selector, 300)); l.buy{value: 1 ether}(_ids1(300));
        // owner hold via setReserved
        l.setReserved(5, true);
        vm.prank(alice, alice); vm.expectRevert(abi.encodeWithSelector(PhilipLotteryV67Erc721Sale.NotForSale.selector, 5)); l.buy{value: 1 ether}(_ids1(5));
        // price 0 class (configured class without a price) is not for sale
        l.setSaleClass(1, 0, 0, 0, 0);
        vm.prank(alice, alice); vm.expectRevert(abi.encodeWithSelector(PhilipLotteryV67Erc721Sale.NotForSale.selector, 1)); l.buy{value: 1 ether}(_ids1(1));
        // closed
        l.setSaleOpen(false);
        vm.prank(alice, alice); vm.expectRevert(PhilipLotteryV67Erc721Sale.SaleClosed.selector); l.buy{value: 1 ether}(_ids1(51));
    }

    function test_bought_once_never_again_even_if_returned() public {
        vm.prank(alice, alice); l.buy{value: P1}(_ids1(1));
        nft.preMintTo(address(l), 1);   // someone sends it back to the lottery
        assertEq(l.priceOf(1), 0, "reserved after sale");
        vm.prank(bob, bob); vm.expectRevert(abi.encodeWithSelector(PhilipLotteryV67Erc721Sale.NotForSale.selector, 1));
        l.buy{value: 1 ether}(_ids1(1));
    }

    function test_only_owner() public {
        vm.startPrank(alice, alice);
        vm.expectRevert(); l.setSaleOpen(false);
        vm.expectRevert(); l.setSaleClass(1, 1, 0, 0, 0);
        vm.expectRevert(); l.setClassWords(new uint256[](1), new uint256[](1));
        vm.stopPrank();
    }

    function test_admin_bounds() public {
        vm.expectRevert(PhilipLotteryV67Erc721Sale.InvalidSize.selector); l.setSaleClass(0, 1, 0, 0, 0);
        vm.expectRevert(PhilipLotteryV67Erc721Sale.InvalidSize.selector); l.setSaleClass(16, 1, 0, 0, 0);
        uint256[] memory idx = new uint256[](1); idx[0] = 157; // 10,000 >> 6 = 156 is the last word
        vm.expectRevert(PhilipLotteryV67Erc721Sale.TokenOutOfRange.selector); l.setClassWords(idx, new uint256[](1));
        vm.expectRevert(PhilipLotteryV67Erc721Sale.LengthMismatch.selector); l.setClassWords(new uint256[](2), new uint256[](1));
    }

    function test_setSaleClass_keeps_sold() public {
        vm.prank(alice, alice); l.buy{value: 1 ether}(_range(101, 6));
        l.setSaleClass(3, P3, STEP3, TIER, 2);
        (, , , , uint24 sold) = l.saleClasses(3);
        assertEq(sold, 6);
        assertEq(l.priceOf(110), P3 + STEP3);
    }

    // Exact uneven levels: 0.00367 -> 0.0067 -> 0.00967 (the real non-turtle plan), crossing levels in one batch.
    function _unevenClass1() internal returns (uint96[] memory lv) {
        l.setSaleClass(1, P1, 0.003 ether, TIER, 2);
        lv = new uint96[](3); lv[0] = 0.00367 ether; lv[1] = 0.0067 ether; lv[2] = 0.00967 ether;
        l.setLevelPrices(1, lv);
    }

    function test_level_prices_exact_uneven() public {
        _unevenClass1();
        for (uint256 i; i < 20; ++i) {
            uint256 expect = i < 5 ? 0.00367 ether : i < 10 ? 0.0067 ether : 0.00967 ether;
            assertEq(l.priceOf(1 + i), expect, "level price");
            vm.prank(alice, alice); l.buy{value: expect}(_ids1(1 + i));
        }
    }

    function test_level_prices_inside_one_batch() public {
        _unevenClass1();
        uint256[] memory ids = _range(1, 12);   // 5 @0.00367, 5 @0.0067, 2 @0.00967
        uint256 expect = 5 * 0.00367 ether + 5 * 0.0067 ether + 2 * 0.00967 ether;
        assertEq(_quote(ids), expect);
        vm.prank(alice, alice); vm.expectRevert(PhilipLotteryV67Erc721Sale.InvalidPayment.selector);
        l.buy{value: expect - 1}(ids);
        vm.prank(alice, alice); assertEq(l.buy{value: expect}(ids), expect);
    }

    function test_level_prices_zero_falls_back_to_step() public {
        l.setSaleClass(1, P1, 0.003 ether, TIER, 2);
        uint96[] memory lv = new uint96[](2); lv[1] = 0.0067 ether;   // level 0 unset
        l.setLevelPrices(1, lv);
        assertEq(l.priceOf(1), P1, "level 0 uses price");
        vm.prank(alice, alice); l.buy{value: 1 ether}(_range(1, 5));
        assertEq(l.priceOf(6), 0.0067 ether, "level 1 exact");
        vm.prank(alice, alice); l.buy{value: 1 ether}(_range(6, 5));
        assertEq(l.priceOf(11), uint256(P1) + 2 * 0.003 ether, "level 2 unset -> step");
    }

    function test_level_prices_must_not_fall_and_owner_only() public {
        uint96[] memory lv = new uint96[](3); lv[0] = 0.0067 ether; lv[1] = 0.00367 ether; lv[2] = 0.00967 ether;
        vm.expectRevert(PhilipLotteryV67Erc721Sale.InvalidPayment.selector); l.setLevelPrices(1, lv);
        vm.expectRevert(PhilipLotteryV67Erc721Sale.InvalidSize.selector); l.setLevelPrices(0, new uint96[](1));
        vm.expectRevert(PhilipLotteryV67Erc721Sale.InvalidSize.selector); l.setLevelPrices(16, new uint96[](1));
        vm.expectRevert(PhilipLotteryV67Erc721Sale.InvalidSize.selector); l.setLevelPrices(1, new uint96[](257));
        vm.prank(alice, alice); vm.expectRevert(); l.setLevelPrices(1, new uint96[](1));
    }

    function testFuzz_level_prices_rise(uint96 a, uint96 b, uint96 c, uint8 n) public {
        a = uint96(bound(a, 1, 1 ether)); b = uint96(bound(b, a, 2 ether)); c = uint96(bound(c, b, 3 ether));
        l.setSaleClass(1, P1, 0, TIER, 2);
        uint96[] memory lv = new uint96[](3); lv[0] = a; lv[1] = b; lv[2] = c;
        l.setLevelPrices(1, lv);
        uint256 k = bound(n, 1, 40);
        uint256 last;
        for (uint256 i; i < k; ++i) {
            uint256 p = l.priceOf(1 + i);
            assertGe(p, last, "price never falls");
            last = p;
            vm.prank(alice, alice); l.buy{value: p}(_ids1(1 + i));
        }
    }

    function test_id_10000_sellable() public {
        nft.preMintTo(address(l), 10000);
        _setClasses(10000, 10000, 4);
        assertEq(l.priceOf(10000), P4);
        vm.prank(alice, alice); l.buy{value: P4}(_ids1(10000));
        assertEq(nft.raw(10000), alice);
    }

    function test_buy_removes_from_lottery_pool() public {
        l.addPoolTokens(_range(1, 10));
        assertEq(l.poolSize(), 10);
        vm.prank(alice, alice); l.buy{value: 1 ether}(_ids1(4));
        assertEq(l.poolSize(), 9);
        uint256[] memory items = l.poolItems(0, 9);
        for (uint256 i; i < 9; ++i) assertTrue(items[i] != 4);
    }

    function test_surplus_withdraw_cannot_take_sale_money() public {
        vm.prank(alice, alice); l.buy{value: P4}(_ids1(181));
        vm.expectRevert(PhilipLotteryV67Erc721Sale.InvalidPayment.selector);
        l.withdrawSurplusETH(payable(address(this)), 1);
        vm.prank(treasury); l.withdrawRefund();
        assertEq(treasury.balance, P4);
        assertEq(address(l).balance, 0);
    }

    function test_carl_routing_applies() public {
        address router = address(0xCA21);
        l.setCarlBondRouter(router); l.setCarlRouteBps(2500); l.setCarlRoutingEnabled(true);
        vm.prank(alice, alice); l.buy{value: P4}(_ids1(181));
        assertEq(l.pendingRefunds(router), uint256(P4) / 4);
        assertEq(l.pendingRefunds(treasury), P4 - uint256(P4) / 4);
        _solvent();
    }

    // ─── fuzz ───

    // ─── fair-distribution limits ───
    function test_contract_callers_rejected() public {
        NoEthBuyer b = new NoEthBuyer();
        vm.expectRevert(PhilipLotteryV67Erc721Sale.OnlyEOA.selector);
        b.buy{value: 1 ether}(l, _ids1(1));
    }

    function test_wallet_cap_67_across_classes() public {
        assertEq(l.maxPerWallet(), 67, "initialize default, same as live");
        vm.prank(alice, alice); l.buy{value: 10 ether}(_range(1, 50));      // ids 1-50, class 1
        vm.prank(alice, alice); l.buy{value: 10 ether}(_range(51, 17));     // ids 51-67, class 2: 67 in all
        assertEq(l.lotteryMintsOf(alice), 67);
        vm.prank(alice, alice); vm.expectRevert(PhilipLotteryV67Erc721Sale.WalletLimitReached.selector);
        l.buy{value: 1 ether}(_ids1(68));
        vm.prank(bob, bob); l.buy{value: 1 ether}(_ids1(68));               // other wallets unaffected
    }

    function test_wallet_cap_whole_batch_or_nothing() public {
        vm.prank(alice, alice); l.buy{value: 10 ether}(_range(1, 50));
        vm.prank(alice, alice); vm.expectRevert(PhilipLotteryV67Erc721Sale.WalletLimitReached.selector);
        l.buy{value: 10 ether}(_range(51, 18));                            // 68 > 67: none sold
        assertEq(nft.raw(51), address(l)); assertEq(l.lotteryMintsOf(alice), 50);
    }

    function test_wallet_cap_zero_means_no_cap() public {
        l.setMaxPerWallet(0);
        vm.prank(alice, alice); l.buy{value: 10 ether}(_range(1, 50));
        vm.prank(alice, alice); l.buy{value: 10 ether}(_range(51, 50));
        assertEq(l.lotteryMintsOf(alice), 100);
    }

    function testFuzz_wallet_cap(uint8 total, uint8 n1, uint8 n2) public {
        total = uint8(bound(total, 0, 80)); n1 = uint8(bound(n1, 1, 50)); n2 = uint8(bound(n2, 1, 50));
        l.setMaxPerWallet(total);
        bool ok1 = total == 0 || n1 <= total;
        vm.prank(alice, alice);
        if (ok1) l.buy{value: 10 ether}(_range(1, n1));
        else { vm.expectRevert(PhilipLotteryV67Erc721Sale.WalletLimitReached.selector); l.buy{value: 10 ether}(_range(1, n1)); }
        uint256 had = ok1 ? n1 : 0;
        bool ok2 = total == 0 || had + n2 <= total;
        vm.prank(alice, alice);
        if (ok2) l.buy{value: 10 ether}(_range(101, n2));
        else { vm.expectRevert(PhilipLotteryV67Erc721Sale.WalletLimitReached.selector); l.buy{value: 10 ether}(_range(101, n2)); }
        assertEq(l.lotteryMintsOf(alice), had + (ok2 ? n2 : 0));
        _solvent();
    }

    // ─── holder phases (snapshot Merkle) ───
    function _leaf(address who, uint256 id, uint8 phase) internal pure returns (bytes32) {
        return keccak256(bytes.concat(keccak256(abi.encode(who, id, phase))));
    }
    function _hp(bytes32 a, bytes32 b) internal pure returns (bytes32) {
        return a < b ? keccak256(abi.encode(a, b)) : keccak256(abi.encode(b, a));
    }
    /// root + proof for leaf `k` of a power-of-two leaf list
    function _tree(bytes32[] memory leaves, uint256 k) internal pure returns (bytes32 root, bytes32[] memory proof) {
        uint256 n = leaves.length; uint256 depth; while ((1 << depth) < n) depth++;
        proof = new bytes32[](depth);
        bytes32[] memory lvl = leaves; uint256 idx = k;
        for (uint256 d; d < depth; ++d) {
            proof[d] = lvl[idx ^ 1];
            bytes32[] memory nxt = new bytes32[](lvl.length / 2);
            for (uint256 i; i < nxt.length; ++i) nxt[i] = _hp(lvl[2 * i], lvl[2 * i + 1]);
            lvl = nxt; idx >>= 1;
        }
        root = lvl[0];
    }
    // snapshot: alice matched #5 via V2 (phase 1) and #182 via Philip (phase 2); bob matched #6 via V3 (phase 3)
    function _snapshot() internal pure returns (bytes32[] memory L) {
        L = new bytes32[](4);
        L[0] = _leaf(address(0xA11CE), 5, 1); L[1] = _leaf(address(0xA11CE), 182, 2);
        L[2] = _leaf(address(0xB0B), 6, 3);   L[3] = _leaf(address(0xB0B), 7, 6);
    }
    function _one8(uint8 a) internal pure returns (uint8[] memory r) { r = new uint8[](1); r[0] = a; }
    function _oneP(bytes32[] memory p) internal pure returns (bytes32[][] memory r) { r = new bytes32[][](1); r[0] = p; }

    function test_phases_gate_in_order() public {
        bytes32[] memory L = _snapshot();
        (bytes32 root, bytes32[] memory p0) = _tree(L, 0);
        (, bytes32[] memory p1) = _tree(L, 1);
        (, bytes32[] memory p2) = _tree(L, 2);
        l.setMatchConfig(1, root);
        vm.prank(alice, alice); vm.expectRevert(PhilipLotteryV67Erc721Sale.NotWhitelisted.selector);
        l.buy{value: 1 ether}(_ids1(1));                                         // public closed during phases
        vm.prank(alice, alice); vm.expectRevert(PhilipLotteryV67Erc721Sale.NotWhitelisted.selector);
        l.buyMatched{value: 1 ether}(_ids1(182), _one8(2), _oneP(p1), address(0));         // phase 2 not open yet
        uint256 bal = alice.balance;
        vm.prank(alice, alice); l.buyMatched{value: 1 ether}(_ids1(5), _one8(1), _oneP(p0), address(0));
        assertEq(nft.raw(5), alice); assertEq(bal - alice.balance, P1, "normal price, no discount");
        l.setMatchConfig(2, root);
        vm.prank(alice, alice); l.buyMatched{value: 1 ether}(_ids1(182), _one8(2), _oneP(p1), address(0));
        assertEq(nft.raw(182), alice);
        vm.prank(bob, bob); vm.expectRevert(PhilipLotteryV67Erc721Sale.NotWhitelisted.selector);
        l.buyMatched{value: 1 ether}(_ids1(6), _one8(3), _oneP(p2), address(0));           // phase 3 still shut
        l.setMatchConfig(3, root);
        vm.prank(bob, bob); l.buyMatched{value: 1 ether}(_ids1(6), _one8(3), _oneP(p2), address(0));
        l.setMatchConfig(0, root);                                               // open to all
        vm.prank(bob, bob); l.buy{value: 1 ether}(_ids1(1));
        vm.prank(bob, bob); vm.expectRevert(PhilipLotteryV67Erc721Sale.NotWhitelisted.selector);
        l.buyMatched{value: 1 ether}(_ids1(7), _one8(6), _oneP(new bytes32[](0)), address(0));
    }

    function test_proof_bound_to_holder_id_and_phase() public {
        bytes32[] memory L = _snapshot();
        (bytes32 root, bytes32[] memory p0) = _tree(L, 0);
        l.setMatchConfig(6, root);
        vm.prank(bob, bob); vm.expectRevert(PhilipLotteryV67Erc721Sale.NotWhitelisted.selector);
        l.buyMatched{value: 1 ether}(_ids1(5), _one8(1), _oneP(p0), address(0));           // someone else's proof
        vm.prank(alice, alice); vm.expectRevert(PhilipLotteryV67Erc721Sale.NotWhitelisted.selector);
        l.buyMatched{value: 1 ether}(_ids1(6), _one8(1), _oneP(p0), address(0));           // different number
        vm.prank(alice, alice); vm.expectRevert(PhilipLotteryV67Erc721Sale.NotWhitelisted.selector);
        l.buyMatched{value: 1 ether}(_ids1(5), _one8(2), _oneP(p0), address(0));           // claims a different phase
        vm.prank(alice, alice); vm.expectRevert(PhilipLotteryV67Erc721Sale.NotWhitelisted.selector);
        l.buyMatched{value: 1 ether}(_ids1(5), _one8(0), _oneP(p0), address(0));           // phase 0 never valid
        vm.prank(alice, alice); vm.expectRevert(PhilipLotteryV67Erc721Sale.LengthMismatch.selector);
        l.buyMatched{value: 1 ether}(_range(5, 2), _one8(1), _oneP(p0), address(0));
    }

    function test_resnapshot_replaces_old_root() public {
        bytes32[] memory L = _snapshot();
        (bytes32 root, bytes32[] memory p0) = _tree(L, 0);
        l.setMatchConfig(1, root);
        L[0] = _leaf(bob, 5, 1);                                                  // #5's V2 changed hands
        (bytes32 root2, bytes32[] memory q0) = _tree(L, 0);
        l.setMatchConfig(1, root2);
        vm.prank(alice, alice); vm.expectRevert(PhilipLotteryV67Erc721Sale.NotWhitelisted.selector);
        l.buyMatched{value: 1 ether}(_ids1(5), _one8(1), _oneP(p0), address(0));
        vm.prank(bob, bob); l.buyMatched{value: 1 ether}(_ids1(5), _one8(1), _oneP(q0), address(0));
        assertEq(nft.raw(5), bob);
    }

    function test_matched_buy_still_capped_and_one_owner() public {
        bytes32[] memory L = _snapshot();
        (bytes32 root, bytes32[] memory p0) = _tree(L, 0);
        l.setMatchConfig(1, root); l.setMaxPerWallet(1);
        vm.prank(alice, alice); l.buyMatched{value: 1 ether}(_ids1(5), _one8(1), _oneP(p0), address(0));
        vm.prank(alice, alice); vm.expectRevert(PhilipLotteryV67Erc721Sale.WalletLimitReached.selector);
        l.buyMatched{value: 1 ether}(_ids1(5), _one8(1), _oneP(p0), address(0));           // cap of 1 reached
        l.setMaxPerWallet(0);
        vm.prank(alice, alice); vm.expectRevert(abi.encodeWithSelector(PhilipLotteryV67Erc721Sale.NotForSale.selector, 5));
        l.buyMatched{value: 1 ether}(_ids1(5), _one8(1), _oneP(p0), address(0));           // same proof twice: already sold
        vm.expectRevert(); vm.prank(alice); l.setMatchConfig(0, bytes32(0));     // only owner
    }

    function testFuzz_merkle_any_leaf(uint256 seed, uint8 k, uint8 phase) public {
        phase = uint8(bound(phase, 1, 6)); k = uint8(bound(k, 0, 7));
        bytes32[] memory L = new bytes32[](8);
        for (uint256 i; i < 8; ++i) L[i] = keccak256(abi.encode(seed, i));
        address who = address(uint160(uint256(keccak256(abi.encode(seed, "w"))) | 1));
        uint256 id = 1 + (seed % 200);
        L[k] = _leaf(who, id, phase);
        (bytes32 root, bytes32[] memory pf) = _tree(L, k);
        l.setMatchConfig(phase, root); l.setMaxPerWallet(0);
        vm.deal(who, 1 ether);
        vm.prank(who, who); l.buyMatched{value: 1 ether}(_ids1(id), _one8(phase), _oneP(pf), address(0));
        assertEq(nft.raw(id), who);
        _solvent();
    }

    // ─── holder stage (255) + delegate.xyz ───
    address constant REG = 0x00000000000000447e69651d841bD8D104Bed493;
    function _reg() internal returns (MockDelegateRegistry r) {
        vm.etch(REG, address(new MockDelegateRegistry()).code);
        r = MockDelegateRegistry(REG);
    }
    function _holderTree() internal pure returns (bytes32[] memory L) {
        L = new bytes32[](4);
        L[0] = keccak256(bytes.concat(keccak256(abi.encode(address(0xA11CE), uint256(0), uint8(0)))));  // alice holds something
        L[1] = _leaf(address(0xA11CE), 5, 1);                                                         // and matches #5 via V2
        L[2] = _leaf(address(0xB0B), 6, 3);
        L[3] = keccak256("filler");
    }

    function test_holder_stage_any_piece() public {
        bytes32[] memory L = _holderTree();
        (bytes32 root, bytes32[] memory pm) = _tree(L, 0);
        (, bytes32[] memory p5) = _tree(L, 1);
        l.setMatchConfig(6, root);
        vm.prank(alice, alice); vm.expectRevert(PhilipLotteryV67Erc721Sale.NotWhitelisted.selector);
        l.buyAsHolder{value: 1 ether}(_ids1(181), pm, address(0));            // holder stage not open yet
        l.setMatchConfig(255, root);
        uint256[] memory any = new uint256[](3); any[0] = 1; any[1] = 120; any[2] = 181;
        vm.prank(alice, alice); l.buyAsHolder{value: 1 ether}(any, pm, address(0));
        assertEq(nft.raw(1), alice); assertEq(nft.raw(120), alice); assertEq(nft.raw(181), alice);
        vm.prank(alice, alice); l.buyMatched{value: 1 ether}(_ids1(5), _one8(1), _oneP(p5), address(0)); // matching still open
        vm.prank(bob, bob); vm.expectRevert(PhilipLotteryV67Erc721Sale.NotWhitelisted.selector);
        l.buyAsHolder{value: 1 ether}(_ids1(2), pm, address(0));               // bob isn't a holder (alice's proof)
        vm.prank(bob, bob); vm.expectRevert(PhilipLotteryV67Erc721Sale.NotWhitelisted.selector);
        l.buy{value: 1 ether}(_ids1(2));                                       // public still shut
        vm.prank(alice, alice); vm.expectRevert(PhilipLotteryV67Erc721Sale.NotWhitelisted.selector);
        l.buyAsHolder{value: 1 ether}(_ids1(2), p5, address(0));               // a match proof is not a membership proof
        l.setMatchConfig(0, root);
        vm.prank(bob, bob); l.buy{value: 1 ether}(_ids1(2));                   // public
        vm.prank(alice, alice); vm.expectRevert(PhilipLotteryV67Erc721Sale.NotWhitelisted.selector);
        l.buyAsHolder{value: 1 ether}(_ids1(3), pm, address(0));               // holder route closed once public
    }

    function test_delegate_hot_wallet_buys_for_cold() public {
        MockDelegateRegistry r = _reg();
        address carol = address(0xCA201); vm.deal(carol, 10 ether);
        bytes32[] memory L = _holderTree();
        (bytes32 root, bytes32[] memory pm) = _tree(L, 0);
        (, bytes32[] memory p5) = _tree(L, 1);
        l.setMatchConfig(255, root);
        vm.prank(carol, carol); vm.expectRevert(PhilipLotteryV67Erc721Sale.NotAuthorized.selector);
        l.buyAsHolder{value: 1 ether}(_ids1(181), pm, alice);                  // no delegation yet
        r.setContract(carol, alice, address(0xDEAD), true);                     // delegated for ANOTHER contract
        vm.prank(carol, carol); vm.expectRevert(PhilipLotteryV67Erc721Sale.NotAuthorized.selector);
        l.buyAsHolder{value: 1 ether}(_ids1(181), pm, alice);
        r.setContract(carol, alice, address(l), true);                          // delegated for this contract
        uint256 aliceBal = alice.balance; uint256 carolBal = carol.balance;
        vm.prank(carol, carol); l.buyAsHolder{value: 1 ether}(_ids1(181), pm, alice);
        assertEq(nft.raw(181), alice, "piece goes to the cold wallet");
        assertEq(carolBal - carol.balance, P4, "hot wallet pays, change back to it");
        assertEq(alice.balance, aliceBal, "cold wallet untouched");
        assertEq(l.lotteryMintsOf(alice), 1); assertEq(l.lotteryMintsOf(carol), 0);
        r.setContract(carol, alice, address(l), false); r.setAll(carol, alice, true); // "delegate everything" also works
        vm.prank(carol, carol); l.buyMatched{value: 1 ether}(_ids1(5), _one8(1), _oneP(p5), alice);
        assertEq(nft.raw(5), alice);
        vm.prank(carol, carol); vm.expectRevert(PhilipLotteryV67Erc721Sale.NotWhitelisted.selector);
        l.buyAsHolder{value: 1 ether}(_ids1(182), pm, address(0));              // carol herself is not a holder
    }

    function test_delegates_share_the_cold_wallet_cap() public {
        MockDelegateRegistry r = _reg();
        address h1 = address(0x111); address h2 = address(0x222); vm.deal(h1, 10 ether); vm.deal(h2, 10 ether);
        r.setAll(h1, alice, true); r.setAll(h2, alice, true);
        bytes32[] memory L = _holderTree();
        (bytes32 root, bytes32[] memory pm) = _tree(L, 0);
        l.setMatchConfig(255, root); l.setMaxPerWallet(3);
        vm.prank(h1, h1); l.buyAsHolder{value: 1 ether}(_range(1, 2), pm, alice);
        vm.prank(h2, h2); vm.expectRevert(PhilipLotteryV67Erc721Sale.WalletLimitReached.selector);
        l.buyAsHolder{value: 1 ether}(_range(3, 2), pm, alice);                // 2 + 2 > 3 for alice
        vm.prank(h2, h2); l.buyAsHolder{value: 1 ether}(_ids1(3), pm, alice);
        assertEq(l.lotteryMintsOf(alice), 3);
    }

    function test_vault_self_is_plain_self() public {
        bytes32[] memory L = _holderTree();
        (bytes32 root, bytes32[] memory pm) = _tree(L, 0);
        l.setMatchConfig(255, root);
        vm.prank(alice, alice); l.buyAsHolder{value: 1 ether}(_ids1(1), pm, alice); // vault == sender: no registry call
        assertEq(nft.raw(1), alice);
    }

    function testFuzz_packing(uint256 id, uint8 cls) public {
        id = bound(id, 1, 10000); cls = uint8(bound(cls, 0, 15));
        uint256 neighbour = id == 10000 ? id - 1 : id + 1;
        uint256 nb = l.classOf(neighbour);
        _setClasses(id, id, cls);
        assertEq(l.classOf(id), cls);
        assertEq(l.classOf(neighbour), nb, "neighbour untouched");
    }

    function testFuzz_tier_math(uint96 price, uint96 step, uint24 tierSize, uint8 maxSteps, uint8 buys) public {
        price = uint96(bound(price, 1, 10 ether)); step = uint96(bound(step, 0, 1 ether));
        tierSize = uint24(bound(tierSize, 0, 10)); buys = uint8(bound(buys, 1, 50));
        l.setSaleClass(3, price, step, tierSize, maxSteps);
        uint256 paidSum;
        for (uint256 i; i < 80 && i < buys; ++i) {
            uint256 steps = tierSize == 0 ? 0 : i / tierSize; if (steps > maxSteps) steps = maxSteps;
            uint256 expect = uint256(price) + steps * uint256(step);
            assertEq(l.priceOf(101 + i), expect);
            vm.prank(alice, alice); paidSum += l.buy{value: expect}(_ids1(101 + i));
        }
        assertEq(l.pendingRefunds(treasury), paidSum);
        _solvent();
    }

    function testFuzz_batch_any_mix(uint256 seed, uint8 n, uint96 extra) public {
        n = uint8(bound(n, 1, 50)); extra = uint96(bound(extra, 0, 5 ether));
        uint256[] memory ids = new uint256[](n);
        // distinct ids across all classes
        uint256 start = bound(seed, 1, HELD - n + 1);
        for (uint256 i; i < n; ++i) ids[i] = start + i;
        uint256 q = _quote(ids);
        uint256 before = alice.balance;
        vm.prank(alice, alice); uint256 paid = l.buy{value: q + extra}(ids);
        assertEq(paid, q, "contract total == off-chain quote");
        assertEq(alice.balance, before - q, "excess back");
        assertEq(l.pendingRefunds(treasury), q);
        for (uint256 i; i < n; ++i) assertEq(nft.raw(ids[i]), alice);
        _solvent();
    }
}

/// Invariant: random buyers, random batches, random overpay, owner flips the sale and reprices.
contract SaleHandler is Test {
    PhilipLotteryV67Erc721Sale l; SaleMockNFT nft; address owner;
    uint256 public paidTotal; uint256 public soldCount;
    mapping(uint256 => address) public buyerOf;
    constructor(PhilipLotteryV67Erc721Sale l_, SaleMockNFT n_, address o) { l = l_; nft = n_; owner = o; }
    function buy(uint256 seed, uint8 n, uint96 extra, uint8 who) external {
        n = uint8(bound(n, 1, 8)); extra = uint96(bound(extra, 0, 1 ether));
        address b = address(uint160(0xB000 + (who % 5)));
        uint256[] memory ids = new uint256[](n);
        for (uint256 i; i < n; ++i) ids[i] = bound(uint256(keccak256(abi.encode(seed, i))), 1, 205);
        uint256 q;
        for (uint256 i; i < n; ++i) q += l.priceOf(ids[i]) + 1 ether; // generous upper bound
        vm.deal(b, q + extra);
        vm.prank(b, b);
        try l.buy{value: q + extra}(ids) returns (uint256 paid) {
            paidTotal += paid; soldCount += n;
            for (uint256 i; i < n; ++i) buyerOf[ids[i]] = b;
        } catch {}
    }
    function flip(bool open) external { vm.prank(owner); l.setSaleOpen(open); }
    function reprice(uint96 p) external { p = uint96(bound(p, 1, 1 ether)); vm.prank(owner); l.setSaleClass(1, p, 0, 0, 0); }
}

contract PhupremeSaleInvariant is PhupremeSaleBase {
    SaleHandler h;
    function setUp() public override {
        super.setUp();
        h = new SaleHandler(l, nft, address(this));
        targetContract(address(h));
    }
    function invariant_solvent() public view { _solvent(); }
    function invariant_treasury_gets_every_wei() public view {
        assertEq(l.pendingRefunds(treasury), h.paidTotal());
    }
    function invariant_sold_counts_match() public view {
        uint256 s;
        for (uint256 c = 1; c <= 4; ++c) { (, , , , uint24 x) = l.saleClasses(c); s += x; }
        assertEq(s, h.soldCount());
    }
    function invariant_every_sold_id_reached_its_buyer() public view {
        for (uint256 id = 1; id <= 205; ++id) {
            address b = h.buyerOf(id);
            if (b != address(0)) assertEq(nft.raw(id), b);
            else if (id <= HELD) assertEq(nft.raw(id), address(l));
        }
    }
}
