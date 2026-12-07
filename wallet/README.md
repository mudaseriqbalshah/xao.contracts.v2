# XAO wallet contracts (Phase 2G)

The smart account behind every XAO wallet. It has its own Hardhat project because
it needs OpenZeppelin 5.7 and compiler 0.8.26; the contracts in the parent folder
stay on 0.8.20 and OpenZeppelin 5.4 exactly as deployed.

```
cd wallet
npm install          # OpenZeppelin 5.7 only; Hardhat comes from the parent folder
npx hardhat test     # the first run reads the real EntryPoint v0.8 code from Base Sepolia, then works offline
```

## What is here

| Contract | Role |
|---|---|
| `XaoWallet` | The account. One owner (the seed-derived key) and up to 10 passkeys (one per device). |
| `XaoWalletFactory` | Creates wallets at a fixed address per (owner, index). No admin. |
| `XaoPasskeyVerifier` | OpenZeppelin's WebAuthn verifier, deployed once and shared. |
| `MockTokenPaymaster` (tests only) | Stand-in for a USDC token paymaster. |

Step 3 (more Primaries, the Vault, one-time addresses) is in `lib/` and `docs/STEP3-SPEC.md`.
Step 4 (a person's wallet acting for a Mini-Org, NFTs for the Mini-Org) is in `docs/STEP4-SPEC.md`. Its test, `test/MiniOrgWithWallet.test.js`, loads the main project's compiled contracts, so run `npx hardhat compile` in the parent folder first.
Step 5 (automatic money sharing, `EarningsSplitter` in the main contracts project) is in `docs/STEP5-SPEC.md`.
For an outside reviewer: start with `docs/REVIEW-PACK.md`.
A local rehearsal of the whole money flow (two Mini-Orgs, a show, the member's agreement, sharing, an NFT) is `../scripts/flowWallet.js`: `npx hardhat run scripts/flowWallet.js` in the parent folder. It refuses to run on a live network.
Deployment of the wallet work: `../scripts/deployWallet.js` (reads the Phase 2 record, deploys the new Mini-Org, agreement and sharing contracts, and the wallet factory and passkey verifier through the deterministic deployer so they get the same address on every chain). On a live network it does a dry run unless `CONFIRM_DEPLOY=yes`. The script builds both projects from the source every time, so an old build is never deployed.
The open question about a real bundler and a USDC paymaster is tested by `scripts/bundlerTest.js`: `npx hardhat run scripts/bundlerTest.js` rehearses it on the local chain with stand-ins (16 checks); `LIVE=yes CONFIRM_LIVE=yes node scripts/bundlerTest.js` sends real operations on Base Sepolia through Pimlico's bundler and USDC paymaster (the public endpoint needs no API key). The live part has not been run yet.
Fuzz and invariant tests (Foundry): see `../test/foundry/README.md`; the wallet's own are in `test/foundry/`, run with `forge test` in this folder.

## Rules

- The **owner** can do everything. Only the owner can change the owner, add or remove
  passkeys, or upgrade the wallet.
- A **passkey** can only sign `execute` (send, pay, call). It cannot reach the owner-only
  functions, not directly and not by having the wallet call itself.
- XAO has no role in a wallet: no admin, no recovery, no upgrade.
- The address depends only on the owner and an index, so it exists before deployment
  (setup is free) and can be found again from the seed phrase alone.
- First passkeys are installed at creation only with the owner's EIP-712 approval of that
  exact list, so nobody can deploy a wallet with their own passkey.
- EntryPoint v0.8 (`0x4337084D9E255Ff0702461CF8895CE9E3b5Ff108`), which more bundlers
  support than v0.9.
- Message signatures (ERC-1271) use ERC-7739, so a signature is good for one wallet only.
- Signature format: `uint16(signer length) || signer || signature`. A signer is 20 bytes
  (an address) or `verifier || key` (ERC-7913); for passkeys the key is `qx || qy`.

## Real on-chain code in the tests

The tests need three real contracts at their real addresses: the ERC-4337 EntryPoint v0.8, its SenderCreator and the
ERC-5564 Announcer. Their code is **not in this repository** (the EntryPoint is GPL code). `test/chainCode.js` reads it from
Base Sepolia the first time, checks it against a hash pinned in that file (a different code is an error), and keeps a copy in
`.chain-cache/` (not committed), so later runs work offline. `node scripts/prefetchChainCode.js` fills the cache ahead of time;
`CHAIN_CODE_RPC` points it at another Base Sepolia node.

## Not covered yet

- A real bundler and a real USDC token paymaster on Base Sepolia (passkey checks must be allowed
  in the bundler's validation rules, and the paymaster must serve a wallet that is not deployed yet).
- The outside security review (step 7). The contracts are on Base Sepolia only: see `docs/DEPLOYMENTS.md`.
