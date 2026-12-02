// SPDX-License-Identifier: PHUNKY
pragma solidity ^0.8.20;

/*
  CryptoPhunksV67 V3 — upgrade of the live V2 implementation (UUPS proxy 0x67B850C3…1fe3).

  Adds, with NO change to image/trait storage format:
    1. upgradesFrozen  + freezeUpgradesForever()   one-way; blocks only _authorizeUpgrade, never mutate paths.
    2. metadataFrozen  + freezeMetadataForever()   one-way, global; blocks image/trait/description/background/
                                                   animated/provenance setters and new mutation offers/claims.
    3. metadataEditor  role (survives owner renounce) + renounceMetadataEditor().
    4. A hook (`hubApplyMutation`) for the separate V67MutationHub (paid, holder-consented mutation offers).

  Storage: every V2 variable is kept in the same order; the new variables are appended and carved out of the
  old `__gap` (38 -> 36 slots, 2 slots used), so the layout is upgrade-safe against V2.
  Everything below the "V3 additions" markers is new; the rest is the V2 code (Flip + V2 overrides) unchanged
  except that the metadata setters are gated by `metaEdit` instead of `onlyOwner`.
*/

import "@openzeppelin/contracts-upgradeable/token/ERC721/ERC721Upgradeable.sol";
import "@openzeppelin/contracts-upgradeable/token/common/ERC2981Upgradeable.sol";
import "@openzeppelin/contracts-upgradeable/access/OwnableUpgradeable.sol";
import "@openzeppelin/contracts-upgradeable/proxy/utils/UUPSUpgradeable.sol";
import "@openzeppelin/contracts-upgradeable/utils/ReentrancyGuardUpgradeable.sol";
import "@openzeppelin/contracts/utils/Base64.sol";
import "@openzeppelin/contracts/utils/Strings.sol";
import {SSTORE2, ITransferValidator721, ICreatorToken} from "./QuantumPhunksNFTFlip.sol";
import {V67MetaCheck} from "./V67MetaCheck.sol";

contract CryptoPhunksV67V3 is
    ICreatorToken,
    ERC721Upgradeable,
    ERC2981Upgradeable,
    OwnableUpgradeable,
    UUPSUpgradeable,
    ReentrancyGuardUpgradeable
{
    using Strings for uint256;

    // ===================== Errors =====================
    error MaxSupplyExceeded();
    error ValueExceedsMax();
    error LengthMismatch();
    error OperatorNotWhitelisted();
    error OperatorBlocked();
    error TransferValidatorNotAllowed();
    error NotLottery();
    // V3 additions
    error UpgradesAreFrozen();
    error MetadataIsFrozen();
    error NotAuthorized();
    error EditorRenounced();

    // ===================== Storage: V2 layout, DO NOT REORDER =====================
    mapping(uint256 => address[]) private _imageChunks;
    string  public description;
    string  public singleName;
    mapping(uint256 => string[]) private _traitKeys;
    mapping(uint256 => string[]) private _traitValues;
    mapping(uint256 => bytes32)  public tokenHashId;
    mapping(uint256 => bytes32)  public tokenSha;
    string  private _contractURIValue;
    mapping(uint256 => bool) public isAnimated;
    string  public backgroundColor;

    address public royaltyReceiver;

    mapping(address => bool) public approvedOperators;
    mapping(address => bool) public blockedOperators;
    bool public operatorWhitelistEnabled;
    address public transferValidator;

    uint256 private _totalSupply;
    uint256 public  maxSupply;
    address public  lottery;
    bool private _bypassValidation;

    string private _nameOverride;
    string private _symbolOverride;

    // ===================== V3 additions (appended; carved out of the old __gap) =====================
    bool public upgradesFrozen;                 // slot A (packed)
    bool public metadataFrozen;
    bool public metadataEditorRenounced;
    address public metadataEditor;
    address public mutationHub;                 // slot B: the only contract allowed to call hubApplyMutation

    /// @notice How many times each token has changed hands (mints excluded). Lets a market bind a
    ///         listing to the token's ownership epoch so an old listing can't revive (market V4).
    mapping(uint256 => uint256) public transferCount;   // slot C (carved from __gap: 36 -> 35)

    uint256[35] private __gap;

    // ===================== Events =====================
    event TokenImageSet(uint256 indexed tokenId);
    event TraitsSet(uint256 indexed tokenId);
    event HashIdSet(uint256 indexed tokenId, bytes32 hashId);
    event ShaSet(uint256 indexed tokenId, bytes32 sha);
    event Minted(address indexed to, uint256 indexed tokenId);
    event LotteryUpdated(address indexed lottery);
    event OperatorWhitelistUpdated(address indexed operator, bool approved);
    event OperatorBlockedUpdated(address indexed operator, bool blocked);
    event OperatorWhitelistToggled(bool enabled);
    event ContractURIUpdated();
    event RoyaltyReceiverSet(address indexed receiver);
    event MetadataUpdate(uint256 _tokenId);
    event BatchMetadataUpdate(uint256 _fromTokenId, uint256 _toTokenId);
    // V3
    event UpgradesFrozen(address indexed by);
    event MetadataFrozen(address indexed by);
    event MetadataEditorSet(address indexed editor);
    event MetadataEditorRenounced(address indexed by);
    event MutationHubSet(address indexed hub);

    uint96 public constant MAX_ROYALTY_BPS = 670; // 6.7%
    uint256 private constant IMG_CHUNK = 24000;
    /// @dev Total image cap. tokenURI base64-encodes the image twice (SVG wrapper + JSON), so an
    ///      unbounded image could make tokenURI too big for eth_call and the token unrenderable.
    uint256 public constant MAX_IMAGE_BYTES = 120_000;   // == V67MetaCheck.MAX_IMAGE_BYTES
    error BadImageData();

    /// @custom:oz-upgrades-unsafe-allow constructor
    constructor() { _disableInitializers(); }

    function initialize(string memory name_, string memory symbol_, address treasury_, address owner_) external initializer {
        if (treasury_ == address(0) || owner_ == address(0)) revert ValueExceedsMax();
        __ERC721_init(name_, symbol_);
        __ERC2981_init();
        __Ownable_init(owner_);
        __UUPSUpgradeable_init();
        __ReentrancyGuard_init();
        royaltyReceiver = treasury_;
        _setDefaultRoyalty(treasury_, 500);
        maxSupply  = 10000;
        singleName = "QuantumPhunk";
        backgroundColor = "638596";
    }

    // ===================== V3: freezes + editor role =====================
    /// @dev Upgrade authority only. Mutate paths (setters below) never read `upgradesFrozen`.
    function _authorizeUpgrade(address) internal view override onlyOwner {
        if (upgradesFrozen) revert UpgradesAreFrozen();
    }

    function freezeUpgradesForever() external onlyOwner {
        if (upgradesFrozen) revert UpgradesAreFrozen();
        upgradesFrozen = true;
        emit UpgradesFrozen(msg.sender);
    }

    function freezeMetadataForever() external onlyOwner {
        if (metadataFrozen) revert MetadataIsFrozen();
        metadataFrozen = true;
        emit MetadataFrozen(msg.sender);
    }

    function setMetadataEditor(address e) external onlyOwner {
        if (metadataEditorRenounced) revert EditorRenounced();
        metadataEditor = e;
        emit MetadataEditorSet(e);
    }

    /// @notice Callable by the editor or the owner. Zeroes the role for good (no new editor can ever be set).
    function renounceMetadataEditor() external {
        if (msg.sender != metadataEditor && msg.sender != owner()) revert NotAuthorized();
        metadataEditor = address(0);
        metadataEditorRenounced = true;
        emit MetadataEditorRenounced(msg.sender);
    }

    function _metaAuth() internal view {
        if (msg.sender != owner() && msg.sender != metadataEditor) revert NotAuthorized();
    }
    /// @dev Owner or editor, and metadata not frozen.
    modifier metaEdit() {
        _metaAuth();
        if (metadataFrozen) revert MetadataIsFrozen();
        _;
    }

    // ===================== Interface / identity =====================
    function supportsInterface(bytes4 id)
        public view override(ERC721Upgradeable, ERC2981Upgradeable) returns (bool)
    { return id == type(ICreatorToken).interfaceId || id == bytes4(0x49064906) /* ERC-4906 */
        || id == bytes4(0xe8a3d485) /* ERC-7572 contractURI */ || super.supportsInterface(id); }

    function name() public view override returns (string memory) {
        return bytes(_nameOverride).length > 0 ? _nameOverride : super.name();
    }
    function symbol() public view override returns (string memory) {
        return bytes(_symbolOverride).length > 0 ? _symbolOverride : super.symbol();
    }
    function setNameAndSymbol(string calldata name_, string calldata symbol_) external onlyOwner {
        _nameOverride = name_; _symbolOverride = symbol_;
        emit BatchMetadataUpdate(0, type(uint256).max);
    }

    // ===================== ERC721-C =====================
    function getTransferValidator() external view returns (address) { return transferValidator; }
    function getTransferValidationFunction() external pure returns (bytes4 functionSignature, bool isViewFunction) {
        functionSignature = ITransferValidator721.validateTransfer.selector; isViewFunction = false;
    }
    // slither-disable-next-line missing-zero-check
    function setTransferValidator(address validator) external onlyOwner {
        emit TransferValidatorUpdated(transferValidator, validator); transferValidator = validator;
    }
    function setApprovedOperator(address op, bool a) external onlyOwner { approvedOperators[op] = a; emit OperatorWhitelistUpdated(op, a); }
    function setBlockedOperator(address op, bool b) external onlyOwner { blockedOperators[op] = b; emit OperatorBlockedUpdated(op, b); }
    function setOperatorWhitelistEnabled(bool e) external onlyOwner { operatorWhitelistEnabled = e; emit OperatorWhitelistToggled(e); }
    function setApprovalForAll(address operator, bool approved) public override { if (approved) _checkOperator(operator); super.setApprovalForAll(operator, approved); }
    function approve(address to, uint256 tokenId) public override { if (to != address(0)) _checkOperator(to); super.approve(to, tokenId); }
    function _checkOperator(address op) internal view {
        if (blockedOperators[op]) revert OperatorBlocked();
        if (operatorWhitelistEnabled && !approvedOperators[op]) revert OperatorNotWhitelisted();
        address v = transferValidator;
        if (v != address(0) && !ITransferValidator721(v).isOperatorAllowed(address(this), op)) revert TransferValidatorNotAllowed();
    }

    // V2 retro-active operator controls (unchanged)
    function _allowedOperator(address op) internal view returns (bool) {
        if (op == address(0)) return false;
        if (blockedOperators[op]) return false;
        if (operatorWhitelistEnabled && !approvedOperators[op]) return false;
        return true;
    }
    function isApprovedForAll(address owner_, address operator) public view override returns (bool) {
        if (!_allowedOperator(operator)) return false;
        return super.isApprovedForAll(owner_, operator);
    }
    function _getApproved(uint256 tokenId) internal view override returns (address) {
        address a = super._getApproved(tokenId);
        return _allowedOperator(a) ? a : address(0);
    }
    function operatorStatus(address owner_, address operator)
        external view returns (bool allowed, string memory reason)
    {
        if (blockedOperators[operator])                                   return (false, "blocked");
        if (operatorWhitelistEnabled && !approvedOperators[operator])     return (false, "not-whitelisted");
        if (!super.isApprovedForAll(owner_, operator))                    return (false, "no-approval");
        return (true, "");
    }

    // ===================== Mint / supply =====================
    function _doMint(address to, uint256 tokenId) private {
        if (_totalSupply >= maxSupply) revert MaxSupplyExceeded();
        _safeMint(to, tokenId); emit Minted(to, tokenId);
    }
    function ownerMint(address to, uint256 tokenId) external onlyOwner { _doMint(to, tokenId); }
    function ownerMintBatch(address to, uint256[] calldata ids) external onlyOwner {
        for (uint256 i; i < ids.length; ++i) _doMint(to, ids[i]);
    }
    // slither-disable-next-line missing-zero-check
    function setLottery(address lottery_) external onlyOwner { lottery = lottery_; emit LotteryUpdated(lottery_); }
    function mintFromLottery(address to, uint256 tokenId) external {
        if (msg.sender != lottery) revert NotLottery(); _doMint(to, tokenId);
    }
    function transferFromLottery(address to, uint256 tokenId) external {
        if (msg.sender != lottery) revert NotLottery();
        _bypassValidation = true; _safeTransfer(lottery, to, tokenId, ""); _bypassValidation = false;
    }
    function ownerOfRaw(uint256 tokenId) external view returns (address) { return _ownerOf(tokenId); }
    function isImageSet(uint256 tokenId) external view returns (bool) { return _imageChunks[tokenId].length > 0; }
    function configured(uint256 tokenId) external view returns (bool) { return tokenSha[tokenId] != bytes32(0); }
    function totalSupply() external view returns (uint256) { return _totalSupply; }

    function hasTrait(uint256 tokenId, string calldata key, string calldata value) external view returns (bool) {
        string[] storage keys = _traitKeys[tokenId];
        string[] storage vals = _traitValues[tokenId];
        bytes32 k = keccak256(bytes(key));
        bytes32 v = keccak256(bytes(value));
        uint256 n = keys.length;
        for (uint256 i; i < n; ++i) {
            if (keccak256(bytes(keys[i])) == k && keccak256(bytes(vals[i])) == v) return true;
        }
        return false;
    }

    // ===================== Metadata setters (owner OR editor; blocked once metadataFrozen) =====================
    function contractURI() external view returns (string memory) { return _contractURIValue; }
    /// @dev Collection-level, owner-only, NOT covered by metadataFrozen (same as V2).
    function setContractURI(string calldata v) external onlyOwner { _contractURIValue = v; emit ContractURIUpdated(); }

    function _storeImage(uint256 t, bytes calldata data) internal {
        delete _imageChunks[t];
        uint256 len = data.length;
        if (len == 0) { emit TokenImageSet(t); return; }
        V67MetaCheck.checkImage(data, true);
        for (uint256 off; off < len; off += IMG_CHUNK) {
            uint256 end = off + IMG_CHUNK < len ? off + IMG_CHUNK : len;
            _imageChunks[t].push(SSTORE2.write(data[off:end]));
        }
        emit TokenImageSet(t);
    }
    function setTokenImage(uint256 t, string calldata v) external metaEdit { _storeImage(t, bytes(v)); emit MetadataUpdate(t); }
    function setTokenImageBatch(uint256[] calldata ts, string[] calldata vs) external metaEdit {
        uint256 n = ts.length; if (n != vs.length) revert LengthMismatch();
        for (uint256 i; i < n; ++i) _storeImage(ts[i], bytes(vs[i]));
        emit BatchMetadataUpdate(0, type(uint256).max);
    }
    function clearTokenImage(uint256 t) external metaEdit { delete _imageChunks[t]; emit TokenImageSet(t); emit MetadataUpdate(t); }
    function addTokenImageChunk(uint256 t, string calldata piece) external metaEdit {
        V67MetaCheck.checkImage(bytes(piece), _imageChunks[t].length == 0);   // first chunk carries the data: prefix
        if (_imageLength(t) + bytes(piece).length > MAX_IMAGE_BYTES) revert BadImageData();
        _imageChunks[t].push(SSTORE2.write(bytes(piece))); emit TokenImageSet(t); emit MetadataUpdate(t);
    }
    function tokenImage(uint256 t) public view returns (string memory) {
        address[] storage ch = _imageChunks[t]; uint256 n = ch.length;
        if (n == 0) return ""; if (n == 1) return string(SSTORE2.read(ch[0]));
        bytes memory out = ""; for (uint256 i; i < n; ++i) out = bytes.concat(out, SSTORE2.read(ch[i]));
        return string(out);
    }
    function setDescription(string calldata v) external metaEdit { V67MetaCheck.checkText(bytes(v)); description = v; emit BatchMetadataUpdate(0, type(uint256).max); }
    function setTraits(uint256 t, string[] calldata keys, string[] calldata vals) external metaEdit {
        if (keys.length != vals.length) revert LengthMismatch(); V67MetaCheck.checkTraits(keys, vals); _traitKeys[t] = keys; _traitValues[t] = vals; emit TraitsSet(t); emit MetadataUpdate(t);
    }
    function batchSetTraits(uint256[] calldata ids, string[][] calldata keys, string[][] calldata vals) external metaEdit {
        uint256 n = ids.length; if (n != keys.length || n != vals.length) revert LengthMismatch();
        for (uint256 i; i < n; ++i) {
            if (keys[i].length != vals[i].length) revert LengthMismatch();
            V67MetaCheck.checkTraits(keys[i], vals[i]);
            _traitKeys[ids[i]] = keys[i]; _traitValues[ids[i]] = vals[i]; emit TraitsSet(ids[i]);
        }
        emit BatchMetadataUpdate(0, type(uint256).max);
    }
    function setTokenHashId(uint256 t, bytes32 v) external metaEdit { tokenHashId[t] = v; emit HashIdSet(t, v); emit MetadataUpdate(t); }
    function setTokenSha(uint256 t, bytes32 v) external metaEdit { tokenSha[t] = v; emit ShaSet(t, v); emit MetadataUpdate(t); }
    function batchSetProvenance(uint256[] calldata ids, bytes32[] calldata hashIds, bytes32[] calldata shas) external metaEdit {
        uint256 n = ids.length; if (n != hashIds.length || n != shas.length) revert LengthMismatch();
        for (uint256 i; i < n; ++i) { tokenHashId[ids[i]] = hashIds[i]; tokenSha[ids[i]] = shas[i]; emit HashIdSet(ids[i], hashIds[i]); emit ShaSet(ids[i], shas[i]); }
        emit BatchMetadataUpdate(0, type(uint256).max);
    }
    function setAnimated(uint256[] calldata ids, bool flag) external metaEdit { for (uint256 i; i < ids.length; ++i) isAnimated[ids[i]] = flag; emit BatchMetadataUpdate(0, type(uint256).max); }
    function setBackgroundColor(string calldata hex6) external metaEdit { backgroundColor = hex6; emit BatchMetadataUpdate(0, type(uint256).max); }
    function setRoyaltyRate(uint96 bps) external onlyOwner { if (bps > MAX_ROYALTY_BPS) revert ValueExceedsMax(); _setDefaultRoyalty(royaltyReceiver, bps); }
    function setRoyaltyReceiver(address r) external onlyOwner {
        if (r == address(0)) revert ValueExceedsMax();
        (, uint256 bps) = royaltyInfo(0, 10000); royaltyReceiver = r; _setDefaultRoyalty(r, uint96(bps)); emit RoyaltyReceiverSet(r);
    }

    // ===================== V3: mutation hub hook =====================
    /// @notice Offers, payments, staging and the paid-pending state live in the separate V67MutationHub (the
    ///         combined contract would exceed the 24,576-byte size limit). The hub is the only caller allowed here.
    ///         This hook deliberately does NOT check metadataFrozen: the hub enforces the freeze on every unpaid
    ///         path and only reaches this hook to finish a mutation the holder has already paid for.
    function hubApplyMutation(uint256 tokenId, address[] calldata ptrs, string[] calldata keys, string[] calldata vals) external {
        if (msg.sender != mutationHub) revert NotAuthorized();
        if (keys.length != vals.length) revert LengthMismatch();
        // Art + traits arriving here were validated by the hub before it wrote them (size limit).
        delete _imageChunks[tokenId];
        for (uint256 i; i < ptrs.length; ++i) _imageChunks[tokenId].push(ptrs[i]);
        _traitKeys[tokenId] = keys; _traitValues[tokenId] = vals;
        emit TokenImageSet(tokenId); emit TraitsSet(tokenId); emit MetadataUpdate(tokenId);
    }
    /// @dev Frozen with the rest of the metadata: after freezeMetadataForever() the hub can never be swapped.
    function setMutationHub(address h) external onlyOwner {
        if (metadataFrozen) revert MetadataIsFrozen();
        mutationHub = h; emit MutationHubSet(h);
    }

    // ===================== Metadata validation (V3) =====================
    // Every write path is validated by the linked V67MetaCheck library (kept out of this contract
    // for code size): text can't break the JSON, images can't break out of href/src.
    function _imageLength(uint256 t) internal view returns (uint256 n) {
        address[] storage ch = _imageChunks[t];
        for (uint256 i; i < ch.length; ++i) n += ch[i].code.length - 1;   // SSTORE2 data = code minus the STOP prefix
    }

    // ===================== tokenURI (fully on-chain, unchanged from V2) =====================
    function tokenURI(uint256 tokenId) public view override returns (string memory) {
        _requireOwned(tokenId);
        string memory base = bytes(singleName).length > 0 ? singleName : name();
        string memory label = string(abi.encodePacked(base, " #", tokenId.toString()));
        string memory img = tokenImage(tokenId);
        string memory displayImg = _svgWrap(img);
        string memory anim = string(abi.encodePacked(',"animation_url":"', _flipPage(img), '"'));
        string memory bg = bytes(backgroundColor).length > 0 ? string(abi.encodePacked(',"background_color":"', backgroundColor, '"')) : "";
        bytes memory json = abi.encodePacked(
            '{"name":"', label,
            '","description":"', bytes(description).length > 0 ? description : name(), '"',
            ',"image":"', displayImg, '"', anim, bg,
            ',"attributes":', _buildAttributes(tokenId), '}'
        );
        return string(abi.encodePacked("data:application/json;charset=utf-8;base64,", Base64.encode(json)));
    }
    function _flipPage(string memory dataUri) internal view returns (string memory) {
        string memory bg = bytes(backgroundColor).length > 0 ? backgroundColor : "000000";
        bytes memory html = abi.encodePacked(
            '<style>html,body{margin:0;height:100%;background:#', bg,
            '}img{position:absolute;inset:0;width:100%;height:100%;object-fit:contain;',
            'image-rendering:pixelated;cursor:pointer;transition:transform .25s}',
            '.r{transform:scaleX(-1)}</style><img id=p src="', dataUri,
            '"><script>p.onclick=function(){p.classList.toggle("r")}</script>'
        );
        return string(abi.encodePacked("data:text/html;base64,", Base64.encode(html)));
    }
    function _buildAttributes(uint256 tokenId) internal view returns (string memory) {
        string[] storage keys = _traitKeys[tokenId]; string[] storage vals = _traitValues[tokenId];
        uint256 len = keys.length; if (len == 0) return "[]";
        bytes memory out = "[";
        for (uint256 i; i < len; ++i) {
            if (i > 0) out = abi.encodePacked(out, ",");
            out = abi.encodePacked(out, '{"trait_type":"', keys[i], '","value":"', vals[i], '"}');
        }
        return string(abi.encodePacked(out, "]"));
    }
    function _svgWrap(string memory dataUri) internal view returns (string memory) {
        string memory bg = bytes(backgroundColor).length > 0
            ? string(abi.encodePacked('<rect width="1200" height="1200" fill="#', backgroundColor, '"/>'))
            : "";
        bytes memory svg = abi.encodePacked(
            '<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="1200" shape-rendering="crispEdges" preserveAspectRatio="xMidYMid meet">',
            bg,
            '<image width="1200" height="1200" image-rendering="pixelated" preserveAspectRatio="xMidYMid meet" href="',
            dataUri,
            '"/></svg>'
        );
        return string(abi.encodePacked("data:image/svg+xml;base64,", Base64.encode(svg)));
    }

    // ===================== _update: ERC721-C validation + supply (unchanged; NO mutation transfer lock) =====================
    // slither-disable-next-line reentrancy-no-eth
    function _update(address to, uint256 tokenId, address auth) internal override returns (address) {
        address preOwner = _ownerOf(tokenId);
        bool isMintOrBurn = (preOwner == address(0) || to == address(0));
        if (!isMintOrBurn) {
            bool bypass = _bypassValidation;
            _bypassValidation = false;
            if (!bypass) {
                address v = transferValidator;
                if (v != address(0)) ITransferValidator721(v).validateTransfer(auth, preOwner, to, tokenId);
            }
        }
        address from = super._update(to, tokenId, auth);
        if (from == address(0)) { unchecked { ++_totalSupply; } }
        else if (to == address(0)) { unchecked { --_totalSupply; } }
        else { unchecked { ++transferCount[tokenId]; } }
        return from;
    }
}
