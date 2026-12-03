// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// @dev A test token that misbehaves on request: answers `false` instead of reverting, and
///      calls back into a contract in the middle of a transfer (to test reentrancy guards).
contract MockHostileERC20 is ERC20 {
    bool public falseOnTransfer;
    bool public falseOnTransferFrom;
    address public reenterTarget;
    bytes public reenterData;
    bool public reenterRan;
    bool public reenterSucceeded;

    constructor() ERC20("Hostile USD", "HUSD") {}

    function decimals() public pure override returns (uint8) { return 6; }

    function mint(address to, uint256 amount) external { _mint(to, amount); }

    function setFalseOnTransfer(bool on) external { falseOnTransfer = on; }
    function setFalseOnTransferFrom(bool on) external { falseOnTransferFrom = on; }
    function setReenter(address target, bytes calldata data) external { reenterTarget = target; reenterData = data; }

    function transfer(address to, uint256 amount) public override returns (bool) {
        if (falseOnTransfer) return false;
        bool ok = super.transfer(to, amount);
        if (reenterTarget != address(0) && !reenterRan) {
            reenterRan = true;
            (reenterSucceeded, ) = reenterTarget.call(reenterData);
        }
        return ok;
    }

    function transferFrom(address from, address to, uint256 amount) public override returns (bool) {
        if (falseOnTransferFrom) return false;
        return super.transferFrom(from, to, amount);
    }
}
