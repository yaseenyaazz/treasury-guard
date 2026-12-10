import { describe, expect, it } from "vitest";

import { resolveScriptHash } from "@meshsdk/core";

import {
  daoScriptsFor,
  daoSettingsValue,
  DEVNET_THRESHOLDS,
  DEVNET_TIMINGS,
  type DaoDeployment,
  proposalDatum,
  stakeDatum,
} from "./dao.js";
import { LANGUAGE_VERSION } from "./contract.js";

// Pure off-chain tests for the DAO bindings: script derivation and datum
// shapes need no wallet, no blueprint, and no network.
const SEED_UTXO = {
  txHash: "0000000000000000000000000000000000000000000000000000000000000000",
  outputIndex: 0,
};

const DEPLOYMENT: DaoDeployment = {
  seedUtxo: SEED_UTXO,
  authKeyHash: "00000000000000000000000000000000000000000000000000000000",
  applyDelay: 0,
  stakeTokenPolicy: "11111111111111111111111111111111111111111111111111111111",
  stakeTokenName: "54474f56", // "TGOV"
  thresholds: DEVNET_THRESHOLDS,
  timings: DEVNET_TIMINGS,
};

describe("DAO off-chain", () => {
  it("derives consistent script hashes and testnet addresses", () => {
    const scripts = daoScriptsFor(DEPLOYMENT, 0);
    expect(scripts.stakeHash).toBe(
      resolveScriptHash(scripts.stake.code, LANGUAGE_VERSION),
    );
    expect(scripts.proposalHash).toBe(
      resolveScriptHash(scripts.proposal.code, LANGUAGE_VERSION),
    );
    expect(scripts.voteHash).toBe(
      resolveScriptHash(scripts.vote.code, LANGUAGE_VERSION),
    );
    for (const hash of [scripts.stakeHash, scripts.proposalHash, scripts.voteHash]) {
      expect(hash).toMatch(/^[0-9a-f]{56}$/);
    }
    for (const address of [
      scripts.stakeAddress,
      scripts.proposalAddress,
      scripts.voteAddress,
      scripts.settingsAddress,
    ]) {
      expect(address.startsWith("addr_test")).toBe(true);
    }
    // The settings policy is the hash of the parameterised settings script.
    expect(scripts.settingsPolicy).toMatch(/^[0-9a-f]{56}$/);
  });

  it("carries the thresholds, timings, and validator hashes into DaoSettings", () => {
    const scripts = daoScriptsFor(DEPLOYMENT, 0);
    const value = daoSettingsValue(scripts, DEPLOYMENT);
    expect(value.thresholds).toEqual(DEVNET_THRESHOLDS);
    expect(value.timings).toEqual(DEVNET_TIMINGS);
    expect(value.stakeValidator).toBe(scripts.stakeHash);
    expect(value.proposalValidator).toBe(scripts.proposalHash);
    expect(value.voteValidator).toBe(scripts.voteHash);
  });

  it("builds a stake datum owned by the given key with no delegatee or locks", () => {
    const datum = stakeDatum(DEPLOYMENT.authKeyHash);
    expect(datum.owner).toEqual({ kind: "key", hash: DEPLOYMENT.authKeyHash });
    expect(datum.delegatee).toBeNull();
    expect(datum.locks).toEqual([]);
  });

  it("builds a proposal datum with the deployment thresholds and timings", () => {
    const datum = proposalDatum(
      DEPLOYMENT,
      1_700_000_000_000,
      { kind: "Draft", cosigningStake: 0n },
      [],
    );
    expect(datum.thresholds).toEqual(DEVNET_THRESHOLDS);
    expect(datum.timingConfig).toEqual(DEVNET_TIMINGS);
    expect(datum.startTime).toBe(1_700_000_000_000);
    expect(datum.status).toEqual({ kind: "Draft", cosigningStake: 0n });
    expect(datum.results).toEqual([]);
  });
});
