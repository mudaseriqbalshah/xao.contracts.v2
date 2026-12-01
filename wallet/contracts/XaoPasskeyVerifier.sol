// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {ERC7913WebAuthnVerifier} from "@openzeppelin/contracts/utils/cryptography/verifiers/ERC7913WebAuthnVerifier.sol";

/// @notice Checks passkey (WebAuthn) signatures. Stateless and shared by all
///         wallets; it requires the phone to have verified the user (Face ID,
///         fingerprint or passcode). It is OpenZeppelin's verifier unchanged.
contract XaoPasskeyVerifier is ERC7913WebAuthnVerifier {}
