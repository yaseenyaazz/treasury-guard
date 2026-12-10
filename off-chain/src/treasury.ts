import {
  applyParamsToScript,
  builtinByteString,
  type BuiltTx,
  deserializeDatum,
  mConStr0,
  mConStr1,
  mConStr2,
  mConStr3,
  mint,
  type NetworkInput,
  output,
  outputReference,
  type PartEntry,
  type PlutusScript,
  referenceInput,
  resolveScriptHash,
  spend,
  stringToHex,
  TxBuilder,
  type TxWallet,
  type UTxO,
  validity,
} from "@meshsdk/core";
import {
  addressToData,
  registerWithdrawalScript,
} from "@contracts-library/meshjs";

import { bundledBlueprint } from "./blueprint.generated.js";
import {
  findSettingsUtxo,
  findValidator,
  type GiftCardProvider,
  LANGUAGE_VERSION,
  type SettingsRef,
} from "./contract.js";

// Core, framework-agnostic bindings for the TreasuryGuard treasury
// validator (`on-chain/validators/treasury.ak`) and its poll-effect script
// (`treasury_effect.ak`), gated by the contracts-library Settings protocol
// (pause) and the library DAO (proposal approval). Like ./contract.ts, this
// module has no Node-only dependencies, so it is safe to import in a browser
// frontend as well as a backend. The on-chain blueprint is bundled in at
// build time from ../blueprint/plutus.json.
//
// A spend is atomic with the DAO's `endProposal` transaction: the treasury
// `Spend` part is combined with the library's `endProposalParts` (see
// ./dao.ts `executeSpend`). The fee is paid by the executing wallet, not the
// treasury: the continuation output is `input − payout`, and the builder
// funds the fee from the payer's inputs. (The allow-list check covers every
// non-treasury output in the transaction, including the payer's change
// output — so the allow-list must include the executor's change address.)

/** Spending policy: the mutable part of the treasury datum. */
export type TreasuryPolicy = {
  /** Payment key hash that may update the policy and close the treasury. */
  adminKeyHash: string;
  /** Full bech32 addresses that may receive payouts. Must be non-empty. */
  allowedRecipients: string[];
  /** A spend's net lovelace outflow must stay strictly below this. */
  perSpendLimit: bigint;
  /** Per-period cap bucket length, POSIX ms. */
  periodIntervalMs: number;
  /** Lovelace cap per period (accumulator, `<=`). */
  periodMaxSpend: bigint;
  /** Max transaction fee, lovelace. */
  feeCap: bigint;
};

/** The treasury datum: the policy plus the period accumulator. */
export type TreasuryDatum = TreasuryPolicy & {
  /** Lovelace spent so far in the current period. */
  spentThisPeriod: bigint;
  /** POSIX ms end of the current period (`0` = none started yet). */
  periodEnd: number;
};

/** The initial datum for a fresh treasury. */
export function initialDatum(policy: TreasuryPolicy): TreasuryDatum {
  return { ...policy, spentThisPeriod: 0n, periodEnd: 0 };
}

/** Off-chain sanity check for a policy (the on-chain validator enforces the
 * same bounds at every spend; a malformed datum at creation fails closed). */
export function assertSanePolicy(policy: TreasuryPolicy): void {
  if (policy.perSpendLimit <= 0n) throw new Error("perSpendLimit must be > 0");
  if (policy.periodIntervalMs <= 0) throw new Error("periodIntervalMs must be > 0");
  if (policy.periodMaxSpend < 0n) throw new Error("periodMaxSpend must be >= 0");
  if (policy.feeCap <= 0n) throw new Error("feeCap must be > 0");
  if (policy.allowedRecipients.length === 0)
    throw new Error("allowedRecipients must be non-empty");
}

/**
 * `TreasuryDatum` as Plutus data: `Constr 0 [admin, allowed, perSpend,
 * interval, maxSpend, feeCap, spent, periodEnd]`.
 */
export function treasuryDatumToData(d: TreasuryDatum) {
  return mConStr0([
    d.adminKeyHash,
    d.allowedRecipients.map((a) => addressToData(a)),
    d.perSpendLimit,
    d.periodIntervalMs,
    d.periodMaxSpend,
    d.feeCap,
    d.spentThisPeriod,
    d.periodEnd,
  ]);
}

/** The treasury redeemers as Plutus data. */
export const treasuryRedeemers = {
  deposit: () => mConStr0([]),
  spend: (effectHash: string) => mConStr1([effectHash]),
  updatePolicy: (newDatum: TreasuryDatum) =>
    mConStr2([treasuryDatumToData(newDatum)]),
  close: () => mConStr3([]),
};

type PlutusJson = {
  constructor?: number | bigint;
  fields?: PlutusJson[];
  int?: number | bigint;
  bytes?: string;
};

function jsonInt(value: PlutusJson | undefined): bigint {
  if (value?.int === undefined) throw new Error("expected an integer in the datum");
  return BigInt(value.int);
}

function jsonBytes(value: PlutusJson | undefined): string {
  if (typeof value?.bytes !== "string") throw new Error("expected bytes in the datum");
  return value.bytes;
}

/**
 * Decode a treasury datum's scalar fields. The allow-list is not decoded
 * back to bech32 (the caller keeps the list it set); the accumulator and
 * limits are the fields a caller needs to build the next transaction.
 */
export function decodeTreasuryDatum(
  datumCbor: string,
): Omit<TreasuryDatum, "allowedRecipients"> {
  const json = deserializeDatum<PlutusJson>(datumCbor);
  const fields = json.fields ?? [];
  // `deserializeDatum` returns the constructor index as a bigint (e.g.
  // `0n`), not a number — compare after normalising, like the scaffold's
  // `constrIndex` in ./settings.ts.
  const ctor = json.constructor;
  const ctorIndex =
    typeof ctor === "number" || typeof ctor === "bigint" ? Number(ctor) : null;
  if (ctorIndex !== 0 || fields.length !== 8) {
    throw new Error("datum is not a TreasuryDatum");
  }
  return {
    adminKeyHash: jsonBytes(fields[0]),
    perSpendLimit: jsonInt(fields[2]),
    periodIntervalMs: Number(jsonInt(fields[3])),
    periodMaxSpend: jsonInt(fields[4]),
    feeCap: jsonInt(fields[5]),
    spentThisPeriod: jsonInt(fields[6]),
    periodEnd: Number(jsonInt(fields[7])),
  };
}

/** The compiled treasury validators from a blueprint. */
export type TreasuryValidators = {
  treasury: string;
  effect: string;
  govToken: string;
};

export function getTreasuryValidators(blueprint: {
  validators: { title: string; compiledCode: string }[];
}): TreasuryValidators {
  return {
    treasury: findValidator(blueprint, "treasury.spend"),
    effect: findValidator(blueprint, "treasury_effect.withdraw"),
    govToken: findValidator(blueprint, "gov_token.mint"),
  };
}

/** The parameterised treasury script and its address. */
export type TreasuryScripts = {
  treasuryScript: string;
  treasuryAddress: string;
  treasuryHash: string;
};

export type TreasuryContractInput = {
  provider: GiftCardProvider;
  network: NetworkInput;
  wallet: TxWallet;
  /** The pause Settings instance the treasury reads. */
  settings: SettingsRef;
  /** The DAO proposal validator's hash (= proposal NFT policy). */
  proposalPolicy: string;
};

export class TreasuryContract {
  private readonly provider: GiftCardProvider;
  private readonly wallet: TxWallet;
  private readonly settings: SettingsRef;
  private readonly proposalPolicy: string;
  private readonly builder: TxBuilder;
  private readonly treasuryCompiledCode: string;
  private readonly effectCompiledCode: string;
  private readonly govTokenCompiledCode: string;

  constructor(input: TreasuryContractInput) {
    this.provider = input.provider;
    this.wallet = input.wallet;
    this.settings = input.settings;
    this.proposalPolicy = input.proposalPolicy;
    this.builder = new TxBuilder({ network: input.network, provider: input.provider });
    if (bundledBlueprint === null) {
      throw new Error(
        "No blueprint was bundled into this build. Build the on-chain component " +
          "(its `just build` writes ../blueprint/plutus.json), then run the " +
          "off-chain `just build`.",
      );
    }
    const validators = getTreasuryValidators(bundledBlueprint);
    this.treasuryCompiledCode = validators.treasury;
    this.effectCompiledCode = validators.effect;
    this.govTokenCompiledCode = validators.govToken;
  }

  /** Apply the (settings policy, settings token name, proposal policy)
   * parameters to the treasury spend script. */
  private treasuryCbor(): string {
    return applyParamsToScript(this.treasuryCompiledCode, [
      this.settings.policyId,
      this.settings.tokenName,
      this.proposalPolicy,
    ]);
  }

  /** Apply the (proposal policy, treasury hash, recipient, amount)
   * parameters to the poll-effect script. */
  effectCbor(recipient: string, amount: bigint): PlutusScript {
    const code = applyParamsToScript(this.effectCompiledCode, [
      this.proposalPolicy,
      this.treasuryHash(),
      addressToData(recipient),
      amount,
    ]);
    return { code, version: LANGUAGE_VERSION };
  }

  /** The treasury script hash (= its payment credential). */
  treasuryHash(): string {
    return resolveScriptHash(this.treasuryCbor(), LANGUAGE_VERSION);
  }

  /** Derive the parameterised scripts and addresses. Pure. */
  getScripts(): TreasuryScripts {
    const treasuryScript = this.treasuryCbor();
    const treasuryHash = resolveScriptHash(treasuryScript, LANGUAGE_VERSION);
    const treasuryAddress = this.builder.scriptAddress({
      code: treasuryScript,
      version: LANGUAGE_VERSION,
    });
    return { treasuryScript, treasuryAddress, treasuryHash };
  }

  /** The treasury UTxO (the single UTxO at the treasury address carrying an
   * inline datum), or undefined. */
  async getTreasuryUtxo(): Promise<UTxO | undefined> {
    const { treasuryAddress } = this.getScripts();
    const utxos = await this.provider.fetchAddressUTxOs(treasuryAddress);
    return utxos.find((u) => u.output.plutusData !== undefined);
  }

  /**
   * Create the treasury: a plain output at the treasury address carrying the
   * initial datum and `initialLovelace`. No script runs at creation, so the
   * policy is validated off-chain here (and on-chain at the first spend).
   */
  createTreasury = async (
    policy: TreasuryPolicy,
    initialLovelace: bigint,
  ): Promise<BuiltTx> => {
    assertSanePolicy(policy);
    const { treasuryAddress } = this.getScripts();
    return this.builder.build(
      [
        output({
          address: treasuryAddress,
          value: { lovelace: initialLovelace },
          datum: { type: "inline", data: treasuryDatumToData(initialDatum(policy)) },
          label: "treasury",
        }),
      ],
      { payer: this.wallet },
    );
  };

  /**
   * Fund the treasury: spend its UTxO with `Deposit` and recreate it with
   * the same datum and the added lovelace. The payer funds the added value.
   */
  fundTreasury = async (
    treasuryUtxo: UTxO,
    datum: TreasuryDatum,
    addedLovelace: bigint,
  ): Promise<BuiltTx> => {
    const { treasuryAddress, treasuryScript } = this.getScripts();
    const inLovelace = BigInt(
      treasuryUtxo.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0",
    );
    return this.builder.build(
      [
        spend.plutus({
          utxo: treasuryUtxo,
          script: { code: treasuryScript, version: LANGUAGE_VERSION },
          redeemer: { data: treasuryRedeemers.deposit() },
          label: "treasury",
        }),
        output({
          address: treasuryAddress,
          value: { lovelace: inLovelace + addedLovelace },
          datum: { type: "inline", data: treasuryDatumToData(datum) },
          label: "treasury",
        }),
      ],
      { payer: this.wallet },
    );
  };

  /**
   * The treasury part of an `executeSpend` transaction (combined with the
   * library's `endProposalParts` by the caller): spend the treasury UTxO,
   * pay `payoutLovelace` to `recipient`, and recreate the treasury with the
   * advanced period datum. The validity window must lie inside one period
   * bucket; `newDatum` must already carry the advanced accumulator (see
   * `advanceDatum`).
   *
   * Note: these parts do NOT add the effect withdrawal — `endProposalParts`
   * already adds it (withdraw-0 of the effect's stake credential), and the
   * treasury validator checks that same withdrawal. Adding a second one for
   * the same credential would duplicate the withdrawal in one transaction.
   *
   * Ordering: when combined with `endProposalParts`, put these parts FIRST.
   * Mesh keeps only the first `validity` part in a build, and the treasury's
   * window — with its upper bound, which the on-chain bucket check needs —
   * is the binding one. `endProposal` only needs `validFrom >= tallyEnd`,
   * which the same window satisfies.
   */
  spendParts(input: {
    treasuryUtxo: UTxO;
    datum: TreasuryDatum;
    newDatum: TreasuryDatum;
    effectHash: string;
    settingsUtxo: UTxO;
    recipient: string;
    payoutLovelace: bigint;
    validFrom: number;
    validUntil: number;
  }): PartEntry[] {
    const { treasuryAddress, treasuryScript } = this.getScripts();
    const inLovelace = BigInt(
      input.treasuryUtxo.output.amount.find((a) => a.unit === "lovelace")
        ?.quantity ?? "0",
    );
    return [
      spend.plutus({
        utxo: input.treasuryUtxo,
        script: { code: treasuryScript, version: LANGUAGE_VERSION },
        redeemer: { data: treasuryRedeemers.spend(input.effectHash) },
        label: "treasury",
      }),
      output({
        address: treasuryAddress,
        value: { lovelace: inLovelace - input.payoutLovelace },
        datum: { type: "inline", data: treasuryDatumToData(input.newDatum) },
        label: "treasury",
      }),
      output({
        address: input.recipient,
        value: { lovelace: input.payoutLovelace },
        label: "payout",
      }),
      referenceInput({ utxo: input.settingsUtxo, label: "settings" }),
      validity({ from: input.validFrom, until: input.validUntil }),
    ];
  }

  /**
   * Advance the period accumulator for a spend of `txSpend` lovelace in the
   * period bucket containing `lowerMs` (the validity lower bound), following
   * the on-chain bucket rule: same bucket accumulates, a later bucket rolls
   * over. Throws if the spend would exceed the period cap.
   */
  static advanceDatum(
    datum: TreasuryDatum,
    txSpend: bigint,
    lowerMs: number,
  ): TreasuryDatum {
    const period =
      (Math.floor(lowerMs / datum.periodIntervalMs) + 1) * datum.periodIntervalMs;
    const same = datum.periodEnd === period;
    const nextAcc = same ? datum.spentThisPeriod + txSpend : txSpend;
    if (nextAcc > datum.periodMaxSpend) {
      throw new Error(
        `spend of ${txSpend} lovelace exceeds the period cap ` +
          `(${datum.periodMaxSpend} per ${datum.periodIntervalMs} ms)`,
      );
    }
    return { ...datum, spentThisPeriod: nextAcc, periodEnd: period };
  }

  /** Register the effect script's stake credential so its withdrawal can
   * run. Must happen before the `endProposal` transaction. */
  registerEffect = async (effectScript: PlutusScript): Promise<BuiltTx> => {
    return this.builder.build([registerWithdrawalScript(effectScript)], {
      payer: this.wallet,
    });
  };

  /**
   * Update the spending policy: admin only (the payer must be the admin
   * key). The period accumulator is preserved by construction.
   */
  updatePolicy = async (
    treasuryUtxo: UTxO,
    datum: TreasuryDatum,
    newPolicy: TreasuryPolicy,
  ): Promise<BuiltTx> => {
    assertSanePolicy(newPolicy);
    const { treasuryAddress, treasuryScript } = this.getScripts();
    const inLovelace = BigInt(
      treasuryUtxo.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0",
    );
    const newDatum: TreasuryDatum = {
      ...newPolicy,
      spentThisPeriod: datum.spentThisPeriod,
      periodEnd: datum.periodEnd,
    };
    return this.builder.build(
      [
        spend.plutus({
          utxo: treasuryUtxo,
          script: { code: treasuryScript, version: LANGUAGE_VERSION },
          redeemer: { data: treasuryRedeemers.updatePolicy(newDatum) },
          label: "treasury",
        }),
        output({
          address: treasuryAddress,
          value: { lovelace: inLovelace },
          datum: { type: "inline", data: treasuryDatumToData(newDatum) },
          label: "treasury",
        }),
      ],
      { payer: this.wallet },
    );
  };

  /**
   * Close the treasury: admin only. Drains the whole balance to
   * `payoutAddress`.
   */
  closeTreasury = async (
    treasuryUtxo: UTxO,
    payoutAddress: string,
  ): Promise<BuiltTx> => {
    const inLovelace = BigInt(
      treasuryUtxo.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0",
    );
    return this.builder.build(
      [
        spend.plutus({
          utxo: treasuryUtxo,
          script: { code: this.treasuryCbor(), version: LANGUAGE_VERSION },
          redeemer: { data: treasuryRedeemers.close() },
          label: "treasury",
        }),
        output({
          address: payoutAddress,
          value: { lovelace: inLovelace },
          label: "payout",
        }),
      ],
      { payer: this.wallet },
    );
  };

  /**
   * Mint the governance token (one-shot `gov_token` policy). The seed UTxO
   * is spent, so the supply can never grow. The minted tokens are sent to
   * the payer's change address in an explicit output (Mesh does not route
   * minted assets anywhere by itself). Returns the built transaction and
   * the token unit.
   */
  mintGovToken = async (
    tokenName: string,
    supply: bigint,
  ): Promise<{ built: BuiltTx; unit: string; policyId: string }> => {
    const { utxos, changeAddress } = await this.builder.readPayer(this.wallet);
    const seed = utxos[0];
    if (seed === undefined) throw new Error("No UTxOs found in wallet");
    const tokenNameHex = stringToHex(tokenName);
    const govTokenScript = applyParamsToScript(
      this.govTokenCompiledCode,
      [
        builtinByteString(tokenNameHex),
        outputReference(seed.txHash, seed.outputIndex),
        // CIP-57 JSON form: an integer is `{ int: <number|bigint|string> }`,
        // not a bare number. The supply (2,000,000) is far inside the
        // safe-integer range.
        { int: Number(supply) },
      ],
      "JSON",
    );
    const policyId = resolveScriptHash(govTokenScript, LANGUAGE_VERSION);
    const unit = policyId + tokenNameHex;
    const built = await this.builder.build(
      [
        spend.pubKey({ utxo: seed, label: "seed" }),
        mint.plutus({
          script: { code: govTokenScript, version: LANGUAGE_VERSION },
          redeemer: { data: "" },
          assets: { [tokenNameHex]: supply },
        }),
        output({
          address: changeAddress,
          value: { lovelace: 2_000_000n, [unit]: supply },
          label: "govToken",
        }),
      ],
      { payer: this.wallet },
    );
    return { built, unit, policyId };
  };
}
