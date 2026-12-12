import { deserializeDatum, type BuiltTx, type UTxO } from "@meshsdk/core";

import type { ProposalDatum, ProposalStatus } from "@contracts-library/meshjs";
import type { VestingDatum } from "@contracts-library/meshjs";
import type { GiftCardProvider } from "../../off-chain/src/contract.ts";

/**
 * Shared chain helpers: formatting, tx submission, datum decoding.
 *
 * The treasury datum is decoded with the off-chain `decodeTreasuryDatum`
 * (see hooks.ts) — it returns the full datum including the allow-list as
 * bech32 addresses, so this file does not re-implement that decoding.
 */

export function lovelaceToAda(lovelace: bigint | number): string {
  const value = typeof lovelace === "bigint" ? lovelace : BigInt(lovelace);
  const whole = value / 1_000_000n;
  const frac = value % 1_000_000n;
  if (frac === 0n) return `${whole.toString()} ADA`;
  return `${whole.toString()}.${frac.toString().padStart(6, "0").replace(/0+$/, "")} ADA`;
}

export function shortAddress(address: string): string {
  if (address.length <= 20) return address;
  return `${address.slice(0, 12)}…${address.slice(-8)}`;
}

export function shortHash(hash: string): string {
  if (hash.length <= 16) return hash;
  return `${hash.slice(0, 10)}…${hash.slice(-6)}`;
}

export function formatTime(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "—";
  return new Date(ms).toLocaleString();
}

export function formatDuration(ms: number): string {
  if (ms <= 0) return "0s";
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h ${m % 60}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}

/** Sign a built transaction with its payer wallet and submit it. */
export async function signAndSubmit(built: BuiltTx): Promise<string> {
  await built.sign();
  await built.submit();
  return built.txHash;
}

/** Wait until a submitted tx's outputs are queryable (indexers 404 until then). */
export async function waitForTx(
  provider: GiftCardProvider,
  txHash: string,
  timeoutMs = 180_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      if ((await provider.fetchUTxOs(txHash)).length > 0) return;
    } catch {
      // Not indexed yet.
    }
    if (Date.now() > deadline) throw new Error(`tx ${txHash} was not confirmed in time`);
    await new Promise((r) => setTimeout(r, 2000));
  }
}

/** The chain's "now": the latest block's time (POSIX ms). */
export async function chainTime(provider: GiftCardProvider): Promise<number> {
  // Koios does not serve `blocks/latest` (404) — its tip endpoint carries
  // `block_time` instead. Try the tip first (Koios, the default provider
  // when no Demeter key is set), then fall back to `blocks/latest`
  // (Blockfrost-style providers, e.g. Demeter). Mirrors chainTime in
  // off-chain/src/settings.ts.
  try {
    const tip = (await provider.get("tip")) as unknown;
    const first = Array.isArray(tip) ? tip[0] : tip;
    if (first && typeof (first as { block_time?: unknown }).block_time === "number") {
      return (first as { block_time: number }).block_time * 1000;
    }
  } catch {
    // Not a Koios provider (or no tip) — fall through to blocks/latest.
  }
  const block = await provider.get("blocks/latest");
  return Number(block.time) * 1000;
}

// ---------------------------------------------------------------------------
// Datum decoding (CIP-57 JSON form from `deserializeDatum`)
// ---------------------------------------------------------------------------

type PlutusJson = {
  constructor?: number | bigint;
  fields?: PlutusJson[];
  int?: number | bigint;
  bytes?: string;
  list?: PlutusJson[];
};

function ctor(value: PlutusJson | undefined): number | null {
  const index = value?.constructor;
  return typeof index === "number" || typeof index === "bigint" ? Number(index) : null;
}

function jsonInt(value: PlutusJson | undefined): bigint {
  if (value?.int === undefined) throw new Error("expected an integer in the datum");
  return BigInt(value.int);
}

function jsonBytes(value: PlutusJson | undefined): string {
  if (typeof value?.bytes !== "string") throw new Error("expected bytes in the datum");
  return value.bytes;
}

function jsonList(value: PlutusJson | undefined): PlutusJson[] {
  return value?.list ?? value?.fields ?? [];
}

/** The DAO settings UTxO (the one carrying an inline datum) at its address. */
export async function findDaoSettingsUtxo(
  provider: GiftCardProvider,
  settingsAddress: string,
): Promise<UTxO | undefined> {
  const utxos = await provider.fetchAddressUTxOs(settingsAddress);
  return utxos.find((u) => u.output.plutusData !== undefined);
}

/** A stake position UTxO owned by `ownerKeyHash`, or undefined. */
export async function findStakeUtxo(
  provider: GiftCardProvider,
  stakeAddress: string,
  ownerKeyHash: string,
): Promise<UTxO | undefined> {
  const utxos = await provider.fetchAddressUTxOs(stakeAddress);
  for (const utxo of utxos) {
    if (!utxo.output.plutusData) continue;
    try {
      const json = deserializeDatum<PlutusJson>(utxo.output.plutusData);
      const owner = json.fields?.[0];
      if (owner && ctor(owner) === 0 && jsonBytes(owner.fields?.[0]) === ownerKeyHash) return utxo;
    } catch {
      // Not a stake datum — skip.
    }
  }
  return undefined;
}

/** The stake locked in a stake-position UTxO for a token unit. */
export function stakeOf(utxo: UTxO, tokenUnit: string): bigint {
  return BigInt(utxo.output.amount.find((a) => a.unit === tokenUnit)?.quantity ?? "0");
}

/** The proposal NFT name carried by a proposal UTxO (its proposal id). */
export function proposalIdOf(utxo: UTxO, proposalPolicy: string): string {
  const asset = utxo.output.amount.find((a) => a.unit.startsWith(proposalPolicy));
  return asset ? asset.unit.slice(proposalPolicy.length) : "";
}

/** A decoded vote artifact: which proposal it votes on, for which option. */
export type DecodedVote = {
  utxo: UTxO;
  proposalId: string;
  votedOption: number;
  stake: bigint;
  ownerKeyHash: string;
};

export function decodeVoteDatum(utxo: UTxO): DecodedVote | null {
  try {
    if (!utxo.output.plutusData) return null;
    const json = deserializeDatum<PlutusJson>(utxo.output.plutusData);
    const fields = json.fields ?? [];
    // VoteDatum = Constr 0 [stakeOwner, proposal, votedOption, stake]
    if (ctor(json) !== 0 || fields.length !== 4) return null;
    const owner = fields[0];
    if (ctor(owner) !== 0) return null;
    return {
      utxo,
      ownerKeyHash: jsonBytes(owner.fields?.[0]),
      proposalId: jsonBytes(fields[1]),
      votedOption: Number(jsonInt(fields[2])),
      stake: jsonInt(fields[3]),
    };
  } catch {
    return null;
  }
}

/** A decoded DAO proposal datum, with its on-chain UTxO. */
export type DecodedProposal = {
  utxo: UTxO;
  datum: ProposalDatum;
  /** Effect script hash this proposal votes on (results[0]). */
  effectHash: string;
};

export function decodeProposalDatum(utxo: UTxO): DecodedProposal | null {
  try {
    if (!utxo.output.plutusData) return null;
    const json = deserializeDatum<PlutusJson>(utxo.output.plutusData);
    const fields = json.fields ?? [];
    if (ctor(json) !== 0 || fields.length !== 5) return null;
    const statusJson = fields[3];
    const statusCtor = ctor(statusJson);
    let status: ProposalStatus;
    if (statusCtor === 0) {
      status = { kind: "Draft", cosigningStake: jsonInt(statusJson.fields?.[0]) };
    } else if (statusCtor === 1) {
      status = { kind: "Voting" };
    } else if (statusCtor === 2) {
      status = {
        kind: "Tally",
        votes: jsonList(statusJson.fields?.[0]).map((v) => jsonInt(v)),
      };
    } else {
      return null;
    }
    const results = jsonList(fields[4]).map((r) => jsonBytes(r));
    const thresholdsJson = fields[0]?.fields ?? [];
    const timingJson = fields[1]?.fields ?? [];
    const datum: ProposalDatum = {
      thresholds: {
        create: jsonInt(thresholdsJson[0]),
        cosign: jsonInt(thresholdsJson[1]),
        accept: jsonInt(thresholdsJson[2]),
        vote: jsonInt(thresholdsJson[3]),
        execute: jsonInt(thresholdsJson[4]),
      },
      timingConfig: {
        draftLength: Number(jsonInt(timingJson[0])),
        votingLength: Number(jsonInt(timingJson[1])),
        tallyLength: Number(jsonInt(timingJson[2])),
      },
      startTime: Number(jsonInt(fields[2])),
      status,
      results,
    };
    return { utxo, datum, effectHash: results[0] ?? "" };
  } catch {
    return null;
  }
}

/** Proposal phase boundaries, from startTime + timings. */
export function proposalPhaseEnds(datum: ProposalDatum): {
  draftEnd: number;
  votingEnd: number;
  tallyEnd: number;
} {
  const draftEnd = datum.startTime + datum.timingConfig.draftLength;
  const votingEnd = draftEnd + datum.timingConfig.votingLength;
  const tallyEnd = votingEnd + datum.timingConfig.tallyLength;
  return { draftEnd, votingEnd, tallyEnd };
}

/** A decoded linear-vesting position, with its on-chain UTxO. */
export type DecodedVesting = {
  utxo: UTxO;
  datum: VestingDatum;
  /** Lovelace locked in the position (the UTxO's ADA). */
  lockedLovelace: bigint;
};

export function decodeVestingDatum(utxo: UTxO): DecodedVesting | null {
  try {
    if (!utxo.output.plutusData) return null;
    const json = deserializeDatum<PlutusJson>(utxo.output.plutusData);
    const fields = json.fields ?? [];
    // VestingDatum = Constr 0 [beneficiary, locker, [VestedAsset], start, end, recovery]
    if (ctor(json) !== 0 || fields.length !== 6) return null;
    const credential = (value: PlutusJson | undefined): { kind: "key" | "script"; hash: string } | null => {
      const c = ctor(value);
      if (c === 0 || c === 1) return { kind: c === 0 ? "key" : "script", hash: jsonBytes(value?.fields?.[0]) };
      return null;
    };
    const beneficiary = credential(fields[0]);
    const locker = credential(fields[1]);
    if (!beneficiary || !locker) return null;
    const vesting = jsonList(fields[2]).map((a) => {
      const af = a.fields ?? [];
      return {
        policyId: jsonBytes(af[0]),
        assetName: jsonBytes(af[1]),
        total: jsonInt(af[2]),
      };
    });
    const datum: VestingDatum = {
      beneficiary,
      locker,
      vesting,
      startTime: Number(jsonInt(fields[3])),
      endTime: Number(jsonInt(fields[4])),
      recoveryTime: Number(jsonInt(fields[5])),
    };
    const lockedLovelace = BigInt(
      utxo.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0",
    );
    return { utxo, datum, lockedLovelace };
  } catch {
    return null;
  }
}
