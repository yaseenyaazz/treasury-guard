import { describe, expect, it } from "vitest";

import {
  applyParamsToScript,
  deserializeAddress,
  mConStr1,
  serializeData,
} from "@meshsdk/core";
import { addressToData } from "@contracts-library/meshjs";

import {
  assertSanePolicy,
  decodeTreasuryDatum,
  getTreasuryValidators,
  initialDatum,
  policyMatches,
  treasuryDatumToData,
  treasuryOutputValue,
  treasuryRedeemers,
  TreasuryContract,
  type TreasuryPolicy,
} from "./treasury.js";
import { bundledBlueprint } from "./blueprint.generated.js";
import type { SettingsRef } from "./contract.js";

// Pure off-chain tests for the treasury bindings. The blueprint-dependent
// cases run only once the on-chain component has been built (the npm
// "pretest" hook bundles it); the datum/policy cases need no blueprint.
const bundled = bundledBlueprint !== null;

const ADMIN_KEY_HASH = "00000000000000000000000000000000000000000000000000000000";
// A real testnet address (brewed throwaway wallet; only its address is used).
const RECIPIENT =
  "addr_test1qzykecp3y7rs6n5tt7968skc4f60wr39xjd6t43e028s0rdj3zwd00aj04e0zhzgr44m7wnq0g3yg2h8s42auyl9r4qqtrtl0l";

const POLICY: TreasuryPolicy = {
  adminKeyHash: ADMIN_KEY_HASH,
  allowedRecipients: [RECIPIENT],
  perSpendLimit: 500_000_000n,
  periodIntervalMs: 86_400_000,
  periodMaxSpend: 1_000_000_000n,
  feeCap: 2_000_000n,
};

function offlineContract(settings: SettingsRef): TreasuryContract {
  return new TreasuryContract({
    // Pure derivation does not touch these; cast for the offline test.
    provider: undefined as never,
    wallet: undefined as never,
    network: "preprod",
    settings,
    proposalPolicy: "00000000000000000000000000000000000000000000000000000000",
  });
}

function settingsRef(): SettingsRef {
  return {
    policyId: "11111111111111111111111111111111111111111111111111111111",
    tokenName: "73657474696e6773",
    address: RECIPIENT,
  };
}

describe("Treasury off-chain", () => {
  it("encodes and decodes the datum, round-tripping every field", () => {
    const datum = initialDatum(POLICY);
    const cbor = serializeData(treasuryDatumToData(datum));
    const decoded = decodeTreasuryDatum(cbor);
    expect(decoded.adminKeyHash).toBe(ADMIN_KEY_HASH);
    // The allow-list round-trips through bech32 — including the stake part
    // of this base address — so callers can rebuild continuations from the
    // decoded datum instead of a stale copy.
    expect(decoded.allowedRecipients).toEqual([RECIPIENT]);
    expect(decoded.perSpendLimit).toBe(500_000_000n);
    expect(decoded.periodIntervalMs).toBe(86_400_000);
    expect(decoded.periodMaxSpend).toBe(1_000_000_000n);
    expect(decoded.feeCap).toBe(2_000_000n);
    expect(decoded.spentThisPeriod).toBe(0n);
    expect(decoded.periodEnd).toBe(0);
  });

  it("rejects a datum that is not a TreasuryDatum", () => {
    const cbor = serializeData(treasuryDatumToData(initialDatum(POLICY)));
    // A different constructor shape (constr 1, no fields) must not decode.
    const other = serializeData(mConStr1([]));
    expect(() => decodeTreasuryDatum(other)).toThrow();
    expect(() => decodeTreasuryDatum(cbor.slice(0, 10))).toThrow();
  });

  it("rejects insane policies", () => {
    expect(() => assertSanePolicy({ ...POLICY, perSpendLimit: 0n })).toThrow();
    expect(() => assertSanePolicy({ ...POLICY, periodIntervalMs: 0 })).toThrow();
    expect(() => assertSanePolicy({ ...POLICY, periodMaxSpend: -1n })).toThrow();
    expect(() => assertSanePolicy({ ...POLICY, feeCap: 0n })).toThrow();
    expect(() => assertSanePolicy({ ...POLICY, allowedRecipients: [] })).toThrow();
    expect(() => assertSanePolicy(POLICY)).not.toThrow();
  });

  it("advances the accumulator inside one period and rolls over cleanly", () => {
    const datum = initialDatum(POLICY);
    const first = TreasuryContract.advanceDatum(datum, 100_000_000n, 1_000_000);
    expect(first.spentThisPeriod).toBe(100_000_000n);
    expect(first.periodEnd).toBe(86_400_000);
    const second = TreasuryContract.advanceDatum(first, 50_000_000n, 2_000_000);
    expect(second.spentThisPeriod).toBe(150_000_000n);
    expect(second.periodEnd).toBe(86_400_000);
    // A spend in the next bucket starts a fresh accumulator.
    const next = TreasuryContract.advanceDatum(second, 10_000_000n, 86_400_001);
    expect(next.spentThisPeriod).toBe(10_000_000n);
    expect(next.periodEnd).toBe(172_800_000);
  });

  it("refuses a spend that would exceed the period cap", () => {
    const datum = initialDatum(POLICY);
    expect(() => TreasuryContract.advanceDatum(datum, 1_000_000_001n, 1_000_000)).toThrow(
      /period cap/,
    );
    const half = TreasuryContract.advanceDatum(datum, 600_000_000n, 1_000_000);
    expect(() => TreasuryContract.advanceDatum(half, 500_000_000n, 2_000_000)).toThrow(
      /period cap/,
    );
  });

  it("gives each redeemer a distinct constructor index", () => {
    // Mesh Data represents a constructor as `{ alternative, fields }`.
    // The Spend redeemer carries BOTH the effect hash and the treasury hash
    // the effect is bound to (see the on-chain `effect_treasury == own_hash`
    // check).
    const spend = treasuryRedeemers.spend("aabbcc", "ddeeff");
    const update = treasuryRedeemers.updatePolicy(initialDatum(POLICY));
    expect(treasuryRedeemers.deposit()).toMatchObject({ alternative: 0 });
    expect(spend).toMatchObject({ alternative: 1, fields: ["aabbcc", "ddeeff"] });
    expect(update).toMatchObject({ alternative: 2 });
    expect(treasuryRedeemers.close()).toMatchObject({ alternative: 3 });
  });

  it("matches a datum against a policy, ignoring the accumulator", () => {
    const datum = initialDatum(POLICY);
    expect(policyMatches(datum, POLICY)).toBe(true);
    expect(policyMatches(datum, { ...POLICY, adminKeyHash: "ff".repeat(28) })).toBe(
      false,
    );
    expect(policyMatches(datum, { ...POLICY, allowedRecipients: [] })).toBe(false);
    expect(policyMatches(datum, { ...POLICY, feeCap: 1n })).toBe(false);
    // A spent datum still matches: the accumulator is state, not policy.
    expect(
      policyMatches({ ...datum, spentThisPeriod: 123n, periodEnd: 86_400_000 }, POLICY),
    ).toBe(true);
    // Allow-list order does not matter.
    const other = "addr_test1qz2fxv2umyhttkxyxp8x0dlpdt3k6cwng5pxj3jhsydzr3jcu5d8ps7zex2k2xt3uqxgjqnnj83ws8lhrn648jjxtwfcq4z9r7c";
    expect(
      policyMatches(datum, { ...POLICY, allowedRecipients: [RECIPIENT, other] }),
    ).toBe(false);
    expect(
      policyMatches(
        { ...datum, allowedRecipients: [other, RECIPIENT] },
        { ...POLICY, allowedRecipients: [RECIPIENT, other] },
      ),
    ).toBe(true);
  });

  it("reproduces every non-ADA asset in the continuation value", () => {
    const dustPolicy = "a".repeat(56);
    const utxo = {
      output: {
        amount: [
          { unit: "lovelace", quantity: "100000000" },
          { unit: dustPolicy + "64757374", quantity: "1" },
          { unit: dustPolicy + "6f74686572", quantity: "7" },
        ],
      },
    } as never;
    const value = treasuryOutputValue(utxo, 95_000_000n);
    expect(value).toEqual({
      lovelace: 95_000_000n,
      [dustPolicy + "64757374"]: 1n,
      [dustPolicy + "6f74686572"]: 7n,
    });
  });

  it.runIf(bundled)("bundles the three treasury validators from the blueprint", () => {
    const { treasury, effect, govToken } = getTreasuryValidators(bundledBlueprint!);
    expect(treasury.length).toBeGreaterThan(0);
    expect(effect.length).toBeGreaterThan(0);
    expect(govToken.length).toBeGreaterThan(0);
  });

  it.runIf(bundled)(
    "derives a treasury address and effect script from the bundled blueprint",
    () => {
      const contract = offlineContract(settingsRef());
      const scripts = contract.getScripts();
      expect(scripts.treasuryHash).toMatch(/^[0-9a-f]{56}$/);
      expect(scripts.treasuryAddress.startsWith("addr_test")).toBe(true);
      const effect = contract.effectCbor(RECIPIENT, 100_000_000n);
      expect(effect.code.length).toBeGreaterThan(0);
      expect(effect.version).toBe("V3");
    },
  );

  it.runIf(bundled)(
    "derives an enterprise treasury address (no stake credential)",
    () => {
      // The on-chain continuation rule rejects staked continuations, so
      // the builder's treasury address must carry no stake credential.
      const contract = offlineContract(settingsRef());
      const { treasuryAddress } = contract.getScripts();
      const { stakeCredentialHash, stakeScriptCredentialHash } =
        deserializeAddress(treasuryAddress);
      // `deserializeAddress` reports no stake credential as "".
      expect(stakeCredentialHash ?? "").toBe("");
      expect(stakeScriptCredentialHash ?? "").toBe("");
    },
  );

  it.runIf(bundled)(
    "binds the effect script to this treasury's hash",
    () => {
      const contract = offlineContract(settingsRef());
      const effect = contract.effectCbor(RECIPIENT, 100_000_000n);
      // Re-derive the same script by hand: the treasury hash in the
      // parameters must be the contract's own hash.
      const { effect: effectCode } = getTreasuryValidators(bundledBlueprint!);
      const rederived = applyParamsToScript(effectCode, [
        "00000000000000000000000000000000000000000000000000000000",
        contract.treasuryHash(),
        addressToData(RECIPIENT),
        100_000_000n,
      ]);
      expect(effect.code).toBe(rederived);
    },
  );

  it.runIf(bundled)(
    "spendParts carries dust into the continuation and binds the redeemer",
    () => {
      const contract = offlineContract(settingsRef());
      const datum = initialDatum(POLICY);
      const dustPolicy = "a".repeat(56);
      const dustUnit = dustPolicy + "64757374";
      const utxo = {
        input: { txHash: "00".repeat(32), outputIndex: 0 },
        output: {
          address: contract.getScripts().treasuryAddress,
          amount: [
            { unit: "lovelace", quantity: "100000000" },
            { unit: dustUnit, quantity: "1" },
          ],
          plutusData: serializeData(treasuryDatumToData(datum)),
        },
      } as never;
      const parts = contract.spendParts({
        treasuryUtxo: utxo,
        datum,
        newDatum: TreasuryContract.advanceDatum(datum, 5_200_000n, 1_000_000),
        effectHash: "44".repeat(28),
        settingsUtxo: utxo,
        recipient: RECIPIENT,
        payoutLovelace: 5_000_000n,
        validFrom: 1_000_000,
        validUntil: 1_060_000,
      });
      type PartShape = {
        kind?: string;
        label?: string;
        output?: {
          amount?: {
            coin?: string;
            multiasset?: Record<string, Record<string, string>>;
          };
        };
        witness?: { redeemer?: { data?: { hex?: string } } };
      };
      const shape = parts as unknown as PartShape[];
      const continuation = shape.find(
        (p) => p.kind === "output" && p.label === "treasury",
      );
      expect(continuation?.output?.amount?.coin).toBe("95000000");
      expect(
        continuation?.output?.amount?.multiasset?.[dustPolicy]?.["64757374"],
      ).toBe("1");
      // The Spend redeemer names the effect AND this treasury's hash.
      const spend = shape.find((p) => p.kind === "spend");
      expect(spend?.witness?.redeemer?.data?.hex).toContain(contract.treasuryHash());
    },
  );

  it.runIf(bundled)(
    "getTreasuryUtxo skips a planted UTxO and takes the verified one",
    async () => {
      const plantedDatum = initialDatum({
        ...POLICY,
        adminKeyHash: "ff".repeat(28),
      });
      const realDatum = initialDatum(POLICY);
      const mkUtxo = (datum: ReturnType<typeof initialDatum>, index: number) => ({
        input: { txHash: "11".repeat(32), outputIndex: index },
        output: {
          address: "addr_test1wpt2np7rfuvllqmcrnfsajvkqj99cdg3za70p3fzscztkpgqfdrm7",
          amount: [{ unit: "lovelace", quantity: "100000000" }],
          plutusData: serializeData(treasuryDatumToData(datum)),
        },
      });
      const planted = mkUtxo(plantedDatum, 0);
      const real = mkUtxo(realDatum, 1);
      const provider = {
        fetchAddressUTxOs: async () => [planted, real],
      };
      const contract = new TreasuryContract({
        provider: provider as never,
        wallet: undefined as never,
        network: "preprod",
        settings: settingsRef(),
        proposalPolicy: "00000000000000000000000000000000000000000000000000000000",
      });
      // Planted first in the list, real second: the verified one must win.
      const found = await contract.getTreasuryUtxo(POLICY);
      expect(found?.input.outputIndex).toBe(1);
      // Planted only: nothing is returned — never spend an unverified UTxO.
      const plantedOnly = {
        fetchAddressUTxOs: async () => [planted],
      };
      const contract2 = new TreasuryContract({
        provider: plantedOnly as never,
        wallet: undefined as never,
        network: "preprod",
        settings: settingsRef(),
        proposalPolicy: "00000000000000000000000000000000000000000000000000000000",
      });
      await expect(contract2.getTreasuryUtxo(POLICY)).resolves.toBeUndefined();
    },
  );
});
