# TreasuryGuard — pitch outline

*Draft for the Dec 14 pitch prep / Dec 15 shortlist presentation. The full
pitch (and PDF, if not shortlisted) builds from this outline.*

## The problem

Every DAO on Cardano holds a treasury, and today it has two bad options:
a single multisig key (one compromised signer drains everything, and every
spend is a trust exercise) or nothing at all (funds sit in a wallet while
members argue in chat). There is no on-chain rule that says "this money can
only leave when the community voted for exactly this payment, within these
limits, and never while the protocol is paused." The result: treasury theft
and governance fights are the DAO's biggest recurring failure mode, on every
chain.

## The product

TreasuryGuard is a DAO treasury where the spending rules are enforced
on-chain, not by trust:

- **Vote-gated spends.** A payment only executes if a DAO poll voted for
  that exact recipient and amount. The vote and the payment are one atomic
  transaction — the approval evidence is in the same transaction as the
  money moving.
- **Policy caps.** Recipient allow-list, per-spend cap, per-period cap, and
  fee cap — all checked by the validator on every spend. A rogue executor
  cannot pay an unlisted address, overspend, or fee-grief the treasury.
- **Emergency pause.** One Settings flag freezes all spends instantly;
  deposits always stay open, so funds can flow in, never out, mid-incident.
- **Payroll built in.** The same treasury pays contributors on a linear
  vesting schedule (ContractsLibrary linear vesting) — salaries that unlock
  over time, claimable by the contributor, recoverable by the DAO after
  expiry. A DAO's two money problems — one-off spends and recurring pay —
  in one place.

Built with cardano-init + ContractsLibrary (DAO, Settings, Smart Wallet
predicates, linear vesting) and a custom treasury validator, proven by
38 on-chain checks and a full devnet end-to-end test.

## Who pays

- **DAOs and protocol treasuries** on Cardano — the direct customer. Any
  DAO with a treasury over ~$50k needs this rather than a multisig.
- **Grant programs and foundations** running milestone-based payouts
  (treasury + vesting covers grants end to end).
- **Small teams / startups** using the payroll side alone: vesting pay
  without hiring a lawyer to write a token agreement.

## How much

*Pricing is a proposal, not a committed rate — validate against real DAOs
before the pitch.*

- **Free tier:** treasuries under $100k, community DAOs — full treasury,
  one admin, community support. (Distribution: every small DAO becomes a
  reference.)
- **Pro — $99/month or 0.25% of treasury under management per year,
  whichever is lower:** treasuries over $100k, multisig admin, payroll
  (vesting) included, priority support, hosted frontend.
- **Managed / custom:** grant programs and foundations — setup, custom
  policies, audit support; priced per engagement.

Revenue logic: Cardano has hundreds of DAOs and grant-funded projects, and
the number grows with every funding round. At 0.25% of AUM, $40M under
management is $100k/year — and the treasury, not the DAO's operating
budget, is the natural place the fee comes from.

## Why switch

- **From a multisig:** a multisig trusts N people; TreasuryGuard trusts the
  vote and the caps. A compromised signer cannot move money alone, and the
  rules are visible on-chain to every member.
- **From doing nothing / a plain wallet:** the alternative is not a product
  — it is hoping nobody misbehaves. TreasuryGuard costs less than one
  treasury incident (which is usually total loss).
- **From Ethereum tooling:** the same ideas exist there (Safe, Zodiac), but
  they are off-chain modules bolted onto a multisig. On Cardano the rules
  are the validator: a violating transaction does not execute at all, and
  the whole thing is one auditable package, not a stack of plugins.

## Why this wins the hackathon

- **Correct use of the tools:** three ContractsLibrary contracts composed
  correctly (DAO + Settings + Smart Wallet predicates), plus linear vesting
  for payroll — the strongest "tools" story in the field.
- **Security is the product:** every policy violation is a failing
  transaction you can demo live (blocked spend reverts; allowed spend
  succeeds). The audit found no Critical, and the fixes are test-proven.
- **A real business, not a demo:** the customer, the price, and the
  switching reason are all specific, and the product is deployed on Preprod
  with a working frontend — not slides.

## Risks / honest gaps

- Admin is a single key by design in v1 (multisig admin is the follow-up);
  say so plainly — judges reward honesty over hiding it.
- Governance-token concentration can pass any spend — that is DAO
  governance working as designed, not a bug, but it means token
  distribution matters.
- Cardano DAO tooling is early: the market is real but smaller than
  Ethereum's today; the bet is that Cardano DAOs grow into it.

## Demo flow (2 minutes)

1. Dashboard: 10,000 tADA treasury, policy caps visible.
2. Propose a 100 ADA spend → vote (deployer holds TGOV) → execute: the
   payout lands, the period accumulator advances.
3. Propose the same spend to an unlisted address → the transaction is
   rejected before submission.
4. Emergency pause → the approved spend is rejected while paused; unpause
   → it goes through.
5. Payroll: a vested payment unlocking over time.
