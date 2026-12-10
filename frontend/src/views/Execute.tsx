import { useState } from "react";
import { deserializeAddress, resolveScriptHash } from "@meshsdk/core";

import { findSettingsUtxo } from "../../../off-chain/src/contract.ts";
import { proposalDatum } from "../../../off-chain/src/dao.ts";
import { TreasuryContract } from "../../../off-chain/src/treasury.ts";
import type { GiftCardProvider } from "../../../off-chain/src/contract.ts";
import type { AppConfig } from "../config.ts";
import type { Contracts } from "../contracts.ts";
import {
  chainTime,
  decodeVoteDatum,
  findDaoSettingsUtxo,
  formatTime,
  lovelaceToAda,
  proposalIdOf,
  proposalPhaseEnds,
  shortHash,
  signAndSubmit,
  waitForTx,
  type DecodedProposal,
} from "../chain.ts";
import { useProposals, useTreasury, useTxRun } from "../hooks.ts";
import { Banner, Card, Field, Stat, TxStatus } from "../components/ui.tsx";

function adaToLovelace(ada: string): bigint {
  const [whole, frac = ""] = ada.trim().split(".");
  return BigInt(whole || "0") * 1_000_000n + BigInt((frac + "000000").slice(0, 6) || "0");
}

export default function Execute({
  provider,
  contracts,
  config,
  walletAddress,
  knownEffects,
}: {
  provider: GiftCardProvider | null;
  contracts: Contracts | null;
  config: AppConfig;
  walletAddress: string | undefined;
  knownEffects: Record<string, { recipient: string; amountLovelace: bigint }>;
}) {
  const proposals = useProposals(provider, contracts);
  const treasury = useTreasury(provider, contracts);
  const tx = useTxRun();

  const [selectedHash, setSelectedHash] = useState("");
  const [recipient, setRecipient] = useState("");
  const [amountAda, setAmountAda] = useState("");

  const ownerKeyHash = (() => {
    if (!walletAddress) return "";
    try {
      return deserializeAddress(walletAddress).pubKeyHash ?? "";
    } catch {
      return "";
    }
  })();

  const tallyable = (proposals.data ?? []).filter(
    (p) => p.datum.status.kind === "Tally" || p.datum.status.kind === "Voting",
  );
  const selected =
    tallyable.find((p) => p.effectHash === selectedHash) ?? tallyable[0] ?? null;

  const known = selected ? knownEffects[selected.effectHash] : undefined;
  const effectiveRecipient = recipient || known?.recipient || "";
  const effectiveAmountAda =
    amountAda || (known ? (Number(known.amountLovelace) / 1_000_000).toString() : "");

  const select = (proposal: DecodedProposal) => {
    setSelectedHash(proposal.effectHash);
    const k = knownEffects[proposal.effectHash];
    setRecipient(k?.recipient ?? "");
    setAmountAda(k ? (Number(k.amountLovelace) / 1_000_000).toString() : "");
  };

  const endVoting = async () => {
    if (!contracts || !provider || !selected || !config.deployment) return;
    await tx.run(async (setPhase) => {
      const tallyDatum0 = proposalDatum(
        config.deployment!.dao,
        selected.datum.startTime,
        { kind: "Tally", votes: [0n] },
        selected.datum.results,
      );
      const built = await contracts.dao.endVotingStage({
        proposalUtxo: selected.utxo,
        datum: selected.datum,
        continuationDatum: tallyDatum0,
        validFrom: await chainTime(provider),
      });
      setPhase("signing");
      const txHash = await signAndSubmit(built);
      setPhase("submitted");
      await waitForTx(provider, txHash);
      proposals.refresh();
      return txHash;
    });
  };

  const tallyVotes = async () => {
    if (!contracts || !provider || !selected || !config.deployment || !walletAddress) return;
    await tx.run(async (setPhase) => {
      const proposalId = proposalIdOf(selected.utxo, contracts.scripts.proposalHash);
      const voteUtxos = await provider.fetchAddressUTxOs(contracts.scripts.voteAddress);
      const votes = voteUtxos
        .map((u) => decodeVoteDatum(u))
        .filter((v) => v !== null && v.proposalId === proposalId);
      // Tallying needs each vote owner's address. This wallet can only supply
      // its own, so only votes cast by the connected wallet are tallied here.
      const ownVotes = votes.filter((v) => v!.ownerKeyHash === ownerKeyHash);
      if (ownVotes.length === 0) {
        throw new Error(
          "No votes by this wallet found for this proposal. Tallying someone else's votes needs their address, which the chain does not record — tally from the voter's wallet.",
        );
      }
      const settingsUtxo = await findDaoSettingsUtxo(provider, contracts.scripts.settingsAddress);
      if (!settingsUtxo) throw new Error("DAO Settings UTxO not found.");
      const current = selected.datum.status.kind === "Tally" ? selected.datum.status.votes : [0n];
      const winnerVotes = current[0] ?? 0n;
      const folded = winnerVotes + ownVotes.reduce((sum, v) => sum + v!.stake, 0n);
      const continuation = proposalDatum(
        config.deployment!.dao,
        selected.datum.startTime,
        { kind: "Tally", votes: [folded] },
        selected.datum.results,
      );
      const built = await contracts.dao.tally({
        proposalUtxo: selected.utxo,
        datum: selected.datum,
        continuationDatum: continuation,
        settingsUtxo,
        votes: ownVotes.map((v) => ({ voteUtxo: v!.utxo, ownerAddress: walletAddress })),
        validFrom: await chainTime(provider),
      });
      setPhase("signing");
      const txHash = await signAndSubmit(built);
      setPhase("submitted");
      await waitForTx(provider, txHash);
      proposals.refresh();
      return txHash;
    });
  };

  const executeSpend = async () => {
    if (!contracts || !provider || !selected || !config.deployment) return;
    const payoutLovelace = adaToLovelace(effectiveAmountAda);
    await tx.run(async (setPhase) => {
      if (!treasury.data?.utxo || !treasury.data.datum) {
        throw new Error("Treasury UTxO not loaded yet.");
      }
      const effectScript = contracts.treasury.effectCbor(effectiveRecipient, payoutLovelace);
      const effectHash = resolveScriptHash(effectScript.code, effectScript.version);
      if (effectHash !== selected.effectHash) {
        throw new Error(
          `Recipient/amount do not match this proposal: the effect hash is ${effectHash}, the proposal expects ${selected.effectHash}.`,
        );
      }
      const validFrom = await chainTime(provider);
      const validUntil = validFrom + 60_000;
      const pauseSettingsUtxo = await findSettingsUtxo(provider, contracts.settings.ref);
      if (!pauseSettingsUtxo) throw new Error("Pause Settings UTxO not found.");
      const winnerVotes =
        selected.datum.status.kind === "Tally" ? selected.datum.status.votes[0] ?? 0n : 0n;
      const hasWinner = winnerVotes > 0n;
      const fullDatum = treasury.data.datum;
      const parts = hasWinner
        ? [
            ...contracts.treasury.spendParts({
              treasuryUtxo: treasury.data.utxo,
              datum: fullDatum,
              newDatum: TreasuryContract.advanceDatum(fullDatum, payoutLovelace, validFrom),
              effectHash,
              settingsUtxo: pauseSettingsUtxo,
              recipient: effectiveRecipient,
              payoutLovelace,
              validFrom,
              validUntil,
            }),
            ...contracts.dao.endProposalParts({
              proposalUtxo: selected.utxo,
              datum: selected.datum,
              validFrom,
              winnerEffect: { script: effectScript },
            }),
          ]
        : [
            ...contracts.dao.endProposalParts({
              proposalUtxo: selected.utxo,
              datum: selected.datum,
              validFrom,
            }),
          ];
      const built = await contracts.dao.build(parts);
      setPhase("signing");
      const txHash = await signAndSubmit(built);
      setPhase("submitted");
      await waitForTx(provider, txHash);
      proposals.refresh();
      treasury.refresh();
      return txHash;
    });
  };

  if (!contracts) {
    return (
      <Card title="Execute">
        <Banner kind="warn">The deployment is not configured yet — see the Dashboard.</Banner>
      </Card>
    );
  }

  const now = Date.now();
  const phase = selected ? proposalPhaseEnds(selected.datum) : null;
  const status = selected?.datum.status.kind;
  const canEndVoting = selected && status === "Voting" && phase && now > phase.votingEnd;
  const tallyVotesSoFar = status === "Tally" ? selected.datum.status.votes[0] ?? 0n : 0n;
  const canExecute = selected && status === "Tally" && phase && now > phase.tallyEnd;

  return (
    <div className="stack">
      <Card title="Execute an approved spend">
        <p>
          Pick a proposal that has finished voting. End the voting stage, fold the votes into the
          tally, then execute: the proposal closes and — if option 0 won — the treasury pays the
          recipient in the same transaction, under the on-chain policy checks.
        </p>
        {tallyable.length === 0 ? (
          <Banner kind="info">No proposals in voting or tally yet.</Banner>
        ) : (
          <div className="row">
            {tallyable.map((p) => (
              <button
                key={p.effectHash}
                className={`btn ${selected?.effectHash === p.effectHash ? "primary" : ""}`}
                onClick={() => select(p)}
              >
                {shortHash(p.effectHash)} · {p.datum.status.kind}
              </button>
            ))}
          </div>
        )}
      </Card>

      {selected ? (
        <Card title={`Proposal ${shortHash(selected.effectHash)}`}>
          <div className="grid">
            <Stat label="Status" value={selected.datum.status.kind} />
            <Stat label="Votes for the spend" value={tallyVotesSoFar.toString()} sub="TGOV units" />
            <Stat label="Voting ends" value={phase ? formatTime(phase.votingEnd) : "—"} />
            <Stat label="Tally ends" value={phase ? formatTime(phase.tallyEnd) : "—"} />
          </div>
          <div className="row">
            <Field label="Recipient (must match the proposal's effect exactly)">
              <input
                value={effectiveRecipient}
                onChange={(e) => setRecipient(e.target.value)}
                placeholder="addr_test1q…"
              />
            </Field>
            <Field label="Amount (ADA)">
              <input value={effectiveAmountAda} onChange={(e) => setAmountAda(e.target.value)} inputMode="decimal" />
            </Field>
          </div>
          <p className="muted">
            {known
              ? "Recipient and amount were prefilled from this session's proposal — they must match the effect exactly, or the transaction fails on-chain."
              : "This proposal was not created in this session, so enter the recipient and amount it was proposed for. The app checks the effect hash before building."}
          </p>
          <div className="row">
            <button className="btn" disabled={!walletAddress || !canEndVoting} onClick={endVoting}>
              1 · End voting
            </button>
            <button className="btn" disabled={!walletAddress || status !== "Tally"} onClick={tallyVotes}>
              2 · Tally votes
            </button>
            <button
              className="btn primary"
              disabled={!walletAddress || !canExecute || !effectiveRecipient || !effectiveAmountAda}
              onClick={executeSpend}
            >
              3 · Execute spend
            </button>
          </div>
          <p className="muted">
            {status === "Voting" && !canEndVoting ? "Voting is still open — end voting once the phase closes. " : ""}
            {status === "Tally" && !canExecute ? "Tallying is still open — execute once the tally phase closes. " : ""}
            {canExecute && tallyVotesSoFar === 0n
              ? "No votes for the spend: executing closes the proposal without a payout."
              : ""}
            Treasury balance: {treasury.data ? lovelaceToAda(treasury.data.balanceLovelace) : "—"}
          </p>
          <TxStatus tx={tx} />
        </Card>
      ) : null}
    </div>
  );
}
