import { useMemo, useState } from "react";
import { deserializeAddress } from "@meshsdk/core";

import { assertSanePolicy, type TreasuryPolicy } from "../../../off-chain/src/treasury.ts";
import type { GiftCardProvider } from "../../../off-chain/src/contract.ts";
import type { Contracts } from "../contracts.ts";
import { formatTime, lovelaceToAda, shortAddress, shortHash, signAndSubmit } from "../chain.ts";
import { usePauseState, useTreasury, useTxRun } from "../hooks.ts";
import { Banner, Card, CopyButton, Field, ProgressBar, Stat, TxStatus } from "../components/ui.tsx";

function adaToLovelace(ada: string): bigint {
  const [whole, frac = ""] = ada.trim().split(".");
  return BigInt(whole || "0") * 1_000_000n + BigInt((frac + "000000").slice(0, 6) || "0");
}

/** "9900" → "9,900" — lovelaceToAda already appends " ADA". */
function prettyAda(lovelace: bigint): string {
  const [amount] = lovelaceToAda(lovelace).split(" ");
  const [whole, frac] = amount.split(".");
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return frac ? `${grouped}.${frac}` : grouped;
}

export default function Dashboard({
  provider,
  contracts,
  walletAddress,
  configured,
}: {
  provider: GiftCardProvider | null;
  contracts: Contracts | null;
  walletAddress: string | undefined;
  configured: boolean;
}) {
  const treasury = useTreasury(provider, contracts);
  const pause = usePauseState(provider, contracts);
  const tx = useTxRun();

  // --- create-treasury form (only when no treasury UTxO exists) ---
  const [recipients, setRecipients] = useState("");
  const [perSpend, setPerSpend] = useState("100");
  const [periodCap, setPeriodCap] = useState("500");
  const [periodDays, setPeriodDays] = useState("30");
  const [feeCap, setFeeCap] = useState("2");
  const [initialFunding, setInitialFunding] = useState("1000");
  const [fundAmount, setFundAmount] = useState("100");

  const policy = useMemo<TreasuryPolicy | null>(() => {
    if (!walletAddress) return null;
    try {
      const { pubKeyHash } = deserializeAddress(walletAddress);
      return {
        adminKeyHash: pubKeyHash ?? "",
        allowedRecipients: recipients
          .split(/\s+/)
          .map((s) => s.trim())
          .filter(Boolean),
        perSpendLimit: adaToLovelace(perSpend),
        periodIntervalMs: Number(periodDays) * 24 * 3600 * 1000,
        periodMaxSpend: adaToLovelace(periodCap),
        feeCap: adaToLovelace(feeCap),
      };
    } catch {
      return null;
    }
  }, [walletAddress, recipients, perSpend, periodCap, periodDays, feeCap]);

  const createTreasury = async () => {
    if (!contracts || !policy) return;
    await tx.run(async (setPhase) => {
      assertSanePolicy(policy);
      const built = await contracts.treasury.createTreasury(policy, adaToLovelace(initialFunding));
      setPhase("signing");
      const hash = await signAndSubmit(built);
      setPhase("submitted");
      treasury.refresh();
      return hash;
    });
  };

  const fundTreasury = async () => {
    if (!contracts || !treasury.data?.utxo || !treasury.data.datum) return;
    await tx.run(async (setPhase) => {
      const built = await contracts.treasury.fundTreasury(
        treasury.data!.utxo!,
        treasury.data!.datum!,
        adaToLovelace(fundAmount),
      );
      setPhase("signing");
      const hash = await signAndSubmit(built);
      setPhase("submitted");
      treasury.refresh();
      return hash;
    });
  };

  const proposePause = async (paused: boolean) => {
    if (!contracts) return;
    await tx.run(async (setPhase) => {
      const { built } = await contracts.settings.proposePaused(paused);
      setPhase("signing");
      const hash = await signAndSubmit(built);
      setPhase("submitted");
      pause.refresh();
      return hash;
    });
  };

  const applyPause = async () => {
    if (!contracts) return;
    await tx.run(async (setPhase) => {
      const built = await contracts.settings.apply();
      setPhase("signing");
      const hash = await signAndSubmit(built);
      setPhase("submitted");
      pause.refresh();
      return hash;
    });
  };

  if (!configured || !contracts) {
    return (
      <Card title="Treasury not configured">
        <Banner kind="warn">
          The deployment is not filled in yet. Copy <code>frontend/.env.example</code> to{" "}
          <code>frontend/.env</code> and set <code>VITE_SETTINGS_DEPLOYMENT</code>,{" "}
          <code>VITE_DAO_DEPLOYMENT</code> and <code>VITE_GOV_TOKEN_UNIT</code> after the Preprod
          deployment (see the README). The dashboard will show live on-chain data once that is done.
        </Banner>
      </Card>
    );
  }

  const datum = treasury.data?.datum ?? null;
  const paused = pause.data?.paused ?? false;
  const pending = pause.data?.pending ?? null;

  return (
    <div className="stack">
      {treasury.loading ? (
        <Banner kind="info">Loading the treasury from Preprod…</Banner>
      ) : treasury.error ? (
        <Banner kind="error">Could not load the treasury: {treasury.error}</Banner>
      ) : null}
      {paused ? (
        <Banner kind="error">
          <strong>The protocol is PAUSED.</strong> No spend can execute while the pause flag is set.
        </Banner>
      ) : null}
      {pending ? (
        <Banner kind="warn">
          A pause change to <strong>{pending.paused ? "paused" : "unpaused"}</strong> is proposed and
          can be applied after {formatTime(pending.applyAfter)}.
        </Banner>
      ) : null}

      {treasury.data ? (
        <section className="hero">
          <div className="hero-top">
            <div>
              <div className="hero-label">Treasury balance</div>
              <div className="hero-value">
                {prettyAda(treasury.data.balanceLovelace)}
                <span className="hero-unit">ADA</span>
              </div>
              <div className="hero-sub">
                <code>{shortAddress(contracts.treasuryAddress)}</code>
                <CopyButton text={contracts.treasuryAddress} label="Copy treasury address" />
              </div>
            </div>
            <span className={`chip ${paused ? "chip-paused" : "chip-live"}`}>
              {paused ? "Paused" : "Live on Preprod"}
            </span>
          </div>
          {datum ? <ProgressBar spent={datum.spentThisPeriod} cap={datum.periodMaxSpend} /> : null}
        </section>
      ) : null}

      <div className="grid">
        <Stat label="Per-spend limit" value={datum ? lovelaceToAda(datum.perSpendLimit) : "—"} sub="a spend's net outflow must stay strictly below this" />
        <Stat label="Period cap" value={datum ? lovelaceToAda(datum.periodMaxSpend) : "—"} sub={datum ? `period ends ${formatTime(datum.periodEnd)}` : "—"} />
        <Stat label="Spent this period" value={datum ? lovelaceToAda(datum.spentThisPeriod) : "—"} sub="resets when the period ends" />
        <Stat label="Fee cap" value={datum ? lovelaceToAda(datum.feeCap) : "—"} sub="the combined execute tx must fit under this" />
      </div>

      <Card title="Spending policy">
        {datum ? (
          <>
            <p>
              Allow-list — every non-treasury output of a spend must go to one of these addresses.
            </p>
            <ul className="mono-list">
              {datum.allowedRecipients.map((address) => (
                <li key={address}>{shortAddress(address)}</li>
              ))}
            </ul>
            <p className="muted">
              Policy admin: <code>{shortHash(datum.adminKeyHash)}</code> · Treasury script hash:{" "}
              <code>{shortHash(contracts.treasuryHash)}</code>
            </p>
          </>
        ) : (
          <p>No treasury UTxO exists yet — create one below.</p>
        )}
      </Card>

      <Card title="Emergency pause">
        <p>
          Pausing is DAO-gated through the Settings contract: the deployment's auth key proposes a
          change, and it can only be applied after the apply delay. Spends are blocked on-chain
          while the flag is set.
        </p>
        <div className="row">
          <button className="btn danger" disabled={!walletAddress || paused} onClick={() => proposePause(true)}>
            Propose pause
          </button>
          <button className="btn" disabled={!walletAddress || !paused} onClick={() => proposePause(false)}>
            Propose unpause
          </button>
          <button className="btn" disabled={!walletAddress || !pending} onClick={applyPause}>
            Apply pending change
          </button>
          <span className="muted">State: {pause.loading ? "loading…" : paused ? "PAUSED" : "live"}</span>
        </div>
        <TxStatus tx={tx} />
      </Card>

      {!treasury.data?.utxo && walletAddress ? (
        <Card title="Create the treasury">
          <p>
            This mints the treasury UTxO with the policy below. The connected wallet becomes the
            policy admin (it may update the policy and close the treasury).
          </p>
          <Field label="Allow-list — one recipient address per line (executor change addresses must be listed too)">
            <textarea rows={3} value={recipients} onChange={(e) => setRecipients(e.target.value)} placeholder="addr_test1q…" />
          </Field>
          <div className="row">
            <Field label="Per-spend limit (ADA)">
              <input value={perSpend} onChange={(e) => setPerSpend(e.target.value)} inputMode="decimal" />
            </Field>
            <Field label="Period cap (ADA)">
              <input value={periodCap} onChange={(e) => setPeriodCap(e.target.value)} inputMode="decimal" />
            </Field>
            <Field label="Period length (days)">
              <input value={periodDays} onChange={(e) => setPeriodDays(e.target.value)} inputMode="numeric" />
            </Field>
            <Field label="Fee cap (ADA)">
              <input value={feeCap} onChange={(e) => setFeeCap(e.target.value)} inputMode="decimal" />
            </Field>
            <Field label="Initial funding (ADA)">
              <input value={initialFunding} onChange={(e) => setInitialFunding(e.target.value)} inputMode="decimal" />
            </Field>
          </div>
          <button className="btn primary" disabled={!policy} onClick={createTreasury}>
            Create treasury
          </button>
          <TxStatus tx={tx} />
        </Card>
      ) : null}

      {treasury.data?.utxo && walletAddress ? (
        <Card title="Fund the treasury">
          <div className="row">
            <Field label="Amount (ADA)">
              <input value={fundAmount} onChange={(e) => setFundAmount(e.target.value)} inputMode="decimal" />
            </Field>
            <button className="btn primary" onClick={fundTreasury}>
              Fund
            </button>
          </div>
          <TxStatus tx={tx} />
        </Card>
      ) : null}
    </div>
  );
}
