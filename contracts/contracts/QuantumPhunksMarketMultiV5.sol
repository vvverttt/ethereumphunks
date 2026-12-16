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
        Bid memory b = bids[c][id];
        if (b.bidder == msg.sender) { delete bids[c][id]; pendingWithdrawals[msg.sender] += b.value; }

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

        uint256[] memory hit = new uint256[](n);      // index into cs/ids of each bought item
        address[] memory sellers = new address[](n);
        uint256[] memory prices = new uint256[](n);
        uint256 spent = 0;
        uint256 bought = 0;

        // Pass 1: checks + effects
        for (uint256 i = 0; i < n; ) {
            address c = cs[i];
            uint256 id = ids[i];
            Offer memory o = offers[c][id];

            if (
                allowedCollections[c] &&
                (o.onlySellTo == address(0) || o.onlySellTo == msg.sender) &&
                o.seller != msg.sender &&
                o.minValue <= maxPrices[i] &&
                _offerLive(c, id, o) &&
                _marketApproved(c, o.seller, id)
            ) {
                uint256 price = o.minValue;
                spent += price;
                if (spent > msg.value) revert WrongValue();

                delete offers[c][id];
                _settle(c, id, o.seller, price);
                Bid memory b = bids[c][id];
                if (b.bidder == msg.sender) { delete bids[c][id]; pendingWithdrawals[msg.sender] += b.value; }

                hit[bought] = i;
                sellers[bought] = o.seller;
                prices[bought] = price;
                unchecked { ++bought; }
            }
            unchecked { ++i; }
        }

        if (bought == 0) revert NothingBought();
        if (spent > msg.value) revert WrongValue();

        uint256 refund = msg.value - spent;
        if (refund > 0) pendingWithdrawals[msg.sender] += refund;

        // Pass 2: interactions only. Each seller was checked live and approved in pass 1.
        for (uint256 k = 0; k < bought; ) {
            uint256 i = hit[k];
            // slither-disable-next-line arbitrary-send-erc20
            ICollection(cs[i]).transferFrom(sellers[k], msg.sender, ids[i]);
            emit PhunkBought(cs[i], ids[i], prices[k], sellers[k], msg.sender);
            unchecked { ++k; }
        }

        if (pointsAddress != address(0) && pointsPerBuy != 0) {
            try IPoints(pointsAddress).addPoints(msg.sender, pointsPerBuy * bought) {} catch {}
        }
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
