// SPDX-License-Identifier: PHUNKY

/* ==========================================
   ∬  QuantumPhunksMarketMulti V5           ∬
   ==========================================
   ∬  Bulk list and bulk delist, like the    ∬
   ∬  Ethscriptions market.                  ∬
   ∬                                         ∬
   ∬  ADDED:                                 ∬
   ∬    · batchOfferPhunkForSale: list many  ∬
   ∬      tokens (any allowed collections)   ∬
   ∬      in one transaction. Same checks    ∬
   ∬      and binding as offerPhunkForSale,  ∬
   ∬      per item; any bad item reverts     ∬
   ∬      the whole call.                    ∬
   ∬    · batchPhunkNoLongerForSale: delist  ∬
   ∬      many in one transaction.           ∬
   ∬                                         ∬
   ∬  Storage: NONE added. Nothing moves.    ∬
   ========================================= */

pragma solidity ^0.8.20;

import "./QuantumPhunksMarketMultiV4.sol";

contract QuantumPhunksMarketMultiV5 is QuantumPhunksMarketMultiV4 {

    /// @notice Hard cap on items per batch call, so one call can't run into the block gas limit.
    uint256 public constant MAX_BATCH = 100;

    /// @notice List several tokens in one transaction. Item i lists token ids[i] of collection
    ///         cs[i] at minWeis[i], open to anyone. Each item gets exactly the checks a single
    ///         offerPhunkForSale gets (market not paused, collection allowed, caller owns the
    ///         token) and the same V4 nonce/transfer-count binding. If any item fails, nothing
    ///         is listed.
    function batchOfferPhunkForSale(
        address[] calldata cs,
        uint256[] calldata ids,
        uint256[] calldata minWeis
    ) external nonReentrant {
        uint256 n = cs.length;
        if (n == 0 || n > MAX_BATCH || n != ids.length || n != minWeis.length) revert BadBatch();
        if (marketPaused) revert MarketIsPaused();
        for (uint256 i = 0; i < n; ) {
            address c = cs[i];
            uint256 id = ids[i];
            if (!allowedCollections[c]) revert CollectionNotAllowed();
            // slither-disable-next-line calls-loop -- one call per item of a batch the caller sent; only allow-listed collections, caller pays
            if (ICollection(c).ownerOf(id) != msg.sender) revert NotTokenOwner();
            offers[c][id] = Offer(true, msg.sender, minWeis[i], address(0));
            _bind(c, id);
            emit PhunkOffered(c, id, minWeis[i], address(0));
            unchecked { ++i; }
        }
    }

    /// @notice Delist several tokens in one transaction. Same rule as phunkNoLongerForSale:
    ///         the caller must own each token. Works while the market is paused, like the single
    ///         version, so sellers can always pull listings.
    function batchPhunkNoLongerForSale(address[] calldata cs, uint256[] calldata ids) external nonReentrant {
        uint256 n = cs.length;
        if (n == 0 || n > MAX_BATCH || n != ids.length) revert BadBatch();
        for (uint256 i = 0; i < n; ) {
            address c = cs[i];
            uint256 id = ids[i];
            // slither-disable-next-line calls-loop -- one call per item of a batch the caller sent; only allow-listed collections, caller pays
            if (ICollection(c).ownerOf(id) != msg.sender) revert NotTokenOwner();
            delete offers[c][id];
            emit PhunkNoLongerForSale(c, id);
            unchecked { ++i; }
        }
    }

    // =========================================================
    // V5: checks-effects-interactions on buy and sweep
    // =========================================================
    // Same rules and results as V4. The only change is ORDER: every balance and bid write now
    // happens before the external calls (the NFT transferFrom and the points contract), so no
    // state is written after an outside call. The calls are the same, and a failing transfer
    // still reverts everything.

    function buyPhunk(address c, uint256 id) external payable override active(c) nonReentrant {
        Offer memory o = offers[c][id];
        if (!o.isForSale) revert NotForSale();
        if (o.onlySellTo != address(0) && o.onlySellTo != msg.sender) revert OnlySellToMismatch();
        if (msg.value != o.minValue) revert WrongValue();
        if (o.seller == msg.sender) revert CannotBuyOwn();
        if (o.seller != ICollection(c).ownerOf(id)) revert SellerOwnershipChanged();
        if (!_bindingLive(c, id, o.seller)) revert OfferNotLive();

        // Effects
        delete offers[c][id];
        _settle(c, id, o.seller, msg.value);
        _refundOwnBid(c, id);

        // Interactions. `from` is the listing's seller, checked just above to be the token's
        // current owner with a live listing; that is how a marketplace sale works.
        // slither-disable-next-line arbitrary-send-erc20
        ICollection(c).transferFrom(o.seller, msg.sender, id);
        _awardPoints(msg.sender);
        emit PhunkBought(c, id, msg.value, o.seller, msg.sender);
    }

    /// @notice Sweep: buy every listed item that is still cleanly buyable at or below the buyer's
    ///         per-item max; anything else is skipped. Unspent budget goes to the buyer's pull
    ///         balance. Same behaviour as V4.
    /// @dev Two passes: pass 1 checks and settles every item (all state writes), pass 2 moves the
    ///      NFTs. Equivalent to V4's single loop: one item's transfer can't change another item's
    ///      owner, transfer count or approval, and a repeated item is still bought only once
    ///      because pass 1 deletes its listing.
    function buyPhunkBatch(
        address[] calldata cs,
        uint256[] calldata ids,
        uint256[] calldata maxPrices
    ) external payable override nonReentrant {
        uint256 n = cs.length;
        if (n == 0 || n != ids.length || n != maxPrices.length) revert BadBatch();
        if (marketPaused) revert MarketIsPaused();

        Sweep memory sw = _sweepSettle(cs, ids, maxPrices, msg.value);   // pass 1: checks + every state write
        if (sw.bought == 0) revert NothingBought();
        uint256 refund = msg.value - sw.spent;                 // spent <= msg.value, enforced per item
        if (refund > 0) pendingWithdrawals[msg.sender] += refund;
        _sweepDeliver(cs, ids, sw);                           // pass 2: NFT transfers + points only
    }

    /// @dev The bought items of one sweep: index into cs/ids, seller and price of each.
    struct Sweep { uint256[] hit; address[] sellers; uint256[] prices; uint256 bought; uint256 spent; }

    function _sweepSettle(
        address[] calldata cs,
        uint256[] calldata ids,
        uint256[] calldata maxPrices,
        uint256 budget
    ) internal returns (Sweep memory sw) {
        uint256 n = cs.length;
        sw.hit = new uint256[](n);
        sw.sellers = new address[](n);
        sw.prices = new uint256[](n);
        for (uint256 i = 0; i < n; ) {
            Offer memory o = offers[cs[i]][ids[i]];
            if (_sweepable(cs[i], ids[i], o, maxPrices[i])) {
                sw.spent += o.minValue;
                if (sw.spent > budget) revert WrongValue();
                delete offers[cs[i]][ids[i]];
                _settle(cs[i], ids[i], o.seller, o.minValue);
                _refundOwnBid(cs[i], ids[i]);
                sw.hit[sw.bought] = i;
                sw.sellers[sw.bought] = o.seller;
                sw.prices[sw.bought] = o.minValue;
                unchecked { ++sw.bought; }
            }
            unchecked { ++i; }
        }
    }

    function _sweepDeliver(address[] calldata cs, uint256[] calldata ids, Sweep memory sw) internal {
        for (uint256 k = 0; k < sw.bought; ) {
            uint256 i = sw.hit[k];
            // slither-disable-next-line arbitrary-send-erc20,calls-loop -- one call per item of a batch the caller sent; only allow-listed collections, caller pays
            ICollection(cs[i]).transferFrom(sw.sellers[k], msg.sender, ids[i]);
            emit PhunkBought(cs[i], ids[i], sw.prices[k], sw.sellers[k], msg.sender);
            unchecked { ++k; }
        }
        if (pointsAddress != address(0) && pointsPerBuy != 0) {
            try IPoints(pointsAddress).addPoints(msg.sender, pointsPerBuy * sw.bought) {} catch {}
        }
    }

    /// @dev A buyer who had bid on the piece they just bought gets that bid back (pull balance).
    function _refundOwnBid(address c, uint256 id) internal {
        Bid memory b = bids[c][id];
        if (b.bidder == msg.sender) { delete bids[c][id]; pendingWithdrawals[msg.sender] += b.value; }
    }

    /// @dev Whether the sweep may buy (c, id) under `o` for at most `maxPrice`: allowed
    ///      collection, open to this buyer, not their own, within their max, still live (owner,
    ///      nonce, transfer count) and the market is approved to move it. Same test as V4.
    function _sweepable(address c, uint256 id, Offer memory o, uint256 maxPrice) internal view returns (bool) {
        if (!allowedCollections[c]) return false;
        if (o.onlySellTo != address(0) && o.onlySellTo != msg.sender) return false;
        if (o.seller == msg.sender || o.minValue > maxPrice) return false;
        return _offerLive(c, id, o) && _marketApproved(c, o.seller, id);
    }

    /// @notice Points config. Turning points off (p == 0) always clears the address too, and
    ///         turning them on needs a real address, so a zero address can never be paired with a
    ///         live points rate. Same effect as before for every working setup.
    function setPointsConfig(address a, uint256 p) external override onlyOwner {
        if (p == 0) {
            pointsAddress = address(0);
            pointsPerBuy = 0;
        } else {
            if (a == address(0)) revert ZeroAddress();
            pointsAddress = a;
            pointsPerBuy = p;
        }
        emit PointsConfigSet(pointsAddress, pointsPerBuy);
    }

    function supportsBatchOffer() external pure returns (bool) { return true; }
}
