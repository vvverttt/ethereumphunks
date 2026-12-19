// SPDX-License-Identifier: GPL-3.0
pragma solidity 0.8.36;

import "forge-std/Test.sol";
import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";
import {IERC721} from "@openzeppelin/contracts/token/ERC721/IERC721.sol";
import {V67AuctionHouse} from "../../contracts/V67AuctionHouse.sol";
import {MockWETH9, MockNFT721} from "../../contracts/mocks/V67AuctionMocks.sol";

/// releaseFromPool: owner takes v67 pieces back out of the random pool and sends them to another contract.
/// Unit tests on mocks + a mainnet-fork rehearsal of the whole Phupreme / Phokémon split:
///   Auction House 2,146 non-turtle Dystos -> V66 (0x988D), its 21 turtle 1/1s -> Phupreme lottery (0x7028),
///   Phupreme's 1,087 non-turtles -> V66 via reserveMintBatch, #5961 from quantumphunks.eth -> Phupreme,
///   then both pools loaded: Phupreme = the 4,267 turtles only, V66 = the 5,733 non-turtles.
contract V67AuctionHouseReleaseTest is Test {
    V67AuctionHouse house;
    MockNFT721 nft;
    address owner = makeAddr("owner");
    address guardian = makeAddr("guardian");
    address dest = makeAddr("dest");

    function setUp() public {
        MockWETH9 weth = new MockWETH9();
        nft = new MockNFT721();
        V67AuctionHouse impl = new V67AuctionHouse();
        bytes memory init = abi.encodeCall(V67AuctionHouse.initialize, (address(nft), address(weth), owner, guardian, owner));
        house = V67AuctionHouse(address(new ERC1967Proxy(address(impl), init)));
        nft.mintBatch(guardian, 1, 10);
        uint256[] memory ids = new uint256[](10);
        for (uint256 i; i < 10; ++i) ids[i] = i + 1;
        vm.startPrank(guardian);
        nft.setApprovalForAll(address(house), true);
        house.deposit(ids);
        vm.stopPrank();
    }

    function _pool() internal view returns (uint256[] memory) { return house.poolIds(0, house.poolSize()); }

    function test_release_descending_movesAndClears() public {
        uint256[] memory p = _pool();
        // take pool positions 9, 4, 0
        uint256[] memory ids = new uint256[](3);
        uint256[] memory idx = new uint256[](3);
        (ids[0], idx[0]) = (p[9], 9);
        (ids[1], idx[1]) = (p[4], 4);
        (ids[2], idx[2]) = (p[0], 0);
        vm.prank(owner);
        house.releaseFromPool(dest, ids, idx);
        assertEq(house.poolSize(), 7);
        for (uint256 k; k < 3; ++k) {
            assertEq(nft.ownerOf(ids[k]), dest);
            assertFalse(house.inPool(ids[k]));
        }
        uint256[] memory q = _pool();
        for (uint256 i; i < q.length; ++i) {
            assertTrue(house.inPool(q[i]));
            assertEq(nft.ownerOf(q[i]), address(house));
        }
    }

    function test_release_onlyOwner() public {
        uint256[] memory p = _pool();
        uint256[] memory ids = new uint256[](1);
        uint256[] memory idx = new uint256[](1);
        (ids[0], idx[0]) = (p[0], 0);
        vm.prank(guardian);
        vm.expectRevert();
        house.releaseFromPool(dest, ids, idx);
    }

    function test_release_rejectsAscendingAndWrongIndex() public {
        uint256[] memory p = _pool();
        uint256[] memory ids = new uint256[](2);
        uint256[] memory idx = new uint256[](2);
        (ids[0], idx[0]) = (p[1], 1);
        (ids[1], idx[1]) = (p[5], 5);
        vm.prank(owner);
        vm.expectRevert(V67AuctionHouse.IndexNotDescending.selector);
        house.releaseFromPool(dest, ids, idx);

        uint256[] memory one = new uint256[](1);
        uint256[] memory bad = new uint256[](1);
        (one[0], bad[0]) = (p[2], 3);
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(V67AuctionHouse.NotAtIndex.selector, p[2], 3));
        house.releaseFromPool(dest, one, bad);
    }

    function test_release_rejectsZeroAndSelf() public {
        uint256[] memory ids = new uint256[](0);
        vm.startPrank(owner);
        vm.expectRevert(V67AuctionHouse.ZeroAddress.selector);
        house.releaseFromPool(address(0), ids, ids);
        vm.expectRevert(V67AuctionHouse.ZeroAddress.selector);
        house.releaseFromPool(address(house), ids, ids);
        vm.stopPrank();
    }

    function test_release_liveAuctionPieceCannotBeReleased() public {
        vm.prank(owner);
        house.start();
        (, uint256 liveId,,,,,,) = house.currentAuction();
        assertTrue(house.inPool(liveId));
        uint256[] memory p = _pool();
        for (uint256 i; i < p.length; ++i) assertTrue(p[i] != liveId, "live piece left the array");
        // releasing everything still in the array leaves the live piece with the house
        uint256 n = p.length;
        uint256[] memory ids = new uint256[](n);
        uint256[] memory idx = new uint256[](n);
        for (uint256 k; k < n; ++k) { idx[k] = n - 1 - k; ids[k] = p[n - 1 - k]; }
        vm.prank(owner);
        house.releaseFromPool(dest, ids, idx);
        assertEq(house.poolSize(), 0);
        assertEq(nft.ownerOf(liveId), address(house));
    }

    function testFuzz_release_randomSubset(uint256 seed) public {
        uint256[] memory p = _pool();
        uint256 n = p.length;
        uint256 count;
        bool[] memory pick = new bool[](n);
        for (uint256 i; i < n; ++i) if ((seed >> i) & 1 == 1) { pick[i] = true; ++count; }
        uint256[] memory ids = new uint256[](count);
        uint256[] memory idx = new uint256[](count);
        uint256 k;
        for (uint256 i = n; i > 0; --i) if (pick[i - 1]) { idx[k] = i - 1; ids[k] = p[i - 1]; ++k; }
        vm.prank(owner);
        house.releaseFromPool(dest, ids, idx);
        assertEq(house.poolSize(), n - count);
        for (uint256 i; i < n; ++i) {
            if (pick[i]) { assertEq(nft.ownerOf(p[i]), dest); assertFalse(house.inPool(p[i])); }
            else { assertEq(nft.ownerOf(p[i]), address(house)); assertTrue(house.inPool(p[i])); }
        }
    }
}

interface ILottery {
    function poolSize() external view returns (uint256);
    function poolItems(uint256 offset, uint256 limit) external view returns (uint256[] memory);
    function addPoolTokens(uint256[] calldata tokenIds) external;
    function reserveMintBatch(address to, uint256[] calldata tokenIds) external;
    function reserved(uint256 tokenId) external view returns (bool);
    function setReserved(uint256 tokenId, bool value) external;
    function lotteryActive() external view returns (bool);
}

interface IV66 {
    function poolSize() external view returns (uint256);
    function poolItems(uint256 offset, uint256 limit) external view returns (uint256[] memory);
    function addPoolTokens(uint256[] calldata tokenIds) external;
    function poolCap() external view returns (uint256);
    function loadedCount() external view returns (uint256);
}

/// Run: FORK_URL=https://eth.drpc.org FOUNDRY_PROFILE=v67auction forge test --mc ReleaseFork -vv
contract V67AuctionHouseReleaseFork is Test {
    address constant HOUSE = 0xE3C8d1cf63456535Ad41E47932AF1Fe1708E84C2;
    address constant PHUPREME = 0x702862d4cb2E55452170814AAb9117cDE8287e61;
    address constant V66 = 0x988D066A0fad76a89DDc87bBF16e92E1187A477c;
    address constant V67 = 0x67B850C3C8790cc7ec76261b65fde60eFb6F1fe3;
    address constant QP = 0x19d57A31b982d3d75c16358795A4D19c803e4A72;
    uint256 constant CHUNK = 250;

    mapping(uint256 => bool) isTurtle;
    mapping(uint256 => bool) isAhTurtle;
    uint256[] released;

    function _ids(string memory json, string memory key) internal pure returns (uint256[] memory) {
        return vm.parseJsonUintArray(json, key);
    }

    function _slice(uint256[] memory a, uint256 from, uint256 to) internal pure returns (uint256[] memory r) {
        r = new uint256[](to - from);
        for (uint256 i = from; i < to; ++i) r[i - from] = a[i];
    }

    function test_fork_splitTurtlesAndNonTurtles() public {
        string memory url = vm.envOr("FORK_URL", string(""));
        if (bytes(url).length == 0) { vm.skip(true); return; }
        uint256 blk = vm.envOr("FORK_BLOCK", uint256(0));
        if (blk == 0) vm.createSelectFork(url);
        else vm.createSelectFork(url, blk);
        string memory json = vm.readFile("./foundry-test/v67auction/data/phupreme_split.json");
        uint256[] memory turtles = _ids(json, ".turtles");
        uint256[] memory ahTurtles = _ids(json, ".ahTurtles");
        uint256[] memory lotNon = _ids(json, ".lotteryNonTurtles");
        assertEq(turtles.length, 4267);
        for (uint256 i; i < turtles.length; ++i) isTurtle[turtles[i]] = true;
        for (uint256 i; i < ahTurtles.length; ++i) isAhTurtle[ahTurtles[i]] = true;

        V67AuctionHouse house = V67AuctionHouse(HOUSE);
        ILottery lot = ILottery(PHUPREME);
        IV66 v66 = IV66(V66);
        IERC721 v67 = IERC721(V67);
        assertEq(house.poolSize(), 2167);
        assertFalse(lot.lotteryActive());
        // the house is running the Phunkmas queue; note the live auction so we can check it is untouched
        (address liveCol, uint256 liveId,, address liveBidder,, uint256 liveEnd, bool liveSettled,) = house.currentAuction();
        assertFalse(liveSettled, "a Phunkmas auction is live");
        uint256 queue0 = house.queueSize();

        // 1) upgrade the Auction House, as quantumphunks.eth sends it
        V67AuctionHouse impl = new V67AuctionHouse();
        vm.prank(QP);
        house.upgradeToAndCall(address(impl), "");
        assertEq(house.owner(), QP);
        assertEq(house.poolSize(), 2167, "pool carried over");

        // 2) release the 21 turtle 1/1s -> Phupreme (indexes found in the live pool, descending)
        {
            uint256[] memory p = house.poolIds(0, house.poolSize());
            uint256[] memory ids = new uint256[](21);
            uint256[] memory idx = new uint256[](21);
            uint256 k;
            for (uint256 i = p.length; i > 0; --i) if (isAhTurtle[p[i - 1]]) { idx[k] = i - 1; ids[k] = p[i - 1]; ++k; }
            assertEq(k, 21);
            vm.prank(QP);
            uint256 g = gasleft();
            house.releaseFromPool(PHUPREME, ids, idx);
            console.log("release 21 turtles gas", g - gasleft());
        }
        // 3) release the remaining 2,146 Dystos -> V66, from the tail, CHUNK per tx
        uint256 txs;
        while (house.poolSize() > 0) {
            uint256 n = house.poolSize();
            uint256 m = n < CHUNK ? n : CHUNK;
            uint256[] memory p = house.poolIds(n - m, m);
            uint256[] memory ids = new uint256[](m);
            uint256[] memory idx = new uint256[](m);
            for (uint256 k; k < m; ++k) {
                idx[k] = n - 1 - k; ids[k] = p[m - 1 - k];
                assertFalse(isTurtle[ids[k]]);
                released.push(ids[k]);
            }
            vm.prank(QP);
            uint256 g = gasleft();
            house.releaseFromPool(V66, ids, idx);
            if (txs == 0) console.log("release 250 Dystos gas", g - gasleft());
            ++txs;
        }
        console.log("Dysto release txs", txs);
        assertEq(house.poolSize(), 0);
        {
            (address c2, uint256 id2,, address b2,, uint256 e2, bool s2,) = house.currentAuction();
            assertEq(c2, liveCol); assertEq(id2, liveId); assertEq(b2, liveBidder); assertEq(e2, liveEnd); assertFalse(s2);
            assertEq(house.queueSize(), queue0, "queue untouched");
            assertEq(IERC721(liveCol).ownerOf(liveId), HOUSE, "live piece still held");
            // the live auction still settles and the next queue piece opens
            vm.warp(liveEnd + 1);
            house.settleCurrentAndCreateNewAuction();
            assertEq(IERC721(liveCol).ownerOf(liveId), liveBidder, "winner got the live piece");
            (address c3,,,,,, bool s3,) = house.currentAuction();
            assertEq(c3, liveCol, "next auction is the next Phunkmas");
            assertFalse(s3);
            console.log("live Phunkmas auction settled normally; next queue piece opened");
        }

        // 4) Phupreme's 1,087 non-turtles -> V66 (existing reserveMintBatch: un-pools + transfers held)
        for (uint256 i; i < lotNon.length; i += CHUNK) {
            uint256 e = i + CHUNK < lotNon.length ? i + CHUNK : lotNon.length;
            vm.prank(QP);
            uint256 g = gasleft();
            lot.reserveMintBatch(V66, _slice(lotNon, i, e));
            if (i == 0) console.log("reserveMintBatch 250 gas", g - gasleft());
        }

        // 5) #5961 from quantumphunks.eth -> Phupreme, then pool #483, #5961 and the 21
        assertEq(v67.ownerOf(5961), QP);
        vm.prank(QP);
        v67.transferFrom(QP, PHUPREME, 5961);
        uint256[] memory add = new uint256[](23);
        add[0] = 483;
        add[1] = 5961;
        for (uint256 i; i < 21; ++i) add[i + 2] = ahTurtles[i];
        if (lot.reserved(483)) { console.log("#483 was reserved; unreserving"); vm.prank(QP); lot.setReserved(483, false); }
        vm.prank(QP);
        lot.addPoolTokens(add);

        // 6) V66: pool everything it now holds (2,500 + 2,146 + 1,087 = 5,733)
        // (addPoolTokens itself checks V66 holds each one)
        uint256[] memory v66Held = _ids(json, ".v66Held");
        uint256[] memory held = new uint256[](v66Held.length + released.length + lotNon.length);
        uint256 c;
        for (uint256 i; i < v66Held.length; ++i) held[c++] = v66Held[i];
        for (uint256 i; i < released.length; ++i) held[c++] = released[i];
        for (uint256 i; i < lotNon.length; ++i) held[c++] = lotNon[i];
        assertEq(c, 5733, "V66 holds every non-turtle");
        for (uint256 i; i < c; ++i) assertFalse(isTurtle[held[i]]);
        for (uint256 i; i < held.length; i += 500) {
            uint256 e = i + 500 < held.length ? i + 500 : held.length;
            vm.prank(QP);
            uint256 g = gasleft();
            v66.addPoolTokens(_slice(held, i, e));
            if (i == 0) console.log("V66 addPoolTokens 500 gas", g - gasleft());
        }

        // results
        assertEq(lot.poolSize(), 4267, "Phupreme pool = every turtle");
        uint256[] memory lp = lot.poolItems(0, 5000);
        for (uint256 i; i < lp.length; ++i) {
            assertTrue(isTurtle[lp[i]], "Phupreme pool is turtles only");
        }
        assertEq(v67.ownerOf(5961), PHUPREME);
        for (uint256 i; i < 21; ++i) assertEq(v67.ownerOf(ahTurtles[i]), PHUPREME);
        assertEq(v66.poolSize(), 5733, "V66 pool = every non-turtle");
        uint256[] memory vp = v66.poolItems(0, 6000);
        for (uint256 i; i < vp.length; ++i) assertFalse(isTurtle[vp[i]], "V66 pool has no turtles");
        console.log("Phupreme 4,267 turtles only; V66 5,733 non-turtles; Auction House empty");
    }
}
