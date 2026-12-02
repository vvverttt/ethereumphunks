// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Test.sol";
import {PhilipLotteryV67Erc721WlFix} from "../contracts/PhilipLotteryV67_WlRefundFix.sol";
import {PhilipLotteryV67Erc721PrizeSafe} from "../contracts/PhilipLotteryV67_PrizeSafe.sol";
import {MockVRFWrapper} from "../contracts/mock/MockVRFWrapper.sol";
import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";

import {SafeMockNFT, PickyWallet, GasBurnerWallet} from "./PrizeSafeMocks.sol";

contract LotteryPrizeSafeTest is Test {
    SafeMockNFT nft;
    MockVRFWrapper vrf;
    address payable treasury = payable(address(0x7EA5));
    address attacker = address(0xA77AC);   // an EOA; we etch wallet code on it like EIP-7702 does
    address alice = address(0xA11CE);

    uint256 constant POOL = 150;

    function setUp() public {
        nft = new SafeMockNFT();
        vrf = new MockVRFWrapper(0.01 ether);
        vm.deal(attacker, 100 ether);
        vm.deal(alice, 100 ether);
    }

    function _deployOld() internal returns (PhilipLotteryV67Erc721WlFix l) {
        l = PhilipLotteryV67Erc721WlFix(payable(address(new ERC1967Proxy(
            address(new PhilipLotteryV67Erc721WlFix()),
            abi.encodeCall(PhilipLotteryV67Erc721WlFix.initialize, (address(nft), treasury))))));
        _configure(address(l));
    }

    function _deployNew() internal returns (PhilipLotteryV67Erc721PrizeSafe l) {
        l = PhilipLotteryV67Erc721PrizeSafe(payable(address(new ERC1967Proxy(
            address(new PhilipLotteryV67Erc721PrizeSafe()),
            abi.encodeCall(PhilipLotteryV67Erc721PrizeSafe.initialize, (address(nft), treasury))))));
        _configure(address(l));
    }

    function _configure(address l) internal {
        nft.setLottery(l);
        uint256[] memory ids = new uint256[](POOL);
        for (uint256 i; i < POOL; ++i) ids[i] = i + 1;
        PhilipLotteryV67Erc721WlFix m = PhilipLotteryV67Erc721WlFix(payable(l));
        m.setVRFConfig(address(vrf), 2_500_000, 3);   // enough to pick AND deliver 8
        m.addPoolTokens(ids);
        m.setLotteryConfig(0.1 ether, 8, true);
    }

    function _spin(address l, address who, uint8 qty) internal returns (uint256) {
        address[] memory cs = new address[](0);
        uint256[] memory ts = new uint256[](0);
        uint256 cost = PhilipLotteryV67Erc721WlFix(payable(l)).quote(who, qty, cs, ts) + 0.01 ether;
        vm.prank(who, who);   // tx.origin == msg.sender: a 7702 wallet passes the onlyEOA check
        PhilipLotteryV67Erc721WlFix(payable(l)).requestMint{value: cost}(qty, cs, ts);
        return vrf.lastRequestId();
    }

    function _fulfill(address l, uint256 req, uint256 word, uint256 gas) internal returns (bool ok) {
        uint256[] memory w = new uint256[](1);
        w[0] = word;
        vm.prank(address(vrf));
        (ok, ) = l.call{gas: gas}(abi.encodeWithSignature("rawFulfillRandomWords(uint256,uint256[])", req, w));
    }

    function _etchPicky() internal returns (PickyWallet) {
        vm.etch(attacker, address(new PickyWallet()).code);
        return PickyWallet(payable(attacker));
    }

    // ───────────────────────── the bug, reproduced on the live code ─────────────────────────

    function test_OLD_7702_wallet_rerolls_for_free() public {
        PhilipLotteryV67Erc721WlFix l = _deployOld();
        _etchPicky().setWanted(999_999);                     // nothing is "rare enough"

        uint256 balBefore = attacker.balance;
        uint256 req = _spin(address(l), attacker, 1);
        assertFalse(_fulfill(address(l), req, 42, 500000), "callback reverts: prize refused");
        assertEq(l.poolSize(), POOL, "prize went back to the pool");

        vm.roll(block.number + l.STUCK_SPIN_REFUND_DELAY() + 1);
        vm.prank(attacker);
        l.refundStuckSpin(req);
        vm.prank(attacker);
        l.withdrawRefund();
        // Only the VRF fee was lost; the mint price came back, so they can spin again.
        assertEq(balBefore - attacker.balance, 0.01 ether, "reroll cost = VRF fee only");
    }

    // ───────────────────────────────────── the fix ─────────────────────────────────────

    function test_NEW_refusing_wallet_gets_prize_held_and_no_refund() public {
        PhilipLotteryV67Erc721PrizeSafe l = _deployNew();
        _etchPicky().setWanted(999_999);

        uint256 req = _spin(address(l), attacker, 1);
        assertTrue(_fulfill(address(l), req, 42, 500000), "callback never reverts");
        assertEq(l.poolSize(), POOL - 1, "prize left the pool for good");

        (, uint256[] memory left) = l.undeliveredOf(req);
        assertEq(left.length, 0);
        uint256 won = _findOwed(l, attacker);
        assertTrue(won != 0, "prize held for the winner");

        vm.roll(block.number + l.STUCK_SPIN_REFUND_DELAY() + 1);
        vm.prank(attacker);
        vm.expectRevert(PhilipLotteryV67Erc721PrizeSafe.NoPendingMint.selector);
        l.refundStuckSpin(req);
        vm.expectRevert(PhilipLotteryV67Erc721PrizeSafe.NoPendingMint.selector);
        l.cancelPendingMint(req);

        // The winner (and only the winner) claims it, to any address.
        vm.prank(alice);
        vm.expectRevert(PhilipLotteryV67Erc721PrizeSafe.NoPrizeOwed.selector);
        l.claimPrize(won, alice);
        vm.prank(attacker);
        l.claimPrize(won, alice);
        assertEq(nft.raw(won), alice);
        assertEq(l.prizeOwedTo(won), address(0));
        vm.prank(attacker);
        vm.expectRevert(PhilipLotteryV67Erc721PrizeSafe.NoPrizeOwed.selector);
        l.claimPrize(won, attacker);
    }

    function test_NEW_gas_burning_wallet_cannot_fail_the_callback() public {
        PhilipLotteryV67Erc721PrizeSafe l = _deployNew();
        vm.etch(attacker, address(new GasBurnerWallet()).code);
        uint256 req = _spin(address(l), attacker, 1);
        assertTrue(_fulfill(address(l), req, 7, 500000), "callback survives a gas bomb");
        assertTrue(_findOwed(l, attacker) != 0, "prize held");
    }

    function test_NEW_wanted_prize_is_delivered_normally() public {
        PhilipLotteryV67Erc721PrizeSafe l = _deployNew();
        PickyWallet w = _etchPicky();
        // work out which token word 42 picks, and want exactly that one
        uint256 idx = uint256(keccak256(abi.encode(uint256(42), uint256(1), attacker, uint256(0)))) % POOL;
        uint256[] memory items = l.poolItems(idx, 1);
        w.setWanted(items[0]);
        uint256 req = _spin(address(l), attacker, 1);
        assertTrue(_fulfill(address(l), req, 42, 500000));
        assertEq(nft.raw(items[0]), attacker, "delivered straight to the winner");
        assertEq(l.prizeOwedTo(items[0]), address(0));
    }

    function test_NEW_eoa_batch_of_8_low_callback_gas_finishes_later() public {
        PhilipLotteryV67Erc721PrizeSafe l = _deployNew();
        uint256 req = _spin(address(l), alice, 8);
        assertTrue(_fulfill(address(l), req, 99, 700_000), "a callback with gas only to pick (measured ~688k for 8) still settles");
        (address winner, uint256[] memory left) = l.undeliveredOf(req);
        assertEq(winner, alice);
        assertGt(left.length, 0, "some prizes wait for delivery");
        assertEq(l.poolSize(), POOL - 8, "all 8 picked in the callback");

        // the owner can't hand an awaiting prize to anyone else, or re-pool it
        vm.expectRevert(PhilipLotteryV67Erc721PrizeSafe.PrizeOwed.selector);
        l.reserveMint(address(0xBAD), left[0]);
        uint256[] memory one = new uint256[](1);
        one[0] = left[0];
        vm.expectRevert(PhilipLotteryV67Erc721PrizeSafe.PrizeOwed.selector);
        l.addPoolTokens(one);

        vm.prank(address(0xCAFE));                                 // anyone can push delivery
        l.deliverPending(req);
        for (uint256 i; i < left.length; ++i) assertEq(nft.raw(left[i]), alice, "delivered to the fixed winner");
        (, left) = l.undeliveredOf(req);
        assertEq(left.length, 0);
        vm.expectRevert(PhilipLotteryV67Erc721PrizeSafe.NothingToDeliver.selector);
        l.deliverPending(req);
    }

    function test_NEW_preminted_prize_refused_then_claimed() public {
        PhilipLotteryV67Erc721PrizeSafe l = _deployNew();
        for (uint256 i = 1; i <= POOL; ++i) nft.preMintTo(address(l), i);   // lottery holds every prize
        _etchPicky().setWanted(999_999);
        uint256 req = _spin(address(l), attacker, 1);
        assertTrue(_fulfill(address(l), req, 5, 500000));
        uint256 won = _findOwed(l, attacker);
        assertEq(nft.raw(won), address(l), "still with the lottery, earmarked");
        uint256[] memory one = new uint256[](1);
        one[0] = won;
        vm.expectRevert(PhilipLotteryV67Erc721PrizeSafe.PrizeOwed.selector);
        l.addPoolTokens(one);
        vm.prank(attacker);
        l.claimPrize(won, alice);
        assertEq(nft.raw(won), alice);
    }

    function test_NEW_refund_still_works_before_the_callback() public {
        PhilipLotteryV67Erc721PrizeSafe l = _deployNew();
        uint256 req = _spin(address(l), alice, 2);
        vm.roll(block.number + l.STUCK_SPIN_REFUND_DELAY() + 1);
        vm.prank(alice);
        l.refundStuckSpin(req);
        assertEq(l.pendingRefunds(alice), 0.2 ether, "stuck spin (no callback) still refundable");
        assertEq(l.poolSize(), POOL);
        assertFalse(_fulfill(address(l), req, 1, 500000), "late callback can't settle a refunded spin");
    }

    function test_NEW_impl_is_locked() public {
        PhilipLotteryV67Erc721PrizeSafe impl = new PhilipLotteryV67Erc721PrizeSafe();
        vm.expectRevert();
        impl.initialize(address(nft), treasury);
    }

    function test_NEW_settleFromCallback_path_not_exposed() public {
        PhilipLotteryV67Erc721PrizeSafe l = _deployNew();
        uint256 req = _spin(address(l), alice, 1);
        uint256[] memory w = new uint256[](1);
        vm.prank(alice);
        vm.expectRevert(PhilipLotteryV67Erc721PrizeSafe.InvalidAddress.selector);
        l.rawFulfillRandomWords(req, w);          // only the VRF wrapper
        vm.prank(alice);
        vm.expectRevert(PhilipLotteryV67Erc721PrizeSafe.NotAuthorized.selector);
        l.forwardSurrendered(req);                // only self
    }

    // ───────────────────────────────────── fuzz ─────────────────────────────────────

    /// Whatever the winner's wallet does, the random word, the batch size and the callback gas,
    /// the callback settles, every won token is accounted for exactly once, and no refund exists.
    function testFuzz_callback_always_settles(uint256 word, uint8 qty, uint8 walletKind, uint32 gas) public {
        qty = uint8(bound(qty, 1, 8));
        PhilipLotteryV67Erc721PrizeSafe l = _deployNew();
        gas = uint32(bound(gas, l.minCallbackGas(qty), 3_000_000));
        address who = alice;
        if (walletKind % 3 == 1) { vm.etch(alice, address(new PickyWallet()).code); }
        else if (walletKind % 3 == 2) { vm.etch(alice, address(new GasBurnerWallet()).code); }

        uint256 req = _spin(address(l), who, qty);
        assertTrue(_fulfill(address(l), req, word, gas), "callback must not revert");
        assertEq(l.poolSize(), POOL - qty, "exactly qty picked");

        // finish any pending deliveries with plenty of gas
        (, uint256[] memory left) = l.undeliveredOf(req);
        if (left.length != 0) l.deliverPending(req);

        uint256 delivered; uint256 owed;
        for (uint256 id = 1; id <= POOL; ++id) {
            if (nft.raw(id) == who) delivered++;
            if (l.prizeOwedTo(id) == who) owed++;
            assertFalse(nft.raw(id) == who && l.prizeOwedTo(id) != address(0), "never both");
        }
        assertEq(delivered + owed, qty, "each prize delivered or held, once");
        if (walletKind % 3 == 0) assertEq(owed, 0, "a normal wallet always receives directly");

        vm.roll(block.number + l.STUCK_SPIN_REFUND_DELAY() + 1);
        vm.prank(who);
        vm.expectRevert(PhilipLotteryV67Erc721PrizeSafe.NoPendingMint.selector);
        l.refundStuckSpin(req);
    }

    function test_NEW_request_refused_if_callback_gas_cannot_pick_the_batch() public {
        PhilipLotteryV67Erc721PrizeSafe l = _deployNew();
        l.setVRFConfig(address(vrf), uint32(l.minCallbackGas(4)), 3);
        _spin(address(l), alice, 4);                                     // fits
        address[] memory cs = new address[](0);
        uint256[] memory ts = new uint256[](0);
        uint256 cost = l.quote(alice, 5, cs, ts) + 0.01 ether;
        vm.prank(alice, alice);
        vm.expectRevert(PhilipLotteryV67Erc721PrizeSafe.InvalidQuantity.selector);
        l.requestMint{value: cost}(5, cs, ts);                           // can't be picked: refused up front
        // and at exactly the minimum, a batch of 4 settles
        assertTrue(_fulfill(address(l), 1, 3, l.minCallbackGas(4)));
    }

    function _findOwed(PhilipLotteryV67Erc721PrizeSafe l, address who) internal view returns (uint256) {
        for (uint256 id = 1; id <= POOL; ++id) if (l.prizeOwedTo(id) == who) return id;
        return 0;
    }
}
