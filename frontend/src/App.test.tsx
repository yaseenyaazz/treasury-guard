import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";

import App from "./App.tsx";
import { loadConfig } from "./config.ts";

// The real MeshProvider talks to CIP-30 wallets; the smoke test only needs the
// app to mount and render its unconfigured state.
vi.mock("@meshsdk/react", () => ({
  CardanoWallet: () => <button>Connect wallet</button>,
  MeshProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  useNetwork: () => undefined,
  useWallet: () => ({ wallet: undefined, connected: false, address: "" }),
}));

describe("TreasuryGuard frontend", () => {
  it("mounts and shows the unconfigured state when no deployment is set", () => {
    render(<App />);
    expect(screen.getByText("TreasuryGuard")).toBeTruthy();
    // The banner text is split across nested elements, so match on the
    // rendered text content rather than a single text node.
    expect(document.body.textContent).toMatch(/Deployment not configured/);
    expect(screen.getByText("Dashboard")).toBeTruthy();
    expect(screen.getByText("Proposals")).toBeTruthy();
    expect(screen.getByText("Execute")).toBeTruthy();
    expect(screen.getByText("Payroll")).toBeTruthy();
    expect(screen.getByText("Connect wallet")).toBeTruthy();
  });

  it("config parsing: empty env means no deployment, with reasons", () => {
    const config = loadConfig({});
    expect(config.deployment).toBeNull();
    expect(config.providerKind).toBe("koios");
  });

  it("config parsing: a full deployment parses, thresholds become bigint", () => {
    const config = loadConfig({
      VITE_SETTINGS_DEPLOYMENT: JSON.stringify({
        seedUtxo: { txHash: "ab".repeat(32), outputIndex: 0 },
        authKeyHash: "cd".repeat(28),
        applyDelay: 0,
      }),
      VITE_DAO_DEPLOYMENT: JSON.stringify({
        seedUtxo: { txHash: "ab".repeat(32), outputIndex: 1 },
        authKeyHash: "cd".repeat(28),
        applyDelay: 0,
        stakeTokenPolicy: "ef".repeat(28),
        stakeTokenName: "54474f56",
        thresholds: { create: 100000, cosign: 50000, accept: 100000, vote: 10000, execute: 200000 },
        timings: { draftLength: 86400000, votingLength: 86400000, tallyLength: 86400000 },
      }),
      VITE_GOV_TOKEN_UNIT: `${"ef".repeat(28)}54474f56`,
    });
    expect(config.deploymentErrors).toEqual([]);
    expect(config.deployment?.dao.thresholds.create).toBe(100000n);
    expect(config.deployment?.govTokenUnit).toBe(`${"ef".repeat(28)}54474f56`);
  });
});
