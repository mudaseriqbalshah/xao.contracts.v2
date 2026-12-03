# Static analysis (Slither) — step 7b

Tool: Slither 0.11.6, run on the compiled output of both Hardhat projects, mocks and `node_modules`
left out. No contract code was changed because of it.

```
# main contracts project (parent folder)
slither . --hardhat-ignore-compile --filter-paths "node_modules|contracts/mocks|MockERC20|XAOETHDenver|ShowContract|EventContract|XAOTicket.sol|XAOTicketFactory"
# wallet project
cd wallet && slither . --hardhat-ignore-compile --filter-paths "node_modules|contracts/mocks"
```

Totals: wallet project 4 results (none above Low). Main project 462 results (8 High, 86 Medium, 221 Low,
138 Informational, 9 Optimization), most of them in older contracts and of the "low-level call" or
"timestamp" kind that the code uses on purpose.

## New contracts (wallet, factory, splitter, Mini-Org NFT code)

| Finding | Where | Verdict |
|---|---|---|
| High `uninitialized-state` on `_entries` and `_fillIns` | `EarningsSplitter` | False positive. They are mappings of arrays written with `push` (tested). |
| Medium `uninitialized-local` (`dup`, `n`, `total`, `count`) | `EarningsSplitter` | False positive. Zero is the intended start value. |
| Medium `incorrect-equality` on `activatedAt != 0` | `StandingAgreement.wasInEffectAt` | False positive. Zero means "never active"; it is a sentinel, not a balance check. |
| Low `reentrancy-benign` | `EarningsSplitter.distribute` (`unclaimed` written after the transfers) | Benign. The function is `nonReentrant` (tested with a token that calls back), and `distributed` is written before any transfer. |
| Low `reentrancy-events` | `MiniOrgWallet.transferERC721/1155`, `executeAsParty`, `MiniOrgFactory`, `XaoWalletFactory.createWallet` | Only the order of an event after an external call. Nothing is written after the call. Left as is. |
| Low `missing-zero-check` on `graphRegistry` | `MiniOrgWallet.initialize`, `MiniOrgFactory` | By design: the graph registry is optional. |
| Low `calls-loop`, Informational `low-level-calls` | splitter, Mini-Org | By design. Loops are bounded by the plan limits (150 payments, 50 fill-in payments, 20 splits per stream) and a failed call is handled. |
| Informational `assembly` | `XaoWallet._wallet()` | The ERC-7201 storage slot. Tested against the documented slot. |
| Informational `dead-code` | `XaoWallet._rawSignatureValidation` | Required override of the account base class (ERC-7739 uses it). Keep. |

## Older contracts: items for the outside reviewer

Slither marks these High. They are not changed by this phase and are listed so nobody has to find them again.

| Finding | Where | Note |
|---|---|---|
| `arbitrary-send-erc20` | `TourCoverage.pullFromGuarantor`, `TourSettlementEscrow._tryPull` | By design: the contract pulls from the **stored** guarantor or payer, only up to what they approved and hold, and never more than the shortfall. Anyone on the tour side, the beneficiary or the guarantor can trigger it. Same kind of trust as the splitter's allowance, so review them together. |
| `reentrancy-balance` (4 results) | `EventEscrow.continueRefunds` | The function is `nonReentrant`. It reads the escrow's balance inside a loop that pays out to each ticket holder. With a plain token (USDC) nothing can call back; with a token that has transfer hooks, other functions of the escrow are not guarded. The show's payout token is chosen when the show is made, so the escrow already trusts it. Worth a look. |

## Not covered by Slither

Business rules (who may do what), gas limits and the paymaster allowance question. Those are covered by the
tests, the gas measurement in `test/EarningsSplitterGas.test.js`, and the open items in the Step 3 and Step 5 specs.
