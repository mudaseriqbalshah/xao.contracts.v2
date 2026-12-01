// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";
import {Create2} from "@openzeppelin/contracts/utils/Create2.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {SignatureChecker} from "@openzeppelin/contracts/utils/cryptography/SignatureChecker.sol";
import {XaoWallet} from "./XaoWallet.sol";

/// @title XaoWalletFactory — creates XAO wallets (Phase 2G)
/// @notice A wallet's address depends only on its first owner and an index, so
///         it is known before anything is deployed (setting up is free) and can
///         be found again from the seed phrase alone. Each index is a separate
///         wallet (Primary, more Primaries, and so on).
/// @dev Anyone may send the deploying transaction, so first passkeys are only
///      installed with the owner's EIP-712 approval. No admin, no settings.
contract XaoWalletFactory is EIP712 {
    error PasskeysNotApproved();

    event WalletCreated(address indexed wallet, bytes owner, uint256 index);

    bytes32 public constant CREATE_TYPEHASH = keccak256("CreateWallet(address wallet,bytes32 passkeysHash)");

    address public immutable implementation;

    constructor() EIP712("XaoWalletFactory", "1") {
        implementation = address(new XaoWallet());
    }

    /// @notice Deploys the wallet, or returns it if it already exists.
    /// @param owner The seed-derived owner signer.
    /// @param index Which of this owner's wallets.
    /// @param passkeys Device signers to install at creation; may be empty.
    /// @param approval The owner's signature over `approvalDigest`; ignored when
    ///        `passkeys` is empty.
    function createWallet(bytes calldata owner, uint256 index, bytes[] calldata passkeys, bytes calldata approval)
        external
        returns (address payable wallet)
    {
        wallet = payable(walletAddress(owner, index));
        if (wallet.code.length != 0) return wallet;

        if (
            passkeys.length != 0 &&
            !SignatureChecker.isValidSignatureNow(owner, approvalDigest(wallet, passkeys), approval)
        ) revert PasskeysNotApproved();

        new ERC1967Proxy{salt: bytes32(index)}(implementation, _initData(owner));
        if (passkeys.length != 0) XaoWallet(wallet).addInitialPasskeys(passkeys);

        emit WalletCreated(wallet, owner, index);
    }

    function walletAddress(bytes calldata owner, uint256 index) public view returns (address) {
        return Create2.computeAddress(
            bytes32(index),
            keccak256(abi.encodePacked(type(ERC1967Proxy).creationCode, abi.encode(implementation, _initData(owner))))
        );
    }

    /// @notice What the owner signs to approve the first passkeys.
    function approvalDigest(address wallet, bytes[] calldata passkeys) public view returns (bytes32) {
        bytes32[] memory hashes = new bytes32[](passkeys.length);
        for (uint256 i = 0; i < passkeys.length; i++) {
            hashes[i] = keccak256(passkeys[i]);
        }
        return _hashTypedDataV4(
            keccak256(abi.encode(CREATE_TYPEHASH, wallet, keccak256(abi.encodePacked(hashes))))
        );
    }

    function _initData(bytes calldata owner) private pure returns (bytes memory) {
        return abi.encodeCall(XaoWallet.initialize, (owner));
    }
}
