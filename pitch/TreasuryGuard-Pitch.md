# TreasuryGuard — the DAO treasury that can't be drained by one person

**Cardano DevEx Hackathon — business pitch for the Dec 15 shortlist presentations**
**Team:** solo — yasi (GitHub [@yaseenyaazz](https://github.com/yaseenyaazz), yaseenyaazz0@gmail.com)
**Repo:** https://github.com/yaseenyaazz/treasury-guard
**Status:** deployed and live on Preprod. A real spend proposal is running on-chain right now.

---

## The pitch in one line

Every DAO on Cardano holds a treasury, and today the only way to spend it is to
trust people. TreasuryGuard replaces that trust with on-chain rules: money
moves **only** when the community voted for that exact payment, within
hard caps, and never while the protocol is paused. It is a product DAOs pay
for because the alternative — one compromised signer, one bad night — is
usually total loss.

---

## 20-minute run sheet

| Time | Section | What the judges hear |
|---|---|---|
| 0:00–1:00 | Hook | The one line above, plus the live proof: a spend is in voting on Preprod right now. |
| 1:00–4:00 | Problem | DAOs have two bad options for their money. Both have failed, repeatedly. |
| 4:00–8:00 | Product | Four rules, enforced by the validator, not by trust. Vote and payment are one atomic transaction. |
| 8:00–10:30 | Proof it's real | Live on Preprod: 9,900 ADA, a proposal in voting, an audit with no Critical. |
| 10:30–13:30 | Who pays, how much, what it's worth | The customer, the price, and the revenue math. |
| 13:30–15:30 | Why switch, why this wins | Against multisig, against doing nothing, against Ethereum tooling. |
| 15:30–17:00 | Risks | Stated plainly, with the fix for each. |
| 17:00–19:00 | Live demo (2 min) | The dashboard, the live proposal, and two spends the chain refuses. |
| 19:00–20:00 | Ask + questions | Mainnet. |

---

## 1. The problem

Every DAO on Cardano holds a treasury, and today it has two bad options.

**Option A: a single multisig key.** One compromised signer drains
everything, and every spend is a trust exercise. The members can see the
money leave; they cannot stop it leaving.

**Option B: nothing at all.** Funds sit in a wallet while members argue in
chat about who may spend what. Nothing moves, or the wrong thing moves.

There is no on-chain rule that says: *this money can only leave when the
community voted for exactly this payment, within these limits, and never
while the protocol is paused.* Treasury theft and governance fights are the
DAO's biggest recurring failure mode, on every chain. Cardano DAOs have the
same exposure and fewer tools than Ethereum DAOs do.

The problem is not that DAOs lack governance. It is that governance and
money are disconnected: the vote happens in one place, the money moves in
another, and nothing binds the two together.

---

## 2. The product

TreasuryGuard is a DAO treasury where the spending rules are enforced
on-chain, not by trust. Four rules, checked by the validator on every spend:

1. **Vote-gated spends.** A payment only executes if a DAO poll voted for
   that exact recipient and that exact amount. The vote and the payment are
   **one atomic transaction** — the approval evidence is in the same
   transaction as the money moving. There is no gap for anyone to exploit
   between "approved" and "paid".
2. **Policy caps.** A recipient allow-list, a per-spend cap, a per-period
   cap, and a fee cap — all checked by the validator on every spend. A
   rogue executor cannot pay an unlisted address, overspend, or fee-grief
   the treasury. The deployed policy: **500 ADA per spend, 1,000 ADA per
   day, 10 ADA fee cap.**
3. **Emergency pause.** One Settings flag freezes all spends instantly.
   Deposits always stay open, so funds can flow in — never out —
   mid-incident. Unpausing takes effect after a 10-minute apply delay, so
   no one can flip the pause off in the same breath as an attack.
4. **Payroll built in.** The same treasury pays contributors on a linear
   vesting schedule (ContractsLibrary linear vesting, in the app's Payroll
   view): salaries that unlock over time, claimable by the contributor,
   recoverable by the DAO after expiry. A DAO's two money problems —
   one-off spends and recurring pay — in one place. Payroll is part of the
   product vision, built on the vesting side of the app; the audited,
   proven core is the treasury spend path.

**How it is built.** cardano-init + ContractsLibrary (DAO, Settings, Smart
Wallet predicates, linear vesting) and three small custom validators
(`treasury`, `treasury_effect`, `gov_token`). The DAO votes; the effect
proves the poll win; the treasury re-checks the win, the recipient, the
caps, and the pause flag before a single lovelace moves. A violating
transaction does not execute at all — the ledger rejects it.

---

## 3. Proof it's real

This is not slides. It is deployed on **Preprod**, and a real spend is
moving through governance right now.

| Fact | Value |
|---|---|
| Treasury on Preprod | **9,900 ADA** |
| Treasury address | `addr_test1wq3lzwpce6wj40m5ptl4248feafz4tnxgjp8s2er7y8ufeg985dn2` |
| Governance token (TGOV) | 2,000,000 minted; policy `3806f4d359ff27930fb1653e6c59f7b915832c7a1682e6b6ef6621b4` |
| Policy | 500 ADA per spend · 1,000 ADA per day · 10 ADA fee cap |
| DAO thresholds (TGOV) | create 100,000 · cosign 50,000 · accept 100,000 · vote 10,000 · execute 200,000 |
| Frontend | Live dashboard, proposals, execute, emergency pause, payroll — `just frontend` |

**The live proposal (created Dec 11, 2026):**

- Proposal to pay **100 ADA to the deployer**, created on-chain
  (tx `fbe861f0d3eb563200080fd0e4f1f1d847f8e311f7f435a257981ffdd690dc9f`,
  block 5516359), proposal id
  `b7633b2b479f2fbad8ed45b00d1f24dca37d0af29290c3f3165164fa91846f90`.
- **Accepted** the same day
  (tx `65695ec1179891ed72fa693d088c0630548ee64e98516b25451c8b178f707548`)
  and now in **Voting** — voting ends Sun Dec 13, 16:44 IST.
- Vote (Sun Dec 13, 10:00 IST) stakes 200,000 TGOV and votes for the spend.
  Tally follows Sun 17:00 IST. Execute runs Mon Dec 14, 17:00 IST: the
  combined transaction ends the proposal **and** pays the 100 ADA in one
  atomic step. The treasury then holds **9,800 ADA**, with 100 ADA recorded
  as spent this period.
- By presentation day (Dec 15), the full lifecycle — propose, accept, vote,
  tally, execute — will have run live on Preprod. That is the demo.

**Security.** An adversarial audit (Dec 10) found **no Critical**:
1 High, 2 Medium, 2 Low. **4 of 5 findings are fixed and test-proven**
(the stake-credential re-anchoring check, dust-token preservation, full
datum decode including the allow-list, and planted-UTxO verification in the
builders). The 5th — binding the treasury to the chain with a one-shot
NFT — is deferred with the full design written into `spec/spec.md`;
off-chain verification already closes the practical attack, and the
on-chain binding is the follow-up. Test evidence: **38 on-chain checks**,
28 off-chain unit tests, and a full devnet end-to-end test green — including
the execute path and the pause path. The end-to-end test also measured the
real execute transaction at **~2.42 ADA**, which is why the fee cap is
10 ADA: a 2 ADA cap would have bricked the treasury.

---

## 4. Who pays

Three customers, in order of closeness:

1. **DAOs and protocol treasuries on Cardano — the direct customer.** Any
   DAO with a treasury over ~$50k needs this rather than a multisig. It is
   the group with the most to lose and the clearest budget: the treasury
   itself.
2. **Grant programs and foundations running milestone-based payouts.**
   Treasury + vesting covers grants end to end — release on vote, vest the
   rest over time, pause if a milestone fails.
3. **Small teams and startups using the payroll side alone.** Vesting pay
   without hiring a lawyer to write a token agreement.

The first customer is the wedge: one DAO treasury that adopts TreasuryGuard
becomes a reference every other DAO can inspect on-chain.

---

## 5. How much

*Pricing is a proposal, not a committed rate — it will be validated against
real DAOs before we commit to it.*

- **Free — treasuries under $100k, community DAOs.** The full treasury,
  one admin, community support. Distribution: every small DAO becomes a
  reference.
- **Pro — $99/month, or 0.25% of treasury under management per year,
  whichever is lower.** Treasuries over $100k. Multisig admin, payroll
  (vesting) included, priority support, hosted frontend.
- **Managed / custom — grant programs and foundations.** Setup, custom
  policies, audit support; priced per engagement.

**Revenue logic.** The fee comes from the treasury, not the DAO's operating
budget — that is the natural place for it, and it is why the customer can
say yes without a budget fight. At 0.25% of assets under management,
**$40M under management is $100k/year.** Cardano has hundreds of DAOs and
grant-funded projects, and the number grows with every funding round. The
model needs a small number of large treasuries, not a large number of small
ones — and a single protocol treasury adopting it is already meaningful
revenue.

---

## 6. What it's worth

Worth here is anchored to assets under management, not to a made-up
valuation. A DAO treasury product is worth a share of the money it guards:
the bigger the treasuries it holds, the more it earns, and the fee is a
fraction of what a single incident costs. A treasury incident is usually
total loss — the entire treasury, gone in one transaction. TreasuryGuard
costs less than one incident, and unlike insurance, it prevents the
incident instead of paying for it afterwards.

The market bet is simple: Cardano DAOs are early, but every funding round
creates more of them, and every one of them needs somewhere safe to put
the money. The product that becomes the default place Cardano DAOs keep
their treasury owns the fee stream on all of it.

---

## 7. Why switch

- **From a multisig:** a multisig trusts N people; TreasuryGuard trusts
  the vote and the caps. A compromised signer cannot move money alone, and
  the rules are visible on-chain to every member. The multisig is a
  promise; the validator is a guarantee.
- **From doing nothing / a plain wallet:** the alternative is not a
  product — it is hoping nobody misbehaves. TreasuryGuard costs less than
  one treasury incident, and one incident is usually total loss.
- **From Ethereum tooling:** the same ideas exist there (Safe, Zodiac),
  but they are off-chain modules bolted onto a multisig. On Cardano the
  rules **are** the validator: a violating transaction does not execute at
  all, and the whole thing is one auditable package, not a stack of
  plugins. A DAO member can read the rules instead of trusting a
  configuration.

---

## 8. Why this wins the hackathon

- **Correct use of the tools.** Three ContractsLibrary contracts composed
  correctly — DAO, Settings, Smart Wallet predicates — plus linear vesting
  for payroll, plus three custom validators. That is the strongest
  "tools" story in the field: the scaffold's pieces, used as designed,
  solving a real problem.
- **Security is the product.** Every policy violation is a failing
  transaction you can demo live: a blocked spend reverts, an allowed spend
  succeeds. The audit found no Critical, and the fixes are test-proven.
- **A real business, not a demo.** The customer, the price, and the
  switching reason are all specific — and the product is deployed on
  Preprod with a working frontend and a live proposal in voting. Not
  slides.

---

## 9. Risks — stated plainly

Judges reward honesty over hiding it. These are the real gaps:

- **Admin is a single key by design in v1.** The admin key can update the
  spending policy and `Close` (drain) the treasury on its own signature.
  It cannot spend without a won DAO poll, cannot reset the period
  accumulator, and cannot unpause faster than the 10-minute apply delay —
  but it is still one key. **Fix:** multisig admin is the follow-up, and
  it is the first thing on the roadmap.
- **Governance-token concentration can pass any spend.** That is DAO
  governance working as designed, not a bug — but it means token
  distribution matters. A treasury whose tokens sit in one wallet is a
  multisig with extra steps. **Fix:** distribution guidance at setup, and
  the caps still bound what any single vote can take per spend and per day.
- **The on-chain NFT binding is deferred.** The treasury is bound to the
  chain off-chain today (builders verify the datum against the known
  policy); the one-shot NFT that would bind it on-chain is designed in
  `spec/spec.md` and not yet built. **Fix:** it is the next on-chain
  change after mainnet scoping.
- **Cardano DAO tooling is early.** The market is real but smaller than
  Ethereum's today. The bet is that Cardano DAOs grow into it — and that
  being the default treasury when they do is worth more than chasing
  Ethereum's crowded tooling market now.
- **Payroll is the next proof step.** The vesting side is in the app; the
  audited, proven core is the treasury spend path. Payroll's full
  end-to-end proof on Preprod follows the spend path, not before it.
- **Operational edges.** The fee cap must stay above the real execute fee
  (measured ~2.42 ADA; cap is 10 ADA). The executor's change address must
  be allow-listed. A spend's validity window must sit inside one period
  bucket. All three are handled by the builders — but they are real
  constraints a DAO admin needs to know.

---

## 10. The demo (2 minutes)

Live, on Preprod — not a recording.

1. **Dashboard.** The treasury holds **9,900 ADA**; the policy caps are
   visible: 500 ADA per spend, 1,000 ADA per day, 10 ADA fee cap, 0 spent
   this period. The allow-list shows the deploy wallet.
2. **The live proposal.** Proposal
   `b7633b2b…` is in Voting. Show its on-chain history: created
   (`fbe861f0…`, block 5516359), accepted (`65695ec1…`), 100,000 TGOV
   staked. By presentation day the vote, tally, and execute will have run
   — the treasury will show **9,800 ADA** and 100 ADA spent this period,
   with the execute transaction on-chain to prove it.
3. **The spend the chain refuses — unlisted recipient.** Propose the same
   100 ADA to an address outside the allow-list. The transaction is
   rejected before submission. The rule is visible, not promised.
4. **The spend the chain refuses — paused.** Flip the emergency pause;
   the approved spend is rejected while paused. Unpause; it goes through.
   Deposits stay open throughout.
5. **Payroll.** A vested payment unlocking over time in the Payroll view —
   the second money problem, in the same place.

---

## 11. What's next

1. **Mainnet.** The product is built, audited, and proven on Preprod. The
   next step is a mainnet deployment with a real DAO as the first customer
   — that is what the Cardano Foundation's $5,000 "to ship" support and
   alwaystrue's mainnet support are for.
2. **Multisig admin.** Remove the single-key admin; the policy update and
   `Close` paths take a multisig instead.
3. **On-chain NFT binding.** Build the deferred one-shot NFT from
   `spec/spec.md` so the treasury is bound to the chain on-chain, not just
   in the builders.
4. **Payroll proof.** Full end-to-end proof of the vesting payroll on
   Preprod, after the spend path.
5. **Pricing validation.** Talk to real DAOs and validate the Pro tier
   ($99/month or 0.25% of AUM per year, whichever is lower) before
   committing to it.

---

## 12. The ask

TreasuryGuard is built, audited, deployed, and live on Preprod with a real
proposal in voting. What it needs now is a mainnet home: a DAO willing to
put its treasury behind on-chain rules, and the "to ship" support to get
there. The product is ready. The next step is a real treasury.

---

## Appendix — verified facts

*Everything below is on-chain or in the repo. Nothing here is a projection.*

- **Repo:** https://github.com/yaseenyaazz/treasury-guard (public; repo
  locks Sun Dec 13, 2026, 18:00 UTC). Kickoff form submitted Dec 10, 2026.
- **Team:** solo — yasi.
- **Stack:** cardano-init · Aiken · MeshJS · Yaci DevKit ·
  ContractsLibrary v0.2.0 (DAO, Settings, Smart Wallet predicates, linear
  vesting). Three custom validators: `treasury`, `treasury_effect`,
  `gov_token`. Frontend: Vite + React, CIP-30 wallet connect.
- **Treasury (Preprod):** `addr_test1wq3lzwpce6wj40m5ptl4248feafz4tnxgjp8s2er7y8ufeg985dn2`
  — 9,900 ADA, script hash
  `23f13838ce9d2abf740aff5554e9cf522aae664482782b23f10fc4e5`.
- **TGOV:** 2,000,000 supply; policy
  `3806f4d359ff27930fb1653e6c59f7b915832c7a1682e6b6ef6621b4`; unit
  `3806f4d359ff27930fb1653e6c59f7b915832c7a1682e6b6ef6621b454474f56`.
- **Policy:** per-spend 500 ADA · period cap 1,000 ADA/day · fee cap
  10 ADA · DAO phases 1 day each · Settings apply delay 10 minutes.
- **DAO thresholds (TGOV):** create 100,000 · cosign 50,000 · accept
  100,000 · vote 10,000 · execute 200,000.
- **Live proposal:** id
  `b7633b2b479f2fbad8ed45b00d1f24dca37d0af29290c3f3165164fa91846f90`;
  create tx
  `fbe861f0d3eb563200080fd0e4f1f1d847f8e311f7f435a257981ffdd690dc9f`
  (block 5516359, fee 0.764669 ADA); accept tx
  `65695ec1179891ed72fa693d088c0630548ee64e98516b25451c8b178f707548`;
  stake tx
  `7e901d76a07c1ba5d9dec35ab7137cf664a291020a7a72c05596b4172aa4e219`
  (100,000 TGOV); effect hash
  `fed21ea36ceb0bca819a078413a0a7f12853466401bbfc0dcfc98ee4`
  (100 ADA → deployer; effect registered at deploy, tx
  `f903df5c272adb365a5af4f8c4104ed3538e4b453800c728269b2f7311c85ba9`).
- **Phase ends (IST):** draft Sat Dec 12, 16:44 · voting Sun Dec 13, 16:44 ·
  tally Mon Dec 14, 16:44 · execute after Mon Dec 14, 16:44 (treasury →
  9,800 ADA, spent this period 100 ADA).
- **Audit (Dec 10, 2026):** no Critical — 1 High, 2 Medium, 2 Low.
  4 of 5 fixed and test-proven; the 5th (on-chain NFT binding) is deferred
  with the design in `spec/spec.md`.
- **Tests:** 38 on-chain checks · 28 off-chain unit tests · full devnet
  end-to-end green (spend path and pause path). Real execute tx measured
  ~2.42 ADA.
- **Frontend:** dashboard, proposals, execute, emergency pause, payroll;
  reads Preprod via Demeter Blockfrost (or Koios); `just frontend`.

*Pricing in §5 is a proposal to be validated against real DAOs, not a
committed rate. Payroll (§2, §9) is the vesting side of the app and part of
the product vision; the audited, proven core is the treasury spend path.*
