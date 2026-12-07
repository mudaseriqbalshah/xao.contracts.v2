# Deployments of the wallet work

## Base Sepolia (testnet, chain 84532)

Deployed with `scripts/deployWallet.js` from commit `68d1ada`. Nothing is verified on an explorer (on purpose). Testnet only:
nothing is on mainnet, and nothing here has had an outside security review.

| Contract | Address |
|---|---|
| XaoWalletFactory (deterministic) | `0x029eE58D7e97073014a63D8b9d5dCa262FD04806` |
| XaoWallet implementation (created by the factory) | `0x0efdc221d954F98DF5e4F5C8424751B32d8B5042` |
| XaoPasskeyVerifier (deterministic) | `0xB366058eCf184Cc5bd69AD1EFA77DD4C1a5a8125` |
| EarningsSplitter | `0xb6BEa372618eBfd0F7D6feDc16543080677DEfb3` |
| StandingAgreementFactory (new) | `0xa8c389d5FA17064d8eB89061310CDe94316e388B` |
| StandingAgreement implementation (new) | `0x0f9cd4290408C88226fA1Beff9205963a6C84137` |
| MiniOrgFactory (new) | `0x74772A8b79D3D450ADD30c302BD059a11173016b` |
| MiniOrgWallet implementation (new) | `0x70465648ff1B5BDF3724775F894193F417be776A` |

Reused from the Phase 2 deployment: GraphRegistry `0x735d9fC5D1aF78D64f997533245242298AcfC0f0`, ShowFactory
`0x1c4A558D39C87651B09DA82fD3FDFBDA29ee7105`, MiniOrgGrant implementation `0x450a4C3aD743F5872229e636e7F25609EC9B3fC1`.

### Run on this deployment

- `wallet/scripts/bundlerTest.js` (live): 16 of 16. Wallet creation, passkey signing and USDC fees through Pimlico.
- `scripts/flowWallet.js` (live): 21 of 21. Two Mini-Orgs, four shows with the real ShowFactory and test USDC, the sharing plan,
  a member left out of a show, a member leaving after a show started, an NFT held and sent. The plan limit is checked locally only.

Mini-Orgs and standing agreements made by the old factories keep the old code (no NFTs, no `wasInEffectAt`); the app has to use
the new factories. The two deterministic addresses come out the same on another EVM chain only when deployed from the same build.
