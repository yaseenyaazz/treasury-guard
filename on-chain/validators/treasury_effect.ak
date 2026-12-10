use aiken/collection/list
use aiken/crypto.{ScriptHash}
use cardano/address.{Address, Credential, Script}
use cardano/assets.{PolicyId, add, from_lovelace}
use cardano/certificate.{Certificate}
use cardano/transaction.{
  InlineDatum, Input, NoDatum, Output, Spend, Transaction,
  placeholder,
}
use contracts_library/dao/proposal/effect.{am_i_the_winner}
use contracts_library/dao/types.{
  EndProposal, ProposalDatum, ProposalThresholds, ProposalTimingConfig, Tally,
}
use helpers.{mock_output_reference}

// TreasuryGuard's poll-effect script: one instance per spend proposal,
// parameterised by the exact payment the poll authorises. It is listed as
// the proposal's single vote option (`results[0]`); when the poll closes with
// this script as its strict winner above the `execute` threshold, the
// proposal validator runs it as a withdraw-0 inside the `endProposal`
// transaction — the same transaction that spends the treasury.
//
// The `withdraw` handler checks three things:
//   1. This script genuinely won exactly one poll (`am_i_the_winner`).
//   2. The transaction actually spends the treasury UTxO.
//   3. The transaction pays `recipient` exactly `amount` lovelace in total.
//
// `publish` always succeeds: registering the stake credential only enables
// the withdrawal; the `withdraw` handler does the real checks. Register the
// credential before the `endProposal` transaction or the ledger rejects the
// withdrawal.

validator treasury_effect(
  proposal_policy: PolicyId,
  treasury: ScriptHash,
  recipient: Address,
  amount: Int,
) {
  publish(_redeemer: Data, _certificate: Certificate, _self: Transaction) {
    True
  }

  withdraw(_redeemer: Data, account: Credential, self: Transaction) {
    expect Script(own_hash) = account
    and {
      am_i_the_winner(proposal_policy, own_hash, self),
      // The treasury is spent in this transaction.
      list.any(
        self.inputs,
        fn(input) {
          input.output.address.payment_credential == Script(treasury)
        },
      ),
      // The recipient receives exactly `amount` lovelace, summed across all
      // outputs to that address.
      list.foldl(
        self.outputs,
        0,
        fn(output, acc) {
          if output.address == recipient {
            acc + assets.lovelace_of(output.value)
          } else {
            acc
          }
        },
      ) == amount,
    }
  }

  else(_) {
    fail
  }
}

// --------------------------------- TESTS --------------------------------------
// ------------------------------------------------------------------------------

const test_proposal_policy =
  #"33333333333333333333333333333333333333333333333333333333"

const test_treasury_hash =
  #"22222222222222222222222222222222222222222222222222222222"

const test_effect_hash =
  #"44444444444444444444444444444444444444444444444444444444"

const test_recipient_hash =
  #"66666666666666666666666666666666666666666666666666666666"

const test_other_hash =
  #"77777777777777777777777777777777777777777777777777777777"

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

fn test_treasury_input() -> Input {
  Input {
    output_reference: mock_output_reference(0),
    output: Output {
      address: address.from_script(test_treasury_hash),
      value: from_lovelace(100_000_000),
      datum: NoDatum,
      reference_script: None,
    },
  }
}

/// The proposal's `EndProposal` redeemer as `Data`, which is what the
/// transaction's `redeemers` map holds.
fn end_proposal_data(winner: Option<ScriptHash>) -> Data {
  let r: Data = EndProposal { winner }
  r
}

fn base_withdraw_tx() -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [test_treasury_input(), test_proposal_input()],
    outputs: [
      Output {
        address: address.from_verification_key(test_recipient_hash),
        value: from_lovelace(5_000_000),
        datum: NoDatum,
        reference_script: None,
      },
    ],
    redeemers: [
      Pair(
        Spend(mock_output_reference(1)),
        end_proposal_data(Some(test_effect_hash)),
      ),
    ],
  }
}

fn run_withdraw(tx: Transaction) -> Bool {
  treasury_effect.withdraw(
    test_proposal_policy,
    test_treasury_hash,
    address.from_verification_key(test_recipient_hash),
    5_000_000,
    "",
    Script(test_effect_hash),
    tx,
  )
}

test success_effect_approves_winning_spend() {
  run_withdraw(base_withdraw_tx())
}

test fail_effect_when_poll_names_another_winner() fail {
  let tx =
    Transaction {
      ..base_withdraw_tx(),
      inputs: [test_treasury_input(), test_proposal_input()],
      redeemers: [
        Pair(
          Spend(mock_output_reference(1)),
          end_proposal_data(Some(test_other_hash)),
        ),
      ],
    }
  run_withdraw(tx)
}

test fail_effect_without_treasury_input() fail {
  let tx =
    Transaction {
      ..base_withdraw_tx(),
      inputs: [test_proposal_input()],
    }
  run_withdraw(tx)
}

test fail_effect_when_amount_is_short() fail {
  let tx =
    Transaction {
      ..base_withdraw_tx(),
      outputs: [
        Output {
          address: address.from_verification_key(test_recipient_hash),
          value: from_lovelace(4_000_000),
          datum: NoDatum,
          reference_script: None,
        },
      ],
    }
  run_withdraw(tx)
}

test fail_effect_when_recipient_differs() fail {
  let tx =
    Transaction {
      ..base_withdraw_tx(),
      outputs: [
        Output {
          address: address.from_verification_key(test_other_hash),
          value: from_lovelace(5_000_000),
          datum: NoDatum,
          reference_script: None,
        },
      ],
    }
  run_withdraw(tx)
}
