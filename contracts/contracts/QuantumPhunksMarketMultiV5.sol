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

    function supportsBatchOffer() external pure returns (bool) { return true; }
}
