// @vitest-environment node
import { describe, expect, it } from "vitest";

import {
  decodeTreasuryDatum,
  treasuryDatumToData,
  type TreasuryPolicy,
} from "../../off-chain/src/treasury.ts";
import { serializeData } from "@meshsdk/core";

/**
 * Treasury datum round-trip through the off-chain decoder.
 *
 * Runs in the Node environment (not jsdom): `serializeAddressObj` — used by
 * the decoder to turn datum credentials back into bech32 — fails under
 * jsdom's realm (`radix2.encode input should be Uint8Array`), a vitest
 * artifact, not a decoder bug. It works in plain Node and in the Vite
 * browser bundle, and the off-chain suite (Node env) covers the same
 * decoder. The app itself runs in a real browser, not jsdom.
 */
describe("treasury datum round-trip (off-chain decoder)", () => {
  // A real testnet address (brewed throwaway wallet; only its address is
  // used) — the same one the off-chain tests use. The other two are
  // Mesh-generated from fixed key hashes (verified round-trip in Node).
  // (A second literal from the off-chain tests has an invalid checksum and
  // is only ever compared as a string there — do not reuse it.)
  const recipientA =
    "addr_test1qzykecp3y7rs6n5tt7968skc4f60wr39xjd6t43e028s0rdj3zwd00aj04e0zhzgr44m7wnq0g3yg2h8s42auyl9r4qqtrtl0l";
  const recipientB =
    "addr_test1qrxvenxvenxvenxvenxvenxvenxvenxvenxvenxvenxvenxamhwamhwamhwamhwamhwamhwamhwamhwamhwamhwamhwsj7ull9";
  const enterprise = "addr_test1vrhwamhwamhwamhwamhwamhwamhwamhwamhwamhwamhwams8feqqp";

  it("encodes a policy to a datum and decodes it back, allow-list included", () => {
    const policy: TreasuryPolicy = {
      adminKeyHash: "ab".repeat(28),
      allowedRecipients: [recipientA, recipientB, enterprise],
      perSpendLimit: 100_000_000n,
      periodIntervalMs: 30 * 24 * 3600 * 1000,
      periodMaxSpend: 500_000_000n,
      feeCap: 2_000_000n,
    };
    const datum = {
      ...policy,
      spentThisPeriod: 42_000_000n,
      periodEnd: 1_800_000_000_000,
    };
    const cbor = serializeData(treasuryDatumToData(datum));
    const decoded = decodeTreasuryDatum(cbor);
    expect(decoded.adminKeyHash).toBe(policy.adminKeyHash);
    expect(decoded.allowedRecipients).toEqual(policy.allowedRecipients);
    expect(decoded.perSpendLimit).toBe(policy.perSpendLimit);
    expect(decoded.periodIntervalMs).toBe(policy.periodIntervalMs);
    expect(decoded.periodMaxSpend).toBe(policy.periodMaxSpend);
    expect(decoded.feeCap).toBe(policy.feeCap);
    expect(decoded.spentThisPeriod).toBe(42_000_000n);
    expect(decoded.periodEnd).toBe(1_800_000_000_000);
  });
});
