import { useMemo, useState } from "react";
import { CardanoWallet, useNetwork, useWallet } from "@meshsdk/react";

import { createProvider, loadConfig } from "./config.ts";
import { buildContracts } from "./contracts.ts";
import Dashboard from "./views/Dashboard.tsx";
import Proposals from "./views/Proposals.tsx";
import Execute from "./views/Execute.tsx";
import Payroll from "./views/Payroll.tsx";
import { Banner } from "./components/ui.tsx";

type Tab = "dashboard" | "proposals" | "execute" | "payroll";

const TABS: { id: Tab; label: string }[] = [
  { id: "dashboard", label: "Dashboard" },
  { id: "proposals", label: "Proposals" },
  { id: "execute", label: "Execute" },
  { id: "payroll", label: "Payroll" },
];

export default function App() {
  const config = useMemo(() => loadConfig(), []);
  const provider = useMemo(() => createProvider(config), [config]);
  const { wallet, connected, address } = useWallet();
  const networkId = useNetwork();
  const [tab, setTab] = useState<Tab>("dashboard");
  const [knownEffects, setKnownEffects] = useState<
    Record<string, { recipient: string; amountLovelace: bigint }>
  >({});

  const contracts = useMemo(
    () => (connected && wallet ? buildContracts(wallet, provider, config) : null),
    [connected, wallet, provider, config],
  );

  const onEffectKnown = (effectHash: string, recipient: string, amountLovelace: bigint) => {
    setKnownEffects((prev) => ({ ...prev, [effectHash]: { recipient, amountLovelace } }));
  };

  const wrongNetwork = connected && networkId !== undefined && networkId !== 0;

  return (
    <div className="app">
      <header className="header">
        <div className="brand">
          <span className="brand-mark">TG</span>
          <div>
            <div className="brand-name">TreasuryGuard</div>
            <div className="brand-sub">DAO-governed treasury · Cardano Preprod</div>
          </div>
        </div>
        <div className="header-right">
          <span className={`network-pill ${wrongNetwork ? "bad" : ""}`}>
            {connected
              ? wrongNetwork
                ? `wrong network (${networkId === 1 ? "mainnet" : networkId}) — switch to Preprod`
                : "Preprod"
              : "not connected"}
          </span>
          <CardanoWallet label="Connect wallet" isDark persist />
        </div>
      </header>

      {config.deploymentErrors.length > 0 ? (
        <Banner kind="warn">
          Deployment not configured: {config.deploymentErrors.join("; ")}. See{" "}
          <code>frontend/.env.example</code> — the app shows live data once the Preprod deployment
          is filled in. Payroll reads work without it.
        </Banner>
      ) : null}
      {config.providerKind === "demeter" ? (
        <p className="muted">Provider: Demeter Blockfrost (key supplied via env).</p>
      ) : (
        <p className="muted">
          Provider: Koios public tier (no key). Set <code>VITE_DEMETER_API_KEY</code> for higher
          limits.
        </p>
      )}

      <nav className="tabs">
        {TABS.map((t) => (
          <button
            key={t.id}
            className={`tab ${tab === t.id ? "active" : ""}`}
            onClick={() => setTab(t.id)}
          >
            {t.label}
          </button>
        ))}
      </nav>

      <main>
        {tab === "dashboard" ? (
          <Dashboard
            provider={provider}
            contracts={contracts}
            walletAddress={connected ? address : undefined}
            configured={config.deployment !== null}
          />
        ) : null}
        {tab === "proposals" ? (
          <Proposals
            provider={provider}
            contracts={contracts}
            config={config}
            walletAddress={connected ? address : undefined}
            onEffectKnown={onEffectKnown}
          />
        ) : null}
        {tab === "execute" ? (
          <Execute
            provider={provider}
            contracts={contracts}
            config={config}
            walletAddress={connected ? address : undefined}
            knownEffects={knownEffects}
          />
        ) : null}
        {tab === "payroll" ? (
          <Payroll
            provider={provider}
            wallet={connected ? wallet : null}
            walletAddress={connected ? address : undefined}
          />
        ) : null}
      </main>

      <footer className="footer">
        TreasuryGuard — Cardano DevEx Hackathon. Every spend is enforced on-chain by the DAO and the
        treasury policy; the app never holds keys. Faucet tADA:{" "}
        <a href="https://faucet.preprod.world.dev.cardano.org" target="_blank" rel="noreferrer">
          faucet.preprod.world.dev.cardano.org
        </a>
        .
      </footer>
    </div>
  );
}
