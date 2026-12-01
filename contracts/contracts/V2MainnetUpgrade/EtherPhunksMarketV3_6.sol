// SPDX-License-Identifier: PHUNKY

/** EtherPhunksMarketV3_6.sol *
* ░░░░░░░░░░░░░░░░░░░░░░░░░ *
* ░░░░░░░░░░░░░░░░░░░░░░░░░ *
* ░░░░░▓▓▓▓░░░░░░▓▓▓▓░░░░░░ *
* ░░░░░▒▒██░░░░░░▒▒██░░░░░░ *
* ░░░░░░░░░░░░░░░░░░░░░░░░░ *
* ░░░░░░░░░░░░░░░░░░░░░░░░░ *
* ░░░░░░░░░████░░░░░░░░░░░░ *
* ░░░░░░░░░░░░░░░░░░░░░░░░░ *
* ░░░░░░░░░░░░░░░██░░░░░░░░ *
* ░░░░░░░░░██████░░░░░░░░░░ *
* ░░░░░░░░░░░░░░░░░░░░░░░░░ *
* ░░░░░░░░░░░░░░░░░░░░░░░░░ *
****************************/

/* ==========================================
   ∬  V3_6: buyers name the seller           ∬
   ==========================================
   ∬  The escrow records a "deposit" for any ∬
   ∬  32-byte word sent to the fallback —     ∬
   ∬  it cannot see whether the ethscriptions ∬
   ∬  protocol honoured the transfer. So      ∬
   ∬  anyone can list ANY hash, overwriting   ∬
   ∬  the real seller's offer.                ∬
   ∬                                          ∬
   ∬  The site (indexer + api.ethscriptions   ∬
   ∬  consensus) already knows who the real   ∬
   ∬  depositor is, but batchBuyPhunk never   ∬
   ∬  said so — a front-runner could swap the ∬
   ∬  offer's seller between the site's check ∬
   ∬  and inclusion and collect the ETH.      ∬
   ∬                                          ∬
   ∬  1. batchBuyPhunkFrom(ids, prices,       ∬
   ∬     sellers): reverts if any offer's     ∬
   ∬     seller is not the one the buyer saw. ∬
   ∬     batchBuyPhunk (no seller) is retired.∬
   ∬  2. Only the listing's own seller can    ∬
   ∬     delist it; withdrawPhunk clears only ∬
   ∬     the caller's own listing.            ∬
   ∬                                          ∬
   ∬  No new storage. No layout change.       ∬
   ========================================= */

pragma solidity 0.8.20;

import "./EtherPhunksMarketV3_5.sol";

contract EtherPhunksMarketV3_6 is EtherPhunksMarketV3_5 {

    error SellerChanged(bytes32 phunkId, address expected, address actual);
    error UseBatchBuyPhunkFrom();
    error NotListingSeller();

    /// @custom:oz-upgrades-unsafe-allow constructor
    constructor() {
        // V3_1→V3_5 never locked the implementation; anyone could initialize it.
        _disableInitializers();
    }

    /// @notice Frontend feature flag: true once the seller-checked buy is live.
    function supportsBatchBuyFrom() external pure returns (bool) {
        return true;
    }

    // =========================================================
    // 1. Seller-checked buying
    // =========================================================

    /// @notice Retired: it did not bind the seller, so the offer could be swapped under
    ///         a pending buy. Use batchBuyPhunkFrom.
    function batchBuyPhunk(
        bytes32[] calldata,
        uint[] calldata
    ) external payable override {
        revert UseBatchBuyPhunkFrom();
    }

    /// @notice Buy listed phunks. Each purchase reverts unless the offer's seller is
    ///         exactly `sellers[i]` (the depositor the buyer verified off-chain).
    function batchBuyPhunkFrom(
        bytes32[] calldata phunkIds,
        uint[] calldata minSalePricesInWei,
        address[] calldata sellers
    ) external payable whenNotPaused nonReentrant {
        require(
            phunkIds.length == minSalePricesInWei.length && phunkIds.length == sellers.length,
            "Lengths mismatch"
        );

        uint totalSalePrice = 0;
        for (uint i = 0; i < phunkIds.length; i++) {
            address actual = phunksOfferedForSale[phunkIds[i]].seller;
            if (actual != sellers[i]) revert SellerChanged(phunkIds[i], sellers[i], actual);

            _buyPhunk(phunkIds[i], minSalePricesInWei[i]);
            totalSalePrice += minSalePricesInWei[i];
        }

        require(msg.value == totalSalePrice, "Incorrect Ether amount");
    }

    // =========================================================
    // 2. Nobody can delist someone else's listing
    // =========================================================

    /// @dev Before: any address with a (possibly fake) deposit record could delete the
    ///      offer. Now only the offer's own seller can.
    function phunkNoLongerForSale(bytes32 phunkId) external override {
        if (userEthscriptionDefinitelyNotStored(msg.sender, phunkId)) {
            revert EthscriptionNotDeposited();
        }

        Offer memory offer = phunksOfferedForSale[phunkId];
        if (offer.isForSale && offer.seller != msg.sender) revert NotListingSeller();

        _invalidateListing(phunkId);
        emit PhunkNoLongerForSale(phunkId);
    }

    /// @dev Withdrawing your own escrow only clears YOUR listing. Someone else's offer
    ///      on the same hash (necessarily backed by a fake deposit) is left alone; it can
    ///      never be bought through the site because the site names the real seller.
    function withdrawPhunk(bytes32 phunkId) public override {
        if (userEthscriptionDefinitelyNotStored(msg.sender, phunkId)) {
            revert EthscriptionNotDeposited();
        }

        withdrawEthscription(phunkId);

        Offer memory offer = phunksOfferedForSale[phunkId];
        if (offer.isForSale && offer.seller == msg.sender) {
            _invalidateListing(phunkId);
            emit PhunkNoLongerForSale(phunkId);
        }
    }
}
