// SPDX-License-Identifier: PHUNKY
pragma solidity ^0.8.20;

/*
  V67MutationHub — paid, holder-consented mutation offers for the v67 NFT (CryptoPhunksV67V3).

  Lives next to the NFT (a combined contract would exceed the 24,576-byte limit). The NFT trusts exactly one call
  from this contract: hubApplyMutation(tokenId, imagePointers, keys, vals). Admin = the NFT's current owner or its
  metadataEditor, read live, so it survives an owner renounce.

  MODEL
    Offer  = a sale: label, price, supply, window, per-wallet cap, eligibility, optional wallet allowlist, free list.
    Slot   = one unique mutation result (SSTORE2 image chunks + traits + hash). A slot is claimed by exactly one
             token, exactly once, ever (Open -> Pending -> Applied; never back).
    Modes  = (a) TOKEN-BOUND: a slot is reserved for one tokenId (optionally locked to one wallet); only that
                 token's holder can claim it, eligibility rules are ignored (the slot IS the eligibility).
             (b) POOL: slots sit in a queue in the order the admin staged them. A claim gets the next slot in line;
                 the claimer cannot choose, so nobody can snipe the best ones. Eligibility rules apply.
                 Order can be hidden: commitPoolBatch(hashes) queues hashes only, revealSlot() fills the data after
                 the sale (hash must match). A claim on an unrevealed slot is simply "paid, pending reveal".
    Eligibility (pool offers, any combination, OR-ed): eligAll | trait rule (key=value on the token's stored traits,
             read live from the NFT) | explicit token list. Optionally AND a wallet allowlist (allowlistRequired).
             The free list (price 0) is independent of the allowlist: restricted+free, restricted+paid, open+free.

  DELIVERY (no refund path)
    claim snapshots the slot hash and locks the slot to it; the result is applied at once if it fits APPLY_GAS,
    otherwise the claim stands as "paid, pending apply". applyMutation(tokenId) finishes it: callable by the CURRENT
    holder, the NFT owner or the editor, repeatedly, no extra payment. It re-verifies the stored data against the
    snapshot; if it ever differs, revealSlot() re-stages the SAME result (hash must equal the snapshot).
    No transfer lock: pending state belongs to the token; if sold mid-pending, the new holder finishes it.

  metadataFrozen (read live): blocks offer creation/changes, staging of unpaid slots, list edits and every new
  claim. It never blocks applyMutation, revealSlot or pause/close, so a paid claim can always finish.
  Uniqueness: one pending mutation per token; one claim per (offer, token); one mutation per token overall unless the
  claiming offer is `repeatable`.
*/

import "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {SSTORE2} from "./QuantumPhunksNFTFlip.sol";
import {V67MetaCheck} from "./V67MetaCheck.sol";

interface IV67NFTV3 {
    function owner() external view returns (address);
    function metadataEditor() external view returns (address);
    function metadataFrozen() external view returns (bool);
    function ownerOf(uint256 tokenId) external view returns (address);
    function royaltyReceiver() external view returns (address);
    function hasTrait(uint256 tokenId, string calldata key, string calldata value) external view returns (bool);
    function hubApplyMutation(uint256 tokenId, address[] calldata ptrs, string[] calldata keys, string[] calldata vals) external;
}

contract V67MutationHub is ReentrancyGuard {
    error NotAuthorized();
    error MetadataIsFrozen();
    error OfferMissing();
    error OfferClosedErr();
    error WrongMode();
    error CannotClaim(string reason);
    error NoSuchSlot();
    error SlotNotOpen();
    error ResultMismatch();
    error WrongPayment();
    error NothingPending();
    error NotRevealed();
    error PaymentFailed();
    error BadParams();
    error LengthMismatch();

    enum SlotStatus { Open, Pending, Applied, Cancelled }

    struct OfferParams {
        string label; uint256 price; uint256 supply; uint64 startTime; uint64 endTime; uint32 walletCap;
        bool pool; bool repeatable; bool eligAll; bool useList; bool allowlistRequired;
        string traitKey; string traitValue;
    }
    struct Offer {
        string label; uint256 price; uint256 supply; uint64 startTime; uint64 endTime; uint32 walletCap;
        bool pool; bool repeatable; bool eligAll; bool useList; bool allowlistRequired;
        bool paused; bool closed; bool exists;
        string traitKey; string traitValue;
    }
    struct Slot {
        uint256 offerId;
        uint256 reservedToken;     // token-bound slots
        uint256 claimedToken;      // set at claim
        address lockedTo;          // token-bound only: 0 = any holder of reservedToken
        SlotStatus status;
        bool bound;
        bool revealed;             // data present
        bytes32 resultHash;        // keccak256(abi.encode(offerId, imageChunks, keys, vals))
        bytes32 snapshot;          // resultHash frozen at claim: exactly what the holder paid for
        address[] imageChunks;     // SSTORE2 pointers
        string[] keys;
        string[] vals;
    }

    /// @dev Gas forwarded to the in-claim apply. If the result cannot finish inside it, the claim still succeeds
    ///      (paid, pending) and applyMutation() finishes it with the caller's full gas.
    uint256 public constant APPLY_GAS = 3_000_000;

    IV67NFTV3 public immutable nft;
    address public payee;                              // 0 => nft.royaltyReceiver()
    uint256 public offerCount;
    uint256 public slotCount;
    uint256 public pendingCount;                       // paid-but-unapplied mutations; renounce only when 0

    mapping(uint256 => Offer) private _offers;
    mapping(uint256 => Slot) private _slots;
    mapping(uint256 => uint256[]) private _queue;      // offerId => pool slot ids in fixed order
    mapping(uint256 => uint256) public queueHead;
    mapping(uint256 => uint256) public openSlots;      // offerId => unclaimed slots
    mapping(uint256 => mapping(uint256 => uint256)) public slotOfToken;      // offerId => tokenId => slotId+1
    mapping(uint256 => mapping(address => bool)) public freeMutation;        // price-0 wallets
    mapping(uint256 => mapping(address => bool)) public allowed;             // wallet allowlist (lock)
    mapping(uint256 => mapping(uint256 => bool)) public listed;              // explicit eligible tokens
    mapping(uint256 => mapping(address => uint256)) public walletClaims;
    mapping(uint256 => mapping(uint256 => bool)) public tokenOfferUsed;      // offerId => tokenId
    mapping(uint256 => bool) public tokenHasMutation;
    mapping(uint256 => uint256) public pendingSlotOf;                        // tokenId => slotId+1

    event PayeeSet(address indexed payee);
    event OfferCreated(uint256 indexed offerId, string label, bool pool, uint256 price, uint256 supply);
    event OfferUpdated(uint256 indexed offerId);
    event OfferPaused(uint256 indexed offerId, bool paused);
    event OfferClosed(uint256 indexed offerId);
    event SlotStaged(uint256 indexed offerId, uint256 indexed slotId, uint256 reservedToken, bytes32 resultHash, bool revealed);
    event SlotRevealed(uint256 indexed slotId, bytes32 resultHash);
    event SlotRecommitted(uint256 indexed slotId, bytes32 resultHash);
    event SlotCancelled(uint256 indexed slotId, uint256 indexed offerId, uint256 reservedToken);
    event MutationClaimed(uint256 indexed offerId, uint256 indexed slotId, uint256 indexed tokenId, address holder, uint256 paid);
    event MutationPending(uint256 indexed tokenId, uint256 indexed slotId);
    event MutationApplied(uint256 indexed tokenId, uint256 indexed slotId, address by);

    constructor(address nft_) { nft = IV67NFTV3(nft_); }

    // ================================================================ admin plumbing
    function _metaAuth() internal view {
        if (msg.sender != nft.owner() && msg.sender != nft.metadataEditor()) revert NotAuthorized();
    }
    function _adminOpen() internal view {          // admin + not frozen
        _metaAuth();
        if (nft.metadataFrozen()) revert MetadataIsFrozen();
    }
    function _offer(uint256 id) internal view returns (Offer storage o) {
        o = _offers[id];
        if (!o.exists) revert OfferMissing();
    }

    /// @notice Where claim payments go. address(0) => the NFT's royaltyReceiver. NFT owner only.
    // slither-disable-next-line missing-zero-check
    function setPayee(address p) external {
        if (msg.sender != nft.owner()) revert NotAuthorized();
        payee = p; emit PayeeSet(p);
    }

    // ================================================================ offers
    function createOffer(OfferParams calldata p) external returns (uint256) {
        _adminOpen();
        return _createOffer(p);
    }
    /// @notice Several offers (e.g. Turtle-only + Zebra-only) in one tx.
    function createOffers(OfferParams[] calldata ps) external returns (uint256[] memory ids) {
        _adminOpen();
        ids = new uint256[](ps.length);
        for (uint256 i; i < ps.length; ++i) ids[i] = _createOffer(ps[i]);
    }
    function _createOffer(OfferParams calldata p) internal returns (uint256 id) {
        if (p.supply == 0) revert BadParams();
        if (p.endTime != 0 && p.endTime <= p.startTime) revert BadParams();
        id = ++offerCount;
        Offer storage o = _offers[id];
        o.label = p.label; o.price = p.price; o.supply = p.supply;
        o.startTime = p.startTime; o.endTime = p.endTime; o.walletCap = p.walletCap;
        o.pool = p.pool; o.repeatable = p.repeatable; o.eligAll = p.eligAll; o.useList = p.useList;
        o.allowlistRequired = p.allowlistRequired; o.exists = true;
        o.traitKey = p.traitKey; o.traitValue = p.traitValue;
        emit OfferCreated(id, p.label, p.pool, p.price, p.supply);
    }
    /// @notice Change price / window / per-wallet cap. Anti-snipe settings can only be edited by admin pre-freeze.
    function updateOffer(uint256 id, uint256 price, uint64 startTime, uint64 endTime, uint32 walletCap) external {
        _adminOpen();
        Offer storage o = _offer(id);
        if (endTime != 0 && endTime <= startTime) revert BadParams();
        o.price = price; o.startTime = startTime; o.endTime = endTime; o.walletCap = walletCap;
        emit OfferUpdated(id);
    }
    /// @notice Pause/resume claims. Allowed even after metadataFrozen. Never blocks completing paid mutations.
    function pauseOffer(uint256 id, bool paused) external {
        _metaAuth();
        _offer(id).paused = paused;
        emit OfferPaused(id, paused);
    }
    /// @dev Allowed even after metadataFrozen: it only removes an option, never changes a token.
    function closeOffer(uint256 id) external {
        _metaAuth();
        _offer(id).closed = true;
        emit OfferClosed(id);
    }
    function setEligibleTokensBatch(uint256 id, uint256[] calldata tokenIds, bool eligible) external {
        _adminOpen(); _offer(id);
        for (uint256 i; i < tokenIds.length; ++i) listed[id][tokenIds[i]] = eligible;
    }
    function setAllowlistBatch(uint256 id, address[] calldata wallets, bool isAllowed) external {
        _adminOpen(); _offer(id);
        for (uint256 i; i < wallets.length; ++i) allowed[id][wallets[i]] = isAllowed;
    }
    function setFreeMutation(uint256 id, address[] calldata wallets, bool free) external {
        _adminOpen(); _offer(id);
        for (uint256 i; i < wallets.length; ++i) freeMutation[id][wallets[i]] = free;
    }

    // ================================================================ slot staging
    function _hash(uint256 offerId, string[] calldata chunks, string[] calldata keys, string[] calldata vals) internal pure returns (bytes32) {
        return keccak256(abi.encode(offerId, chunks, keys, vals));
    }
    function _newSlot(uint256 offerId, uint256 reservedToken, address lockedTo, bool bound, bytes32 h, bool revealed) internal returns (uint256 id) {
        id = slotCount++;
        Slot storage s = _slots[id];
        s.offerId = offerId; s.reservedToken = reservedToken; s.lockedTo = lockedTo; s.bound = bound;
        s.resultHash = h; s.revealed = revealed;
        unchecked { ++openSlots[offerId]; }
        emit SlotStaged(offerId, id, reservedToken, h, revealed);
    }
    function _fill(Slot storage s, string[] calldata chunks, string[] calldata keys, string[] calldata vals) internal {
        if (keys.length != vals.length) revert LengthMismatch();
        // The NFT applies hub results without re-checking them (code size), so every result is
        // validated here, before it is written: traits can't break the JSON, the image can't
        // break out of the SVG href / flip-page src, and the total stays renderable.
        V67MetaCheck.checkTraits(keys, vals);
        uint256 total;
        for (uint256 i; i < chunks.length; ++i) {
            V67MetaCheck.checkImage(bytes(chunks[i]), i == 0);
            total += bytes(chunks[i]).length;
        }
        if (total > 120_000) revert V67MetaCheck.BadImageData();
        delete s.imageChunks; delete s.keys; delete s.vals;
        for (uint256 i; i < chunks.length; ++i) s.imageChunks.push(SSTORE2.write(bytes(chunks[i])));
        s.keys = keys; s.vals = vals; s.revealed = true;
    }
    function _stageBound(uint256 offerId, uint256 tokenId, address lockedTo, string[] calldata chunks, string[] calldata keys, string[] calldata vals)
        internal returns (uint256 id, bytes32 h)
    {
        Offer storage o = _offer(offerId);
        if (o.pool) revert WrongMode();
        if (o.closed) revert OfferClosedErr();
        nft.ownerOf(tokenId);                                  // reverts for a non-existent token
        h = _hash(offerId, chunks, keys, vals);
        uint256 sp = slotOfToken[offerId][tokenId];
        if (sp == 0) {
            id = _newSlot(offerId, tokenId, lockedTo, true, h, false);
            slotOfToken[offerId][tokenId] = id + 1;
        } else {
            id = sp - 1;
            if (_slots[id].status != SlotStatus.Open) revert SlotNotOpen();
            _slots[id].resultHash = h; _slots[id].lockedTo = lockedTo;
            emit SlotStaged(offerId, id, tokenId, h, true);
        }
        _fill(_slots[id], chunks, keys, vals);
    }
    function _stagePool(uint256 offerId, string[] calldata chunks, string[] calldata keys, string[] calldata vals)
        internal returns (uint256 id, bytes32 h)
    {
        Offer storage o = _offer(offerId);
        if (!o.pool) revert WrongMode();
        if (o.closed) revert OfferClosedErr();
        h = _hash(offerId, chunks, keys, vals);
        id = _newSlot(offerId, 0, address(0), false, h, false);
        _queue[offerId].push(id);
        _fill(_slots[id], chunks, keys, vals);
    }

    /// @notice TOKEN-BOUND slot: the exact result `tokenId` becomes. Re-callable while the slot is still Open.
    ///         `lockedTo` (optional) restricts the slot to one wallet. Returns the hash the holder verifies.
    function stageToken(uint256 offerId, uint256 tokenId, address lockedTo, string[] calldata chunks, string[] calldata keys, string[] calldata vals)
        external returns (uint256 id, bytes32 h)
    {
        _adminOpen();
        return _stageBound(offerId, tokenId, lockedTo, chunks, keys, vals);
    }
    /// @notice POOL slot, appended to the queue: the order you call this IS the order claimers receive them.
    function stagePool(uint256 offerId, string[] calldata chunks, string[] calldata keys, string[] calldata vals)
        external returns (uint256 id, bytes32 h)
    {
        _adminOpen();
        return _stagePool(offerId, chunks, keys, vals);
    }
    /// @notice Many slots in one tx (keep batches small: each image chunk is an SSTORE2 contract creation; ~8 images
    ///         per tx fit the block gas cap). Pool offers: leave `tokenIds` empty (queue order = array order).
    ///         Token-bound offers: tokenIds[i] gets slot i (unlocked; use lockSlot to lock).
    function stageMutationBatch(
        uint256 offerId, uint256[] calldata tokenIds,
        string[][] calldata chunks, string[][] calldata keys, string[][] calldata vals
    ) external {
        _adminOpen();
        uint256 n = chunks.length;
        if (keys.length != n || vals.length != n) revert LengthMismatch();
        if (_offer(offerId).pool) {
            if (tokenIds.length != 0) revert LengthMismatch();
            for (uint256 i; i < n; ++i) _stagePool(offerId, chunks[i], keys[i], vals[i]);
        } else {
            if (tokenIds.length != n) revert LengthMismatch();
            for (uint256 i; i < n; ++i) _stageBound(offerId, tokenIds[i], address(0), chunks[i], keys[i], vals[i]);
        }
    }
    /// @notice Cheap hidden-order option for POOL offers: queue hashes only, reveal the data after the sale.
    function commitPoolBatch(uint256 offerId, bytes32[] calldata hashes) external {
        _adminOpen();
        Offer storage o = _offer(offerId);
        if (!o.pool) revert WrongMode();
        if (o.closed) revert OfferClosedErr();
        for (uint256 i; i < hashes.length; ++i) {
            if (hashes[i] == bytes32(0)) revert BadParams();
            _queue[offerId].push(_newSlot(offerId, 0, address(0), false, hashes[i], false));
        }
    }
    /// @notice HASH-ONLY slots: no art goes on-chain until a holder claims with claimMutationWithData (they pay the
    ///         write). hash = keccak256(abi.encode(offerId, chunks, keys, vals)) of the exact result. Pool offers:
    ///         leave `tokenIds` empty (queue order = array order). Token-bound: tokenIds[i] gets hashes[i]; an
    ///         existing still-Open slot for that token has its hash replaced (any staged data is then ignored).
    function commitSlots(uint256 offerId, uint256[] calldata tokenIds, bytes32[] calldata hashes) external {
        _adminOpen();
        Offer storage o = _offer(offerId);
        if (o.closed) revert OfferClosedErr();
        uint256 n = hashes.length;
        if (o.pool) {
            if (tokenIds.length != 0) revert LengthMismatch();
            for (uint256 i; i < n; ++i) {
                if (hashes[i] == bytes32(0)) revert BadParams();
                _queue[offerId].push(_newSlot(offerId, 0, address(0), false, hashes[i], false));
            }
        } else {
            if (tokenIds.length != n) revert LengthMismatch();
            for (uint256 i; i < n; ++i) {
                if (hashes[i] == bytes32(0)) revert BadParams();
                uint256 t = tokenIds[i];
                nft.ownerOf(t);
                uint256 sp = slotOfToken[offerId][t];
                if (sp == 0) {
                    slotOfToken[offerId][t] = _newSlot(offerId, t, address(0), true, hashes[i], false) + 1;
                } else {
                    Slot storage s = _slots[sp - 1];
                    if (s.status != SlotStatus.Open) revert SlotNotOpen();
                    s.resultHash = hashes[i]; s.revealed = false;
                    emit SlotStaged(offerId, sp - 1, t, hashes[i], false);
                }
            }
        }
    }
    /// @notice Price is the fee on top of the holder's own gas; free-list wallets pay 0. Paid claims are already
    ///         settled at claim time, so a later change never touches them.
    function setOfferPrice(uint256 id, uint256 price) external {
        _adminOpen();
        _offer(id).price = price;
        emit OfferUpdated(id);
    }
    /// @notice Fill / repair a slot's data. The result hash must equal the slot's hash (commit hash, or the
    ///         claim-time snapshot once paid), so it can never change what was promised. Not blocked by metadataFrozen.
    function revealSlot(uint256 slotId, string[] calldata chunks, string[] calldata keys, string[] calldata vals) external {
        _metaAuth();
        if (slotId >= slotCount) revert NoSuchSlot();
        Slot storage s = _slots[slotId];
        if (s.status == SlotStatus.Applied || s.status == SlotStatus.Cancelled) revert SlotNotOpen();
        bytes32 h = _hash(s.offerId, chunks, keys, vals);
        if (h != s.resultHash) revert ResultMismatch();
        _fill(s, chunks, keys, vals);
        emit SlotRevealed(slotId, h);
    }
    function lockSlot(uint256 slotId, address wallet) external {
        _adminOpen();
        if (slotId >= slotCount) revert NoSuchSlot();
        Slot storage s = _slots[slotId];
        if (s.status != SlotStatus.Open || !s.bound) revert SlotNotOpen();
        s.lockedTo = wallet;
    }
    /// @notice Fix a wrong commit: replace the hash of a slot nobody has claimed. Slot id, queue position, reserved
    ///         token and lock are untouched; any staged data is dropped (re-supply via revealSlot or the holder's claim).
    ///         Never touches a paid (pending / applied) or cancelled slot.
    function recommitSlot(uint256 slotId, bytes32 newHash) external {
        _adminOpen();
        if (slotId >= slotCount) revert NoSuchSlot();
        if (newHash == bytes32(0)) revert BadParams();
        Slot storage s = _slots[slotId];
        if (s.status != SlotStatus.Open) revert SlotNotOpen();
        s.resultHash = newHash; s.revealed = false;
        delete s.imageChunks; delete s.keys; delete s.vals;
        emit SlotRecommitted(slotId, newHash);
    }
    /// @notice Withdraw an unclaimed slot for good. Token-bound: the token is freed so it can get a new slot.
    ///         Pool: the slot is skipped by the queue; everyone else keeps their order. Reduces remainingSupply
    ///         when slots (not the supply cap) are the limit. Never touches a paid slot.
    function cancelSlot(uint256 slotId) external {
        _adminOpen();
        if (slotId >= slotCount) revert NoSuchSlot();
        Slot storage s = _slots[slotId];
        if (s.status != SlotStatus.Open) revert SlotNotOpen();
        s.status = SlotStatus.Cancelled;
        s.revealed = false; s.resultHash = bytes32(0);
        delete s.imageChunks; delete s.keys; delete s.vals;
        unchecked { --openSlots[s.offerId]; }
        if (s.bound) {
            slotOfToken[s.offerId][s.reservedToken] = 0;
        } else {
            uint256 h = queueHead[s.offerId]; uint256[] storage q = _queue[s.offerId];
            while (h < q.length && _slots[q[h]].status == SlotStatus.Cancelled) ++h;
            queueHead[s.offerId] = h;
        }
        emit SlotCancelled(slotId, s.offerId, s.reservedToken);
    }
    /// @dev First queue position at/after the head whose slot is not cancelled.
    function _nextPool(uint256 offerId) internal view returns (uint256 idx, uint256 slotId, bool found) {
        uint256[] storage q = _queue[offerId];
        idx = queueHead[offerId];
        while (idx < q.length && _slots[q[idx]].status == SlotStatus.Cancelled) ++idx;
        if (idx < q.length) { slotId = q[idx]; found = true; }
    }
    /// @dev Recompute the staged hash from what is actually stored (SSTORE2 bytes + trait strings).
    function _stagedHash(Slot storage s) internal view returns (bytes32) {
        uint256 n = s.imageChunks.length;
        string[] memory chunks = new string[](n);
        for (uint256 i; i < n; ++i) chunks[i] = string(SSTORE2.read(s.imageChunks[i]));
        string[] memory k = s.keys;
        string[] memory v = s.vals;
        return keccak256(abi.encode(s.offerId, chunks, k, v));
    }

    // ================================================================ claim
    function _eligible(Offer storage o, uint256 offerId, uint256 tokenId) internal view returns (bool) {
        if (o.eligAll) return true;
        if (o.useList && listed[offerId][tokenId]) return true;
        if (bytes(o.traitKey).length != 0 && nft.hasTrait(tokenId, o.traitKey, o.traitValue)) return true;
        return false;
    }
    /// @dev Single source of truth for claimability (the view and the claim both use it). "" = ok.
    function _check(uint256 offerId, uint256 tokenId, address wallet) internal view returns (string memory, uint256 slotId) {
        Offer storage o = _offers[offerId];
        if (!o.exists) return ("no such offer", 0);
        if (nft.metadataFrozen()) return ("metadata frozen", 0);
        if (o.paused) return ("paused", 0);
        if (o.closed) return ("sold out", 0);
        if (o.startTime != 0 && block.timestamp < o.startTime) return ("not started", 0);
        if (o.endTime != 0 && block.timestamp > o.endTime) return ("ended", 0);
        try nft.ownerOf(tokenId) returns (address a) { if (a != wallet) return ("not token holder", 0); }
        catch { return ("no such token", 0); }
        if (o.allowlistRequired && !allowed[offerId][wallet]) return ("wallet not allowed", 0);
        if (o.walletCap != 0 && walletClaims[offerId][wallet] >= o.walletCap) return ("wallet cap reached", 0);
        if (pendingSlotOf[tokenId] != 0) return ("token has pending mutation", 0);
        if (tokenOfferUsed[offerId][tokenId]) return ("token already used in offer", 0);
        if (tokenHasMutation[tokenId] && !o.repeatable) return ("token already mutated", 0);
        if (o.pool) {
            if (!_eligible(o, offerId, tokenId)) return ("token not eligible", 0);
            bool found;
            (, slotId, found) = _nextPool(offerId);
            if (!found) return ("no slots left", 0);
        } else {
            uint256 sp = slotOfToken[offerId][tokenId];
            if (sp == 0) return ("no slot for token", 0);
            slotId = sp - 1;
            address lk = _slots[slotId].lockedTo;
            if (lk != address(0) && lk != wallet) return ("slot locked to another wallet", 0);
        }
        return ("", slotId);
    }

    /// @notice Holder claims (first come first served). Check-and-mark is atomic in this one tx.
    ///         `expectedHash` (non-zero) must equal the slot's hash, so the holder gets exactly what they saw.
    ///         Pool claims get the next slot in the queue; pass 0 to accept blind. Free wallets send no value;
    ///         overpaying is allowed and goes to the payee. No refund path.
    function claimMutation(uint256 offerId, uint256 tokenId, bytes32 expectedHash) external payable nonReentrant {
        uint256 slotId = _doClaim(offerId, tokenId, expectedHash);
        try this.applyStagedSelf{gas: APPLY_GAS}(tokenId) {} catch { emit MutationPending(tokenId, slotId); }
    }

    /// @notice HASH-COMMIT claim: the holder supplies the result in their own tx. The data must hash to the slot's
    ///         committed hash (token-bound: the token's slot; pool: the NEXT slot in the queue, never a chosen one),
    ///         else the whole tx reverts and the slot stays unclaimed. Data is written and applied in this tx; the
    ///         holder pays that gas plus the offer price (free-list wallets: 0). `chunks` are the image string pieces
    ///         (one piece for a normal image). If the in-tx apply cannot finish it stays "paid, pending" with the data
    ///         already stored; applyMutation / completeWithData finish it.
    function claimMutationWithData(uint256 offerId, uint256 tokenId, string[] calldata chunks, string[] calldata keys, string[] calldata vals)
        external payable nonReentrant
    {
        if (keys.length != vals.length) revert LengthMismatch();
        uint256 slotId = _doClaim(offerId, tokenId, _hash(offerId, chunks, keys, vals));
        Slot storage s = _slots[slotId];
        if (!s.revealed) _fill(s, chunks, keys, vals);
        try this.applyStagedSelf{gas: APPLY_GAS}(tokenId) {} catch { emit MutationPending(tokenId, slotId); }
    }

    /// @notice Finish a paid-pending mutation by supplying its data again (hash must equal the claim snapshot).
    ///         Holder, NFT owner or editor; repeatable; no payment; never blocked by metadataFrozen or pause.
    function completeWithData(uint256 tokenId, string[] calldata chunks, string[] calldata keys, string[] calldata vals) external nonReentrant {
        if (msg.sender != nft.ownerOf(tokenId) && msg.sender != nft.owner() && msg.sender != nft.metadataEditor()) revert NotAuthorized();
        uint256 sp = pendingSlotOf[tokenId];
        if (sp == 0) revert NothingPending();
        Slot storage s = _slots[sp - 1];
        if (_hash(s.offerId, chunks, keys, vals) != s.snapshot) revert ResultMismatch();
        if (!s.revealed || _stagedHash(s) != s.snapshot) _fill(s, chunks, keys, vals);
        _applyStaged(tokenId);
    }

    function _doClaim(uint256 offerId, uint256 tokenId, bytes32 expectedHash) internal returns (uint256 slotId) {
        string memory reason;
        (reason, slotId) = _check(offerId, tokenId, msg.sender);
        if (bytes(reason).length != 0) revert CannotClaim(reason);
        Offer storage o = _offers[offerId];
        Slot storage s = _slots[slotId];
        if (expectedHash != bytes32(0) && expectedHash != s.resultHash) revert ResultMismatch();

        if (freeMutation[offerId][msg.sender]) { if (msg.value != 0) revert WrongPayment(); }
        else if (msg.value < o.price) revert WrongPayment();

        // ---- effects (all before any external call)
        s.status = SlotStatus.Pending;
        s.claimedToken = tokenId;
        s.snapshot = s.resultHash;
        if (o.pool) { (uint256 idx, , ) = _nextPool(offerId); queueHead[offerId] = idx + 1; }
        unchecked { --openSlots[offerId]; --o.supply; }
        if (o.supply == 0) { o.closed = true; emit OfferClosed(offerId); }
        ++walletClaims[offerId][msg.sender];
        tokenOfferUsed[offerId][tokenId] = true;
        tokenHasMutation[tokenId] = true;
        pendingSlotOf[tokenId] = slotId + 1;
        ++pendingCount;
        emit MutationClaimed(offerId, slotId, tokenId, msg.sender, msg.value);

        if (msg.value > 0) {
            address p = payee != address(0) ? payee : nft.royaltyReceiver();
            (bool ok, ) = p.call{value: msg.value}("");
            if (!ok) revert PaymentFailed();
        }
    }

    /// @notice The "try again" button. Callable by whoever holds the token right now, or the NFT owner / editor.
    ///         Not blocked by metadataFrozen or pause: it only completes a result already paid for.
    function applyMutation(uint256 tokenId) external nonReentrant {
        if (msg.sender != nft.ownerOf(tokenId) && msg.sender != nft.owner() && msg.sender != nft.metadataEditor()) revert NotAuthorized();
        _applyStaged(tokenId);
    }
    function applyStagedSelf(uint256 tokenId) external {
        if (msg.sender != address(this)) revert NotAuthorized();
        _applyStaged(tokenId);
    }
    function _applyStaged(uint256 tokenId) internal {
        uint256 sp = pendingSlotOf[tokenId];
        if (sp == 0) revert NothingPending();
        Slot storage s = _slots[sp - 1];
        if (!s.revealed) revert NotRevealed();
        if (_stagedHash(s) != s.snapshot) revert ResultMismatch();
        address[] memory ptrs = s.imageChunks;
        string[] memory k = s.keys;
        string[] memory v = s.vals;
        s.status = SlotStatus.Applied;
        pendingSlotOf[tokenId] = 0;
        --pendingCount;
        delete s.imageChunks; delete s.keys; delete s.vals;
        emit MutationApplied(tokenId, sp - 1, msg.sender);
        nft.hubApplyMutation(tokenId, ptrs, k, v);
    }

    // ================================================================ views (frontend)
    function getOffer(uint256 id) external view returns (Offer memory) { return _offers[id]; }
    /// @notice min(supply left, unclaimed slots). 0 once closed.
    function remainingSupply(uint256 id) external view returns (uint256) {
        Offer storage o = _offers[id];
        if (!o.exists || o.closed) return 0;
        return o.supply < openSlots[id] ? o.supply : openSlots[id];
    }
    /// @notice Can `wallet` claim `offerId` with `tokenId` right now? `reason` explains a "no". Price is separate.
    function canClaim(uint256 offerId, uint256 tokenId, address wallet) external view returns (bool ok, string memory reason) {
        (reason, ) = _check(offerId, tokenId, wallet);
        ok = bytes(reason).length == 0;
    }
    function claimPrice(uint256 offerId, address wallet) external view returns (uint256) {
        return freeMutation[offerId][wallet] ? 0 : _offers[offerId].price;
    }
    /// @notice Pending state of a token: pending (paid, not yet applied), the slot, whether data is revealed.
    function tokenMutation(uint256 tokenId) external view returns (bool pending, uint256 slotId, uint256 offerId, bytes32 snapshot, bool revealed) {
        uint256 sp = pendingSlotOf[tokenId];
        if (sp == 0) return (false, 0, 0, bytes32(0), false);
        Slot storage s = _slots[sp - 1];
        return (true, sp - 1, s.offerId, s.snapshot, s.revealed);
    }
    function slotInfo(uint256 slotId) external view returns (
        uint256 offerId, uint256 reservedToken, uint256 claimedToken, address lockedTo, SlotStatus status,
        bool bound, bool revealed, bytes32 resultHash, bytes32 snapshot
    ) {
        Slot storage s = _slots[slotId];
        return (s.offerId, s.reservedToken, s.claimedToken, s.lockedTo, s.status, s.bound, s.revealed, s.resultHash, s.snapshot);
    }
    function queueLength(uint256 offerId) external view returns (uint256) { return _queue[offerId].length; }
    function queueSlot(uint256 offerId, uint256 index) external view returns (uint256) { return _queue[offerId][index]; }
}
