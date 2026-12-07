# Review pack: XAO wallet, automatic money sharing, Mini-Org NFTs

For an outside security reviewer. Phase 2G, branch `feat/phase-2` of `xao.contracts.v2`.
It is deployed on Base Sepolia only (`DEPLOYMENTS.md`), not on mainnet. Nothing has had an outside review.

How to use this pack: section 1 says what is in scope, section 2 what each part is allowed to do, section 3
what it trusts, section 4 what the tests claim and how they were checked, section 5 what we already know is
open, section 6 where we would look first if we were you. Section 7 is how to run everything.

## 1. Scope

| Part | Files | Lines | Runtime size | Why it matters |
|---|---|---|---|---|
| **Tier 1: holds or moves user money, cannot be upgraded by XAO** | | | | |
| XaoWallet (smart account) | `wallet/contracts/XaoWallet.sol` | 215 | 10,530 B | Holds a user's tokens and NFTs. UUPS, upgradable by its owner only. |
| XaoWalletFactory | `wallet/contracts/XaoWalletFactory.sol` | 75 | 4,215 B | Creates wallets at a fixed address; no admin. |
| XaoPasskeyVerifier | `wallet/contracts/XaoPasskeyVerifier.sol` | 9 | | OpenZeppelin's WebAuthn verifier, unchanged. |
| EarningsSplitter | `contracts/agreements/EarningsSplitter.sol` | 402 | 11,846 B | Moves tokens out of a payee's wallet through an allowance. Immutable, no admin. |
| MiniOrgWallet (+ Grant, Factory) | `contracts/miniorg/*.sol` | 325 + 174 + 104 | 10,154 B (wallet) | Holds an organisation's tokens and NFTs. New this phase: NFT receive/send. |
| **Tier 1 additions to an older contract** | | | | |
| StandingAgreement | `contracts/agreements/StandingAgreement.sol` | 295 | 9,805 B | Added `activatedAt`, `endedAt`, `wasInEffectAt(t)`. |
| **Off-chain code that decides keys** | | | | |
| Seed to keys, one-time addresses | `wallet/lib/keys.js`, `wallet/lib/stealth.js` | 80 + 158 | | A wrong derivation cannot be fixed after users exist. Spec: `STEP3-SPEC.md`. |
| **Tier 2: older Phase 2 contracts** | `contracts/{show,tour,graph,membership,perks,discounts,data,staking}/` | | | Not changed by this work. Whether they are in your scope is a decision for the project; section 5.3 lists what a static scan flagged. |

Settings. Wallet project: Solidity 0.8.26, viaIR, optimizer 200, EVM cancun, OpenZeppelin 5.7.0, tests run with the
`osaka` hardfork (it has the P-256 precompile Base has). Main project: Solidity 0.8.20, viaIR, optimizer 80 runs,
EVM paris, OpenZeppelin 5.4.0. Target chain: Base (and Base Sepolia for testing). Account abstraction: ERC-4337
EntryPoint v0.8 (`0x4337084D9E255Ff0702461CF8895CE9E3b5Ff108`).

Design documents, in the order to read them: `STEP3-SPEC.md` (wallet, Primaries, Vault, one-time addresses),
`STEP4-SPEC.md` (Mini-Org and the wallet, NFTs), `STEP5-SPEC.md` (automatic sharing, limits, gas),
`STATIC-ANALYSIS.md` (Slither triage), `README.md` (wallet rules in short).

## 2. Who can do what

### XaoWallet

| Actor | Can | Cannot |
|---|---|---|
| **Owner** (a key derived from the user's seed phrase; the stored `owner` bytes, an address or `verifier‖key`) | Everything: sign any operation, call the owner-only functions through an operation or from its own address, send `execute` directly from its own address (pays its own gas). | |
| **Passkey** (up to 10, one per device) | Sign operations whose call is `execute` (send, pay, call), and sign ERC-1271 messages. | Reach `setOwner`, `addPasskey`, `removePasskey` or an upgrade, directly or through `execute`: a call the wallet makes to itself is rejected. |
| **EntryPoint v0.8** | Run an operation the wallet validated; call the owner-only functions as part of an owner-signed operation. | Anything without a valid signature. |
| **Factory** | Install the first passkeys during creation, only when the owner signed an EIP-712 approval of that exact list. | Anything after creation (`addInitialPasskeys` is callable by it, but see 5.6). |
| **XAO** | Nothing. No admin, no recovery, no upgrade right, no pause. | |
| **Anyone** | Deploy a wallet for any (owner, index) (it comes out the same for everyone); send tokens or NFTs to it. | Choose its owner or install passkeys without the owner's approval. |

Signature format: `uint16(signer length) ‖ signer ‖ signature`. The signer must be the owner or a registered
passkey. ERC-1271 goes through ERC-7739 (each signature is bound to this one wallet).
The wallet address depends only on (owner, index), so it exists before deployment and can be found again from the seed.
Storage is in an ERC-7201 namespace (`xao.storage.XaoWallet`); a test pins the slot.

### EarningsSplitter

| Actor | Can | Cannot |
|---|---|---|
| **Payee** (a person's wallet or a Mini-Org) or, for a Mini-Org, **anyone it gives the owner or admin role** | Change the payee's plan: add/remove agreements, leave one out of a show that has not started, add a fill-in. | Change a show that has started. |
| **Anyone** | Call `distribute(payee, escrow)` after the show starts; call `claim` for themselves. | Make it share anything the escrow did not record as earned by the payee, share twice, or choose the recipients. |
| **Recipient** | `claim(token)` what was held for them. | |
| **XAO** | Nothing. Immutable, no admin, no upgrade. | |

The payee must have approved the splitter for the payout token. That is the trust step (see 3 and 5.2).

### MiniOrgWallet

Owner: manages owner grants and the treasury pointer, moves tokens/NFTs, acts as the org. Admin: manages all
other grants, acts as the org. Treasurer: moves tokens and NFTs when the org holds its own funds. Operator: acts as
the org towards contracts it is a party of (`executeAsParty`), cannot move tokens or create allowances. Member: a
role only other contracts read. The last owner grant cannot be ended. Bootstrap admins attach the first grants and
lose all power the moment the first owner grant is attached. Details in the contract header and `STEP4-SPEC.md`.

## 3. What this code trusts

| Trusted | What happens if it misbehaves |
|---|---|
| The seed phrase and the owner key derived from it. | It is the root of everything. Whoever has it controls the wallet; there is no recovery by design. |
| OpenZeppelin 5.7.0 (Account, ERC7821, ERC7739, ERC7913, WebAuthn verifier, UUPS) and 5.4.0 in the main project. | We did not re-audit it. The WebAuthn verifier is used unchanged. |
| The ERC-4337 EntryPoint v0.8 at the canonical address. | Our tests install its real runtime code from Base Sepolia. |
| The P-256 precompile (RIP-7212 / `0x100`) on Base. | Used by the passkey check (about 6,900 gas on Base). On a chain without it the check falls back to Solidity at about 3× the cost. |
| Bundlers and paymasters (third parties). | They can censor or delay, not move funds. Tested with Pimlico on Base Sepolia only (5.1). The owner can always send from its own address if bundlers are down (tested). |
| The payout token (USDC). | A token that blocks addresses is handled (the share is held, not lost). A token with transfer hooks is only partly covered (5.3). |
| `ShowFactory.isEscrow` and `EventEscrow.earnedBy` (the splitter believes them). | If an official escrow overstated what a payee earned, the splitter would share more than was paid. It never shares more than the escrow's ledger says. |
| `GraphRegistry` (for fill-ins). | An active `APPLIES_TO` edge means all parties of both ends confirmed it. |
| `StandingAgreement` contracts (the splitter reads their splits). | It does **not** check that an agreement came from the official factory (5.4). |

## 4. What we claim, and the evidence

Claims, in the form of rules that should always hold:

- **Wallet:** only the owner (or the EntryPoint acting on the owner's signature) changes the owner, the passkeys or the code; a passkey cannot, directly or through `execute`; at most ten passkeys; the owner is never also a passkey; the owner is always a valid signer; the factory installs passkeys only with the owner's approval of that exact list.
- **Splitter:** nothing leaves the payee beyond what the escrow recorded as earned by it; each earned unit is dealt with once (`distributed` only goes up and never passes the escrow's number); money the payee received any other way is never shared; no token is created or lost, and the splitter holds exactly what is unclaimed; plan changes affect only shows that have not started; everything is judged at the show's start time; the plan limits keep one call inside one transaction; a funded, started show can always be shared.
- **Mini-Org:** after the bootstrap there is always an owner grant; only owners add or end owner grants; the grant list is consistent; NFTs and tokens leave only through treasurers and owners.

Evidence (all run from the repository; commands in section 7):

| What | Result |
|---|---|
| Main project, Hardhat | 821 tests pass in the Phase 2 suites. 23 more fail in old files (`ShowContract`, `EventContract`, `XAOTicket`) and 16 in `XAOETHDenver`; they fail the same way without this work. |
| Wallet project, Hardhat | 56 tests pass, including a real wallet with a passkey acting for a Mini-Org, the owner moving funds with no bundler, upgrade, signature rejection cases. |
| Fuzz and invariant tests (Foundry) | 7 splitter, 7 Mini-Org and 5 wallet invariants hold over 128 runs of 80 random calls each. |
| Mutation checks (we break the code on purpose and expect a test to fail) | Wallet and factory 30 of 30; wallet library 27 of 27; splitter unit tests 39 of 42 on the first round (the 3 left do not change behaviour), then 12 more on the plan limits and the reentrancy guard (all caught except the guard on `claim`, which cannot be exploited); Mini-Org NFT code 8 of 8; the invariants caught 15 distinct breaks (3 splitter, 5 Mini-Org, 7 wallet). Two other breaks (the 50-grant limit, and sharing from the running total instead of the new part) are caught by Hardhat tests, not by the invariants. This process found 3 weak invariants and 2 gaps in the unit tests, all fixed. |
| Static analysis (Slither 0.11.6) | `STATIC-ANALYSIS.md`: no real finding in the new code. |
| Gas | `test/EarningsSplitterGas.test.js`: about 39,000 gas per payment; the plan limit allows at most 200 payments in one call, about 8.0M gas, 47% of the 16.78M per-transaction cap. Measured with a plain test token. |
| Coverage (Istanbul) | New contracts: all functions and almost all lines; the remaining branches are noted in `STATIC-ANALYSIS.md` or are equivalent. Run before the last tests were added. |

## 5. Known open items

### 5.1 Tested with the real thing, and what is not

Tested on Base Sepolia with Pimlico's public bundler and ERC-20 paymaster (`wallet/scripts/bundlerTest.js`, 16 checks): a
not-yet-deployed wallet pays its first operation in USDC with the `approve` inside it; a passkey signs a new wallet's first
operation and later ones; a passkey cannot reach the owner-only functions; a forged passkey approval is refused.

Not tested:

1. **A real phone passkey through a browser** (the test builds the WebAuthn message in software).
2. **Other providers** (Alchemy, our own bundler). The public endpoint is heavily rate limited.
3. **A large `distribute` with the real USDC.** Small calls on Base Sepolia used 275,000 to 292,000 gas for 2 payments; extrapolated,
   the most one call can make (200 payments) is about 12.4M gas, 74% of the per-transaction cap (`STEP5-SPEC.md`, 5a).

### 5.2 Design decisions that carry risk

1. **The splitter works through an allowance on the payee's wallet.** The allowance covers the whole balance. One call can
   move only the new earnings by the plan, but a bug in the splitter would be a bug against every payee that approved it.
   It is immutable, so a fix means a new contract and new approvals.
2. **No recovery.** Seed loss plus the loss of every device means the funds are gone. The owner key is a single point.
3. **The owner can upgrade its own wallet** (UUPS, owner only). A compromised owner key can replace the code.
4. **Signed passkey approval has no expiry.** At creation the owner signs the exact passkey list for a wallet address.
   Until the wallet is deployed, anyone holding that signature can deploy it with those passkeys (and only those). Once deployed it does nothing.
5. **Ephemeral keys must not be reused** in the one-time address scheme (the same key gives the same address).
6. **"The Vault only sends to your own Primaries" is app policy**, not enforced on chain (it cannot be without publishing the link).

### 5.3 Older contracts (not changed here)

Listed in `STATIC-ANALYSIS.md`: `TourCoverage.pullFromGuarantor` and `TourSettlementEscrow._tryPull` pull from a stored
payer through an allowance (same kind of trust as the splitter); `EventEscrow.continueRefunds` is `nonReentrant` but its
other functions are not guarded against a payout token with hooks.

### 5.4 Smaller points

- The splitter accepts any contract that names the payee as a party and answers `getStreamSplits`; only the payee's plan authority can add one, so a fake agreement can only harm its own plan. An official-factory check needs a registry in the factory.
- Agreements made by the old `StandingAgreement` deployment have no `wasInEffectAt`; the splitter skips them. The new fields need a new deployment.
- `claim` carries `nonReentrant` that cannot be exercised (the balance is zeroed first); harmless.
- A distribution with `start == 0` reverts; a show factory never produces that, the check is defensive.
- Mini-Org does not accept plain ETH and has no ERC-1271 (nothing needs it yet; adding it means a new implementation, and replay protection like ERC-7739).
- The Mini-Org uses a new implementation and a new factory for the NFT code; orgs from the old factory keep the old code.

### 5.5 Repository and process

- `hardhat.config.js` contains a hardcoded fallback explorer API key (the Basescan key, not a signing key). It should be rotated and the fallback removed; the repository is public.
- The EntryPoint (GPL) is not kept in the repository any more: the tests read it from Base Sepolia, check it against a pinned hash and cache it (`wallet/test/chainCode.js`). A copy of that code is still in the git history of this public repository, from before this change.
- Deployment is not decided: the factory and the passkey verifier should go through a deterministic deployer so the wallet has the same address on every EVM chain, and this must be settled before the first mainnet deployment.
- `scripts/deployWallet.js` has deployed the contracts on Base Sepolia (`DEPLOYMENTS.md`). Nothing is on mainnet. No contract is verified on an explorer (on purpose).

### 5.6 A point to check first

The factory calls `addInitialPasskeys` on a wallet it just created, and `addInitialPasskeys` accepts only the factory. The factory passes the list it checked against the owner's approval. We believe there is no path where the factory installs a different list; please confirm.

## 6. Where we would look first

1. `XaoWallet._validateUserOp` and `_checkSignature`: the passkey restriction is a check on the first four bytes of `callData` against `execute`'s selector. Is there any way for a passkey-signed operation to reach a management function (a nested batch, a call to itself, delegatecall in a batch, a changed `executionMode`)? Our tests try the batch-self-call and upgrade paths; we have not tried everything the ERC-7821 modes allow.
2. The signer parsing: `uint16` length, `signer[2:end]`, the owner compared by `keccak256` against stored bytes, ERC-7913 with a verifier that has code. Any way to make a malformed signer validate?
3. `XaoWalletFactory`: CREATE2 address (proxy bytecode and init data), the approval digest, replay of an approval for another wallet or chain (the wallet address is in the digest; the chain is in the EIP-712 domain).
4. `EarningsSplitter.distribute`: the order of state changes against external calls; the arithmetic in the cap and rounding; `wasInEffectAt` against `startTime` edges (`<` versus `<=`); the plan limit accounting when entries are removed.
5. The Mini-Org `executeAsParty` rule (only contracts that name the org as a party) and `isGraphOperator`.
6. `wallet/lib/stealth.js`: the view tag, the scalar rejection (0 or ≥ curve order), the scheme id, and that a scanning service with only the view key can find wallets but cannot spend.

## 7. Running everything

```
# main contracts project (this folder)
npm install
npx hardhat compile
npx hardhat test test/EarningsSplitter.test.js test/StandingAgreement.test.js test/MiniOrg.test.js test/MiniOrgFlow.test.js
npx hardhat test                    # all; old files fail as described above
forge install foundry-rs/forge-std --no-git && forge test     # invariants (needs Foundry)

# wallet project
cd wallet && npm install
npx hardhat test                    # needs `npx hardhat compile` in the parent folder first
forge test                          # invariants
```

Slither: see the command at the top of `STATIC-ANALYSIS.md`.

Commits of this work, oldest first: `2d03a44` core wallet and factory, `eb9c7d7` owner moves funds without a bundler,
`fb3ecba` Primaries, Vault and one-time addresses, `794d129` splitter, `1227e72` Mini-Org NFTs and real-wallet test,
`b86e2ad` plan limits, `8303c3d` static analysis, `befc170` invariant tests.
