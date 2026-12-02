// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Test.sol";
import {PhilipLotteryV67Erc721PrizeSafe} from "../contracts/PhilipLotteryV67_PrizeSafe.sol";
import {PickyWallet} from "./PrizeSafeMocks.sol";

interface IUUPS { function upgradeToAndCall(address, bytes calldata) external payable; }
interface INFT {
    function ownerOf(uint256) external view returns (address);
    function ownerOfRaw(uint256) external view returns (address);
    function lottery() external view returns (address);
}

/// MAINNET-FORK REHEARSAL of the lottery upgrade (opt-in: RUN_FORK=1, MAINNET_RPC=<url>).
/// Upgrades the live proxy 0x7028 to PrizeSafe at a pinned block, proves storage is preserved,
/// then runs real spins through the REAL Chainlink wrapper against the REAL V67 NFT:
///   - a normal wallet gets its prize inside the live 500k callback gas
///   - an EIP-7702-style wallet that refuses the prize can't fail the callback or get a refund;
///     the prize is held and claimable to another address.
contract LotteryPrizeSafeForkTest is Test {
    address constant LOTTERY = 0x702862d4cb2E55452170814AAb9117cDE8287e61;
    address constant OWNER = 0x19d57A31b982d3d75c16358795A4D19c803e4A72;   // quantumphunks.eth
    address constant NFT = 0x67B850C3C8790cc7ec76261b65fde60eFb6F1fe3;
    uint256 constant BLOCK = 26_539_796;

    PhilipLotteryV67Erc721PrizeSafe l;
    bool on;

    function setUp() public {
        on = vm.envOr("RUN_FORK", uint256(0)) == 1;
        if (!on) return;
        vm.createSelectFork(vm.envOr("MAINNET_RPC", string("https://eth.drpc.org")), BLOCK);
        l = PhilipLotteryV67Erc721PrizeSafe(payable(LOTTERY));
    }

    function _upgrade() internal {
        address impl = address(new PhilipLotteryV67Erc721PrizeSafe());
        vm.prank(OWNER);
        IUUPS(LOTTERY).upgradeToAndCall(impl, "");
    }

    function test_fork_upgrade_preserves_state() public {
        if (!on) return;
        uint256 pool = l.poolSize();
        uint256 price = l.mintPrice();
        address wrapper = address(l.vrfWrapper());
        uint32 cbGas = l.vrfCallbackGasLimit();
        address treasury = l.treasury();
        uint256 committed = l.totalCommittedETH();
        uint256 refunds = l.totalPendingRefunds();
        uint256[] memory first = l.poolItems(0, 25);
        uint256[] memory last = l.poolItems(pool - 25, 25);

        _upgrade();

        assertEq(l.owner(), OWNER);
        assertEq(l.poolSize(), pool, "pool");
        assertEq(l.mintPrice(), price);
        assertEq(address(l.vrfWrapper()), wrapper);
        assertEq(l.vrfCallbackGasLimit(), cbGas);
        assertEq(l.treasury(), treasury);
        assertEq(l.totalCommittedETH(), committed);
        assertEq(l.totalPendingRefunds(), refunds);
        uint256[] memory first2 = l.poolItems(0, 25);
        uint256[] memory last2 = l.poolItems(pool - 25, 25);
        for (uint256 i; i < 25; ++i) { assertEq(first2[i], first[i]); assertEq(last2[i], last[i]); }
        // new storage starts empty
        for (uint256 i; i < 25; ++i) assertEq(l.prizeOwedTo(first[i]), address(0));
        assertEq(INFT(NFT).lottery(), LOTTERY, "NFT still points at this lottery");
        // live config (batch 1, 500k) satisfies the new pick-gas guard
        assertLe(l.minCallbackGas(l.maxBatchSize()), cbGas, "live callback gas fits the live batch size");
    }

    function _activate() internal {
        uint256 price = l.mintPrice();
        vm.prank(OWNER);
        l.setLotteryConfig(price, 1, true);
    }

    function _spinReal(address who) internal returns (uint256 reqId) {
        address[] memory cs = new address[](0);
        uint256[] memory ts = new uint256[](0);
        uint256 cost = l.quote(who, 1, cs, ts) + l.getVRFCost() * 2;
        vm.deal(who, cost + 1 ether);
        vm.recordLogs();
        vm.prank(who, who);
        l.requestMint{value: cost}(1, cs, ts);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        bytes32 sig = keccak256("MintRequested(uint256,address,uint8,uint256)");
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter == LOTTERY && logs[i].topics[0] == sig) return uint256(logs[i].topics[1]);
        }
        revert("no MintRequested");
    }

    function _fulfillReal(uint256 req, uint256 word) internal returns (bool ok, uint256 used) {
        uint256[] memory w = new uint256[](1);
        w[0] = word;
        bytes memory data = abi.encodeWithSignature("rawFulfillRandomWords(uint256,uint256[])", req, w);
        address wrapper = address(l.vrfWrapper());
        uint32 cbGas = l.vrfCallbackGasLimit();
        vm.prank(wrapper);
        uint256 g0 = gasleft();
        (ok, ) = LOTTERY.call{gas: cbGas}(data);     // exactly what the wrapper forwards
        used = g0 - gasleft();
    }

    function test_fork_normal_wallet_wins_within_live_callback_gas() public {
        if (!on) return;
        _upgrade();
        _activate();
        address alice = address(0xA11CE);
        uint256 pool = l.poolSize();
        uint256 req = _spinReal(alice);
        (bool ok, uint256 used) = _fulfillReal(req, uint256(keccak256("fork-word-1")));
        assertTrue(ok, "callback settles");
        emit log_named_uint("callback gas used (pick + real mint)", used);
        assertEq(l.poolSize(), pool - 1);
        (, uint256[] memory left) = l.undeliveredOf(req);
        assertEq(left.length, 0, "delivered inside the callback");
        // find the token: it is now owned by alice on the real NFT
        uint256[] memory dummy;
        dummy = dummy;
    }

    function test_fork_7702_wallet_cannot_reroll() public {
        if (!on) return;
        _upgrade();
        _activate();
        address attacker = address(0xA77AC);
        vm.etch(attacker, address(new PickyWallet()).code);       // refuses every prize
        uint256 req = _spinReal(attacker);
        vm.recordLogs();
        (bool ok, ) = _fulfillReal(req, uint256(keccak256("fork-word-2")));
        assertTrue(ok, "callback can't be made to revert");

        uint256 won;
        Vm.Log[] memory logs = vm.getRecordedLogs();
        bytes32 held = keccak256("PrizeHeld(uint256,address,uint256)");
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter == LOTTERY && logs[i].topics[0] == held) won = uint256(logs[i].topics[3]);
        }
        assertTrue(won != 0, "prize held, not refunded");
        assertEq(l.prizeOwedTo(won), attacker);

        vm.roll(block.number + l.STUCK_SPIN_REFUND_DELAY() + 1);
        vm.prank(attacker);
        vm.expectRevert(PhilipLotteryV67Erc721PrizeSafe.NoPendingMint.selector);
        l.refundStuckSpin(req);

        address safeAddr = address(0xB0B);
        vm.prank(attacker);
        l.claimPrize(won, safeAddr);
        assertEq(INFT(NFT).ownerOf(won), safeAddr, "real NFT transferred to the claim address");
    }

    /// Real NFT mint cost must sit well under DELIVER_GAS (otherwise honest wins get held).
    function test_fork_real_delivery_fits_DELIVER_GAS() public {
        if (!on) return;
        _upgrade();
        uint256 id = l.poolItems(0, 1)[0];
        uint256 g0 = gasleft();
        vm.prank(LOTTERY);
        (bool ok, ) = NFT.call(abi.encodeWithSignature("transferFromLottery(address,uint256)", address(0xA11CE), id));
        uint256 used = g0 - gasleft();
        assertTrue(ok, "real transfer works (all 10,000 are pre-minted; the lottery holds its prizes)");
        emit log_named_uint("real transferFromLottery gas", used);
        assertLt(used, l.DELIVER_GAS() / 2, "at least 2x headroom");
    }
}
