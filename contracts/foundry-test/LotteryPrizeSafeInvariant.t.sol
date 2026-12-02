// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Test.sol";
import {PhilipLotteryV67Erc721PrizeSafe} from "../contracts/PhilipLotteryV67_PrizeSafe.sol";
import {MockVRFWrapper} from "../contracts/mock/MockVRFWrapper.sol";
import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";
import {SafeMockNFT, PickyWallet, GasBurnerWallet} from "./PrizeSafeMocks.sol";

contract PrizeSafeHandler is Test {
    PhilipLotteryV67Erc721PrizeSafe public l;
    SafeMockNFT public nft;
    MockVRFWrapper public vrf;
    address[4] public actors;
    uint256[] public openReqs;
    uint256 public spins; uint256 public fulfills; uint256 public held; uint256 public claims; uint256 public refunds;

    constructor(PhilipLotteryV67Erc721PrizeSafe l_, SafeMockNFT nft_, MockVRFWrapper vrf_, address[4] memory actors_) {
        l = l_; nft = nft_; vrf = vrf_; actors = actors_;
    }

    function spin(uint256 who, uint8 qty) external {
        qty = uint8(bound(qty, 1, 8));
        uint256 avail = l.poolSize() - l.pendingMintQuantity();
        if (avail < qty || (avail <= 100 && qty != 1)) return;
        _request(actors[who % 4], qty);
        openReqs.push(vrf.lastRequestId());
        spins++;
    }

    function _request(address a, uint8 qty) internal {
        address[] memory none = new address[](0);
        uint256[] memory noIds = new uint256[](0);
        uint256 cost = l.quote(a, qty, none, noIds) + 0.01 ether;
        vm.prank(a, a);
        l.requestMint{value: cost}(qty, none, noIds);
    }

    function fulfill(uint256 pick, uint256 word, uint32 gas) external {
        if (openReqs.length == 0) return;
        uint256 i = pick % openReqs.length;
        uint256 req = openReqs[i];
        uint8 qty = _qtyOf(req);
        if (qty == 0) { _drop(i); return; }
        _callback(req, word, bound(gas, l.minCallbackGas(qty), 3_000_000));
        fulfills++;
        _drop(i);
        _finish(req);
    }

    function _qtyOf(uint256 req) internal view returns (uint8) {
        (address player, uint8 qty,,) = l.pendingMints(req);
        return player == address(0) ? 0 : qty;
    }

    function _callback(uint256 req, uint256 word, uint256 gas) internal {
        uint256[] memory w = new uint256[](1);
        w[0] = word;
        vm.prank(address(vrf));
        (bool ok, ) = address(l).call{gas: gas}(abi.encodeWithSignature("rawFulfillRandomWords(uint256,uint256[])", req, w));
        require(ok, "callback reverted");               // must never happen
    }

    function _finish(uint256 req) internal {
        (, uint256[] memory left) = l.undeliveredOf(req);
        if (left.length != 0) l.deliverPending(req);
    }

    function refundStuck(uint256 pick) external {
        if (openReqs.length == 0) return;
        uint256 i = pick % openReqs.length;
        uint256 req = openReqs[i];
        address player = _playerOf(req);
        if (player == address(0)) { _drop(i); return; }
        vm.roll(block.number + l.STUCK_SPIN_REFUND_DELAY() + 1);
        vm.prank(player);
        l.refundStuckSpin(req);
        refunds++;
        _drop(i);
    }

    function _playerOf(uint256 req) internal view returns (address p) {
        (p,,,) = l.pendingMints(req);
    }

    function claim(uint256 id, uint256 toPick) external {
        id = bound(id, 1, 300);
        address w = l.prizeOwedTo(id);
        if (w == address(0)) return;
        vm.prank(w);
        l.claimPrize(id, actors[toPick % 2 == 0 ? 0 : 3]);          // to an address that accepts
        claims++;
    }

    function _drop(uint256 i) internal {
        openReqs[i] = openReqs[openReqs.length - 1];
        openReqs.pop();
    }
}

/// forge-config: default.invariant.fail-on-revert = true
/// forge-config: default.invariant.runs = 300
/// forge-config: default.invariant.depth = 60
contract LotteryPrizeSafeInvariantTest is Test {
    uint256 constant POOL = 300;
    PhilipLotteryV67Erc721PrizeSafe l;
    SafeMockNFT nft;
    MockVRFWrapper vrf;
    PrizeSafeHandler h;

    function setUp() public {
        nft = new SafeMockNFT();
        vrf = new MockVRFWrapper(0.01 ether);
        l = PhilipLotteryV67Erc721PrizeSafe(payable(address(new ERC1967Proxy(
            address(new PhilipLotteryV67Erc721PrizeSafe()),
            abi.encodeCall(PhilipLotteryV67Erc721PrizeSafe.initialize, (address(nft), payable(address(0x7EA5))))))));
        nft.setLottery(address(l));
        uint256[] memory ids = new uint256[](POOL);
        for (uint256 i; i < POOL; ++i) ids[i] = i + 1;
        l.setVRFConfig(address(vrf), 2_500_000, 3);
        l.addPoolTokens(ids);
        l.setLotteryConfig(0.1 ether, 8, true);
        address[4] memory a = [address(0xA0), address(0xA1), address(0xA2), address(0xA3)];
        vm.etch(a[1], address(new PickyWallet()).code);       // refuses every prize
        vm.etch(a[2], address(new GasBurnerWallet()).code);   // burns all gas it gets
        for (uint256 i; i < 4; ++i) vm.deal(a[i], 1_000 ether);
        h = new PrizeSafeHandler(l, nft, vrf, a);
        targetContract(address(h));
    }

    /// Every prize is in exactly ONE place: still in the pool, awaiting delivery, held for its
    /// winner, or delivered. None is ever lost, duplicated, or back in the pool after being won.
    function invariant_every_prize_in_exactly_one_place() public view {
        uint256 inPool = l.poolSize();
        uint256 owed; uint256 delivered;
        for (uint256 id = 1; id <= POOL; ++id) {
            bool d = nft.raw(id) != address(0);
            bool o = l.prizeOwedTo(id) != address(0);
            assertFalse(d && o, "delivered AND owed");
            if (d) delivered++;
            if (o) owed++;
        }
        assertEq(inPool + owed + delivered, POOL, "prize count conserved");
    }

    /// The contract always holds what it owes: pull balances + ETH of spins still in flight.
    function invariant_eth_solvent() public view {
        assertGe(address(l).balance, l.totalPendingRefunds() + l.totalCommittedETH(), "insolvent");
    }

    function invariant_pending_fits_pool() public view {
        assertLe(l.pendingMintQuantity(), l.poolSize());
    }

    function afterInvariant() external view {
        console.log("spins", h.spins());
        console.log("fulfills", h.fulfills());
        console.log("refunds", h.refunds());
        console.log("claims", h.claims());
    }
}
