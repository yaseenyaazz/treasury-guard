import { BlockfrostProvider, KoiosProvider } from "@meshsdk/core";

import type { DaoDeployment } from "../../off-chain/src/dao.ts";
import type { SettingsDeployment } from "../../off-chain/src/settings.ts";
import type { GiftCardProvider } from "../../off-chain/src/contract.ts";

/**
 * Frontend configuration, read from Vite env vars (see .env.example).
 *
 * Provider choice: Koios is the default and needs no key (public tier).
 * A Demeter Blockfrost key, when set, takes precedence. The deployment
 * (Settings + DAO instances + governance token) is only known after the
 * Preprod deployment; until then the app runs in a "not configured" state
 * that shows exactly what is missing instead of failing.
 */

export type DeploymentConfig = {
  settings: SettingsDeployment;
  dao: DaoDeployment;
  govTokenUnit: string;
};

export type AppConfig = {
  network: "preprod";
  networkId: 0;
  providerKind: "koios" | "demeter";
  koiosToken: string;
  demeterApiKey: string;
  /** Null until the deployment JSON is filled in (see .env.example). */
  deployment: DeploymentConfig | null;
  /** Human-readable reasons the deployment is unusable (parse errors, ...). */
  deploymentErrors: string[];
  /** The treasury address from .env, informational only (the app derives the
   * real one from the deployment and warns on mismatch). */
  treasuryAddressHint: string;
};

function parseJson<T>(raw: string | undefined, label: string, errors: string[]): T | null {
  if (!raw || !raw.trim()) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    errors.push(`${label} is not valid JSON — check .env`);
    return null;
  }
}

type RawDaoDeployment = Omit<DaoDeployment, "thresholds"> & {
  thresholds: Record<string, number | string>;
};

function toDaoDeployment(raw: RawDaoDeployment | null): DaoDeployment | null {
  if (raw === null) return null;
  return {
    ...raw,
    thresholds: {
      create: BigInt(raw.thresholds.create),
      cosign: BigInt(raw.thresholds.cosign),
      accept: BigInt(raw.thresholds.accept),
      vote: BigInt(raw.thresholds.vote),
      execute: BigInt(raw.thresholds.execute),
    },
  };
}

function looksConfigured(deployment: DeploymentConfig): string[] {
  const errors: string[] = [];
  if (!deployment.settings.seedUtxo.txHash) errors.push("VITE_SETTINGS_DEPLOYMENT has an empty seed UTxO txHash");
  if (!deployment.settings.authKeyHash) errors.push("VITE_SETTINGS_DEPLOYMENT has an empty authKeyHash");
  if (!deployment.dao.seedUtxo.txHash) errors.push("VITE_DAO_DEPLOYMENT has an empty seed UTxO txHash");
  if (!deployment.dao.stakeTokenPolicy) errors.push("VITE_DAO_DEPLOYMENT has an empty stakeTokenPolicy");
  if (!deployment.govTokenUnit) errors.push("VITE_GOV_TOKEN_UNIT is empty");
  return errors;
}

export function loadConfig(env: Record<string, string | undefined> = import.meta.env): AppConfig {
  const errors: string[] = [];
  const demeterApiKey = (env.VITE_DEMETER_API_KEY ?? "").trim();
  const settingsRaw = parseJson<SettingsDeployment>(env.VITE_SETTINGS_DEPLOYMENT, "VITE_SETTINGS_DEPLOYMENT", errors);
  const daoRaw = parseJson<RawDaoDeployment>(env.VITE_DAO_DEPLOYMENT, "VITE_DAO_DEPLOYMENT", errors);
  const dao = toDaoDeployment(daoRaw);
  const govTokenUnit = (env.VITE_GOV_TOKEN_UNIT ?? "").trim();

  let deployment: DeploymentConfig | null = null;
  if (settingsRaw && dao) {
    const candidate = { settings: settingsRaw, dao, govTokenUnit };
    const missing = looksConfigured(candidate);
    if (missing.length === 0) {
      deployment = candidate;
    } else {
      errors.push(...missing);
    }
  } else if (settingsRaw || daoRaw) {
    errors.push("Deployment is incomplete — set both VITE_SETTINGS_DEPLOYMENT and VITE_DAO_DEPLOYMENT");
  }
  if (!deployment && errors.length === 0) {
    errors.push(
      "No deployment configured — set VITE_SETTINGS_DEPLOYMENT, VITE_DAO_DEPLOYMENT and VITE_GOV_TOKEN_UNIT in frontend/.env (see .env.example)",
    );
  }

  return {
    network: "preprod",
    networkId: 0,
    providerKind: demeterApiKey ? "demeter" : "koios",
    koiosToken: (env.VITE_KOIOS_API_KEY ?? "").trim(),
    demeterApiKey,
    deployment,
    deploymentErrors: errors,
    treasuryAddressHint: (env.VITE_TREASURY_ADDRESS ?? "").trim(),
  };
}

/** Demeter's Blockfrost-compatible API, authenticated by the key in the hostname. */
export function demeterUrl(apiKey: string): string {
  return `https://${apiKey}.cardano-preprod.blockfrost-m1.demeter.run/api/v0`;
}

/** Build the chain provider for this config (Koios by default, Demeter when keyed). */
export function createProvider(config: AppConfig): GiftCardProvider {
  if (config.providerKind === "demeter") {
    return new BlockfrostProvider(demeterUrl(config.demeterApiKey));
  }
  // In dev, route Koios through the Vite dev-server proxy (`/koios`, see
  // `vite.config.ts`): Koios's public tier does not send
  // `Access-Control-Allow-Origin` on the POST response, so the browser
  // blocks direct calls (CORS) and every chain read returns empty. The
  // proxy is same-origin, so no CORS. In prod (no dev server) use the
  // direct Koios URL.
  if (import.meta.env.DEV && typeof window !== "undefined") {
    return new KoiosProvider(`${window.location.origin}/koios`);
  }
  // No key → public tier. The constructor only adds the auth header when a
  // string token is passed, so `undefined` here means "no key".
  return new KoiosProvider("preprod", config.koiosToken || (undefined as unknown as string));
}
