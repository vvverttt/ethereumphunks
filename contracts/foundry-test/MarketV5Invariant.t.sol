// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Test.sol";
import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";
import {QuantumPhunksMarketMultiV2} from "../contracts/QuantumPhunksMarketMultiV2.sol";
import {QuantumPhunksMarketMultiV4} from "../contracts/QuantumPhunksMarketMultiV4.sol";
import {QuantumPhunksMarketMultiV5} from "../contracts/QuantumPhunksMarketMultiV5.sol";
import {CountingColl} from "./MarketV4.t.sol";

/// Handler-driven stateful fuzz for V5. Random sequences of batch list / batch delist / single
/// list / buy / sweep / bid / accept / withdraw-bid / token transfer / cancelAll / withdraw /
/// fee changes across 3 actors, 2 collections (one with transfer-count binding, one without).
contract V5Handler is Test {
    QuantumPhunksMarketMultiV5 public m;
    CountingColl[2] public colls;
    address[3] public actors;
    address public treasury;
    address public owner;

    uint256 public constant IDS = 12;      // ids 1..12 per collection
    uint256 public deposited;
    uint256 public withdrawn;

    // ghost: what the market SHOULD hold for every listing the last successful list call wrote
    mapping(address => mapping(uint256 => address)) public ghostLister;
    mapping(address => mapping(uint256 => uint256)) public ghostPrice;
    mapping(address => mapping(uint256 => bool)) public ghostListed;

    uint256 public okBatchList; uint256 public okBatchDelist; uint256 public okBuy; uint256 public okSweep;
    uint256 public badBatchListAccepted;
    uint256 public rejectedForeign;   // a batch that included someone else's token but succeeded

    constructor(QuantumPhunksMarketMultiV5 _m, CountingColl[2] memory _c, address[3] memory _a, address _t, address _o) {
        m = _m; colls = _c; actors = _a; treasury = _t; owner = _o;
    }

    function _u(uint256 s) internal view returns (address) { return actors[bound(s, 0, 2)]; }
    function _c(uint256 s) internal view returns (CountingColl) { return colls[bound(s, 0, 1)]; }
    function _id(uint256 s) internal pure returns (uint256) { return bound(s, 1, IDS); }

    function _clearGhost(address c, uint256 id) internal { ghostListed[c][id] = false; }

    // ───── listing ─────
    function batchList(uint256 uS, uint256 seed, uint256 nS) external {
        address u = _u(uS);
        uint256 n = bound(nS, 1, 6);
        address[] memory cs = new address[](n);
        uint256[] memory ids = new uint256[](n);
        uint256[] memory ps = new uint256[](n);
        bool allMine = true;
        bool injectForeign = seed % 8 == 0;          // 1 in 8 batches tries to sneak in someone else's token
        for (uint256 i; i < n; ++i) {
            uint256 r = uint256(keccak256(abi.encode(seed, i)));
            cs[i] = address(_c(r));
            ids[i] = _id(r >> 8);
            if (!(injectForeign && i == n - 1)) {
                // walk to a token u owns in that collection (if any), so most batches are valid
                for (uint256 k; k < IDS && CountingColl(cs[i]).ownerOf(ids[i]) != u; ++k) ids[i] = ids[i] % IDS + 1;
            }
            ps[i] = bound(r >> 16, 0, 0.2 ether);   // includes 0 and sub-threshold prices
            if (CountingColl(cs[i]).ownerOf(ids[i]) != u) allMine = false;
        }
        vm.prank(u);
        try m.batchOfferPhunkForSale(cs, ids, ps) {
            ++okBatchList;
            if (!allMine) ++badBatchListAccepted;
            for (uint256 i; i < n; ++i) {   // later duplicates overwrite earlier ones, like the contract
                ghostLister[cs[i]][ids[i]] = u; ghostPrice[cs[i]][ids[i]] = ps[i]; ghostListed[cs[i]][ids[i]] = true;
            }
        } catch { if (!allMine) ++rejectedForeign; }
    }

    function batchDelist(uint256 uS, uint256 seed, uint256 nS) external {
        address u = _u(uS);
        uint256 n = bound(nS, 1, 6);
        address[] memory cs = new address[](n);
        uint256[] memory ids = new uint256[](n);
        for (uint256 i; i < n; ++i) {
            uint256 r = uint256(keccak256(abi.encode(seed, i, "d")));
            cs[i] = address(_c(r)); ids[i] = _id(r >> 8);
        }
        vm.prank(u);
        try m.batchPhunkNoLongerForSale(cs, ids) {
            ++okBatchDelist;
            for (uint256 i; i < n; ++i) _clearGhost(cs[i], ids[i]);
        } catch {}
    }

    function singleList(uint256 uS, uint256 cS, uint256 idS, uint256 pS) external {
        address u = _u(uS); CountingColl c = _c(cS); uint256 id = _id(idS); uint256 p = bound(pS, 0, 0.2 ether);
        vm.prank(u);
        try m.offerPhunkForSale(address(c), id, p) {
            ghostLister[address(c)][id] = u; ghostPrice[address(c)][id] = p; ghostListed[address(c)][id] = true;
        } catch {}
    }

    // ───── buying ─────
    function buy(uint256 uS, uint256 cS, uint256 idS) external {
        address u = _u(uS); CountingColl c = _c(cS); uint256 id = _id(idS);
        for (uint256 k; k < IDS && !m.isOfferLive(address(c), id); ++k) id = id % IDS + 1;
        (, , uint256 p, ) = m.offers(address(c), id);
        vm.deal(u, p); vm.prank(u);
        try m.buyPhunk{value: p}(address(c), id) {
            ++okBuy; deposited += p; _clearGhost(address(c), id);
            QuantumPhunksMarketMultiV2.Bid memory b; (b.hasBid, b.bidder, b.value) = m.bids(address(c), id);
        } catch {}
    }

    function sweep(uint256 uS, uint256 seed, uint256 nS) external {
        address u = _u(uS);
        uint256 n = bound(nS, 1, 5);
        address[] memory cs = new address[](n);
        uint256[] memory ids = new uint256[](n);
        uint256[] memory maxs = new uint256[](n);
        uint256 total;
        address[] memory before = new address[](n);
        for (uint256 i; i < n; ++i) {
            uint256 r = uint256(keccak256(abi.encode(seed, i, "s")));
            cs[i] = address(_c(r)); ids[i] = _id(r >> 8);
            for (uint256 k; k < IDS && !m.isOfferLive(cs[i], ids[i]); ++k) ids[i] = ids[i] % IDS + 1;
            (, , uint256 p, ) = m.offers(cs[i], ids[i]);
            maxs[i] = p; total += p;
            before[i] = CountingColl(cs[i]).ownerOf(ids[i]);
        }
        vm.deal(u, total); vm.prank(u);
        try m.buyPhunkBatch{value: total}(cs, ids, maxs) {
            ++okSweep; deposited += total;
            for (uint256 i; i < n; ++i) if (before[i] != u && CountingColl(cs[i]).ownerOf(ids[i]) == u) _clearGhost(cs[i], ids[i]);
        } catch {}
    }

    // ───── bids ─────
    function bid(uint256 uS, uint256 cS, uint256 idS, uint256 vS) external {
        address u = _u(uS); CountingColl c = _c(cS); uint256 id = _id(idS); uint256 v = bound(vS, 1, 0.3 ether);
        vm.deal(u, v); vm.prank(u);
        try m.enterBidForPhunk{value: v}(address(c), id) { deposited += v; } catch {}
    }

    function acceptBid(uint256 cS, uint256 idS) external {
        CountingColl c = _c(cS); uint256 id = _id(idS);
        address o = c.ownerOf(id);
        vm.prank(o);
        try m.acceptBidForPhunk(address(c), id, 0) { _clearGhost(address(c), id); } catch {}
    }

    function withdrawBid(uint256 uS, uint256 cS, uint256 idS) external {
        address u = _u(uS); CountingColl c = _c(cS); uint256 id = _id(idS);
        vm.prank(u);
        try m.withdrawBidForPhunk(address(c), id) {} catch {}
    }

    // ───── everything else that moves state ─────
    function transferToken(uint256 cS, uint256 idS, uint256 toS) external {
        CountingColl c = _c(cS); uint256 id = _id(idS); address to = _u(toS);
        address o = c.ownerOf(id);
        if (o == to) return;
        vm.prank(o);
        c.transferFrom(o, to, id);
    }

    function cancelAll(uint256 uS) external {
        vm.prank(_u(uS));
        m.cancelAllOffers();
    }

    function withdraw(uint256 uS) external {
        address u = uS % 4 == 3 ? treasury : _u(uS);
        uint256 amt = m.pendingWithdrawals(u);
        if (amt == 0) return;
        vm.prank(u);
        try m.withdraw() { withdrawn += amt; } catch {}
    }

    function setFee(uint256 thS, uint256 bpsS) external {
        vm.prank(owner);
        m.configureLowPriceFee(bound(thS, 0, 0.1 ether), bound(bpsS, 0, 10_000));
    }

    function pause(uint256 pS) external {
        vm.prank(owner);
        m.setMarketPaused(pS % 5 == 0);              // paused about 1 time in 5, otherwise unpaused
    }
}

contract MarketV5Invariant is Test {
    QuantumPhunksMarketMultiV5 m;
    CountingColl[2] colls;
    V5Handler h;
    address treasury = makeAddr("treasury");
    address[3] actors;

    function setUp() public {
        colls[0] = new CountingColl(treasury);
        colls[1] = new CountingColl(treasury);
        address proxy = address(new ERC1967Proxy(address(new QuantumPhunksMarketMultiV4()),
            abi.encodeCall(QuantumPhunksMarketMultiV2.initialize, (address(this)))));
        QuantumPhunksMarketMultiV4(payable(proxy)).upgradeToAndCall(address(new QuantumPhunksMarketMultiV5()), "");
        m = QuantumPhunksMarketMultiV5(payable(proxy));
        actors = [makeAddr("alice"), makeAddr("bob"), makeAddr("carol")];
        m.setCollectionAllowed(address(colls[0]), true);
        m.setCollectionAllowed(address(colls[1]), true);
        m.setTransferCountEnabled(address(colls[0]), true);    // colls[1] relies on nonce binding only
        for (uint256 i; i < 2; i++) {
            for (uint256 id = 1; id <= 12; id++) colls[i].mint(actors[id % 3], id);
            for (uint256 a; a < 3; a++) { vm.prank(actors[a]); colls[i].setApprovalForAll(address(m), true); }
        }
        h = new V5Handler(m, colls, actors, treasury, address(this));
        targetContract(address(h));
    }

    function _sumClaims() internal view returns (uint256 s) {
        for (uint256 a; a < 3; a++) s += m.pendingWithdrawals(actors[a]);
        s += m.pendingWithdrawals(treasury);
        for (uint256 i; i < 2; i++)
            for (uint256 id = 1; id <= 12; id++) { (, , uint256 v) = m.bids(address(colls[i]), id); s += v; }
    }

    /// Custody equals inflow minus outflow, exactly.
    function invariant_balance_matches_flows() public view {
        assertEq(address(m).balance, h.deposited() - h.withdrawn());
    }

    /// Custody equals every claim on it (pull balances + open bids), exactly: no ETH stranded, none missing.
    function invariant_balance_equals_claims() public view {
        assertEq(address(m).balance, _sumClaims());
    }

    /// No batch that contained a token the caller didn't own ever succeeded.
    function invariant_no_listing_of_others_tokens() public view {
        assertEq(h.badBatchListAccepted(), 0);
    }

    /// Every listing the market says is buyable was written by the token's current owner, at the
    /// exact price that owner last set (catches index mix-ups between the batch arrays).
    function invariant_live_listings_match_owner_intent() public view {
        for (uint256 i; i < 2; i++) {
            address c = address(colls[i]);
            for (uint256 id = 1; id <= 12; id++) {
                (bool s, address seller, uint256 p, ) = m.offers(c, id);
                if (!m.isOfferLive(c, id)) continue;
                assertTrue(s);
                assertEq(seller, colls[i].ownerOf(id), "live listing seller == owner");
                assertEq(seller, h.ghostLister(c, id), "seller is who listed it");
                assertEq(p, h.ghostPrice(c, id), "price is what they set");
                assertTrue(h.ghostListed(c, id), "not delisted/sold since");
            }
        }
    }

    /// Every token is always held by one of the three actors: nothing gets stuck in the market.
    function invariant_tokens_never_stuck_in_market() public view {
        for (uint256 i; i < 2; i++)
            for (uint256 id = 1; id <= 12; id++) {
                address o = colls[i].ownerOf(id);
                assertTrue(o == actors[0] || o == actors[1] || o == actors[2]);
            }
    }

    function afterInvariant() public view {
        console2.log("batchList ok", h.okBatchList(), "batchDelist ok", h.okBatchDelist());
        console2.log("buy ok", h.okBuy(), "sweep ok", h.okSweep());
        console2.log("foreign batches rejected", h.rejectedForeign());
    }
}
