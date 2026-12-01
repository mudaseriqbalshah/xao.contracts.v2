// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {IPaymaster, IEntryPoint, PackedUserOperation} from "@openzeppelin/contracts/interfaces/IERC4337.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

/// @dev TEST ONLY. Pays an operation's gas in ETH and takes the cost back from the
///      user in a token (USDC), after the operation ran. It stands in for a real
///      token paymaster so the tests can show a wallet with no ETH acting.
contract MockTokenPaymaster is IPaymaster {
    IEntryPoint public immutable entryPoint;
    IERC20 public immutable token;
    uint256 public immutable tokenUnitsPerEth; // e.g. 3000e6 = 3000 USDC per ETH

    constructor(IEntryPoint entryPoint_, IERC20 token_, uint256 tokenUnitsPerEth_) payable {
        entryPoint = entryPoint_;
        token = token_;
        tokenUnitsPerEth = tokenUnitsPerEth_;
        entryPoint_.depositTo{value: msg.value}(address(this));
    }

    function validatePaymasterUserOp(PackedUserOperation calldata userOp, bytes32, uint256)
        external
        view
        returns (bytes memory context, uint256 validationData)
    {
        require(msg.sender == address(entryPoint), "not entry point");
        return (abi.encode(userOp.sender), 0);
    }

    function postOp(PostOpMode mode, bytes calldata context, uint256 actualGasCost, uint256) external {
        require(msg.sender == address(entryPoint), "not entry point");
        if (mode == PostOpMode.postOpReverted) return;
        address sender = abi.decode(context, (address));
        token.transferFrom(sender, address(this), (actualGasCost * tokenUnitsPerEth) / 1 ether + 1);
    }
}
