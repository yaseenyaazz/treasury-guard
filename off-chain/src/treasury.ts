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
  serializeAddressObj,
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
  spend: (effectHash: string, effectTreasuryHash: string) =>
    mConStr1([effectHash, effectTreasuryHash]),
  updatePolicy: (newDatum: TreasuryDatum) =>
    mConStr2([treasuryDatumToData(newDatum)]),
  close: () => mConStr3([]),
};

type PlutusJson = {
  constructor?: number | bigint;
  fields?: PlutusJson[];
  list?: PlutusJson[];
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

function jsonCtor(value: PlutusJson | undefined): number | null {
  const ctor = value?.constructor;
  return typeof ctor === "number" || typeof ctor === "bigint" ? Number(ctor) : null;
}

function jsonList(value: PlutusJson | undefined): PlutusJson[] {
  if (!Array.isArray(value?.list)) throw new Error("expected a list in the datum");
  return value.list;
}

/** A Plutus credential: `Constr 0 [bytes]` (key) or `Constr 1 [bytes]` (script). */
function jsonCredential(value: PlutusJson | undefined): {
  hash: string;
  isScript: boolean;
} {
  const ctor = jsonCtor(value);
  if (ctor !== 0 && ctor !== 1) throw new Error("expected a credential in the datum");
  const fields = value?.fields ?? [];
  if (fields.length !== 1) throw new Error("expected a credential in the datum");
  return { hash: jsonBytes(fields[0]), isScript: ctor === 1 };
}

/** A Plutus bytes node. Built through a cast: a plain `{bytes}` literal
 * fails assignability because every object inherits `constructor: Function`
 * from `Object.prototype`, which conflicts with PlutusJson's `constructor`
 * field. */
function jsonBytesNode(hash: string): PlutusJson {
  return { bytes: hash } as PlutusJson;
}

/**
 * A Plutus `Option<StakeCredential>` in CIP-57 JSON form: `Constr 1 []`
 * (None), or `Constr 0 [Constr 0 [credential]]` (Some(Inline(credential))).
 * Pointer stake addresses are not supported (the encoder never produces
 * them). Note: `serializeAddressObj` takes this JSON form, NOT the Mesh
 * `{alternative, fields}` form — passing Mesh Data throws "Malformed Plutus
 * data json".
 */
function jsonStakeData(value: PlutusJson | undefined): PlutusJson {
  const ctor = jsonCtor(value);
  if (ctor === 1) return { constructor: 1, fields: [] };
  if (ctor !== 0) {
    throw new Error("expected a stake credential option in the datum");
  }
  const fields = value?.fields ?? [];
  if (fields.length !== 1) {
    throw new Error("expected a stake credential option in the datum");
  }
  const inline = fields[0];
  if (jsonCtor(inline) !== 0 || (inline?.fields ?? []).length !== 1) {
    throw new Error(
      "unsupported stake credential in the datum (only inline is supported)",
    );
  }
  const cred = jsonCredential(inline.fields![0]);
  const credJson: PlutusJson = {
    constructor: cred.isScript ? 1 : 0,
    fields: [jsonBytesNode(cred.hash)],
  };
  return { constructor: 0, fields: [{ constructor: 0, fields: [credJson] }] };
}

/**
 * A Plutus `Address` (`Constr 0 [payment, stake]`) back to bech32. The
 * network id is not part of the Plutus representation, so the caller
 * supplies it (`0` = testnet, `1` = mainnet; this project is testnet).
 */
export function datumAddressToBech32(
  value: PlutusJson,
  networkId: 0 | 1 = 0,
): string {
  if (jsonCtor(value) !== 0) throw new Error("expected an address in the datum");
  const fields = value?.fields ?? [];
  if (fields.length !== 2) throw new Error("expected an address in the datum");
  const payment = jsonCredential(fields[0]);
  const stake = jsonStakeData(fields[1]);
  const data: PlutusJson = {
    constructor: 0,
    fields: [
      {
        constructor: payment.isScript ? 1 : 0,
        fields: [jsonBytesNode(payment.hash)],
      },
      stake,
    ],
  };
  return serializeAddressObj(
    data as unknown as Parameters<typeof serializeAddressObj>[0],
    networkId,
  );
}

/**
 * Decode a full treasury datum, including the allow-list. The allow-list
 * round-trips through bech32 (see `datumAddressToBech32`); callers must use
 * the decoded list when rebuilding a continuation, never a stale copy.
 */
export function decodeTreasuryDatum(
  datumCbor: string,
  networkId: 0 | 1 = 0,
): TreasuryDatum {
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
    allowedRecipients: jsonList(fields[1]).map((a) =>
      datumAddressToBech32(a, networkId),
    ),
    perSpendLimit: jsonInt(fields[2]),
    periodIntervalMs: Number(jsonInt(fields[3])),
    periodMaxSpend: jsonInt(fields[4]),
    feeCap: jsonInt(fields[5]),
    spentThisPeriod: jsonInt(fields[6]),
    periodEnd: Number(jsonInt(fields[7])),
  };
}

/** Do two policies agree on every field the datum carries (the period
 * accumulator is state, not policy, and is not compared)? */
export function policyMatches(datum: TreasuryDatum, policy: TreasuryPolicy): boolean {
  if (datum.adminKeyHash !== policy.adminKeyHash) return false;
  if (datum.perSpendLimit !== policy.perSpendLimit) return false;
  if (datum.periodIntervalMs !== policy.periodIntervalMs) return false;
  if (datum.periodMaxSpend !== policy.periodMaxSpend) return false;
  if (datum.feeCap !== policy.feeCap) return false;
  const got = new Set(datum.allowedRecipients);
  return (
    policy.allowedRecipients.length === got.size &&
    policy.allowedRecipients.every((a) => got.has(a))
  );
}

/**
 * The full asset list of a treasury UTxO as a Mesh value object, with the
 * lovelace quantity replaced by `lovelace`. Non-ADA assets are reproduced
 * verbatim: the on-chain validator requires identical non-ADA assets in
 * every continuation, so a builder that emits lovelace-only outputs bricks
 * the treasury the moment anything (even 1 unit of dust) is sent to it.
 */
export function treasuryOutputValue(
  utxo: UTxO,
  lovelace: bigint,
): Record<string, bigint> {
  const value: Record<string, bigint> = { lovelace };
  for (const asset of utxo.output.amount) {
    if (asset.unit === "lovelace") continue;
    value[asset.unit] = BigInt(asset.quantity);
  }
  return value;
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
  /**
   * Optional override for the treasury address (the deployed address from
   * the deployment record, e.g. `VITE_TREASURY_ADDRESS`). When set,
   * `getScripts()` returns it instead of the derived address. The deploy
   * creates the treasury at an enterprise address (no stake credential),
   * but the browser bundle can derive a base address (with a stake
   * credential) for the same script, which makes the dashboard read an
   * empty address and report 0 ADA. The override is a verified fact from
   * the deployment record, so it wins; a mismatch is warned about once.
   */
  treasuryAddress?: string;
};

export class TreasuryContract {
  private readonly provider: GiftCardProvider;
  private readonly wallet: TxWallet;
  private readonly settings: SettingsRef;
  private readonly proposalPolicy: string;
  private readonly networkId: 0 | 1;
  private readonly builder: TxBuilder;
  private readonly treasuryCompiledCode: string;
  private readonly effectCompiledCode: string;
  private readonly govTokenCompiledCode: string;
  private readonly treasuryAddressOverride?: string;
  private warnedAddressMismatch = false;
  /** The policy this instance created (if any): `getTreasuryUtxo` verifies
   * candidate UTxOs against it when the caller passes no policy. */
  private knownPolicy?: TreasuryPolicy;

  constructor(input: TreasuryContractInput) {
    this.provider = input.provider;
    this.wallet = input.wallet;
    this.settings = input.settings;
    this.proposalPolicy = input.proposalPolicy;
    this.treasuryAddressOverride = input.treasuryAddress?.trim() || undefined;
    this.networkId = input.network === "mainnet" ? 1 : 0;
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
   * parameters to the poll-effect script. The effect is always bound to
   * THIS treasury's hash: the on-chain `Spend` redeemer carries the same
   * hash and the validator requires it to equal its own hash, so an effect
   * built for another treasury cannot authorise a spend here. */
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
    const derivedAddress = this.builder.scriptAddress({
      code: treasuryScript,
      version: LANGUAGE_VERSION,
    });
    // The deployed address is a fact from the deployment record. When the
    // caller configured one, trust it: the browser bundle can derive a
    // base address (with a stake credential) for the same script while the
    // deploy created an enterprise address (no stake), which makes the
    // dashboard read an empty address and report 0 ADA. Warn once so the
    // mismatch stays visible instead of failing silently.
    const treasuryAddress =
      this.treasuryAddressOverride ?? derivedAddress;
    if (
      this.treasuryAddressOverride &&
      this.treasuryAddressOverride !== derivedAddress &&
      !this.warnedAddressMismatch
    ) {
      this.warnedAddressMismatch = true;
      console.warn(
        `[treasury] configured treasury address ${this.treasuryAddressOverride} differs from derived ${derivedAddress}; using the configured address.`,
      );
    }
    return { treasuryScript, treasuryAddress, treasuryHash };
  }

  /** The treasury UTxO (the single UTxO at the treasury address carrying an
   * inline datum), or undefined.
   *
   * A UTxO at the treasury address is NOT trusted on sight: anyone can
   * plant a UTxO there whose datum names an attacker as admin, and the
   * on-chain validator enforces whatever datum is on the spent UTxO. So
   * every candidate's datum is decoded and must match the locally-known
   * policy (the `expectedPolicy` argument, else the policy this instance
   * created): admin, allow-list, and all limits. Candidates that fail to
   * decode, or whose datum does not match, are skipped — never funded,
   * spent, or closed. Callers that did not create the treasury MUST pass
   * the policy they deployed with; without it only a sanity check applies.
   */
  async getTreasuryUtxo(
    expectedPolicy?: TreasuryPolicy,
  ): Promise<UTxO | undefined> {
    const { treasuryAddress } = this.getScripts();
    const utxos = await this.provider.fetchAddressUTxOs(treasuryAddress);
    const policy = expectedPolicy ?? this.knownPolicy;
    for (const utxo of utxos) {
      if (utxo.output.plutusData === undefined) continue;
      let datum: TreasuryDatum;
      try {
        datum = decodeTreasuryDatum(utxo.output.plutusData, this.networkId);
      } catch {
        continue;
      }
      if (policy !== undefined) {
        if (!policyMatches(datum, policy)) continue;
      } else {
        try {
          assertSanePolicy(datum);
        } catch {
          continue;
        }
      }
      return utxo;
    }
    return undefined;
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
    this.knownPolicy = policy;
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
          value: treasuryOutputValue(treasuryUtxo, inLovelace + addedLovelace),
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
   * Ordering: when combined with `endProposalParts`, put these parts FIRST
   * and pass `includeValidity: false` to `endProposalParts`. MeshJS rejects
   * a build holding two `validity` parts, so the combined transaction must
   * carry exactly one: the treasury's window — with its upper bound, which
   * the on-chain bucket check needs — is the binding one. `endProposal`
   * only needs `validFrom >= tallyEnd`, which the same window satisfies.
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
        redeemer: {
          data: treasuryRedeemers.spend(input.effectHash, this.treasuryHash()),
        },
        label: "treasury",
      }),
      output({
        address: treasuryAddress,
        value: treasuryOutputValue(
          input.treasuryUtxo,
          inLovelace - input.payoutLovelace,
        ),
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
          value: treasuryOutputValue(treasuryUtxo, inLovelace),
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
          // Close drains everything, including any non-ADA assets that were
          // dusted into the treasury — emitting lovelace only would strand
          // them at the script address forever.
          value: treasuryOutputValue(treasuryUtxo, inLovelace),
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
