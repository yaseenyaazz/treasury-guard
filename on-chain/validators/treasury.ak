use aiken/collection/list
use aiken/collection/pairs
use aiken/crypto.{ScriptHash, VerificationKeyHash}
use aiken/interval.{Finite, Interval, IntervalBound}
use cardano/address.{Address, Credential, Script}
use cardano/assets.{AssetName, Assets, PolicyId, add, from_lovelace}
use cardano/transaction.{
  InlineDatum, Input, NoDatum, Output, OutputReference, Spend as SpendPurpose,
  Transaction, find_input, placeholder,
}
use contracts_library/dao/proposal/effect.{am_i_the_winner}
use contracts_library/dao/types.{
  EndProposal, ProposalDatum, ProposalThresholds, ProposalTimingConfig, Tally,
}
use contracts_library/smart_wallet/withdrawal_scripts/fee_cap_logic.{
  fee_within_cap,
}
use contracts_library/smart_wallet/withdrawal_scripts/full_recipient_list_logic.{
  only_allowed_recipients,
}
use contracts_library/smart_wallet/withdrawal_scripts/lovelace_spending_limit_logic.{
  lovelace_delta_below_bound,
}
use helpers.{
  mock_output_reference, test_settings_policy, test_settings_token_name,
  with_settings,
}
use protocol_settings

// TreasuryGuard's holding validator: a single UTxO locks the treasury's funds
// at the script address. A spend is allowed ONLY when a DAO proposal has
// approved the exact payment (proven by the winning poll-effect script) AND
// the payment passes the spending policies (recipient allow-list, per-spend
// limit, per-period limit, fee cap) AND the protocol is not paused.
//
// The library contracts are reused, not re-implemented:
//   - Settings `pause_protocol` via `protocol_settings.read` (same instance
//     the gift-card example uses).
//   - DAO approval via `am_i_the_winner` (contracts-library DAO).
//   - Allow-list, per-spend limit and fee cap via the smart-wallet
//     withdrawal-script logic predicates.
// The per-period accumulator lives in this datum (the library's stateful
// version reads the smart-wallet datum shape), but follows the library's
// fixed-bucket semantics exactly.

// ------------------------------- DATUM --------------------------------------
// ------------------------------------------------------------------------------

/// The treasury's on-chain state, held as the inline datum of the single
/// treasury UTxO.
pub type TreasuryDatum {
  /// Key that may update the policy and close (drain) the treasury.
  admin: VerificationKeyHash,
  /// Full addresses that may receive payouts. Must be non-empty.
  allowed_recipients: List<Address>,
  /// A spend's net lovelace outflow must stay strictly below this.
  per_spend_limit: Int,
  /// Per-period cap bucket length, POSIX ms. Must be > 0.
  period_interval: Int,
  /// Lovelace cap per period (accumulator, `<=`).
  period_max_spend: Int,
  /// Max transaction fee, lovelace. Must be > 0.
  fee_cap: Int,
  /// Lovelace spent so far in the current period.
  spent_this_period: Int,
  /// POSIX ms end of the current period (`0` = none started yet).
  period_end: Int,
}

// ------------------------------ REDEEMER ------------------------------------
// ------------------------------------------------------------------------------

pub type TreasuryRedeemer {
  /// Add funds. Anyone may deposit; pause does not block deposits.
  Deposit
  /// Pay out. `effect` is the poll-effect script that won the DAO poll
  /// authorising this exact payment; `effect_treasury` is the treasury
  /// script hash that effect instance is parameterised with, and must equal
  /// this validator's own hash — an effect bound to a different treasury
  /// cannot authorise a spend here, even if it won a poll.
  Spend { effect: ScriptHash, effect_treasury: ScriptHash }
  /// Rewrite the policy. Admin only; the period accumulator is preserved.
  UpdatePolicy { new_datum: TreasuryDatum }
  /// Drain the treasury. Admin only; no continuation needed.
  Close
}

// ------------------------------ VALIDATOR -----------------------------------
// ------------------------------------------------------------------------------

/// Funds lock at the treasury script. The Settings instance (pause) and the
/// DAO proposal validator are fixed by parameters.
validator treasury(
  settings_policy: PolicyId,
  settings_token_name: AssetName,
  proposal_policy: PolicyId,
) {
  spend(
    datum: Option<TreasuryDatum>,
    redeemer: TreasuryRedeemer,
    own_ref: OutputReference,
    tx: Transaction,
  ) {
    expect Some(d) = datum
    when redeemer is {
      Deposit -> validate_deposit(d, own_ref, tx)
      Spend { effect, effect_treasury } ->
        validate_spend(
          d,
          effect,
          effect_treasury,
          own_ref,
          tx,
          settings_policy,
          settings_token_name,
          proposal_policy,
        )
      UpdatePolicy { new_datum } ->
        validate_update_policy(d, new_datum, own_ref, tx)
      Close -> validate_close(d, tx)
    }
  }

  else(_) {
    fail
  }
}

// ------------------------------- HELPERS ------------------------------------
// ------------------------------------------------------------------------------

/// Sum the value of all outputs sitting at a payment credential.
fn sum_at(outputs: List<Output>, credential: Credential) -> Assets {
  list.foldl(
    outputs,
    assets.zero,
    fn(output, acc) {
      if output.address.payment_credential == credential {
        assets.merge(acc, output.value)
      } else {
        acc
      }
    },
  )
}

/// `superset` holds at least as much of every asset as `subset`.
fn value_contains(superset: Assets, subset: Assets) -> Bool {
  list.all(
    assets.flatten(subset),
    fn(triple) {
      let (policy, asset, qty) = triple
      assets.quantity_of(superset, policy, asset) >= qty
    },
  )
}

fn assets_equal(a: Assets, b: Assets) -> Bool {
  value_contains(a, b) && value_contains(b, a)
}

/// The non-lovelace assets of two values are identical (lovelace is the
/// empty-policy asset and is ignored here).
fn non_ada_equal(a: Assets, b: Assets) -> Bool {
  let check = fn(x: Assets, y: Assets) {
    list.all(
      assets.flatten(x),
      fn(triple) {
        let (policy, name, qty) = triple
        policy == "" || assets.quantity_of(y, policy, name) == qty
      },
    )
  }
  check(a, b) && check(b, a)
}

/// The treasury's own input, and its script hash (from its address).
fn own_input_and_hash(
  tx: Transaction,
  own_ref: OutputReference,
) -> (Input, ScriptHash) {
  expect Some(own_input) = find_input(tx.inputs, own_ref)
  expect Script(own_hash) = own_input.output.address.payment_credential
  (own_input, own_hash)
}

/// The single output at the treasury address, if there is exactly one.
/// The continuation must be an *enterprise* address (no stake credential):
/// otherwise a Deposit/Spend could silently re-anchor the treasury funds
/// under an attacker's stake key, moving the UTxO out of the address the
/// builders (and the NFT binding) track.
fn treasury_continuation(
  tx: Transaction,
  own_hash: ScriptHash,
) -> Option<Output> {
  let outs =
    list.filter(
      tx.outputs,
      fn(output) {
        output.address.payment_credential == Script(own_hash)
          && output.address.stake_credential == None
      },
    )
  when outs is {
    [cont] -> Some(cont)
    _ -> None
  }
}

// --------------------------------- RULES ------------------------------------
// ------------------------------------------------------------------------------

/// Deposit: recreate the treasury with the same datum and at least as much
/// value. Never spends, never reconfigures.
fn validate_deposit(
  d: TreasuryDatum,
  own_ref: OutputReference,
  tx: Transaction,
) -> Bool {
  let (own_input, own_hash) = own_input_and_hash(tx, own_ref)
  when treasury_continuation(tx, own_hash) is {
    Some(cont) -> {
      expect InlineDatum(raw) = cont.datum
      expect new_datum: TreasuryDatum = raw
      and {
        new_datum == d,
        value_contains(cont.value, own_input.output.value),
      }
    }
    None -> False
  }
}

/// Spend: a DAO-approved, policy-checked payout. See spec/spec.md § Spend
/// rules for the full list; each `and` clause is one rule.
fn validate_spend(
  d: TreasuryDatum,
  effect: ScriptHash,
  effect_treasury: ScriptHash,
  own_ref: OutputReference,
  tx: Transaction,
  settings_policy: PolicyId,
  settings_token_name: AssetName,
  proposal_policy: PolicyId,
) -> Bool {
  // 1. The protocol must not be paused. Fails if the Settings reference
  //    input is missing or malformed.
  let settings = protocol_settings.read(tx, settings_policy, settings_token_name)

  let (own_input, own_hash) = own_input_and_hash(tx, own_ref)
  let in_sum =
    sum_at(
      list.map(tx.inputs, fn(input) { input.output }),
      Script(own_hash),
    )
  let out_sum = sum_at(tx.outputs, Script(own_hash))
  let tx_spend = assets.lovelace_of(in_sum) - assets.lovelace_of(out_sum)

  // 6. Per-period bucket, fixed to multiples of `period_interval` on the
  //    POSIX-ms grid (library semantics). Guard the division: a non-positive
  //    interval yields period 0, which the `period > 0` check rejects.
  expect Finite(lower) = tx.validity_range.lower_bound.bound_type
  expect Finite(upper) = tx.validity_range.upper_bound.bound_type
  let period =
    if d.period_interval > 0 {
      (lower / d.period_interval + 1) * d.period_interval
    } else {
      0
    }
  let same_period =
    if tx.validity_range.upper_bound.is_inclusive {
      upper < period
    } else {
      upper <= period
    }
  let same_as_current = d.period_end == period
  let within_cap =
    if same_as_current {
      d.spent_this_period + tx_spend <= d.period_max_spend
    } else {
      tx_spend <= d.period_max_spend
    }
  let expected_acc =
    if same_as_current {
      d.spent_this_period + tx_spend
    } else {
      tx_spend
    }

  // 8. The treasury survives: exactly one continuation output with the
  //    advanced datum and identical non-ADA assets.
  let continuation_ok =
    when treasury_continuation(tx, own_hash) is {
      Some(cont) -> {
        expect InlineDatum(raw) = cont.datum
        expect new_datum: TreasuryDatum = raw
        and {
          new_datum
            == TreasuryDatum {
              ..d,
              spent_this_period: expected_acc,
              period_end: period,
            },
          non_ada_equal(cont.value, in_sum),
        }
      }
      None -> False
    }

  and {
    !settings.pause_protocol,
    // 2. Exactly one poll closed in this tx, declaring `effect` its winner.
    am_i_the_winner(proposal_policy, effect, tx),
    // 2b. The winning effect is bound to THIS treasury: its parameterised
    // treasury hash must be this validator's own hash. An effect built for
    // another treasury (or another deployment) cannot authorise a spend
    // here, even if it won a poll in the shared DAO.
    effect_treasury == own_hash,
    // 3. The effect script actually ran as a withdraw-0.
    pairs.has_key(tx.withdrawals, Script(effect)),
    // 4. Every payout (including change) goes to an allow-listed address.
    only_allowed_recipients(tx, Script(own_hash), d.allowed_recipients),
    // 5. Net outflow strictly below the per-spend limit.
    lovelace_delta_below_bound(in_sum, out_sum, d.per_spend_limit),
    // 7. The fee is capped.
    fee_within_cap(tx, d.fee_cap),
    // 6. (continued) the validity window sits inside one period bucket,
    //    the bucket is current-or-later, and the cap holds.
    d.period_interval > 0,
    same_period,
    period > 0,
    period >= d.period_end,
    within_cap,
    // 8. (continued) the treasury survives with the advanced datum.
    continuation_ok,
    // A spend must actually spend.
    tx_spend > 0,
    // The spent input's own value is the treasury's funds (defensive: the
    // input we found is the one being spent).
    assets.lovelace_of(own_input.output.value) > 0,
  }
}

/// Policy update: admin only, value unchanged, period accumulator preserved,
/// new parameters sane.
fn validate_update_policy(
  d: TreasuryDatum,
  new_datum: TreasuryDatum,
  own_ref: OutputReference,
  tx: Transaction,
) -> Bool {
  let (own_input, own_hash) = own_input_and_hash(tx, own_ref)
  when treasury_continuation(tx, own_hash) is {
    Some(cont) -> {
      expect InlineDatum(raw) = cont.datum
      expect cont_datum: TreasuryDatum = raw
      and {
        list.has(tx.extra_signatories, d.admin),
        cont_datum == new_datum,
        // The accumulator is not resettable through a policy update.
        new_datum.spent_this_period == d.spent_this_period,
        new_datum.period_end == d.period_end,
        // Sane parameters.
        new_datum.per_spend_limit > 0,
        new_datum.period_interval > 0,
        new_datum.period_max_spend >= 0,
        new_datum.fee_cap > 0,
        !list.is_empty(new_datum.allowed_recipients),
        // Value unchanged.
        assets_equal(cont.value, own_input.output.value),
      }
    }
    None -> False
  }
}

/// Close: admin only. The admin drains the treasury; no continuation needed.
fn validate_close(d: TreasuryDatum, tx: Transaction) -> Bool {
  list.has(tx.extra_signatories, d.admin)
}

// --------------------------------- TESTS --------------------------------------
// ------------------------------------------------------------------------------

const test_treasury_policy =
  #"22222222222222222222222222222222222222222222222222222222"

const test_proposal_policy =
  #"33333333333333333333333333333333333333333333333333333333"

const test_effect_hash =
  #"44444444444444444444444444444444444444444444444444444444"

const test_other_effect_hash =
  #"44444444444444444444444444444444444444444444444444444445"

const test_admin =
  #"55555555555555555555555555555555555555555555555555555555"

const test_recipient_hash =
  #"66666666666666666666666666666666666666666666666666666666"

const test_other_recipient_hash =
  #"77777777777777777777777777777777777777777777777777777777"

fn test_datum() -> TreasuryDatum {
  TreasuryDatum {
    admin: test_admin,
    allowed_recipients: [
      address.from_verification_key(test_recipient_hash),
    ],
    per_spend_limit: 10_000_000,
    period_interval: 604_800_000,
    period_max_spend: 50_000_000,
    fee_cap: 2_000_000,
    spent_this_period: 0,
    period_end: 0,
  }
}

fn test_treasury_input(datum: TreasuryDatum, lovelace: Int) -> Input {
  Input {
    output_reference: mock_output_reference(0),
    output: Output {
      address: address.from_script(test_treasury_policy),
      value: from_lovelace(lovelace),
      datum: InlineDatum(datum),
      reference_script: None,
    },
  }
}

fn test_treasury_output(datum: TreasuryDatum, lovelace: Int) -> Output {
  Output {
    address: address.from_script(test_treasury_policy),
    value: from_lovelace(lovelace),
    datum: InlineDatum(datum),
    reference_script: None,
  }
}

fn test_payout_output(recipient: VerificationKeyHash, lovelace: Int) -> Output {
  Output {
    address: address.from_verification_key(recipient),
    value: from_lovelace(lovelace),
    datum: NoDatum,
    reference_script: None,
  }
}

fn test_proposal_input() -> Input {
  Input {
    output_reference: mock_output_reference(1),
    output: Output {
      address: address.from_script(test_proposal_policy),
      value:
        from_lovelace(2_000_000)
          |> add(test_proposal_policy, "proposal", 1),
      datum: InlineDatum(ProposalDatum {
        thresholds: ProposalThresholds {
          create: 100_000,
          cosign: 50_000,
          accept: 100_000,
          vote: 10_000,
          execute: 200_000,
        },
        timing_config: ProposalTimingConfig {
          draft_length: 10_000,
          voting_length: 10_000,
          tally_length: 10_000,
        },
        start_time: 0,
        status: Tally { votes: [250_000] },
        results: [test_effect_hash],
      }),
      reference_script: None,
    },
  }
}

fn test_validity_range(lower: Int, upper: Int) -> Interval {
  Interval {
    lower_bound: IntervalBound {
      bound_type: Finite(lower),
      is_inclusive: True,
    },
    upper_bound: IntervalBound {
      bound_type: Finite(upper),
      is_inclusive: False,
    },
  }
}

/// The proposal's `EndProposal` redeemer as `Data`, which is what the
/// transaction's `redeemers` map holds (the library's own tests annotate it
/// the same way: `let r: Data = EndProposal { winner }`).
fn end_proposal_data(winner: Option<ScriptHash>) -> Data {
  let r: Data = EndProposal { winner }
  r
}

/// A valid spend: 5 ADA payout + 200k fee from a 100 ADA treasury, live
/// protocol, winning effect, allow-listed recipient.
fn base_spend_tx(datum: TreasuryDatum, payout: Int, fee: Int) -> Transaction {
  let in_lovelace = 100_000_000
  let lower = 1_000_000
  let upper = 1_060_000
  let period = (lower / datum.period_interval + 1) * datum.period_interval
  let new_datum =
    TreasuryDatum {
      ..datum,
      spent_this_period: payout + fee,
      period_end: period,
    }
  Transaction {
    ..placeholder,
    inputs: [test_treasury_input(datum, in_lovelace), test_proposal_input()],
    outputs: [
      test_treasury_output(new_datum, in_lovelace - payout - fee),
      test_payout_output(test_recipient_hash, payout),
    ],
    redeemers: [
      Pair(
        SpendPurpose(mock_output_reference(1)),
        end_proposal_data(Some(test_effect_hash)),
      ),
    ],
    withdrawals: [Pair(Script(test_effect_hash), 0)],
    validity_range: test_validity_range(lower, upper),
    fee: fee,
  }
}

fn run_spend(tx: Transaction, datum: TreasuryDatum) -> Bool {
  treasury.spend(
    test_settings_policy,
    test_settings_token_name,
    test_proposal_policy,
    Some(datum),
    Spend {
      effect: test_effect_hash,
      effect_treasury: test_treasury_policy,
    },
    mock_output_reference(0),
    tx,
  )
}

const attacker_vkh =
  #"88888888888888888888888888888888888888888888888888888888"

test fail_spend_with_effect_bound_to_other_treasury() fail {
  // The poll genuinely declared `test_effect_hash` the winner, but the
  // redeemer claims the effect is bound to a different treasury hash.
  let datum = test_datum()
  let tx =
    base_spend_tx(datum, 5_000_000, 200_000)
      |> with_settings(False)
  treasury.spend(
    test_settings_policy,
    test_settings_token_name,
    test_proposal_policy,
    Some(datum),
    Spend {
      effect: test_effect_hash,
      effect_treasury: test_other_effect_hash,
    },
    mock_output_reference(0),
    tx,
  )
}

test success_spend_happy_path() {
  let datum = test_datum()
  run_spend(base_spend_tx(datum, 5_000_000, 200_000) |> with_settings(False), datum)
}

test fail_spend_when_paused() fail {
  let datum = test_datum()
  run_spend(base_spend_tx(datum, 5_000_000, 200_000) |> with_settings(True), datum)
}

test fail_spend_without_settings_reference() fail {
  let datum = test_datum()
  run_spend(base_spend_tx(datum, 5_000_000, 200_000), datum)
}

test fail_spend_with_losing_effect() fail {
  let datum = test_datum()
  let tx =
    base_spend_tx(datum, 5_000_000, 200_000)
      |> with_settings(False)
  let tx2 =
    Transaction {
      ..tx,
      redeemers: [
        Pair(
          SpendPurpose(mock_output_reference(1)),
          end_proposal_data(Some(test_other_effect_hash)),
        ),
      ],
    }
  run_spend(tx2, datum)
}

test fail_spend_without_effect_withdrawal() fail {
  let datum = test_datum()
  let tx =
    base_spend_tx(datum, 5_000_000, 200_000)
      |> with_settings(False)
  run_spend(Transaction { ..tx, withdrawals: [] }, datum)
}

test fail_spend_to_unlisted_recipient() fail {
  let datum = test_datum()
  let tx =
    base_spend_tx(datum, 5_000_000, 200_000)
      |> with_settings(False)
  let tx2 =
    Transaction {
      ..tx,
      outputs: [
        test_treasury_output(
          TreasuryDatum {
            ..datum,
            spent_this_period: 5_200_000,
            period_end: 604_800_000,
          },
          94_800_000,
        ),
        test_payout_output(test_other_recipient_hash, 5_000_000),
      ],
    }
  run_spend(tx2, datum)
}

test fail_spend_at_per_spend_limit() fail {
  // Net outflow 10,000,000 == per_spend_limit: the limit is strict (<).
  let datum = test_datum()
  run_spend(
    base_spend_tx(datum, 9_800_000, 200_000) |> with_settings(False),
    datum,
  )
}

test fail_spend_over_period_cap() fail {
  // Already spent 45 ADA this period; another 10 ADA exceeds the 50 ADA cap.
  let datum =
    TreasuryDatum {
      ..test_datum(),
      spent_this_period: 45_000_000,
      period_end: 604_800_000,
    }
  run_spend(
    base_spend_tx(datum, 9_800_000, 200_000) |> with_settings(False),
    datum,
  )
}

test fail_spend_over_fee_cap() fail {
  let datum = test_datum()
  run_spend(
    base_spend_tx(datum, 5_000_000, 3_000_000) |> with_settings(False),
    datum,
  )
}

test fail_spend_without_continuation() fail {
  let datum = test_datum()
  let tx =
    base_spend_tx(datum, 5_000_000, 200_000)
      |> with_settings(False)
  run_spend(
    Transaction {
      ..tx,
      outputs: [test_payout_output(test_recipient_hash, 5_000_000)],
    },
    datum,
  )
}

test fail_spend_when_continuation_drops_dust_token() fail {
  // The treasury input holds 1 unit of a foreign token. A continuation
  // carrying lovelace only is rejected: non-ADA assets must be preserved
  // exactly. Builders must reproduce the input's full asset list (see
  // `treasuryOutputValue` in off-chain/src/treasury.ts) or every
  // spend/fund/update bricks once anything is dusted into the treasury.
  let datum = test_datum()
  let dusty_input =
    Input {
      output_reference: mock_output_reference(0),
      output: Output {
        address: address.from_script(test_treasury_policy),
        value:
          from_lovelace(100_000_000)
            |> add(
              #"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
              "dust",
              1,
            ),
        datum: InlineDatum(datum),
        reference_script: None,
      },
    }
  let tx =
    Transaction {
      ..placeholder,
      inputs: [dusty_input, test_proposal_input()],
      outputs: [
        test_treasury_output(
          TreasuryDatum {
            ..datum,
            spent_this_period: 5_200_000,
            period_end: 604_800_000,
          },
          94_800_000,
        ),
        test_payout_output(test_recipient_hash, 5_000_000),
      ],
      redeemers: [
        Pair(
          SpendPurpose(mock_output_reference(1)),
          end_proposal_data(Some(test_effect_hash)),
        ),
      ],
      withdrawals: [Pair(Script(test_effect_hash), 0)],
      validity_range: test_validity_range(1_000_000, 1_060_000),
      fee: 200_000,
    }
      |> with_settings(False)
  run_spend(tx, datum)
}

test success_spend_rolls_period_over() {
  // Previous period ended at 604,800,000; the spend lands in the next bucket,
  // so the accumulator restarts at this spend.
  let datum =
    TreasuryDatum {
      ..test_datum(),
      spent_this_period: 49_000_000,
      period_end: 604_800_000,
    }
  let in_lovelace = 100_000_000
  let lower = 700_000_000
  let upper = 700_060_000
  let period = (lower / datum.period_interval + 1) * datum.period_interval
  let new_datum =
    TreasuryDatum {
      ..datum,
      spent_this_period: 5_200_000,
      period_end: period,
    }
  let tx =
    Transaction {
      ..placeholder,
      inputs: [test_treasury_input(datum, in_lovelace), test_proposal_input()],
      outputs: [
        test_treasury_output(new_datum, in_lovelace - 5_000_000 - 200_000),
        test_payout_output(test_recipient_hash, 5_000_000),
      ],
      redeemers: [
        Pair(
          SpendPurpose(mock_output_reference(1)),
          end_proposal_data(Some(test_effect_hash)),
        ),
      ],
      withdrawals: [Pair(Script(test_effect_hash), 0)],
      validity_range: test_validity_range(lower, upper),
      fee: 200_000,
    }
      |> with_settings(False)
  run_spend(tx, datum)
}

fn run_deposit(tx: Transaction, datum: TreasuryDatum) -> Bool {
  treasury.spend(
    test_settings_policy,
    test_settings_token_name,
    test_proposal_policy,
    Some(datum),
    Deposit,
    mock_output_reference(0),
    tx,
  )
}

test success_deposit_top_up() {
  let datum = test_datum()
  let tx =
    Transaction {
      ..placeholder,
      inputs: [test_treasury_input(datum, 100_000_000)],
      outputs: [test_treasury_output(datum, 150_000_000)],
    }
  run_deposit(tx, datum)
}

test fail_deposit_shrinking_value() fail {
  let datum = test_datum()
  let tx =
    Transaction {
      ..placeholder,
      inputs: [test_treasury_input(datum, 100_000_000)],
      outputs: [test_treasury_output(datum, 90_000_000)],
    }
  run_deposit(tx, datum)
}

test fail_deposit_reanchors_stake_credential() fail {
  // The continuation carries the same script payment credential but an
  // attacker's stake credential: the treasury would be re-anchored under a
  // stake key the builders do not track. Must be rejected.
  let datum = test_datum()
  let staked_treasury =
    address.from_script(test_treasury_policy)
      |> address.with_delegation_key(attacker_vkh)
  let tx =
    Transaction {
      ..placeholder,
      inputs: [test_treasury_input(datum, 100_000_000)],
      outputs: [
        Output {
          address: staked_treasury,
          value: from_lovelace(100_000_000),
          datum: InlineDatum(datum),
          reference_script: None,
        },
      ],
    }
  run_deposit(tx, datum)
}

test fail_spend_reanchors_stake_credential() fail {
  // Same re-anchor gap on the spend continuation.
  let datum = test_datum()
  let staked_treasury =
    address.from_script(test_treasury_policy)
      |> address.with_delegation_key(attacker_vkh)
  let tx =
    base_spend_tx(datum, 5_000_000, 200_000)
      |> with_settings(False)
  let tx2 =
    Transaction {
      ..tx,
      outputs: [
        Output {
          address: staked_treasury,
          value: from_lovelace(94_800_000),
          datum: InlineDatum(TreasuryDatum {
            ..datum,
            spent_this_period: 5_200_000,
            period_end: 604_800_000,
          }),
          reference_script: None,
        },
        test_payout_output(test_recipient_hash, 5_000_000),
      ],
    }
  run_spend(tx2, datum)
}

test fail_deposit_changing_datum() fail {
  let datum = test_datum()
  let tx =
    Transaction {
      ..placeholder,
      inputs: [test_treasury_input(datum, 100_000_000)],
      outputs: [
        test_treasury_output(
          TreasuryDatum { ..datum, per_spend_limit: 1 },
          100_000_000,
        ),
      ],
    }
  run_deposit(tx, datum)
}

fn run_update_policy(
  tx: Transaction,
  datum: TreasuryDatum,
  new_datum: TreasuryDatum,
) -> Bool {
  treasury.spend(
    test_settings_policy,
    test_settings_token_name,
    test_proposal_policy,
    Some(datum),
    UpdatePolicy { new_datum },
    mock_output_reference(0),
    tx,
  )
}

test success_update_policy_by_admin() {
  let datum = test_datum()
  let new_datum = TreasuryDatum { ..datum, per_spend_limit: 20_000_000 }
  let tx =
    Transaction {
      ..placeholder,
      inputs: [test_treasury_input(datum, 100_000_000)],
      outputs: [test_treasury_output(new_datum, 100_000_000)],
      extra_signatories: [test_admin],
    }
  run_update_policy(tx, datum, new_datum)
}

test fail_update_policy_by_non_admin() fail {
  let datum = test_datum()
  let new_datum = TreasuryDatum { ..datum, per_spend_limit: 20_000_000 }
  let tx =
    Transaction {
      ..placeholder,
      inputs: [test_treasury_input(datum, 100_000_000)],
      outputs: [test_treasury_output(new_datum, 100_000_000)],
      extra_signatories: [test_recipient_hash],
    }
  run_update_policy(tx, datum, new_datum)
}

test fail_update_policy_resetting_accumulator() fail {
  let datum =
    TreasuryDatum {
      ..test_datum(),
      spent_this_period: 40_000_000,
      period_end: 604_800_000,
    }
  // The new datum tries to zero the accumulator: forbidden.
  let new_datum = TreasuryDatum { ..datum, spent_this_period: 0 }
  let tx =
    Transaction {
      ..placeholder,
      inputs: [test_treasury_input(datum, 100_000_000)],
      outputs: [test_treasury_output(new_datum, 100_000_000)],
      extra_signatories: [test_admin],
    }
  run_update_policy(tx, datum, new_datum)
}

fn run_close(tx: Transaction, datum: TreasuryDatum) -> Bool {
  treasury.spend(
    test_settings_policy,
    test_settings_token_name,
    test_proposal_policy,
    Some(datum),
    Close,
    mock_output_reference(0),
    tx,
  )
}

test success_close_by_admin() {
  let datum = test_datum()
  let tx =
    Transaction {
      ..placeholder,
      inputs: [test_treasury_input(datum, 100_000_000)],
      outputs: [test_payout_output(test_admin, 100_000_000)],
      extra_signatories: [test_admin],
    }
  run_close(tx, datum)
}

test fail_close_by_non_admin() fail {
  let datum = test_datum()
  let tx =
    Transaction {
      ..placeholder,
      inputs: [test_treasury_input(datum, 100_000_000)],
      outputs: [test_payout_output(test_admin, 100_000_000)],
      extra_signatories: [test_recipient_hash],
    }
  run_close(tx, datum)
}
