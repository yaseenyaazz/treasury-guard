import { useCallback, useEffect, useState } from "react";
import { vestingScriptAddress } from "@contracts-library/meshjs";

import { decodeTreasuryDatum, type TreasuryDatum } from "../../off-chain/src/treasury.ts";
import type { SettingsState } from "../../off-chain/src/settings.ts";
import type { GiftCardProvider } from "../../off-chain/src/contract.ts";
import type { Contracts } from "./contracts.ts";
import {
  decodeProposalDatum,
  decodeVestingDatum,
  type DecodedProposal,
  type DecodedVesting,
} from "./chain.ts";

/** Shared data hooks: read chain state through the provider. */

export type LoadState<T> = {
  loading: boolean;
  error: string | null;
  data: T | null;
  refresh: () => void;
};

function useLoader<T>(load: () => Promise<T>, deps: unknown[]): LoadState<T> {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [data, setData] = useState<T | null>(null);
  const [nonce, setNonce] = useState(0);
  const refresh = useCallback(() => setNonce((n) => n + 1), []);
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    load()
      .then((value) => {
        if (!cancelled) {
          setData(value);
          setError(null);
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [nonce, ...(deps as unknown[])]);
  return { loading, error, data, refresh };
}

export type TreasuryState = {
  utxo: import("@meshsdk/core").UTxO | undefined;
  /** The full datum, decoded by the off-chain decoder — including the
   * allow-list as bech32 addresses, ready to hand back to `fundTreasury` /
   * `spendParts` for the continuation datum. */
  datum: TreasuryDatum | null;
  balanceLovelace: bigint;
};

/** The treasury UTxO + decoded datum + balance. */
export function useTreasury(
  provider: GiftCardProvider | null,
  contracts: Contracts | null,
): LoadState<TreasuryState> {
  return useLoader(async () => {
    if (!provider || !contracts) throw new Error("Deployment not configured");
    const utxo = await contracts.treasury.getTreasuryUtxo();
    if (!utxo) return { utxo: undefined, datum: null, balanceLovelace: 0n };
    const datum = decodeTreasuryDatum(utxo.output.plutusData ?? "");
    const balanceLovelace = BigInt(
      utxo.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0",
    );
    return { utxo, datum, balanceLovelace };
  }, [provider, contracts]);
}

/** The pause Settings state (paused / pending proposal). */
export function usePauseState(
  provider: GiftCardProvider | null,
  contracts: Contracts | null,
): LoadState<SettingsState> {
  return useLoader(async () => {
    if (!provider || !contracts) throw new Error("Deployment not configured");
    return contracts.settings.read();
  }, [provider, contracts]);
}

/** All proposal UTxOs at the DAO proposal address, decoded. */
export function useProposals(
  provider: GiftCardProvider | null,
  contracts: Contracts | null,
): LoadState<DecodedProposal[]> {
  return useLoader(async () => {
    if (!provider || !contracts) throw new Error("Deployment not configured");
    const utxos = await provider.fetchAddressUTxOs(contracts.scripts.proposalAddress);
    return utxos
      .map((u) => decodeProposalDatum(u))
      .filter((d): d is DecodedProposal => d !== null)
      .sort((a, b) => b.datum.startTime - a.datum.startTime);
  }, [provider, contracts]);
}

/** All linear-vesting positions at the library vesting address. */
export function useVestingPositions(
  provider: GiftCardProvider | null,
): LoadState<DecodedVesting[]> {
  return useLoader(async () => {
    if (!provider) throw new Error("No provider");
    const address = vestingScriptAddress(0);
    const utxos = await provider.fetchAddressUTxOs(address);
    return utxos
      .map((u) => decodeVestingDatum(u))
      .filter((d): d is DecodedVesting => d !== null)
      .sort((a, b) => a.datum.startTime - b.datum.startTime);
  }, [provider]);
}

/** Runs an async transaction step and tracks its state for the UI. */
export type TxRun = {
  phase: "idle" | "building" | "signing" | "submitted" | "confirmed" | "error";
  txHash: string | null;
  error: string | null;
  run: (fn: (setPhase: (p: TxRun["phase"]) => void) => Promise<string>) => Promise<void>;
  reset: () => void;
};

export function useTxRun(): TxRun {
  const [phase, setPhase] = useState<TxRun["phase"]>("idle");
  const [txHash, setTxHash] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const run = useCallback(async (fn: (setPhase: (p: TxRun["phase"]) => void) => Promise<string>) => {
    setError(null);
    setTxHash(null);
    setPhase("building");
    try {
      const hash = await fn(setPhase);
      setTxHash(hash);
      setPhase("confirmed");
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
      setPhase("error");
    }
  }, []);
  const reset = useCallback(() => {
    setPhase("idle");
    setTxHash(null);
    setError(null);
  }, []);
  return { phase, txHash, error, run, reset };
}
