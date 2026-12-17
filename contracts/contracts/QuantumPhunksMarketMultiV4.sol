// SPDX-License-Identifier: PHUNKY

/* ==========================================
   ∬  QuantumPhunksMarketMulti V4           ∬
   ==========================================
   ∬  Listings can't come back from the dead, ∬
   ∬  and one seller can't break a sweep.     ∬
   ∬                                         ∬
   ∬  FIXED:                                 ∬
   ∬    · A listing used to survive the      ∬
   ∬      token leaving the seller's wallet; ∬
   ∬      if it came back, the OLD price was ∬
   ∬      live again. Now a listing is bound ∬
   ∬      to the seller's nonce and, where   ∬
   ∬      the collection exposes it, to the  ∬
   ∬      token's transfer count.            ∬
   ∬    · buyPhunkBatch skips (instead of    ∬
   ∬      reverting on) a seller who has not ∬
   ∬      approved the market, so one        ∬
   ∬      revoked approval can't fail a      ∬
   ∬      whole sweep.                       ∬
   ∬  ADDED: cancelAllOffers, clearStaleOffer ∬
   ∬         isOfferLive.                    ∬
   ∬                                         ∬
   ∬  Storage: four slots from V2's __gap    ∬
   ∬  (36 -> 32), after V3's two. Nothing    ∬
   ∬  moves.                                 ∬
   ========================================= */

pragma solidity ^0.8.20;

import "./QuantumPhunksMarketMultiV3.sol";

interface IERC721Approvals {
    function isApprovedForAll(address owner, address operator) external view returns (bool);
    function getApproved(uint256 tokenId) external view returns (address);
}

/// @dev Optional per-token transfer counter a collection can expose (the V67 NFT upgrade adds it).
interface ITransferCount {
    function transferCount(uint256 tokenId) external view returns (uint256);
}

contract QuantumPhunksMarketMultiV4 is QuantumPhunksMarketMultiV3 {

    /// @notice Bumped by cancelAllOffers; a listing is only live while it matches.
    mapping(address => uint256) public sellerNonce;
    /// @dev seller nonce recorded when the offer was made.
    mapping(address => mapping(uint256 => uint256)) private _offerNonce;
    /// @dev transferCount(tokenId) + 1 recorded when the offer was made (0 = not tracked).
    mapping(address => mapping(uint256 => uint256)) private _offerEpoch;
    /// @notice Owner-set per collection once its NFT exposes transferCount(tokenId).
    mapping(address => bool) public transferCountEnabled;

    event AllOffersCancelled(address indexed seller, uint256 nonce);
    event TransferCountEnabledSet(address indexed collection, bool enabled);

    error OfferNotLive();

    // =========================================================
    // Owner config
    // =========================================================

    /// @notice Turn on transfer-count binding for a collection whose NFT exposes
    ///         transferCount(tokenId). Listings made before this keep the nonce binding only.
    function setTransferCountEnabled(address c, bool enabled) external onlyOwner {
        // slither-disable-next-line unused-return -- only one value of the tuple is needed / probe call
        if (enabled) ITransferCount(c).transferCount(0);   // reverts if the NFT lacks it
        transferCountEnabled[c] = enabled;
        emit TransferCountEnabledSet(c, enabled);
    }

    // =========================================================
    // Listings: bound to the seller's nonce and the token's transfer count
    // =========================================================

    function offerPhunkForSale(address c, uint256 id, uint256 minWei) external override active(c) nonReentrant {
        if (ICollection(c).ownerOf(id) != msg.sender) revert NotTokenOwner();
        offers[c][id] = Offer(true, msg.sender, minWei, address(0));
        _bind(c, id);
        emit PhunkOffered(c, id, minWei, address(0));
    }

    function offerPhunkForSaleToAddress(address c, uint256 id, uint256 minWei, address to) external override active(c) nonReentrant {
        if (ICollection(c).ownerOf(id) != msg.sender) revert NotTokenOwner();
        offers[c][id] = Offer(true, msg.sender, minWei, to);
        _bind(c, id);
        emit PhunkOffered(c, id, minWei, to);
    }

    /// @notice Invalidate every listing the caller has, on every collection, in one tx.
    function cancelAllOffers() external {
        uint256 n = ++sellerNonce[msg.sender];
        emit AllOffersCancelled(msg.sender, n);
    }

    /// @notice Anyone may clear a listing that can no longer be honoured (seller doesn't own the
    ///         token, cancelled all offers, or the token moved since listing), so indexers and
    ///         the UI can drop it and it can never revive.
    function clearStaleOffer(address c, uint256 id) external nonReentrant {
        Offer memory o = offers[c][id];
        if (!o.isForSale || _offerLive(c, id, o)) revert OfferNotLive();
        delete offers[c][id];
        emit PhunkNoLongerForSale(c, id);
    }

    /// @notice Whether the listing on (c, id) can be bought right now (ignores approval and pause).
    function isOfferLive(address c, uint256 id) external view returns (bool) {
        return _offerLive(c, id, offers[c][id]);
    }

    // =========================================================
    // Buy
    // =========================================================

    // slither-disable-next-line reentrancy-no-eth,reentrancy-benign
    function buyPhunk(address c, uint256 id) external payable virtual override active(c) nonReentrant {
        Offer memory o = offers[c][id];
        if (!o.isForSale) revert NotForSale();
        if (o.onlySellTo != address(0) && o.onlySellTo != msg.sender) revert OnlySellToMismatch();
        if (msg.value != o.minValue) revert WrongValue();
        if (o.seller == msg.sender) revert CannotBuyOwn();
        if (o.seller != ICollection(c).ownerOf(id)) revert SellerOwnershipChanged();
        if (!_bindingLive(c, id, o.seller)) revert OfferNotLive();

        delete offers[c][id];
        _settle(c, id, o.seller, msg.value);
        // slither-disable-next-line arbitrary-send-erc20
        ICollection(c).transferFrom(o.seller, msg.sender, id);
        _awardPoints(msg.sender);
        emit PhunkBought(c, id, msg.value, o.seller, msg.sender);

        Bid memory b = bids[c][id];
        if (b.bidder == msg.sender) { delete bids[c][id]; pendingWithdrawals[msg.sender] += b.value; }
    }

    /// @notice Sweep (same contract as V2): items that can't be bought cleanly are SKIPPED. V4
    ///         also skips stale listings and sellers who haven't approved the market, which used
    ///         to revert the whole sweep inside transferFrom.
    // slither-disable-next-line reentrancy-no-eth,reentrancy-benign,cyclomatic-complexity
    function buyPhunkBatch(
        address[] calldata cs,
        uint256[] calldata ids,
        uint256[] calldata maxPrices
    ) external payable virtual override nonReentrant {
        uint256 n = cs.length;
        if (n == 0 || n != ids.length || n != maxPrices.length) revert BadBatch();
        if (marketPaused) revert MarketIsPaused();

        uint256 spent = 0;
        uint256 bought = 0;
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
                unchecked { ++bought; }

                delete offers[c][id];
                _settle(c, id, o.seller, price);
                // slither-disable-next-line arbitrary-send-erc20
                ICollection(c).transferFrom(o.seller, msg.sender, id);
                emit PhunkBought(c, id, price, o.seller, msg.sender);

                Bid memory b = bids[c][id];
                if (b.bidder == msg.sender) { delete bids[c][id]; pendingWithdrawals[msg.sender] += b.value; }
            }
            unchecked { ++i; }
        }

        if (bought == 0) revert NothingBought();
        if (spent > msg.value) revert WrongValue();

        if (pointsAddress != address(0) && pointsPerBuy != 0) {
            try IPoints(pointsAddress).addPoints(msg.sender, pointsPerBuy * bought) {} catch {}
        }

        uint256 refund = msg.value - spent;
        if (refund > 0) pendingWithdrawals[msg.sender] += refund;
    }

    // =========================================================
    // Internal
    // =========================================================

    function _bind(address c, uint256 id) internal {
        _offerNonce[c][id] = sellerNonce[msg.sender];
        // slither-disable-next-line calls-loop -- one call per item of a batch the caller sent; only allow-listed collections, caller pays
        _offerEpoch[c][id] = transferCountEnabled[c] ? ITransferCount(c).transferCount(id) + 1 : 0;
    }

    function _bindingLive(address c, uint256 id, address seller) internal view returns (bool) {
        if (_offerNonce[c][id] != sellerNonce[seller]) return false;
        uint256 epoch = _offerEpoch[c][id];
        // slither-disable-next-line calls-loop -- one call per item of a batch the caller sent; only allow-listed collections, caller pays
        if (epoch != 0 && ITransferCount(c).transferCount(id) + 1 != epoch) return false;
        return true;
    }

    function _offerLive(address c, uint256 id, Offer memory o) internal view returns (bool) {
        // slither-disable-next-line calls-loop -- one call per item of a batch the caller sent; only allow-listed collections, caller pays
        return o.isForSale && o.seller == ICollection(c).ownerOf(id) && _bindingLive(c, id, o.seller);
    }

    function _marketApproved(address c, address seller, uint256 id) internal view returns (bool) {
        // slither-disable-next-line calls-loop -- one call per item of a batch the caller sent; only allow-listed collections, caller pays
        return IERC721Approvals(c).isApprovedForAll(seller, address(this))
            || IERC721Approvals(c).getApproved(id) == address(this);
    }
}
