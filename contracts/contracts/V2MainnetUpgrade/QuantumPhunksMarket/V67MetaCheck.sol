// SPDX-License-Identifier: PHUNKY
pragma solidity ^0.8.20;

/// @notice Metadata validation for the V67 NFT (and its mutation hub), deployed once as a linked
///         library so the checks don't push the NFT over the 24,576-byte code limit.
///
/// tokenURI pastes traits/description into JSON string values and the image into an SVG href and
/// the flip page's <img src>. A '"' broke the JSON; inside the flip page it could open a <script>.
library V67MetaCheck {
    uint256 internal constant MAX_IMAGE_BYTES = 120_000;

    error BadMetadataText();
    error BadImageData();

    /// @notice Text for a JSON string value: no quote, backslash, angle brackets or control chars.
    function checkText(bytes memory b) external pure {
        for (uint256 i; i < b.length; ++i) {
            bytes1 c = b[i];
            if (c < 0x20 || c == '"' || c == "\\" || c == "<" || c == ">" || c == 0x7f) revert BadMetadataText();
        }
    }

    function checkTraits(string[] memory keys, string[] memory vals) external pure {
        for (uint256 i; i < keys.length; ++i) {
            _text(bytes(keys[i]));
            _text(bytes(vals[i]));
        }
    }

    /// @notice Image piece = "data:image/<type>;base64,<base64>" (prefix only on the first piece).
    ///         Only these characters may appear, so it can never close the href/src attribute.
    function checkImage(bytes memory b, bool head) external pure {
        if (b.length > MAX_IMAGE_BYTES) revert BadImageData();
        if (head) {
            bytes memory pre = "data:image/";
            if (b.length < pre.length) revert BadImageData();
            for (uint256 i; i < pre.length; ++i) if (b[i] != pre[i]) revert BadImageData();
        }
        for (uint256 i; i < b.length; ++i) {
            bytes1 c = b[i];
            bool ok = (c >= "a" && c <= "z") || (c >= "A" && c <= "Z") || (c >= "0" && c <= "9")
                || c == "+" || c == "/" || c == "=" || c == ":" || c == ";" || c == "," || c == "." || c == "-";
            if (!ok) revert BadImageData();
        }
    }

    function _text(bytes memory b) private pure {
        for (uint256 i; i < b.length; ++i) {
            bytes1 c = b[i];
            if (c < 0x20 || c == '"' || c == "\\" || c == "<" || c == ">" || c == 0x7f) revert BadMetadataText();
        }
    }
}
