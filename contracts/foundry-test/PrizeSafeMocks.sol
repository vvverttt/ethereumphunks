// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// NFT stand-in that behaves like the live QuantumPhunksNFTFlip on the lottery path:
/// mintFromLottery = _safeMint, transferFromLottery = _safeTransfer, so a contract recipient
/// (incl. an EIP-7702 delegated EOA) gets onERC721Received and can revert / burn gas.
contract SafeMockNFT {
    mapping(uint256 => address) public raw;
    address public lottery;
    function setLottery(address l) external { lottery = l; }
    function isImageSet(uint256) external pure returns (bool) { return true; }
    function ownerOfRaw(uint256 id) external view returns (address) { return raw[id]; }
    function ownerOf(uint256 id) external view returns (address) { return raw[id]; }
    function hasTrait(uint256, string calldata, string calldata) external pure returns (bool) { return true; }
    function preMintTo(address to, uint256 id) external { raw[id] = to; }
    function mintFromLottery(address to, uint256 id) external {
        require(msg.sender == lottery, "not lottery");
        require(raw[id] == address(0), "minted");
        raw[id] = to;
        _check(to, address(0), id);
    }
    function transferFromLottery(address to, uint256 id) external {
        require(msg.sender == lottery, "not lottery");
        require(raw[id] == lottery, "not held");
        raw[id] = to;
        _check(to, lottery, id);
    }
    function _check(address to, address from, uint256 id) internal {
        if (to.code.length != 0) {
            bytes4 r = IRecv(to).onERC721Received(msg.sender, from, id, "");
            require(r == IRecv.onERC721Received.selector, "bad receiver");
        }
    }
}

interface IRecv {
    function onERC721Received(address, address, uint256, bytes calldata) external returns (bytes4);
}

/// The attacker's wallet code (what a 7702 delegation would point at): refuses any prize
/// whose id isn't in its wish list, so the whole callback reverted on the old lottery.
contract PickyWallet {
    uint256 public wanted;
    receive() external payable {}
    function setWanted(uint256 id) external { wanted = id; }
    function onERC721Received(address, address, uint256 id, bytes calldata) external view returns (bytes4) {
        require(id == wanted, "not the rare one");
        return this.onERC721Received.selector;
    }
}

/// Burns all the gas it is given (the "deny delivery" variant that also starves the caller).
contract GasBurnerWallet {
    function onERC721Received(address, address, uint256, bytes calldata) external pure returns (bytes4) {
        while (true) {}
        return 0;
    }
}

