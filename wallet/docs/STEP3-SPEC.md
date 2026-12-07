# Step 3 spec: more Primaries, the Vault and one-time addresses

For the app team and reviewers. The code that follows this spec is in `lib/` (reference
implementation, also the test vectors) and `test/Keys.test.js`, `test/Stealth.test.js`.

## 1. Shape

- **Master** is the seed phrase (BIP-39). It is not a contract. It is where every key below comes from.
- **Primary i** is an `XaoWallet` whose owner is the Ethereum key at `m/44'/60'/0'/0/i`
  (the same key MetaMask shows as account i). Its factory index is 0. Each Primary has its own
  owner, so they share nothing on chain.
- **The Vault has no wallet and no address.** It is two keys (spending and viewing). Its money sits
  in many one-time wallets, each created for one payment. "Vault balance" is the sum of the ones the
  app can find from the seed phrase.
- **A one-time address** is an `XaoWallet` (owner = a fresh key, index 0, no passkeys) that is not
  deployed until its first spend.

## 2. Keys

| Key | Path |
|---|---|
| Primary i, owner | `m/44'/60'/0'/0/i` |
| Vault, spending / viewing | `m/44'/60'/1'/0'/0` / `m/44'/60'/1'/0'/1` |
| Primary i inbox, spending / viewing | `m/44'/60'/2'/i'/0` / `m/44'/60'/2'/i'/1` |
| Vault, one-time key n (sender side) | `m/44'/60'/3'/0'/n` |
| Primary i inbox, one-time key n | `m/44'/60'/3'/(i+1)'/n` |

Changing any path after users exist means a new wallet for them. Test vector: the phrase
`test test test test test test test test test test test junk` gives Primary 0's owner
`0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266`.

## 3. One-time address (ERC-5564 style, own scheme id `0x58414f01`)

A **meta-address** is 66 bytes: compressed spending public key `K_s` then viewing public key `K_v`.

Sender, with a fresh ephemeral private key `r` and `R = r*G`:

1. `S = r * K_v`
2. `s = keccak256("XAO.stealth.v1" || compressed(S))` as a number; reject 0 or >= the curve order
3. `P = K_s + s*G`; the one-time **owner** is the Ethereum address of `P`
4. the one-time **wallet** is `factory.walletAddress(owner, 0)` (known before it is deployed)
5. view tag = the top byte of `s`

Receiver, from `R` (and the view tag): `S = k_v * R`, then the same `s`. The viewing key and `K_s`
are enough to FIND a wallet. The private key that owns it is `p = k_s + s mod n`, so MOVING the
money needs the spending key. A scanning service therefore never holds a key that can spend.

The wallet differs from standard ERC-5564 (the address is a smart wallet, not the plain address of
`P`), which is why the scheme id is our own.

## 4. Two ways to find your own one-time addresses

- **No announcement (default for the user's own flows).** The sender is the receiver (one seed),
  so the ephemeral key is `m/44'/60'/3'/...'/n`, counted from 0. The app rebuilds addresses by
  counting n = 0, 1, 2 ... and stops after a gap of unused ones (`stealth.discover`). Nothing is
  written to a public log, so nobody can pick out XAO Vault payments from other transfers.
- **Announcement** on the ERC-5564 Announcer (`0x55649E01B5Df198D18D95b5cc5051630cfD45564`, on Base and
  Base Sepolia), with metadata in its format. Needed only to pay somebody else's meta-address, and
  scanned with `stealth.scan`. It makes payments findable by the receiver and also marks them as
  XAO one-time payments to everyone.

Primaries are found the same way, by index with a gap (`discoverPrimaries`; the gap is 5 by default).

## 5. Flows

| Flow | How |
|---|---|
| Primary pays the Vault | one batch from the Primary: send to a new Vault one-time wallet (and announce, only if wanted) |
| Vault pays a Primary | spend from a Vault one-time wallet to a new one-time wallet of that Primary's inbox |
| Primary inbox to the Primary | spend from the inbox one-time wallet to the Primary wallet |
| Spending a one-time wallet | an operation signed by its one-time key, `initCode` creates the wallet on the first spend |

## 6. Fees

The one-time wallet holds no ETH, because an ETH payment into it would link it to whoever sent the
ETH. Its operations are paid through a token paymaster that takes USDC from the wallet after the
operation, so the batch begins with `approve(paymaster)`.
Measured on the local chain, at 0.006 gwei and ETH = 3000 USDC: 0.007 USDC for a first spend
that also creates the wallet. The paymaster in the tests (`MockTokenPaymaster`) is a stand-in.

## 7. What the chain enforces and what the app enforces

| Rule | Where |
|---|---|
| Only the owner changes the owner, passkeys or the code | contract |
| Nobody but the one-time key can spend a one-time wallet | contract |
| The Vault sends only to the user's own Primaries | **app policy.** A chain rule would need the Primaries listed on chain, which publishes the link |
| Only Primaries pay into the Vault | **cannot be enforced.** Anyone can send to any address |

## 8. What this hides, and what it does not

- No single address for the Vault, no list of Vault addresses to look up, and (with no
  announcements) nothing that marks them as XAO payments.
- It does not hide the path Primary -> one-time wallet -> inbox wallet -> Primary. Someone who watches
  amounts and times can match those hops. A mixer or privacy pool in front of the one-time wallets
  is the later fix; nothing here has to change for it, because a one-time wallet accepts money
  from anywhere. That needs legal advice first.
- Never reuse an ephemeral key. The same key gives the same address.

## 9. Other chains

The seed phrase and the wallet code are separate parts. The seed phrase and its key tree do not depend on any chain: every chain gets its own accounts from the same seed under its own coin type (this spec uses `60'` for EVM and leaves the rest free). The wallet code does depend on the chain: `XaoWallet` runs only on EVM chains, so a chain such as Solana needs its own wallet code, built and reviewed on its own, with its own way of doing passkeys, one-time addresses and paying fees in a token. Phase 2 is Base only. On other EVM chains the same wallet can be deployed again, and it gets the same address if the factory and the passkey verifier are deployed through a deterministic deployer (decide this before the first mainnet deployment); the passkey check costs about three times more on a chain without the P-256 precompile. A person's identity in XAO should not be tied to one chain's address, so new work should not add more places where "the person" means "one EVM address".

## 10. Open items

**Answered on Base Sepolia** (`scripts/bundlerTest.js`, Pimlico's public bundler and ERC-20 paymaster, EntryPoint v0.8,
real Base Sepolia USDC, 16 checks passed):

- A wallet that is not deployed yet can pay its first operation in USDC, with the `approve` for the paymaster inside that
  same operation. No change to the wallet is needed. First operation (wallet creation and a transfer): about 0.0037 USDC.
- The bundler accepts the passkey check during validation, including for the first operation of a new wallet.
- It refuses a passkey-signed call to an owner-only function (AA24) and a creation with an approval the owner did not sign (AA13).

**Still open:**

- The passkey signatures in that test come from a software authenticator that builds the WebAuthn message the way a browser does.
  A real phone passkey through a browser has not been tried (that is app work).
- Only Pimlico was tried. Alchemy as a second provider, and running our own bundler, were not.
- The public endpoint limits requests quickly; the app needs an API key.
- Outside review of the wallet and this scheme.
