import type { TxWallet } from "@meshsdk/core";

import { daoScriptsFor, DaoGovernance, type DaoScripts } from "../../off-chain/src/dao.ts";
import { settingsRefFor, ProtocolSettings } from "../../off-chain/src/settings.ts";
import { TreasuryContract } from "../../off-chain/src/treasury.ts";
import type { GiftCardProvider } from "../../off-chain/src/contract.ts";
import type { AppConfig } from "./config.ts";

/**
 * Wiring for the off-chain builders.
 *
 * The builders live in ../off-chain/src and are imported as TypeScript
 * sources (see README.md for why). They are framework-agnostic: they take a
 * provider, a wallet and the deployment, and return UNSIGNED transactions —
 * the caller signs with the connected CIP-30 wallet and submits.
 *
 * Nothing here touches the chain until a view calls one of the methods.
 */

export type Contracts = {
  treasury: TreasuryContract;
  dao: DaoGovernance;
  settings: ProtocolSettings;
  scripts: DaoScripts;
  treasuryAddress: string;
  treasuryHash: string;
};

/** Build the three contracts for the connected wallet. Null when the
 * deployment is not configured (see config.ts). */
export function buildContracts(
  wallet: TxWallet,
  provider: GiftCardProvider,
  config: AppConfig,
): Contracts | null {
  if (!config.deployment) return null;
  const { settings: settingsDeployment, dao: daoDeployment } = config.deployment;
  const scripts = daoScriptsFor(daoDeployment, config.networkId);
  const settings = new ProtocolSettings({
    provider,
    wallet,
    network: config.network,
    deployment: settingsDeployment,
  });
  const treasury = new TreasuryContract({
    provider,
    network: config.network,
    wallet,
    settings: settings.ref,
    proposalPolicy: scripts.proposalHash,
    // The deployed treasury address from .env. The deploy created the
    // treasury at an enterprise address, but the browser bundle can derive
    // a base address (with a stake credential) for the same script, which
    // makes the dashboard read an empty address and report 0 ADA. The
    // configured address is the verified deployed address, so it wins.
    treasuryAddress: config.treasuryAddressHint || undefined,
  });
  const dao = new DaoGovernance({
    provider,
    network: config.network,
    wallet,
    networkId: config.networkId,
    scripts,
    deployment: daoDeployment,
  });
  const { treasuryAddress, treasuryHash } = treasury.getScripts();
  return { treasury, dao, settings, scripts, treasuryAddress, treasuryHash };
}

/** The pause Settings reference (address + NFT) for read-only queries. */
export function settingsRef(config: AppConfig) {
  if (!config.deployment) return null;
  return settingsRefFor(config.deployment.settings, config.networkId);
}
