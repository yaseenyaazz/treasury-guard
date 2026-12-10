use aiken/collection/dict
use aiken/collection/list
use cardano/assets.{PolicyId, from_asset}
use cardano/transaction.{OutputReference, Transaction, placeholder}
use helpers.{mock_input, mock_output_reference, test_policy_id, test_token_name}

// TreasuryGuard's governance token: a one-shot mint. The fixed `supply` of
// TGOV is minted once, when the seed UTxO is spent; the seed can only be
// spent once, so the supply can never grow. TGOV is the DAO's staked token:
// holders lock it in stake positions to propose and vote.

validator gov_token(
  token_name: ByteArray,
  utxo_ref: OutputReference,
  supply: Int,
) {
  mint(_redeemer: Data, policy_id: PolicyId, tx: Transaction) {
    expect [Pair(asset_name, amount)] =
      tx.mint
        |> assets.tokens(policy_id)
        |> dict.to_pairs()
    and {
      amount == supply,
      asset_name == token_name,
      list.any(
        tx.inputs,
        fn(input) { input.output_reference == utxo_ref },
      ),
    }
  }

  else(_) {
    fail
  }
}

// --------------------------------- TESTS --------------------------------------
// ------------------------------------------------------------------------------

test success_mint_exact_supply() {
  let utxo_ref = mock_output_reference(0)
  let tx =
    Transaction {
      ..placeholder,
      inputs: [mock_input(utxo_ref)],
      mint: from_asset(test_policy_id, test_token_name, 1_000_000),
    }
  gov_token.mint(test_token_name, utxo_ref, 1_000_000, "", test_policy_id, tx)
}

test fail_mint_wrong_amount() fail {
  let utxo_ref = mock_output_reference(0)
  let tx =
    Transaction {
      ..placeholder,
      inputs: [mock_input(utxo_ref)],
      mint: from_asset(test_policy_id, test_token_name, 999_999),
    }
  gov_token.mint(test_token_name, utxo_ref, 1_000_000, "", test_policy_id, tx)
}

test fail_mint_without_seed_utxo() fail {
  let utxo_ref = mock_output_reference(0)
  let tx =
    Transaction {
      ..placeholder,
      inputs: [mock_input(mock_output_reference(1))],
      mint: from_asset(test_policy_id, test_token_name, 1_000_000),
    }
  gov_token.mint(test_token_name, utxo_ref, 1_000_000, "", test_policy_id, tx)
}
