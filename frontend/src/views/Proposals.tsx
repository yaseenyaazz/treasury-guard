import { useState } from "react";
import { deserializeAddress, resolveScriptHash } from "@meshsdk/core";

import {
  draftLockedStakeDatum,
  nftNameFromRef,
  proposalDatum,
  voteLockedStakeDatum,
} from "../../../off-chain/src/dao.ts";
import type { GiftCardProvider } from "../../../off-chain/src/contract.ts";
import type { AppConfig } from "../config.ts";
import type { Contracts } from "../contracts.ts";
import {
  chainTime,
  findDaoSettingsUtxo,
  findStakeUtxo,
  formatTime,
  proposalIdOf,
  proposalPhaseEnds,
  shortHash,
  signAndSubmit,
  stakeOf,
  waitForTx,
  type DecodedProposal,
} from "../chain.ts";
import { useProposals, useTxRun } from "../hooks.ts";
import { Banner, Card, Field, Stat, TxStatus } from "../components/ui.tsx";

const CREATE_WINDOW_MS = 120_000;

function adaToLovelace(ada: string): bigint {
  const [whole, frac = ""] = ada.trim().split(".");
  return BigInt(whole || "0") * 1_000_000n + BigInt((frac + "000000").slice(0, 6) || "0");
}

export default function Proposals({
  provider,
  contracts,
  config,
  walletAddress,
  onEffectKnown,
}: {
  provider: GiftCardProvider | null;
  contracts: Contracts | null;
  config: AppConfig;
  walletAddress: string | undefined;
  onEffectKnown: (effectHash: string, recipient: string, amountLovelace: bigint) => void;
}) {
  const proposals = useProposals(provider, contracts);
  const tx = useTxRun();

  // --- propose-a-spend stepper ---
  const [recipient, setRecipient] = useState("");
  const [amountAda, setAmountAda] = useState("10");
  const [stakeAda, setStakeAda] = useState("");
  const [step, setStep] = useState(0);
  const [effectHash, setEffectHash] = useState("");
  const [stakeTxHash, setStakeTxHash] = useState("");
  const [proposalTxHash, setProposalTxHash] = useState("");

  const govUnit = config.deployment?.govTokenUnit ?? "";
  const thresholds = config.deployment?.dao.thresholds;
  const defaultStake = thresholds ? Number(thresholds.create) : 0;

  const ownerKeyHash = (() => {
    if (!walletAddress) return "";
    try {
      return deserializeAddress(walletAddress).pubKeyHash ?? "";
    } catch {
      return "";
    }
  })();

  const registerEffect = async () => {
    if (!contracts || !provider) return;
    await tx.run(async (setPhase) => {
      const effectScript = contracts.treasury.effectCbor(recipient, adaToLovelace(amountAda));
      const hash = resolveScriptHash(effectScript.code, effectScript.version);
      const built = await contracts.treasury.registerEffect(effectScript);
      setPhase("signing");
      const txHash = await signAndSubmit(built);
      setPhase("submitted");
      await waitForTx(provider, txHash);
      setEffectHash(hash);
      onEffectKnown(hash, recipient, adaToLovelace(amountAda));
      setStep(1);
      return txHash;
    });
  };

  const stakeGov = async () => {
    if (!contracts || !provider || !ownerKeyHash) return;
    const quantity = BigInt(stakeAda ? Math.round(Number(stakeAda) * 1_000_000) : defaultStake);
    await tx.run(async (setPhase) => {
      const built = await contracts.dao.createStakePosition(ownerKeyHash, quantity, govUnit);
      setPhase("signing");
      const txHash = await signAndSubmit(built);
      setPhase("submitted");
      await waitForTx(provider, txHash);
      setStakeTxHash(txHash);
      setStep(2);
      return txHash;
    });
  };

  const propose = async () => {
    if (!contracts || !provider || !ownerKeyHash || !effectHash || !config.deployment) return;
    const deployment = config.deployment;
    await tx.run(async (setPhase) => {
      const stakeUtxo = await findStakeUtxo(provider, contracts.scripts.stakeAddress, ownerKeyHash);
      if (!stakeUtxo) throw new Error("No stake position found for this wallet — stake TGOV first.");
      const stake = stakeOf(stakeUtxo, govUnit);
      const settingsUtxo = await findDaoSettingsUtxo(provider, contracts.scripts.settingsAddress);
      if (!settingsUtxo) throw new Error("DAO Settings UTxO not found — launch the DAO first.");
      const validFrom = await chainTime(provider);
      const startTime = validFrom + CREATE_WINDOW_MS;
      const proposalId = nftNameFromRef(stakeUtxo.input);
      const draft = proposalDatum(
        deployment.dao,
        startTime,
        { kind: "Draft", cosigningStake: stake },
        [effectHash],
      );
      const built = await contracts.dao.createProposal({
        stakeUtxo,
        stakeDatum: draftLockedStakeDatum(
          ownerKeyHash,
          proposalId,
          startTime + deployment.dao.timings.draftLength,
          stake,
        ),
        settingsUtxo,
        proposalDatum: draft,
        validFrom,
        validUntil: startTime,
      });
      setPhase("signing");
      const txHash = await signAndSubmit(built);
      setPhase("submitted");
      await waitForTx(provider, txHash);
      setProposalTxHash(txHash);
      setStep(3);
      proposals.refresh();
      return txHash;
    });
  };

  const acceptDraft = async (proposal: DecodedProposal) => {
    if (!contracts || !provider || !config.deployment) return;
    await tx.run(async (setPhase) => {
      const voting = proposalDatum(
        config.deployment!.dao,
        proposal.datum.startTime,
        { kind: "Voting" },
        proposal.datum.results,
      );
      const built = await contracts.dao.acceptDraft({
        proposalUtxo: proposal.utxo,
        datum: proposal.datum,
        continuationDatum: voting,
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

  const vote = async (proposal: DecodedProposal, option: number) => {
    if (!contracts || !provider || !ownerKeyHash) return;
    await tx.run(async (setPhase) => {
      const stakeUtxo = await findStakeUtxo(provider, contracts.scripts.stakeAddress, ownerKeyHash);
      if (!stakeUtxo) throw new Error("No stake position found for this wallet — stake TGOV first.");
      const stake = stakeOf(stakeUtxo, govUnit);
      const settingsUtxo = await findDaoSettingsUtxo(provider, contracts.scripts.settingsAddress);
      if (!settingsUtxo) throw new Error("DAO Settings UTxO not found.");
      const ends = proposalPhaseEnds(proposal.datum);
      // The proposal id is the NFT name carried by the proposal UTxO.
      const targetId = proposalIdOf(proposal.utxo, contracts.scripts.proposalHash);
      if (!targetId) throw new Error("Could not read the proposal id from the proposal UTxO.");
      const built = await contracts.dao.vote({
        stakeUtxo,
        stakeDatum: voteLockedStakeDatum(ownerKeyHash, targetId, ends.votingEnd, stake),
        proposalUtxo: proposal.utxo,
        proposalDatum: proposal.datum,
        settingsUtxo,
        voteDatum: {
          stakeOwner: { kind: "key", hash: ownerKeyHash },
          proposal: targetId,
          votedOption: option,
          stake,
        },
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

  if (!contracts) {
    return (
      <Card title="Proposals">
        <Banner kind="warn">The deployment is not configured yet — see the Dashboard.</Banner>
      </Card>
    );
  }

  return (
    <div className="stack">
      <Card title="Propose a spend">
        <p>
          A spend proposal is a guided lifecycle: register the payout effect, stake TGOV, create the
          proposal, accept the draft, then vote. Each step is its own transaction — the wallet signs
          each one. Execution happens on the Execute tab once voting and tallying close.
        </p>
        <div className="row">
          <Field label="Recipient (must be on the treasury allow-list)">
            <input value={recipient} onChange={(e) => setRecipient(e.target.value)} placeholder="addr_test1q…" />
          </Field>
          <Field label="Amount (ADA)">
            <input value={amountAda} onChange={(e) => setAmountAda(e.target.value)} inputMode="decimal" />
          </Field>
          <Field label="TGOV to stake (blank = create threshold)">
            <input value={stakeAda} onChange={(e) => setStakeAda(e.target.value)} inputMode="decimal" placeholder={String(defaultStake)} />
          </Field>
        </div>
        <div className="row">
          <button className="btn" disabled={!walletAddress || !recipient || step !== 0} onClick={registerEffect}>
            1 · Register effect {step > 0 ? "✓" : ""}
          </button>
          <button className="btn" disabled={!walletAddress || step !== 1} onClick={stakeGov}>
            2 · Stake TGOV {step > 1 ? "✓" : ""}
          </button>
          <button className="btn primary" disabled={!walletAddress || step !== 2} onClick={propose}>
            3 · Create proposal {step > 2 ? "✓" : ""}
          </button>
        </div>
        <p className="muted">
          {effectHash ? <>Effect hash: <code>{shortHash(effectHash)}</code>. </> : null}
          {stakeTxHash ? <>Stake tx: <code>{shortHash(stakeTxHash)}</code>. </> : null}
          {proposalTxHash ? <>Proposal tx: <code>{shortHash(proposalTxHash)}</code>.</> : null}
          {!walletAddress ? "Connect a wallet to propose." : ""}
        </p>
        <TxStatus tx={tx} />
      </Card>

      {proposals.loading ? <Banner kind="info">Loading proposals from Preprod…</Banner> : null}
      {proposals.error ? <Banner kind="error">Could not load proposals: {proposals.error}</Banner> : null}
      {!proposals.loading && !proposals.error && (proposals.data ?? []).length === 0 ? (
        <Banner kind="info">No proposals yet. The first spend proposal starts above.</Banner>
      ) : null}

      {(proposals.data ?? []).map((proposal) => (
        <ProposalCard
          key={`${proposal.utxo.input.txHash}#${proposal.utxo.input.outputIndex}`}
          proposal={proposal}
          walletAddress={walletAddress}
          onAccept={() => acceptDraft(proposal)}
          onVote={(option) => vote(proposal, option)}
        />
      ))}
      <TxStatus tx={tx} />
    </div>
  );
}

function ProposalCard({
  proposal,
  walletAddress,
  onAccept,
  onVote,
}: {
  proposal: DecodedProposal;
  walletAddress: string | undefined;
  onAccept: () => void;
  onVote: (option: number) => void;
}) {
  const { datum } = proposal;
  const ends = proposalPhaseEnds(datum);
  const now = Date.now();
  const status = datum.status.kind;
  const votes = status === "Tally" ? datum.status.votes : null;
  const cosigning = datum.status.kind === "Draft" ? datum.status.cosigningStake.toString() : "";
  return (
    <Card title={`Proposal ${shortHash(proposal.effectHash)}`}>
      <div className="grid">
        <Stat
          label="Status"
          value={status}
          sub={status === "Draft" ? `cosigning stake ${cosigning}` : ""}
        />
        <Stat label="Draft ends" value={formatTime(ends.draftEnd)} sub={now > ends.draftEnd ? "closed" : "open"} />
        <Stat label="Voting ends" value={formatTime(ends.votingEnd)} sub={now > ends.votingEnd ? "closed" : "open"} />
        <Stat label="Tally ends" value={formatTime(ends.tallyEnd)} sub={now > ends.tallyEnd ? "closed" : "open"} />
      </div>
      {votes ? (
        <p>
          Tally: {votes.map((v) => v.toString()).join(", ")} — option 0 is the spend effect; the
          winner executes on the Execute tab.
        </p>
      ) : null}
      <p className="muted">
        Effect hash <code>{shortHash(proposal.effectHash)}</code> · created{" "}
        {formatTime(datum.startTime)} · proposal UTxO{" "}
        <code>
          {shortHash(proposal.utxo.input.txHash)}#{proposal.utxo.input.outputIndex}
        </code>
      </p>
      <div className="row">
        {status === "Draft" ? (
          <button className="btn primary" disabled={!walletAddress} onClick={onAccept}>
            Accept draft → voting
          </button>
        ) : null}
        {status === "Voting" ? (
          <>
            <button className="btn primary" disabled={!walletAddress} onClick={() => onVote(0)}>
              Vote for the spend (option 0)
            </button>
            <span className="muted">Voting with your staked TGOV; the lock releases at the end of voting.</span>
          </>
        ) : null}
        {status === "Tally" ? <span className="muted">Tallying — see the Execute tab.</span> : null}
      </div>
    </Card>
  );
}
