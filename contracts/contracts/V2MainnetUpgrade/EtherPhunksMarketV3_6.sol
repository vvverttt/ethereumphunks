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
   ∬  4. Withdrawing an item cancels + refunds the ∬
   ∬     bid on it, standing OR accepted.          ∬
   ∬  4b. Accepting a bid cancels the seller's own∬
   ∬     offer (it never revives on expiry).      ∬
   ∬  4c. A new deposit clears that depositor's   ∬
   ∬     pre-upgrade listing (no stale revival).  ∬
   ∬  4d. Points call skipped if no code and gas  ∬
   ∬     capped: it can never break a sale.       ∬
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

    uint256 private constant POINTS_GAS = 150_000;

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

    /// @dev Only ever clears the caller's own offer (V3_1 cleared the hash's single slot).
    function _invalidateListing(bytes32 phunkId) internal override {
        _clearOffer(msg.sender, phunkId);
    }

    function _clearOffer(address seller, bytes32 phunkId) internal {
        delete _offers[seller][phunkId];
        delete _offerDepositBlock[seller][phunkId];
        _clearLegacyIfOwn(phunkId, seller);
    }

    /// @dev Cancel `seller`'s offer and tell indexers, if one was live.
    function _delist(address seller, bytes32 phunkId) internal {
        bool listed = _effectiveOffer(seller, phunkId).isForSale;
        _clearOffer(seller, phunkId);
        if (listed) emit PhunkNoLongerForSale(phunkId);
    }

    // =========================================================
    // Deposits: a fresh deposit voids the depositor's pre-upgrade listing
    // =========================================================

    /// @dev Pre-upgrade listings (phunksOfferedForSale) aren't bound to a deposit block. One
    ///      left behind by an old path (e.g. relist, then the accepted bid confirmed) would
    ///      otherwise come back at its old price when the same seller deposits the hash again.
    function _onPotentialEthscriptionDeposit(address previousOwner, bytes calldata userCalldata)
        internal
        override
    {
        super._onPotentialEthscriptionDeposit(previousOwner, userCalldata);
        for (uint256 i = 0; i < userCalldata.length / 32; i++) {
            _clearLegacyIfOwn(bytes32(userCalldata[i * 32:(i + 1) * 32]), previousOwner);
        }
    }

    function _onPotentialSingleEthscriptionDeposit(address previousOwner, bytes32 phunkId) internal override {
        super._onPotentialSingleEthscriptionDeposit(previousOwner, phunkId);
        _clearLegacyIfOwn(phunkId, previousOwner);
    }

    // =========================================================
    // Bids: accepting cancels the seller's own offer
    // =========================================================

    /// @dev Same checks as V3_2, but always cancels the seller's own offer (V3_2 only cleared
    ///      the legacy slot, so a V3_6 offer was merely hidden and came back on expiry).
    function acceptBid(bytes32 phunkId, address bidder, uint256 minValue)
        external
        override
        whenNotPaused
        nonReentrant
    {
        if (userEthscriptionDefinitelyNotStored(msg.sender, phunkId)) {
            revert EthscriptionNotDeposited();
        }
        _accept(msg.sender, phunkId, bidder, minValue);
    }

    /// @dev Deposit-and-accept fallback path (deposit just recorded in the same call).
    function _acceptBidFrom(address owner, bytes32 phunkId, address bidder, uint256 minValue) internal override {
        _accept(owner, phunkId, bidder, minValue);
    }

    function _accept(address owner, bytes32 phunkId, address bidder, uint256 minValue) internal {
        Bid storage bid = bids[owner][phunkId];
        require(bid.hasBid, "No bid");
        require(bid.bidder == bidder, "Bidder mismatch");
        require(bid.acceptedBlock == 0, "Already accepted");
        require(bid.value >= minValue, "Below minValue");

        _delist(owner, phunkId);

        bid.acceptedBlock = block.number;
        emit BidAccepted(phunkId, owner, bidder, bid.value, block.number);
    }

    // =========================================================
    // Points: can never break a sale
    // =========================================================

    /// @dev A codeless pointsAddress made the try/catch itself revert (extcodesize check), and an
    ///      expensive one could starve a batch via 63/64. Skip / cap instead.
    function _addPoints(address owner, uint256 amount) internal override {
        address p = pointsAddress;
        if (p.code.length == 0) return;
        try IPoints(p).addPoints{gas: POINTS_GAS}(owner, amount) {} catch {}
    }

    function _clearLegacyIfOwn(bytes32 phunkId, address seller) internal {
        Offer storage legacy = phunksOfferedForSale[phunkId];
        if (legacy.isForSale && legacy.seller == seller) delete phunksOfferedForSale[phunkId];
    }

    function phunkNoLongerForSale(bytes32 phunkId) external override {
        if (userEthscriptionDefinitelyNotStored(msg.sender, phunkId)) {
            revert EthscriptionNotDeposited();
        }
        _clearOffer(msg.sender, phunkId);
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

    /// @dev Clears only the caller's own offer and cancels + refunds the bid made against the
    ///      caller for this item, accepted or not. An accepted bid left alive here could later
    ///      be confirmed against a fresh deposit of the same item at the old bid price.
    function withdrawPhunk(bytes32 phunkId) public override {
        if (userEthscriptionDefinitelyNotStored(msg.sender, phunkId)) {
            revert EthscriptionNotDeposited();
        }

        withdrawEthscription(phunkId);
        _delist(msg.sender, phunkId);

        Bid memory bid = bids[msg.sender][phunkId];
        if (bid.hasBid) {
            delete bids[msg.sender][phunkId];
            pendingWithdrawals[bid.bidder] += bid.value;
            if (bid.acceptedBlock == 0) emit BidWithdrawn(phunkId, msg.sender, bid.bidder, bid.value);
            else emit BidRefunded(phunkId, msg.sender, bid.bidder, bid.value);
        }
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
                if (uint256(word2) >> 160 != 0) revert BadCalldataLength();   // dirty address word
                _acceptBidFrom(msg.sender, phunkId, address(uint160(uint256(word2))), uint256(word3));
            } else if (word3 != 0x0) {
                // word2 = price, word3 = onlySellTo
                if (uint256(word3) >> 160 != 0) revert BadCalldataLength();   // dirty address word
                _list(phunkId, uint256(word2), address(uint160(uint256(word3))));
            } else {
                _list(phunkId, uint256(word2), address(0));
            }
            return;
        }

        _onPotentialEthscriptionDeposit(msg.sender, msg.data);
    }
}
