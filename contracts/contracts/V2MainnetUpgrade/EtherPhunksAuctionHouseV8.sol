// SPDX-License-Identifier: PHUNKY

/* ==========================================
   ∬  EtherPhunksAuctionHouse V8            ∬
   ==========================================
   ∬  Bidder money can't be blocked or moved. ∬
   ∬                                         ∬
   ∬  FIXED:                                 ∬
   ∬    · createBid refund: gas-capped, no   ∬
   ∬      returndata copy, falls back to     ∬
   ∬      pendingReturns. An outbid bidder   ∬
   ∬      (e.g. an EIP-7702 wallet) can no   ∬
   ∬      longer make every later bid revert.∬
   ∬    · emergencyWithdrawEthscription: the ∬
   ∬      same capped refund.                ∬
   ∬    · emergencyWithdrawEthscriptionBatch ∬
   ∬      refuses the live auction's item.   ∬
   ∬    · withdraw works for blacklisted     ∬
   ∬      addresses (their own refunds).     ∬
   ∬  RETIRED: redirectPendingReturns.       ∬
   ∬                                         ∬
   ∬  Storage: UNCHANGED. Overrides only.    ∬
   ========================================= */

pragma solidity ^0.8.20;

import "./EtherPhunksAuctionHouseV7.sol";

contract EtherPhunksAuctionHouseV8 is EtherPhunksAuctionHouseV7 {

    /// @dev Gas forwarded with a refund push. Plenty for an EOA or a smart-wallet receive();
    ///      a recipient that needs more (or reverts) is credited to pendingReturns instead.
    uint256 public constant REFUND_PUSH_GAS = 50_000;

    error LiveAuctionItem();

    // =========================================================
    // Fixed: refund push could be weaponised by the outbid bidder
    // =========================================================
    //
    // V2 refunded the previous bidder with `prevBidder.call{value: prevAmount}("")`: all
    // remaining gas, and Solidity copies the returned data into memory. A bidder whose address
    // runs code (an EIP-7702 delegated EOA passes the `msg.sender == tx.origin` check) could
    // burn that gas or return a huge payload, so every higher bid ran out of gas and reverted.
    // They would win at their own price. Now the push is capped and ignores returndata; if it
    // fails the money waits in pendingReturns, exactly as before for a failed push.

    function createBid() external payable override nonReentrant notBlacklisted {
        require(block.timestamp < auction.endTime, "Auction expired");
        require(!auction.settled, "Auction settled");
        require(msg.sender == tx.origin, "No contracts");

        if (auction.bidder == address(0)) {
            uint256 reserve = itemReservePrice[auction.hashId] > 0
                ? itemReservePrice[auction.hashId]
                : reservePrice;
            require(msg.value >= reserve, "Below reserve price");
        } else {
            require(
                msg.value >= auction.amount + (auction.amount * minBidIncrementPercentage / 100),
                "Bid too low"
            );
        }

        address payable prevBidder = auction.bidder;
        uint256 prevAmount = auction.amount;

        totalCommittedETH = totalCommittedETH - prevAmount + msg.value;
        auction.amount = msg.value;
        auction.bidder = payable(msg.sender);

        if (auction.endTime - block.timestamp < timeBuffer) {
            auction.endTime = block.timestamp + timeBuffer;
            emit AuctionExtended(auction.hashId, auction.auctionId, auction.endTime);
        }

        if (prevBidder != address(0)) _refundOrEscrow(prevBidder, prevAmount);

        emit AuctionBid(auction.hashId, auction.auctionId, msg.sender, msg.value);
    }

    function emergencyWithdrawEthscription(bytes32 hashId) external override onlyOwner nonReentrant {
        if (auction.hashId == hashId && auction.startTime != 0 && !auction.settled) {
            auction.settled = true;
            totalCommittedETH -= auction.amount;
            if (auction.bidder != address(0)) _refundOrEscrow(auction.bidder, auction.amount);
            emit AuctionSettled(auction.hashId, auction.auctionId, address(0), 0);
        }

        if (inPool[hashId]) {
            uint256 idx = _poolIndex[hashId];
            bytes32 lastHash = _pool[_pool.length - 1];
            _pool[idx] = lastHash;
            _poolIndex[lastHash] = idx;
            _pool.pop();
            inPool[hashId] = false;
            delete _poolIndex[hashId];
            delete depositor[hashId];
        }

        EthscriptionsEscrowerStorage.s().ethscriptionReceivedOnBlockNumber[owner()][hashId] = 1;
        _transferEthscription(owner(), owner(), hashId);
    }

    // =========================================================
    // Fixed: the batch emergency withdraw ignored the live auction
    // =========================================================
    //
    // It skipped the refund logic on purpose ("can't easily refund inside loop") but did not
    // skip the item: pulling the live auction's item out let the auction run on and settle
    // with a winner who paid and received nothing. Use the single version for that item.

    function emergencyWithdrawEthscriptionBatch(bytes32[] calldata hashIds) external override onlyOwner nonReentrant {
        bool live = auction.startTime != 0 && !auction.settled;
        for (uint256 i = 0; i < hashIds.length; i++) {
            bytes32 hashId = hashIds[i];
            if (live && hashId == auction.hashId) revert LiveAuctionItem();
            if (inPool[hashId]) {
                uint256 idx = _poolIndex[hashId];
                bytes32 lastHash = _pool[_pool.length - 1];
                _pool[idx] = lastHash;
                _poolIndex[lastHash] = idx;
                _pool.pop();
                inPool[hashId] = false;
                delete _poolIndex[hashId];
                delete depositor[hashId];
            }
            EthscriptionsEscrowerStorage.s().ethscriptionReceivedOnBlockNumber[owner()][hashId] = 1;
            _transferEthscription(owner(), owner(), hashId);
        }
    }

    // =========================================================
    // Fixed: refunds owed to bidders could be frozen and moved
    // =========================================================
    //
    // withdraw() carried notBlacklisted, and redirectPendingReturns let the owner move any
    // address's balance anywhere. Together: blacklist a bidder, then take their refund. A
    // blacklist may stop someone bidding; it must not take money the house owes them.

    function withdraw() external override nonReentrant {
        uint256 amount = pendingReturns[msg.sender];
        require(amount > 0, "Nothing to withdraw");
        pendingReturns[msg.sender] = 0;
        totalPendingReturns -= amount;
        (bool sent, ) = payable(msg.sender).call{value: amount}("");
        require(sent, "Transfer failed");
    }

    function redirectPendingReturns(address, address payable) external view override onlyOwner {
        revert Retired();
    }

    // =========================================================
    // Internal
    // =========================================================

    /// @dev Push `amount` to `to` with capped gas, never copying returndata. On failure the
    ///      amount is credited to pendingReturns (pull), so the caller's tx always completes.
    function _refundOrEscrow(address to, uint256 amount) internal {
        bool ok;
        uint256 g = REFUND_PUSH_GAS;
        assembly {
            ok := call(g, to, amount, 0, 0, 0, 0)
        }
        if (!ok) {
            pendingReturns[to] += amount;
            totalPendingReturns += amount;
            emit RefundEscrowed(to, amount);
        }
    }

    /// @notice Everything retired across V6, V7 and V8.
    function retiredFeaturesV8() external pure returns (string[] memory list) {
        list = new string[](13);
        list[0]  = "buyItem";               // V6
        list[1]  = "swap";
        list[2]  = "cancelSwapDeposit";
        list[3]  = "setBuyNowPublic";
        list[4]  = "setItemBuyNowEnabled";
        list[5]  = "setSwapEnabled";
        list[6]  = "setSwapMerkleRoot";
        list[7]  = "setSwapFee";
        list[8]  = "buyNow";                // V7
        list[9]  = "buyNow2";
        list[10] = "setBuyNow";
        list[11] = "setBuyNow2";
        list[12] = "redirectPendingReturns"; // V8
    }
}
