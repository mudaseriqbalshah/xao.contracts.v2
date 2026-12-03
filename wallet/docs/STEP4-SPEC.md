# Step 4 spec: Mini-Orgs and the wallet

For the app team and reviewers. The Mini-Org contracts are in `contracts/miniorg/` (main contracts
project). The test that uses a real wallet is `wallet/test/MiniOrgWithWallet.test.js`.

## 1. What a Mini-Org is (unchanged)

A Mini-Org is its own contract wallet with a permanent address and no seed phrase. Who may act for it is
decided by the grant contracts attached to it (owner, admin, treasurer, operator, member). It is **not** an
`XaoWallet`, and it does not need to be one. People act for it from their own wallets.

## 2. How a person's wallet acts for it

A grant names an address. Give the grant to the person's **Primary wallet address** (the `XaoWallet`), not to a
key. Then:

- The person's phone passkey (or seed key) signs a normal wallet operation whose call is
  `org.executeAsParty(...)`, `org.transferERC20(...)`, and so on. The org sees the wallet as the caller and
  checks its role.
- The role belongs to the wallet, not to a key. Replacing the wallet's owner key, or removing a passkey,
  does not change the role. Ending the grant stops that person at once, whatever key they use.
- A passkey can only `execute`, so it can act for the org but cannot change the wallet's owner, passkeys or code.
- The one-time addresses and the Vault (Step 3) have no role in any org. Do not give grants to them.

Tested with a real wallet, a passkey and the owner key (`MiniOrgWithWallet.test.js`).

## 3. NFTs (new in this step)

`MiniOrgWallet` is now an ERC-721 and ERC-1155 receiver, so safe transfers and safe mints to it work.
It sends them out with `transferERC721` and `transferERC1155`, under the same rule as tokens: treasurers and
owners only, and only when the org holds its own funds (not when its treasury is an outside Safe). Admins,
operators and members cannot send NFTs out.

Soulbound NFTs (such as the fan membership) cannot be moved by anyone, so they stay where they are.
The org still does not accept plain ETH.

## 4. Deploying it

The org code is a clone of one implementation, and the factory fixes that implementation. The NFT version
is a **new implementation and a new `MiniOrgFactory`**. Orgs made by the old factory keep the old code
(no NFTs). Not deployed yet.

## 5. Not in this step

- Message signing for the org (ERC-1271). Nothing needs it yet; adding it later means another implementation
  for new orgs. It would need replay protection (ERC-7739) so a signature is good for one org only.
- Roles shared across orgs, and ETH receiving.
- The app: issuing grants to Primary wallet addresses.
