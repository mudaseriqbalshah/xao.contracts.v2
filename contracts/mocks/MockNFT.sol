// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "@openzeppelin/contracts/token/ERC721/ERC721.sol";
import "@openzeppelin/contracts/token/ERC1155/ERC1155.sol";

/// @dev Test ERC-721 (like a ticket) that mints with a plain mint, so the receiver is not checked on mint.
contract MockNFT721 is ERC721 {
    constructor() ERC721("Mock Ticket", "MT") {}
    function mint(address to, uint256 id) external { _mint(to, id); }
    function safeMint(address to, uint256 id) external { _safeMint(to, id); }
}

/// @dev Test ERC-1155 (like a membership).
contract MockNFT1155 is ERC1155 {
    constructor() ERC1155("ipfs://mock/{id}.json") {}
    function mint(address to, uint256 id, uint256 amount) external { _mint(to, id, amount, ""); }
}
