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

/* ==============================================
   ∬  V3_6: one listing per (seller, hash)       ∬
   ==============================================
   ∬  ESIP-2: a contract "cannot know which (if   ∬
   ∬  either) of Alice or Bob's transactions is a ∬
   ∬  legitimate deposit" — anyone can send a     ∬
   ∬  hash to the fallback. The escrow already    ∬
   ∬  keeps one record per (sender, hash); only   ∬
   ∬  the real depositor's outgoing transfer is   ∬
   ∬  honoured by the protocol.                   ∬
   ∬                                              ∬
   ∬  Listings, though, were ONE slot per hash:   ∬
   ∬  a fake depositor could overwrite the real   ∬
   ∬  seller's offer and collect a pending buy    ∬
   ∬  (audit H1), or delete it.                   ∬
   ∬                                              ∬
   ∬  1. Offers are keyed by (seller, hash), like ∬
   ∬     the escrow records and the bids. A fake  ∬
   ∬     depositor's offer lives in its own slot  ∬
   ∬     and can never touch the real one.        ∬
   ∬  2. Buyers name the seller:                  ∬
   ∬     batchBuyPhunkFrom(ids, prices, sellers). ∬
   ∬     The site names the depositor it verified ∬
   ∬     (indexer + api.ethscriptions consensus). ∬
   ∬     batchBuyPhunk (no seller) is retired.    ∬
   ∬  3. Each offer is bound to the deposit it was ∬
   ∬     made on; withdraw / sale / re-deposit    ∬
   ∬     kills it, so stale offers never revive.  ∬
   ∬  4. Withdrawing an item refunds the standing ∬
   ∬     (unaccepted) bid on it — no orphans.     ∬
   ∬  5. Items under an accepted bid can't be     ∬
   ∬     bought out from under the bidder.        ∬
   ∬  6. Fallback signature paths require exactly ∬
   ∬     128 bytes of calldata.                   ∬
   ∬  7. Implementation initializer locked.       ∬
   ∬                                              ∬
   ∬  Storage: two mappings APPENDED after `bids`.∬
   ∬  Pre-upgrade listings (phunksOfferedForSale) ∬
   ∬  stay valid for their real seller until sold,∬
   ∬  delisted, withdrawn or relisted.            ∬
   ============================================= */

pragma solidity 0.8.20;

import "./EtherPhunksMarketV3_5.sol";

contract EtherPhunksMarketV3_6 is EtherPhunksMarketV3_5 {

    // ---- V3_6 storage (appended; nothing above changes) -------------------------------
    /// seller => hash => offer
    mapping(address => mapping(bytes32 => Offer)) private _offers;
    /// seller => hash => the escrow deposit block the offer was made against
    mapping(address => mapping(bytes32 => uint256)) private _offerDepositBlock;

    error OfferNotAvailable(bytes32 phunkId, address seller);
    error UseBatchBuyPhunkFrom();
    error BadCalldataLength();

    /// @custom:oz-upgrades-unsafe-allow constructor
    constructor() {
        // V3_1→V3_5 never locked the implementation; anyone could initialize it.
        _disableInitializers();
    }

    /// @notice Frontend feature flag: per-seller offers + seller-named buys are live.
    function supportsBatchBuyFrom() external pure returns (bool) {
        return true;
    }

    // =========================================================
    // Views
    // =========================================================

    /// @notice The offer `seller` has open on `phunkId`, as it would be honoured right now.
    ///         Same field order as phunksOfferedForSale. Falls back to a pre-upgrade listing
    ///         when that listing belongs to `seller`.
    function getOffer(address seller, bytes32 phunkId)
        public
        view
        returns (bool isForSale, bytes32 id, address offerSeller, uint minValue, address onlySellTo)
    {
        Offer memory o = _effectiveOffer(seller, phunkId);
        return (o.isForSale, phunkId, seller, o.minValue, o.onlySellTo);
    }

    function _effectiveOffer(address seller, bytes32 phunkId) internal view returns (Offer memory o) {
        uint256 dep = EthscriptionsEscrowerStorage.s().ethscriptionReceivedOnBlockNumber[seller][phunkId];
        if (dep == 0) return o;                                     // nothing escrowed by seller

        o = _offers[seller][phunkId];
        if (o.isForSale) {
            if (_offerDepositBlock[seller][phunkId] != dep) o.isForSale = false;  // stale: other deposit
        } else {
            Offer memory legacy = phunksOfferedForSale[phunkId];
            if (legacy.isForSale && legacy.seller == seller) o = legacy;
        }

        Bid memory b = bids[seller][phunkId];
        if (b.hasBid && b.acceptedBlock != 0) o.isForSale = false;  // promised to a bidder
    }

    // =========================================================
    // Listing: written to the caller's own slot only
    // =========================================================

    function _offerPhunkForSale(bytes32 phunkId, uint minSalePriceInWei) internal override {
        _list(phunkId, minSalePriceInWei, address(0));
    }

    function offerPhunkForSaleToAddress(bytes32 phunkId, uint minSalePriceInWei, address toAddress)
        public
        override
        nonReentrant
    {
        _list(phunkId, minSalePriceInWei, toAddress);
    }

    function _list(bytes32 phunkId, uint price, address toAddress) internal {
        uint256 dep = EthscriptionsEscrowerStorage.s().ethscriptionReceivedOnBlockNumber[msg.sender][phunkId];
        if (dep == 0) revert EthscriptionNotDeposited();

        _offers[msg.sender][phunkId] = Offer(true, phunkId, msg.sender, price, toAddress);
        _offerDepositBlock[msg.sender][phunkId] = dep;
        _clearLegacyIfOwn(phunkId, msg.sender);

        emit PhunkOffered(phunkId, price, toAddress);
    }

    /// @dev Every remaining caller (acceptBid, the deposit-and-accept fallback) acts for
    ///      msg.sender, so this only ever clears the caller's own offer.
    function _invalidateListing(bytes32 phunkId) internal override {
        delete _offers[msg.sender][phunkId];
        delete _offerDepositBlock[msg.sender][phunkId];
        _clearLegacyIfOwn(phunkId, msg.sender);
    }

    function _clearLegacyIfOwn(bytes32 phunkId, address seller) internal {
        Offer storage legacy = phunksOfferedForSale[phunkId];
        if (legacy.isForSale && legacy.seller == seller) delete phunksOfferedForSale[phunkId];
    }

    function phunkNoLongerForSale(bytes32 phunkId) external override {
        if (userEthscriptionDefinitelyNotStored(msg.sender, phunkId)) {
            revert EthscriptionNotDeposited();
        }
        _invalidateListing(phunkId);
        emit PhunkNoLongerForSale(phunkId);
    }

    // =========================================================
    // Buying: the buyer names the seller
    // =========================================================

    /// @notice Retired: it did not name the seller. Use batchBuyPhunkFrom.
    function batchBuyPhunk(bytes32[] calldata, uint[] calldata) external payable override {
        revert UseBatchBuyPhunkFrom();
    }

    /// @notice Buy one item from `seller` (the depositor shown as previous_owner by
    ///         api.ethscriptions.com). Send exactly `minSalePriceInWei`. Easiest form for
    ///         buying straight from Etherscan.
    function buyPhunkFrom(bytes32 phunkId, uint minSalePriceInWei, address seller)
        external
        payable
        whenNotPaused
        nonReentrant
    {
        _buyFrom(phunkId, minSalePriceInWei, seller);
        require(msg.value == minSalePriceInWei, "Incorrect Ether amount");
    }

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
            _buyFrom(phunkIds[i], minSalePricesInWei[i], sellers[i]);
            totalSalePrice += minSalePricesInWei[i];
        }

        require(msg.value == totalSalePrice, "Incorrect Ether amount");
    }

    /// @dev Same economics as V3_1/V3_4/V3_5 (royalty, pull payouts, 67 points to the buyer,
    ///      standing-bid refund) but reads the named seller's own offer.
    function _buyFrom(bytes32 phunkId, uint price, address seller) internal {
        Offer memory offer = _effectiveOffer(seller, phunkId);
        if (!offer.isForSale) revert OfferNotAvailable(phunkId, seller);
        require(
            (offer.onlySellTo == address(0) || offer.onlySellTo == msg.sender) &&
            price == offer.minValue &&
            seller != msg.sender,
            "Invalid sale conditions"
        );

        delete _offers[seller][phunkId];
        delete _offerDepositBlock[seller][phunkId];
        _clearLegacyIfOwn(phunkId, seller);

        uint royalty = 0;
        if (royaltyBps > 0 && royaltyReceivers.length > 0) {
            royalty = (price * royaltyBps) / 10000;
        }
        pendingWithdrawals[seller] += price - royalty;
        _payRoyalties(royalty);                       // V3_5: pull credits, no external call
        _refundStandingBidOnSale(phunkId, seller);    // state before the only external call

        _transferEthscription(seller, msg.sender, phunkId);   // event + record delete only
        emit PhunkBought(phunkId, price, seller, msg.sender);

        _addPoints(msg.sender, 67);                   // external (try/catch), last
    }

    // =========================================================
    // Withdrawing
    // =========================================================

    /// @dev Clears only the caller's own offer, and refunds a standing (not yet accepted)
    ///      bid made against the caller for this item — once it leaves escrow that bid can
    ///      never be filled. Accepted bids keep their own path (confirm refunds / expiry).
    function withdrawPhunk(bytes32 phunkId) public override {
        if (userEthscriptionDefinitelyNotStored(msg.sender, phunkId)) {
            revert EthscriptionNotDeposited();
        }

        bool listed = _effectiveOffer(msg.sender, phunkId).isForSale;
        withdrawEthscription(phunkId);
        _invalidateListing(phunkId);
        if (listed) emit PhunkNoLongerForSale(phunkId);

        _refundStandingBidOnSale(phunkId, msg.sender);
    }

    // =========================================================
    // Fallback: same paths as V3_3, exact length on signature paths
    // =========================================================

    fallback() external override {
        require(!paused(), "Contract is paused");

        bytes32 signature;
        assembly {
            signature := calldataload(32)
        }

        if (signature == DEPOSIT_AND_ACCEPT_BID_SIGNATURE || signature == DEPOSIT_AND_LIST_SIGNATURE) {
            // [hash][signature][address][uint] — anything else is a malformed client.
            if (msg.data.length != 128) revert BadCalldataLength();

            bytes32 phunkId;
            bytes32 word2;
            bytes32 word3;
            assembly {
                phunkId := calldataload(0)
                word2 := calldataload(64)
                word3 := calldataload(96)
            }

            _onPotentialSingleEthscriptionDeposit(msg.sender, phunkId);

            if (signature == DEPOSIT_AND_ACCEPT_BID_SIGNATURE) {
                // word2 = bidder, word3 = minValue
                _acceptBidFrom(msg.sender, phunkId, address(uint160(uint256(word2))), uint256(word3));
            } else if (word3 != 0x0) {
                // word2 = price, word3 = onlySellTo
                _list(phunkId, uint256(word2), address(uint160(uint256(word3))));
            } else {
                _list(phunkId, uint256(word2), address(0));
            }
            return;
        }

        _onPotentialEthscriptionDeposit(msg.sender, msg.data);
    }
}
