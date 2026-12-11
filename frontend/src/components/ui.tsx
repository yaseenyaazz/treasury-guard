import { useState } from "react";
import type { ReactNode } from "react";
import type { TxRun } from "../hooks.ts";
import { lovelaceToAda, shortHash } from "../chain.ts";

/** Shared presentational pieces: cards, buttons, status banners. */

export function CopyButton({ text, label }: { text: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
      } else {
        const el = document.createElement("textarea");
        el.value = text;
        document.body.appendChild(el);
        el.select();
        document.execCommand("copy");
        document.body.removeChild(el);
      }
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard unavailable (e.g. insecure context) — leave the address
      // visible so the user can copy it by hand.
    }
  };
  return (
    <button type="button" className="copy-btn" onClick={copy} title={label ?? "Copy to clipboard"}>
      {copied ? "Copied" : "Copy"}
    </button>
  );
}

export function ProgressBar({ spent, cap }: { spent: bigint; cap: bigint }) {
  const pct = cap > 0n ? Number((spent * 100n) / cap) : 0;
  return (
    <div className="progress">
      <div className="progress-track">
        <div className="progress-fill" style={{ width: `${Math.min(100, pct)}%` }} />
      </div>
      <div className="progress-labels">
        <span>
          {lovelaceToAda(spent)} spent this period
        </span>
        <span>Daily cap {lovelaceToAda(cap)}</span>
      </div>
    </div>
  );
}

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
