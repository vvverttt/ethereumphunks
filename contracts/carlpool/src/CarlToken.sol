// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// @title CarlToken - plain fixed-supply ERC-20.
/// @notice 367 tokens (18 decimals) are created once, at deploy, to `recipient`. There is no owner, no mint,
///         no burn hook, no tax, no blacklist, no pause and no upgrade: after deploy nobody can change anything.
contract CarlToken is ERC20 {
    uint256 public constant TOTAL_SUPPLY = 367 ether;

    error ZeroRecipient();

    constructor(string memory name_, string memory symbol_, address recipient) ERC20(name_, symbol_) {
        if (recipient == address(0)) revert ZeroRecipient();
        _mint(recipient, TOTAL_SUPPLY);
    }
}
