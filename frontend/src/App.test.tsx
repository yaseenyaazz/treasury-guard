import { afterEach, describe, expect, it, vi } from "vitest";
import { render, screen, within } from "@testing-library/react";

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

// The app reads the real frontend/.env at render time, and that file now
// holds the live Preprod deployment — so a mount test must pin the env it
// means instead of trusting whatever is on disk.
const DEPLOYMENT_ENV_KEYS = [
  "VITE_SETTINGS_DEPLOYMENT",
  "VITE_DAO_DEPLOYMENT",
  "VITE_GOV_TOKEN_UNIT",
  "VITE_TREASURY_ADDRESS",
];

afterEach(() => {
  vi.unstubAllEnvs();
});

function stubUnconfigured() {
  for (const key of DEPLOYMENT_ENV_KEYS) vi.stubEnv(key, "");
}

function stubConfigured() {
  vi.stubEnv(
    "VITE_SETTINGS_DEPLOYMENT",
    JSON.stringify({
      seedUtxo: { txHash: "ab".repeat(32), outputIndex: 0 },
      authKeyHash: "cd".repeat(28),
      applyDelay: 0,
    }),
  );
  vi.stubEnv(
    "VITE_DAO_DEPLOYMENT",
    JSON.stringify({
      seedUtxo: { txHash: "ab".repeat(32), outputIndex: 1 },
      authKeyHash: "cd".repeat(28),
      applyDelay: 0,
      stakeTokenPolicy: "ef".repeat(28),
      stakeTokenName: "54474f56",
      thresholds: { create: 100000, cosign: 50000, accept: 100000, vote: 10000, execute: 200000 },
      timings: { draftLength: 86400000, votingLength: 86400000, tallyLength: 86400000 },
    }),
  );
  vi.stubEnv("VITE_GOV_TOKEN_UNIT", `${"ef".repeat(28)}54474f56`);
  vi.stubEnv("VITE_TREASURY_ADDRESS", "addr_test1qfixture");
}

describe("TreasuryGuard frontend", () => {
  it("mounts and shows the unconfigured state when no deployment is set", () => {
    stubUnconfigured();
    // Scope queries to this render: the test runner does not unmount
    // between tests, so document-wide queries would see both renders.
    const { container } = render(<App />);
    const view = within(container);
    expect(view.getByText("TreasuryGuard")).toBeTruthy();
    // The banner text is split across nested elements, so match on the
    // rendered text content rather than a single text node.
    expect(container.textContent).toMatch(/Deployment not configured/);
    expect(view.getByText("Dashboard")).toBeTruthy();
    expect(view.getByText("Proposals")).toBeTruthy();
    expect(view.getByText("Execute")).toBeTruthy();
    expect(view.getByText("Payroll")).toBeTruthy();
    expect(view.getByText("Connect wallet")).toBeTruthy();
  });

  it("mounts without the unconfigured banner when a deployment is set", () => {
    stubConfigured();
    const { container } = render(<App />);
    const view = within(container);
    expect(view.getAllByText("TreasuryGuard").length).toBeGreaterThan(0);
    expect(container.textContent).not.toMatch(/Deployment not configured/);
    expect(view.getByText("Dashboard")).toBeTruthy();
    expect(view.getByText("Connect wallet")).toBeTruthy();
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
