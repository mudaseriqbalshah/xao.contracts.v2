# Fuzz and invariant tests (Foundry)

Hardhat is the main test tool here. These tests add something Hardhat tests do not: a handler does thousands
of random actions in a random order, and after each one a set of rules ("invariants") must still hold.

One-time setup (the library is not committed):

```
forge install foundry-rs/forge-std --no-git
```

Run:

```
forge test                       # main contracts project (this folder)
cd wallet && forge test          # the wallet
```

| File | What must always hold |
|---|---|
| `EarningsSplitter.invariant.t.sol` | Nothing leaves the payee beyond what the escrow said it earned; the splitter's ledger never runs ahead of the escrow and never goes down; no token is created or lost; the splitter holds exactly what is unclaimed; the plan stays inside its limits; a funded, started show can always be shared. Money moved in by the payee, refusals by the token, allowance on and off, and anyone calling `distribute` or `claim` are all part of the random actions. |
| `MiniOrg.invariant.t.sol` | After the bootstrap there is always an owner grant and somebody holds the owner role; the bootstrap ends with the first owner and the bootstrap admin then has no power; only owners add or end owner grants; the last owner grant cannot be ended; the grant list stays consistent. |
| `wallet/test/foundry/XaoWallet.invariant.t.sol` | Only the owner (or the EntryPoint) changes the owner, the passkeys or the code, never the wallet itself or a stranger; at most ten passkeys; the owner is never also a passkey; the owner is always a valid signer. |

Not covered here: the 4337 operation path with a real EntryPoint, passkey signatures and the paymaster
(covered by the Hardhat tests in `wallet/test`), and the 50-grant limit of a Mini-Org (random runs are too short
to reach it; the Hardhat test `the grant limit` does).

Checked by breaking the contracts on purpose: every break listed in the commit message was caught by an invariant.
