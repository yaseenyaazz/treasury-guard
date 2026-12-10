import type { ReactNode } from "react";
import type { TxRun } from "../hooks.ts";
import { shortHash } from "../chain.ts";

/** Shared presentational pieces: cards, buttons, status banners. */

export function Card({ title, children }: { title?: string; children: ReactNode }) {
  return (
    <section className="card">
      {title ? <h2>{title}</h2> : null}
      {children}
    </section>
  );
}

export function Banner({ kind, children }: { kind: "info" | "warn" | "error"; children: ReactNode }) {
  return <div className={`banner banner-${kind}`}>{children}</div>;
}

export function Stat({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <div className="stat">
      <div className="stat-label">{label}</div>
      <div className="stat-value">{value}</div>
      {sub ? <div className="stat-sub">{sub}</div> : null}
    </div>
  );
}

export function TxStatus({ tx }: { tx: TxRun }) {
  if (tx.phase === "idle") return null;
  if (tx.phase === "error") {
    return (
      <Banner kind="error">
        <strong>Transaction failed.</strong> {tx.error}
      </Banner>
    );
  }
  const label =
    tx.phase === "building"
      ? "Building the transaction…"
      : tx.phase === "signing"
        ? "Waiting for your wallet to sign…"
        : tx.phase === "submitted"
          ? "Submitted — waiting for confirmation…"
          : "Confirmed on Preprod.";
  return (
    <Banner kind="info">
      <strong>{label}</strong>
      {tx.txHash ? (
        <span>
          {" "}
          <a
            href={`https://preprod.cardanoscan.io/transaction/${tx.txHash}`}
            target="_blank"
            rel="noreferrer"
          >
            {shortHash(tx.txHash)}
          </a>
        </span>
      ) : null}
    </Banner>
  );
}

export function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="field">
      <span className="field-label">{label}</span>
      {children}
    </label>
  );
}
