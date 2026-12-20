// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Test.sol";
import {PhilipLotteryV67Erc721Sale} from "../../contracts/PhilipLotteryV67_Sale.sol";

interface IUUPS { function upgradeToAndCall(address, bytes calldata) external payable; }
interface IV67 {
    function ownerOf(uint256) external view returns (address);
    function ownerOfRaw(uint256) external view returns (address);
    function lottery() external view returns (address);
}

/// MAINNET-FORK rehearsal of the Phupreme sale upgrade (opt-in: FORK_URL=<rpc>, optional FORK_BLOCK).
/// Upgrades the live lottery proxy 0x7028…7e61 to the sale impl, proves every old value survives,
/// loads the real 10,000-id class list, and buys real v67 tokens through the real NFT.
contract PhupremeSaleForkTest is Test {
    address constant LOTTERY = 0x702862d4cb2E55452170814AAb9117cDE8287e61;
    address constant OWNER = 0x19d57A31b982d3d75c16358795A4D19c803e4A72;   // quantumphunks.eth
    address constant NFT = 0x67B850C3C8790cc7ec76261b65fde60eFb6F1fe3;
    address constant V66 = 0x988D066A0fad76a89DDc87bBF16e92E1187A477c;

    PhilipLotteryV67Erc721Sale l;
    bool on;
    uint256[] classes;   // index = token id (1..10,000)
    uint256[] words;

    function setUp() public {
        string memory url = vm.envOr("FORK_URL", string(""));
        on = bytes(url).length != 0;
        if (!on) return;
        vm.createSelectFork(url, vm.envOr("FORK_BLOCK", uint256(26_662_210)));
        l = PhilipLotteryV67Erc721Sale(payable(LOTTERY));
        string memory j = vm.readFile("foundry-test/phupreme/data/classes.json");
        classes = vm.parseJsonUintArray(j, ".classes");
        string[] memory ws = vm.parseJsonStringArray(j, ".words");
        for (uint256 i; i < ws.length; ++i) words.push(vm.parseUint(ws[i]));
    }

    function _upgradeAndLoad() internal {
        address impl = address(new PhilipLotteryV67Erc721Sale());
        vm.startPrank(OWNER);
        IUUPS(LOTTERY).upgradeToAndCall(impl, "");
        uint256[] memory idx = new uint256[](words.length);
        for (uint256 i; i < words.length; ++i) idx[i] = i;
        uint256 g = gasleft();
        l.setClassWords(idx, words);
        emit log_named_uint("gas: setClassWords (all 157 words, one tx)", g - gasleft());
        l.setSaleClass(1, 0.00367 ether, 0, 0, 0, 0);
        l.setSaleClass(2, 0.0067 ether, 0, 0, 0, 0);
        l.setSaleClass(3, 0.0167 ether, 0.01 ether, 971, 2, 0);
        l.setSaleClass(4, 0.067 ether, 0, 0, 0, 3);
        l.setSaleOpen(true);
        require(l.maxPerWallet() == 67, "live wallet cap is 67");
        vm.stopPrank();
    }

    function test_fork_upgrade_keeps_state_and_sells() public {
        if (!on) return;
        uint256 pool = l.poolSize();
        uint256 price = l.mintPrice();
        bool active = l.lotteryActive();
        address treasury = l.treasury();
        uint256 committed = l.totalCommittedETH();
        uint256 refunds = l.totalPendingRefunds();
        uint256 treasuryOwed = l.pendingRefunds(treasury);
        uint256[] memory first = l.poolItems(0, 20);
        uint256 bal = LOTTERY.balance;

        _upgradeAndLoad();

        assertEq(l.owner(), OWNER);
        assertEq(l.poolSize(), pool); assertEq(l.mintPrice(), price); assertEq(l.lotteryActive(), active);
        assertEq(l.treasury(), treasury); assertEq(l.totalCommittedETH(), committed); assertEq(l.totalPendingRefunds(), refunds);
        uint256[] memory first2 = l.poolItems(0, 20);
        for (uint256 i; i < 20; ++i) assertEq(first2[i], first[i]);
        assertEq(IV67(NFT).lottery(), LOTTERY, "NFT still trusts this lottery");

        // every id's class on-chain matches the data file
        uint256[5] memory cnt;
        for (uint256 id = 1; id <= 10000; ++id) { uint256 c = l.classOf(id); assertEq(c, classes[id], "class"); cnt[c]++; }
        assertEq(cnt[1], 3566); assertEq(cnt[2], 2167); assertEq(cnt[3], 3582); assertEq(cnt[4], 685); assertEq(cnt[0], 0);

        // find real pieces the lottery holds: one plain turtle, one 1/1 turtle, one regular non-turtle
        uint256 plain; uint256 one; uint256 reg; uint256 notHeld;
        for (uint256 id = 1; id <= 10000 && (plain == 0 || one == 0 || reg == 0 || notHeld == 0); ++id) {
            uint256 c = classes[id];
            if (c == 2) continue;
            address o = IV67(NFT).ownerOfRaw(id);
            if (o == LOTTERY && !l.reserved(id)) {
                if (c == 3 && plain == 0) plain = id;
                else if (c == 4 && one == 0) one = id;
                else if (c == 1 && reg == 0) reg = id;
            } else if (o == V66 && notHeld == 0) notHeld = id;
        }
        assertTrue(plain != 0 && one != 0 && reg != 0 && notHeld != 0, "found samples");
        assertEq(l.priceOf(plain), 0.0167 ether); assertEq(l.priceOf(one), 0.067 ether); assertEq(l.priceOf(reg), 0.00367 ether);
        assertEq(l.priceOf(notHeld), 0, "a V66 piece is not for sale until it is moved in");

        address buyer = makeAddr("buyer");
        vm.deal(buyer, 10 ether);
        uint256[] memory ids = new uint256[](3); ids[0] = plain; ids[1] = one; ids[2] = reg;
        uint256 total = 0.0167 ether + 0.067 ether + 0.00367 ether;
        vm.prank(buyer, buyer);
        uint256 g = gasleft();
        uint256 paid = l.buy{value: total + 0.5 ether}(ids);
        emit log_named_uint("gas: buy 3 real pieces", g - gasleft());
        assertEq(paid, total);
        for (uint256 i; i < 3; ++i) assertEq(IV67(NFT).ownerOf(ids[i]), buyer, "real NFT moved to buyer");
        assertEq(buyer.balance, 10 ether - total, "excess refunded");
        assertEq(l.pendingRefunds(treasury), treasuryOwed + total, "treasury credited");
        assertEq(LOTTERY.balance, bal + total);
        assertGe(LOTTERY.balance, l.totalPendingRefunds() + l.totalCommittedETH(), "solvent");

        vm.prank(buyer, buyer);
        vm.expectRevert(abi.encodeWithSelector(PhilipLotteryV67Erc721Sale.NotForSale.selector, notHeld));
        l.buy{value: 1 ether}(_one(notHeld));
    }

    function test_fork_buy_50_gas() public {
        if (!on) return;
        _upgradeAndLoad();
        uint256[] memory ids = new uint256[](50);
        uint256 n; uint256 total;
        for (uint256 id = 1; id <= 10000 && n < 50; ++id) {
            if (classes[id] != 3) continue;
            if (IV67(NFT).ownerOfRaw(id) == LOTTERY && !l.reserved(id)) { ids[n++] = id; }
        }
        assertEq(n, 50);
        total = 50 * 0.0167 ether;
        address buyer = makeAddr("whale");
        vm.deal(buyer, 10 ether);
        vm.prank(buyer, buyer);
        uint256 g = gasleft();
        l.buy{value: total}(ids);
        uint256 used = g - gasleft();
        emit log_named_uint("gas: buy 50 plain turtles", used);
        assertLt(used, 16_000_000, "fits well inside a block");
        for (uint256 i; i < 50; ++i) assertEq(IV67(NFT).ownerOf(ids[i]), buyer);
    }

    function _one(uint256 a) internal pure returns (uint256[] memory r) { r = new uint256[](1); r[0] = a; }
}
