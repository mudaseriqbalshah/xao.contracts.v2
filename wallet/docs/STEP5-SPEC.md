# Step 5 spec: automatic money sharing

For the app team and reviewers. The contract is `contracts/agreements/EarningsSplitter.sol` (in the
main contracts project, not in `wallet/`); its tests are `test/EarningsSplitter.test.js`. The wallet
code is not changed by this step.

## 1. What it does

A show's escrow pays a wallet (the **payee**: a person's wallet, or a band's Mini-Org). The payee's
standing agreements say who else gets a part. `EarningsSplitter` takes those parts out of the payee's
wallet and sends them to the recipients. The payee keeps the rest. Nobody has to press a button for
each payment: anyone can call `distribute(payee, escrow)`.

## 2. How it knows what to share

- The escrow keeps a ledger, `earnedBy(payee, stream)` (IEarningsSource): what it paid the payee, by
  stream (Guarantee, TicketRevenue, ...). The splitter keeps `distributed[payee][escrow][stream]`, what
  it has already dealt with. Each call shares only the difference.
- Money the payee got from anywhere else (moved in by its owner, sent by a stranger) is not in the
  ledger, so it is never shared.
- Only escrows the official `ShowFactory` made are accepted (`isEscrow`).
- Each agreement gives every recipient except the payee `bps` of the new earnings of that stream.
  The payee's own split is ignored. If the agreements together give out more than the new earnings,
  later ones in the plan are cut down, so the payee is never asked for more than it earned. The rest,
  including rounding dust, stays with the payee.

## 3. The plan

| Part | Rule |
|---|---|
| Default agreements | `addAgreement` / `removeAgreement`. At most 20 active, 50 over the plan's life (removed ones stay for history), and at most 150 payments (see section 5a). The payee must be a party of the agreement. |
| Leave one out of one show | `excludeForShow(payee, escrow, agreement)`, only before the show starts. The agreement's other party does not need to agree; the event `AgreementExcluded` names them, for the app to tell them. |
| Fill-in for one show | `addFillIn(payee, escrow, agreement, edgeMetaHash)`, only before the show starts. The agreement must be linked to the show by an active `APPLIES_TO` edge in GraphRegistry (all parties of both ends confirmed). At most 10 per show and 50 payments per show. |
| Who may change the plan | The payee itself, or, if the payee is a Mini-Org, anyone with the owner or admin role there. Not treasurers or operators. A passkey of a person's wallet can do it, since it can call `execute`. |

## 4. Everything is judged at the show's start

`distribute` works only once the show has started (`showStartTime`). A default agreement counts for that
show if all of these are true:

1. it was in the plan at the start (`addedAt <= start`, and not removed at or before `start`),
2. it was not excluded for this show,
3. it was in effect at the start (`StandingAgreement.wasInEffectAt(start)`: it had become Active, the
   start is inside its effective window, and it had not ended).

A fill-in counts if it passes rule 3. An agreement that is both a default and a fill-in counts once.

So a member whose agreement ends after the show still gets their share, nobody can be added to a
show that already started, and plan changes affect only shows that have not started. An amendment
(superseding) ends the old agreement at that moment; the new one must be added to the plan.

`StandingAgreement` gained `activatedAt`, `endedAt` and `wasInEffectAt(t)` for this. It is a new
deployment: agreements made by the old deployment have no `wasInEffectAt`, and the splitter skips them.

## 5. Money safety

- The payee approves the splitter for the payout token (once). That allowance covers the whole balance,
  so the splitter is immutable, has no admin and no upgrade, and one call can move only the new
  earnings by the plan. It needs an outside review before real money.
- The splitter pulls the total from the payee in one `transferFrom` before it sends anything. If the
  payee has no allowance or not enough tokens, the whole call reverts and nothing is marked as shared;
  it can be tried again later. (If the escrow could not pay the payee because the token refused, the
  money is in the escrow's `unclaimed`, not in the wallet, so the payee must claim it first.)
- If a recipient's transfer fails (for example a token that blocks addresses), that amount is held
  for them in `unclaimed[token][recipient]` and they take it with `claim(token)`. Everyone else is paid.

## 5a. How much one call can pay (gas)

A *payment* is one split to one recipient (other than the payee) in one stream. `distribute` makes one
transfer per payment, so a plan that is too big could not finish inside one transaction and the show's
members would never be paid. The plan therefore limits payments, counted when an agreement is added
(an agreement's splits never change):

- default agreements: at most `MAX_PLAN_PAYMENTS` = 150 together (counting every stream, whether or not it earned),
- fill-ins of one show: at most `MAX_FILL_IN_PAYMENTS` = 50.

Because everything is judged at the show's start, the set of agreements for one show is always inside
the limits: at most 150 + 50 = 200 payments in one call.

Measured on the local chain (`test/EarningsSplitterGas.test.js`, new recipients, plain token): about
39,000 gas per payment plus about 170,000 fixed. The most one call can make (200 payments) is about
8.0 million gas, 47% of the 16,777,216 per-transaction cap (EIP-7825). That leaves room for a token that costs
twice as much as a plain one.

On Base Sepolia with the real test USDC, two `distribute` calls with 2 payments each used 275,403 and 292,219 gas
(the same plan on the local model: about 248,000). Putting the whole difference on the two payments gives about 61,000 gas
each, so 200 payments would be about 12.4 million, about 74% of the cap. That is an estimate from small calls, not a
measurement of a large one.

## 6. Not in this step

- Tour pay (`TourSettlementEscrow` has no `earnedBy`).
- Merch and bar sources (the interface is ready).
- The app: the allowance step, calling `distribute` after a payment, showing the `AgreementExcluded` notice.
- Deployment, and the outside security review.

## 7. Open items

- A measured large call with the real USDC (section 5a has only small ones).
- The splitter accepts any contract that names the payee as a party and answers `getStreamSplits`; it
  does not check that the agreement came from the official `StandingAgreementFactory`. Only the payee's
  own plan authority can add one, so a fake agreement can only hurt its own plan. An official-factory
  check would need a registry in the factory.
- Whether the keeper that calls `distribute` is the app, a service, or each recipient.
