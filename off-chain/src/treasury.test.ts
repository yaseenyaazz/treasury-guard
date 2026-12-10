import { describe, expect, it } from "vitest";

import { mConStr1, serializeData } from "@meshsdk/core";

import {
  assertSanePolicy,
  decodeTreasuryDatum,
  getTreasuryValidators,
  initialDatum,
  treasuryDatumToData,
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
  it("encodes and decodes the datum, round-tripping the scalar fields", () => {
    const datum = initialDatum(POLICY);
    const cbor = serializeData(treasuryDatumToData(datum));
    const decoded = decodeTreasuryDatum(cbor);
    expect(decoded.adminKeyHash).toBe(ADMIN_KEY_HASH);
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
    const spend = treasuryRedeemers.spend("aabbcc");
    const update = treasuryRedeemers.updatePolicy(initialDatum(POLICY));
    expect(treasuryRedeemers.deposit()).toMatchObject({ alternative: 0 });
    expect(spend).toMatchObject({ alternative: 1 });
    expect(update).toMatchObject({ alternative: 2 });
    expect(treasuryRedeemers.close()).toMatchObject({ alternative: 3 });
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
});
