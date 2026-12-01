// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Account} from "@openzeppelin/contracts/account/Account.sol";
import {ERC7821} from "@openzeppelin/contracts/account/extensions/draft-ERC7821.sol";
import {ERC4337Utils} from "@openzeppelin/contracts/account/utils/ERC4337Utils.sol";
import {IEntryPoint, PackedUserOperation} from "@openzeppelin/contracts/interfaces/IERC4337.sol";
import {Initializable} from "@openzeppelin/contracts/proxy/utils/Initializable.sol";
import {UUPSUpgradeable} from "@openzeppelin/contracts/proxy/utils/UUPSUpgradeable.sol";
import {ERC721Holder} from "@openzeppelin/contracts/token/ERC721/utils/ERC721Holder.sol";
import {ERC1155Holder} from "@openzeppelin/contracts/token/ERC1155/utils/ERC1155Holder.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {SignatureChecker} from "@openzeppelin/contracts/utils/cryptography/SignatureChecker.sol";
import {ERC7739} from "@openzeppelin/contracts/utils/cryptography/signers/draft-ERC7739.sol";
import {EnumerableSet} from "@openzeppelin/contracts/utils/structs/EnumerableSet.sol";

/// @title XaoWallet — the smart account behind every XAO wallet (Phase 2G)
/// @notice Two levels of signer:
///         - the OWNER (the key derived from the user's seed phrase) can do
///           everything, and is the only one that can change the owner, add or
///           remove passkeys, or upgrade the wallet;
///         - PASSKEYS (one per device) do the daily work: sending, paying,
///           signing. They cannot change who controls the wallet.
///         XAO has no role in a wallet: no admin, no recovery, no upgrade.
/// @dev Signers are ERC-7913 bytes: 20 bytes for an Ethereum address, or
///      `verifier || key` (the passkey verifier followed by qx || qy), so other
///      login methods can be added later without a new wallet.
///      Signatures are `uint16(signer length) || signer || signature`.
contract XaoWallet is Account, ERC7821, ERC7739, ERC721Holder, ERC1155Holder, Initializable, UUPSUpgradeable {
    using EnumerableSet for EnumerableSet.BytesSet;

    uint256 public constant MAX_PASSKEYS = 10;

    error NotOwner();
    error NotFactory();
    error InvalidSigner();
    error PasskeyExists();
    error UnknownPasskey();
    error TooManyPasskeys();

    event OwnerSet(bytes owner);
    event PasskeyAdded(bytes passkey);
    event PasskeyRemoved(bytes passkey);

    /// @custom:storage-location erc7201:xao.storage.XaoWallet
    struct WalletStorage {
        bytes owner;
        EnumerableSet.BytesSet passkeys;
    }

    // keccak256(abi.encode(uint256(keccak256("xao.storage.XaoWallet")) - 1)) & ~bytes32(uint256(0xff))
    bytes32 private constant STORAGE_SLOT = 0xfeb18fb0b3f850a5e5a6a680ae51b7e3f9f2c0c215c03ec0ed03648aa0dc2400;

    /// @notice The factory that deploys these wallets. Its only power is to
    ///         install the owner-approved passkeys while creating one.
    address public immutable factory;

    /// @dev Reachable only with the owner's authority: an owner-signed user
    ///      operation calling the function directly, or the owner's address
    ///      calling it. A call the wallet makes to itself does NOT pass, so a
    ///      passkey cannot get here through `execute`.
    modifier onlyOwnerAuthority() {
        _checkOwnerAuthority();
        _;
    }

    constructor() EIP712("XaoWallet", "1") {
        factory = msg.sender;
        _disableInitializers();
    }

    function initialize(bytes calldata owner_) external initializer {
        _setOwner(owner_);
    }

    /// @notice Passkeys approved by the owner at creation; the factory has
    ///         already checked that approval.
    function addInitialPasskeys(bytes[] calldata passkeys_) external {
        if (msg.sender != factory) revert NotFactory();
        for (uint256 i = 0; i < passkeys_.length; i++) {
            _addPasskey(passkeys_[i]);
        }
    }

    // ─── OWNER ONLY ───────────────────────────────────────────────────────

    function setOwner(bytes calldata newOwner) external onlyOwnerAuthority {
        _setOwner(newOwner);
    }

    function addPasskey(bytes calldata passkey) external onlyOwnerAuthority {
        _addPasskey(passkey);
    }

    function removePasskey(bytes calldata passkey) external onlyOwnerAuthority {
        if (!_wallet().passkeys.remove(passkey)) revert UnknownPasskey();
        emit PasskeyRemoved(passkey);
    }

    function _authorizeUpgrade(address) internal view override onlyOwnerAuthority {}

    // ─── VIEWS ────────────────────────────────────────────────────────────

    function owner() public view returns (bytes memory) {
        return _wallet().owner;
    }

    function isPasskey(bytes calldata signer) public view returns (bool) {
        return _wallet().passkeys.contains(signer);
    }

    function passkeys() external view returns (bytes[] memory) {
        return _wallet().passkeys.values();
    }

    /// @dev EntryPoint v0.8: on Base, and supported by more bundlers than v0.9.
    function entryPoint() public view virtual override returns (IEntryPoint) {
        return ERC4337Utils.ENTRYPOINT_V08;
    }

    // ─── SIGNATURES ───────────────────────────────────────────────────────

    /// @dev The owner may sign any operation. A passkey may only sign an
    ///      operation whose call is `execute`.
    function _validateUserOp(PackedUserOperation calldata userOp, bytes32 userOpHash, bytes calldata signature)
        internal
        view
        override
        returns (uint256)
    {
        (bool valid, bool isOwner) = _checkSignature(userOpHash, signature);
        if (valid && !isOwner) {
            valid = userOp.callData.length >= 4 && bytes4(userOp.callData[:4]) == this.execute.selector;
        }
        return valid ? ERC4337Utils.SIG_VALIDATION_SUCCESS : ERC4337Utils.SIG_VALIDATION_FAILED;
    }

    /// @dev Used for ERC-1271 (through ERC-7739, which ties every signature to
    ///      this one wallet): the owner and any passkey may sign.
    function _rawSignatureValidation(bytes32 hash, bytes calldata signature) internal view override returns (bool) {
        (bool valid, ) = _checkSignature(hash, signature);
        return valid;
    }

    function _checkSignature(bytes32 hash, bytes calldata signature)
        private
        view
        returns (bool valid, bool isOwner)
    {
        if (signature.length < 2) return (false, false);
        uint256 end = 2 + uint256(uint16(bytes2(signature[:2])));
        if (signature.length < end) return (false, false);

        bytes calldata signer = signature[2:end];
        isOwner = keccak256(signer) == keccak256(_wallet().owner);
        if (!isOwner && !_wallet().passkeys.contains(signer)) return (false, false);

        valid = SignatureChecker.isValidSignatureNow(signer, hash, signature[end:]);
    }

    // ─── EXECUTION ────────────────────────────────────────────────────────

    /// @dev `execute` runs for the EntryPoint (after validation) or for the
    ///      owner's address calling directly.
    function _erc7821AuthorizedExecutor(address caller, bytes32, bytes calldata)
        internal
        view
        override
        returns (bool)
    {
        return caller == address(entryPoint()) || _isOwnerAddress(caller);
    }

    // ─── INTERNAL ─────────────────────────────────────────────────────────

    function _checkOwnerAuthority() private view {
        if (msg.sender != address(entryPoint()) && !_isOwnerAddress(msg.sender)) revert NotOwner();
    }

    function _isOwnerAddress(address account) private view returns (bool) {
        bytes memory current = _wallet().owner;
        return current.length == 20 && address(bytes20(current)) == account;
    }

    function _setOwner(bytes calldata newOwner) private {
        _checkSigner(newOwner);
        if (_wallet().passkeys.contains(newOwner)) revert PasskeyExists();
        _wallet().owner = newOwner;
        emit OwnerSet(newOwner);
    }

    function _addPasskey(bytes calldata passkey) private {
        _checkSigner(passkey);
        WalletStorage storage $ = _wallet();
        if (keccak256(passkey) == keccak256($.owner)) revert PasskeyExists();
        if ($.passkeys.length() >= MAX_PASSKEYS) revert TooManyPasskeys();
        if (!$.passkeys.add(passkey)) revert PasskeyExists();
        emit PasskeyAdded(passkey);
    }

    /// @dev Rejects signers that could never sign: too short, the zero address,
    ///      the wallet itself, or a verifier that has no code.
    function _checkSigner(bytes calldata signer) private view {
        if (signer.length < 20) revert InvalidSigner();
        address head = address(bytes20(signer[:20]));
        if (head == address(0) || head == address(this)) revert InvalidSigner();
        if (signer.length > 20 && head.code.length == 0) revert InvalidSigner();
    }

    function _wallet() private pure returns (WalletStorage storage $) {
        assembly {
            $.slot := STORAGE_SLOT
        }
    }
}
