# TreasuryGuard — specification

**One-liner:** a DAO treasury where every spend is enforced on-chain by
spending policies — recipient allow-list, per-spend cap, per-period cap, fee
cap — voted in by token holders, with an emergency pause.

**Status:** v1, Dec 10 2026 (Cardano DevEx Hackathon). ContractsLibrary
v0.2.0 (beta, unaudited) is reused, not forked, wherever a library predicate
covers the check; the custom on-chain surface is three small validators
(`treasury`, `treasury_effect`, `gov_token`).

## Actors

| Actor | Who | Powers |
|---|---|---|
| **Admin** | A verification key hash in the treasury datum | Update the spending policy, close (drain) the treasury, propose/apply Settings changes (pause) |
| **Governance token holders** | Holders of the TGOV token, staked in DAO positions | Create proposals, cosign, vote, tally |
| **Proposer** | Any sufficiently-staked position | Create a spend proposal naming one effect script |
| **Executor** | Anyone | Run `endProposal` + the treasury spend once a proposal has won |
| **Recipient** | An allow-listed address | Receives exactly the voted amount |
| **Depositor** | Anyone | Add funds to the treasury (never gated by pause) |

## Assets

- **ADA** — the only asset that can leave the treasury in v1 (see § Invariants).
- **TGOV** — the governance token. One-shot mint (see `gov_token`): a fixed
  supply minted once at deployment to the deployer, who distributes it to
  DAO members. It is the DAO's staked token.
- **Settings NFT** — identifies the pause Settings instance (typed variant,
  `ProtocolSettings { pause_protocol }`).
- **DAO Settings NFT** — identifies the DAO's settings instance
  (`DaoSettings`: thresholds, timings, sibling validator hashes).
- **Proposal / vote / stake NFTs** — the library DAO's one-shot NFTs, minted
  under the stake/proposal/vote validator hashes.

## Validators

### 1. `treasury` (custom, spend-only)

Holds all treasury funds in a single UTxO at the script address.

**Parameters** (compile-time, baked into the script hash):

| Param | Meaning |
|---|---|
| `settings_policy` / `settings_token_name` | The pause Settings instance it reads (reference input) |
| `proposal_policy` | The DAO proposal validator's hash (= proposal NFT policy) |

**Datum** `TreasuryDatum`:

| Field | Meaning |
|---|---|
| `admin` | Verification key hash that may update policy / close |
| `allowed_recipients` | Full addresses that may receive payouts (non-empty) |
| `per_spend_limit` | Lovelace; a spend's net outflow must stay strictly below it |
| `period_interval` | Per-period cap bucket length, POSIX ms (> 0) |
| `period_max_spend` | Lovelace cap per period (accumulator, `<=`) |
| `fee_cap` | Max transaction fee, lovelace (> 0) |
| `spent_this_period` | Lovelace spent so far in the current period |
| `period_end` | POSIX ms end of the current period (`0` = none yet) |

**Redeemer** `TreasuryRedeemer`:

| Constructor | Rules |
|---|---|
| `Deposit` | Spend the treasury UTxO and recreate it with the **same datum** and value **⊇** the input's. Anyone may deposit. Pause does **not** block deposits: funds may always flow in, never out. The continuation must be an **enterprise address** (no stake credential) — a Deposit cannot re-anchor the treasury under another stake key. Non-ADA assets in the input are preserved in the continuation. |
| `Spend { effect, effect_treasury }` | See § Spend rules. `effect_treasury` is the treasury script hash the effect instance is parameterised with, and must equal this validator's own hash. |
| `UpdatePolicy { new_datum }` | Admin signature required. Continuation carries `new_datum` with the **same value**; `spent_this_period` and `period_end` are **preserved** (a policy update can never reset the period accumulator); new parameters must be sane (`per_spend_limit > 0`, `period_interval > 0`, `period_max_spend >= 0`, `fee_cap > 0`, non-empty allow-list). `admin` itself may change (handover). The continuation must be an enterprise address and preserve non-ADA assets. |
| `Close` | Admin signature required. No continuation needed: the admin drains the treasury. This is the admin escape hatch, mirroring the library smart wallet's `Close`. |

**Spend rules** — all must hold:

1. **Not paused.** The Settings UTxO (reference input, found by the settings
   NFT) decodes to `ProtocolSettings { pause_protocol: False }`. A missing or
   malformed Settings reference fails the spend.
2. **DAO-approved.** `am_i_the_winner(proposal_policy, effect, tx)`:
   exactly one proposal input is spent in this transaction, with redeemer
   `EndProposal { winner: Some(effect) }`. The proposal validator itself has
   already enforced, on that input, that the poll closed past its tally
   deadline with a strict winner above the `execute` threshold. The treasury
   independently re-checks the declaration.
2b. **Effect bound to this treasury.** `effect_treasury == own_hash`: the
   winning effect instance must be parameterised with this treasury's script
   hash. An effect built for another treasury (or another deployment) cannot
   authorise a spend here, even if it won a poll in the shared DAO.
3. **Effect ran.** The transaction carries a reward withdrawal from the
   `effect` script credential (the effect's own `withdraw` handler ran and
   approved — see §2).
4. **Recipient allow-list.** Every output whose payment credential differs
   from the treasury's must pay an address in `allowed_recipients`
   (`only_allowed_recipients`, library predicate). This covers the payout
   **and any other output in the transaction, including the executor's change
   output** — so the allow-list must include the change address of whoever
   executes the spend (in practice: the admin/executor addresses). It also
   rejects value leaving outside the outputs (governance proposals, treasury
   donations, deposit-taking certificates).
5. **Per-spend limit.** Net lovelace outflow at the treasury credential
   (inputs − outputs) is strictly below `per_spend_limit`
   (`lovelace_delta_below_bound`, library predicate).
6. **Per-period limit.** Both validity bounds must be finite and lie in the
   same fixed `[start, end)` period bucket (multiples of
   `period_interval` on the POSIX-ms grid, library semantics). If the bucket
   equals the stored `period_end`, `spent_this_period + tx_spend <=
   period_max_spend`; if it is later, the accumulator rolls over
   (`tx_spend <= period_max_spend`). A historical bucket is rejected. The
   continuation datum records the new `period_end` and accumulator.
7. **Fee cap.** `tx.fee <= fee_cap` (`fee_within_cap`, library predicate).
8. **Treasury survives.** Exactly one output sits at the treasury address,
   carrying the updated datum (only `spent_this_period` / `period_end`
   change) and identical non-ADA assets. The continuation address must be
   an enterprise address (no stake credential). A spend must actually spend
   (`tx_spend > 0`).
9. **Parameter sanity.** `period_interval > 0`.

### 2. `treasury_effect` (custom, publish + withdraw)

One instance per spend proposal, parameterised by the exact action the poll
authorises. It is the proposal's `results[0]` entry (the single vote option).

**Parameters:** `proposal_policy`, `treasury` (script hash),
`recipient` (full address), `amount` (lovelace).

**`withdraw` rules** — all must hold:

1. `am_i_the_winner(proposal_policy, own_hash, tx)` — this script is the
   declared winner of exactly one poll closed in this transaction.
2. The transaction spends an input at the `treasury` credential (the treasury
   is actually being spent, not just any payment).
3. The transaction pays `recipient` exactly `amount` lovelace in total
   (summed across all outputs to that address).

**`publish`:** always succeeds. Registration only enables the withdrawal;
the `withdraw` handler does the real checks. (The stake credential must be
registered before the `endProposal` transaction, or the ledger rejects the
withdrawal.)

### 3. `gov_token` (custom, mint-only)

One-shot governance-token mint.

**Parameters:** `token_name`, `utxo_ref` (seed UTxO), `supply`.

**`mint` rule:** mints exactly `supply` tokens of `token_name` and only
when the seed UTxO is spent in the same transaction. No burn path.

### Library contracts reused (not re-implemented)

| Library contract | Used for |
|---|---|
| **Settings** (`settings_typed`) | Pause flag. One instance holds `ProtocolSettings { pause_protocol }`; the treasury reads it as a reference input. Propose → apply with `applyDelay` (0 on devnet). |
| **DAO** (`stake`, `proposal`, `vote`) | Governance: stake positions, proposal lifecycle (Draft → Voting → Tally → EndProposal), vote artifacts, tallying. A second, **untyped** Settings instance holds `DaoSettings` (thresholds, timings, sibling hashes). |
| **Smart Wallet predicates** | `only_allowed_recipients`, `lovelace_delta_below_bound`, `fee_within_cap` (from `withdrawal_scripts/*_logic`), and `am_i_the_winner` / `winner` (DAO proposal helpers). The per-period accumulator re-implements the library's bucket semantics in the treasury datum because the library's stateful version reads the smart-wallet datum shape, which the treasury does not use. |
| **Smart Wallet (full validator)** | Not deployed in v1: the custom treasury validator is the vault. The library wallet remains the reference for the policy semantics above. |

## Transactions

### Create treasury (off-chain `createTreasury`)

A plain output at the treasury script address carrying the initial
`TreasuryDatum` (`spent_this_period = 0`, `period_end = 0`) and the initial
funds. No script runs at creation: **datum sanity is enforced off-chain by
the builder and on-chain at the first spend** (a malformed datum fails
closed — funds lock, they are never spendable outside the rules). The admin
and allow-list are chosen here.

**Planted-UTxO rule.** Anyone can place a UTxO at the treasury address
whose datum names an attacker as admin — the validator enforces whatever
datum is on the spent UTxO, so such a UTxO could be `Close`d by the
attacker. Builders therefore NEVER trust an address lookup on sight:
`getTreasuryUtxo` decodes every candidate's datum (full decode, including
the allow-list) and only returns a UTxO whose policy matches the
locally-known deployment policy (admin, allow-list, all limits). Candidates
that fail to decode or do not match are skipped. This is the operative
defence; the on-chain NFT binding below is the follow-up that would make
the planted UTxO unspendable even by hand-built transactions.

### Fund treasury (`fundTreasury`)

Spend the treasury UTxO with `Deposit`, recreate it with the same datum and
the added value. Anyone may fund. The continuation reproduces the input's
full asset list (lovelace adjusted by the top-up); builders never emit a
lovelace-only continuation, or any token dusted into the treasury would
brick every later spend/fund/update (the validator requires identical
non-ADA assets).

### Propose a spend (`proposeSpend`)

Library DAO flow: stake a position (TGOV) → `createProposal` with
`results = [effect_hash]`, where the effect instance is parameterised by
`(recipient, amount)` for this spend. The proposal's `start_time` anchors to
the create transaction's validity upper bound; draft/voting/tally lengths
come from `DaoSettings`.

### Vote (`voteSpend`)

Stake-weighted vote for option 0 (the single effect). The voter's stake is
locked until `voting_end`.

### Tally (`tallySpend`)

After `voting_end`, `endVotingStage` moves the proposal to `Tally`, then
`tally` consumes the vote artifacts and folds stakes into `votes`.

### Execute an approved spend (`executeSpend`)

One atomic transaction: `endProposal { winner: Some(effect) }` (spends the
proposal UTxO, invokes the effect as withdraw-0) **plus** the treasury
`Spend { effect }` (spends the treasury UTxO, pays `recipient` exactly
`amount`, recreates the treasury with the advanced period accumulator).
The effect's stake credential must have been registered beforehand
(`registerEffect`). The treasury parts go **first** in the build: Mesh keeps
only the first `validity` part, and the treasury's window — with its upper
bound, which the on-chain period-bucket check needs — is the binding one;
`endProposal` only needs `validFrom >= tally_end`, which the same window
satisfies. The treasury parts do not add a second withdrawal: the one
`endProposalParts` adds is the withdrawal both validators check.

### Blocked spend (negative path)

Any spend that violates § Spend rules fails script evaluation: unlisted
recipient, amount at/above the per-spend limit, period cap exceeded, fee
above the cap, paused protocol, no winning proposal, or a losing/forged
effect. The transaction is rejected before submission (local evaluation) or
by the ledger; no funds move.

### Emergency pause (`pause` / `unpause`)

The existing Settings flow: `proposePaused(true)` → wait `applyDelay` →
`apply()`. While paused, `Spend` fails; `Deposit` and `UpdatePolicy` still
work (the admin can tighten policy mid-incident). Unpause reverses it.

## Invariants

1. **No spend without a won poll.** Every treasury outflow passes through a
   proposal that reached `Tally` with a strict winner above the `execute`
   threshold naming the effect that authorises the exact recipient + amount.
2. **No spend while paused.** `pause_protocol = True` blocks every `Spend`.
3. **Policies are cumulative.** A spend must satisfy the allow-list AND the
   per-spend cap AND the per-period cap AND the fee cap simultaneously.
4. **The treasury always survives a spend.** Exactly one continuation UTxO
   remains at the treasury address with the updated datum; non-ADA assets
   never leave except via admin `Close`.
5. **The period accumulator never resets except by time.** `UpdatePolicy`
   preserves `spent_this_period` / `period_end`; only a rollover to a later
   period bucket restarts it.
6. **ADA-only payouts in v1.** Non-ADA assets locked in the treasury can
   only leave via admin `Close`. (A future version can add an asset
   allow-list; the allow-list predicate already covers all outputs.)
7. **No silent skips.** Every rule failure fails the whole transaction;
   there is no partial execution.
8. **Admin is trusted, but bounded.** The admin can update policy and close
   the treasury, but cannot spend without a won poll, cannot reset the
   period accumulator, and cannot unpause unilaterally faster than the
   Settings `applyDelay` (the pause change itself goes through propose →
   apply).
9. **No planted UTxO is ever operated on.** Builders only fund, spend,
   update, or close a treasury UTxO whose decoded datum matches the
   locally-known deployment policy. A UTxO at the treasury address with any
   other datum is ignored.
10. **The treasury address never gains a stake credential.** Every
   continuation is an enterprise address; a Deposit/Spend/UpdatePolicy that
   re-anchors the funds under a stake key fails.
11. **Effects are bound to their treasury.** A `Spend` names the effect and
   the treasury hash the effect is parameterised with; the validator
   requires the hash to be its own.

## Threat model (what the policies do and don't cover)

- **Covered:** rogue executor paying an unlisted address; overspend beyond
  caps; fee-griefing through an uncapped fee; spending while paused;
  forged/losing proposals; double-spend of the same proposal (the proposal
  UTxO is consumed by `endProposal`); period-cap evasion via policy update;
  stake-credential re-anchoring of the continuation; effects bound to a
  different treasury authorising a spend; dusting tokens into the treasury
  to brick builder-driven operations (builders preserve the full asset
  list); planted UTxOs at the treasury address (builders only operate on
  datum-verified UTxOs).
- **Not covered:** admin key compromise (the admin can close the treasury —
  same escape hatch as the library smart wallet; mitigate with a multisig
  admin in a future version); governance-token concentration (a holder with
  > execute threshold can pass any spend — that is DAO governance working as
  designed, not a bug); oracle/price risk (v1 is ADA-only, no prices);
  front-running of `endProposal` (anyone can execute a won proposal — the
  spend is fully determined by the vote, so racing it changes nothing).
- **Known limitation (follow-up — one-shot treasury NFT):** the treasury
  UTxO carries no identifying NFT, so a malformed datum at creation locks
  funds until fixed by `UpdatePolicy` (admin) — it can never be spent
  outside the rules — and a hand-built transaction (bypassing the builders)
  could still spend a planted UTxO. The builder-side datum verification
  closes the practical attack path; the on-chain binding below would close
  it entirely. **Design (not yet implemented):** reuse the `gov_token`
  one-shot mint code with parameters `(token_name = "treasury", utxo_ref =
  <treasury creation seed>, supply = 1)` — no new validator needed, the
  applied parameters give it a distinct policy id. Add `nft_policy` /
  `nft_token_name` parameters to the `treasury` validator and require, in
  `validate_deposit` / `validate_spend` / `validate_update_policy`, that
  the spent input carries exactly 1 unit of the NFT and the continuation
  carries it too (`validate_close` requires it on the input only).
  `createTreasury` picks the seed UTxO, derives the NFT policy, parameter-
  ises the treasury script with it, and mints the NFT into the treasury
  output in the same transaction; the seed ref is recorded in the deployment
  config (like `DaoDeployment.seedUtxo`) so later lookups derive the same
  treasury address. Aiken tests: every fixture input/output gains the NFT;
  negative tests for a missing NFT on the input and on the continuation,
  and for the planted-UTxO close (attacker datum, no NFT → fail). E2E
  changes: pick the NFT seed before `createTreasury` (a different UTxO
  from the DAO seed) and assert the created UTxO carries the NFT. This was
  deferred because the creation-flow refactor is only verifiable against a
  live devnet, which was unavailable when the fixes were applied.

## Design decisions (ambiguous points, decided)

- **Spend is atomic with `endProposal`.** The alternative (spend in a later
  transaction referencing a closed proposal) would need the treasury to
  trust a spent proposal's history; atomicity keeps the approval evidence
  in the same transaction as the spend.
- **One effect instance per spend.** The proposal's `results` carry one
  option; the effect's parameters pin the exact recipient + amount, so the
  vote is a vote on a concrete payment, not on a blank cheque.
- **Two Settings instances.** The pause flag and the DAO parameters live in
  separate instances because their `current` values have different shapes
  (`ProtocolSettings` vs `DaoSettings`) and different authorities.
- **Devnet timings are short** (draft/voting/tally 10 s each) so the
  end-to-end test runs in ~1 minute; production deployments should use
  days-long phases.
- **The example gift-card protocol is kept** alongside TreasuryGuard: its
  tests stay green as the scaffold's proven baseline.

## Production deployment parameters (Preprod)

Deployed by `off-chain/src/deploy-preprod.ts` (runbook: `DEPLOY.md`); the
record lands in `frontend/deployment.json`. Values differ from the devnet
test where a real deployment needs them:

| Parameter | Devnet E2E | Preprod | Reason |
|---|---|---|---|
| DAO phase lengths | 10 s each | 1 day each | real governance needs time to vote |
| DAO thresholds (create / cosign / accept / vote / execute) | 100k / 50k / 100k / 10k / 200k TGOV | same | 2,000,000 TGOV supply in both |
| Settings apply delay (pause + DAO) | 0 | 10 min | a real delay, short enough to demo the pause flow |
| Treasury fee cap | 10 ADA | 10 ADA | the E2E proved the real combined execute tx costs ~2.42 ADA; a 2 ADA cap rejects every spend |
| Treasury fund | 10,000 ADA | 10,000 ADA | one faucet claim per address is 10,000 tADA; the deploy wallet needs ~10,100 tADA total |
| Demo effect | 100 ADA to the voter | 100 ADA to the deployer | registers one effect so a first proposal lifecycle can run end-to-end immediately; the frontend registers a fresh effect per new proposal |
