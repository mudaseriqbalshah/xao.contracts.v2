// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @dev Test stand-in for a Mini-Org: answers hasRole like IMiniOrgWallet and can be
///      told to call a contract so it can be a party of agreements. Anyone may use it.
contract MockRoleWallet {
    mapping(address => mapping(bytes32 => bool)) public roles;

    function setRole(address user, bytes32 role, bool on) external { roles[user][role] = on; }

    function hasRole(address user, bytes32 role) external view returns (bool) { return roles[user][role]; }

    function exec(address target, bytes calldata data) external returns (bytes memory result) {
        bool ok;
        (ok, result) = target.call(data);
        if (!ok) { assembly { revert(add(result, 32), mload(result)) } }
    }
}
