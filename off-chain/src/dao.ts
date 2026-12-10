import {
  acceptDraftParts,
  cosignProposalParts,
  createProposalParts,
  createStakePositionParts,
  daoSettingsToData,
  endProposalParts,
  endVotingStageParts,
  launchParts,
  nftNameFromRef,
  proposalScript,
  proposalScriptAddress,
  settingsScript,
  settingsScriptAddress,
  SETTINGS_TOKEN_NAME,
  stakeScript,
  stakeScriptAddress,
  tallyParts,
  voteParts,
  voteScript,
  voteScriptAddress,
  type DaoSettings,
  type ProposalDatum,
  type ProposalThresholds,
  type ProposalTimingConfig,
  type SettingsDatum,
  type StakePositionDatum,
  type VoteDatum,
} from "@contracts-library/meshjs";
import {
  type BuiltTx,
  type NetworkInput,
  type PartEntry,
  type PlutusScript,
  resolveScriptHash,
  toMeshUtxo,
  TxBuilder,
  type TxWallet,
  type UTxO,
} from "@meshsdk/core";

import type { GiftCardProvider } from "./contract.js";

// Thin bindings over the contracts-library DAO (stake / proposal / vote)
// MeshJS parts, following the library's e2e lifecycle. This module builds
// transactions; the caller signs and submits them. Like ./treasury.ts it has
// no Node-only dependencies.
//
// Lifecycle: stake position → create proposal (Draft) → cosign/accept
// (Voting) → vote → endVotingStage (Tally) → tally → endProposal (executes
// the winning effect, or closes with no winner).

/** Governance thresholds, in staked-token units. */
export type DaoThresholds = ProposalThresholds;
/** Phase durations, POSIX ms. */
export type DaoTimings = ProposalTimingConfig;

/** Short devnet timings so the end-to-end test runs in ~1 minute. */
export const DEVNET_TIMINGS: DaoTimings = {
  draftLength: 10_000,
  votingLength: 10_000,
  tallyLength: 10_000,
};

/** Devnet thresholds: 1,000,000 TGOV minted, 100k to create, 200k to execute. */
export const DEVNET_THRESHOLDS: DaoThresholds = {
  create: 100_000n,
  cosign: 50_000n,
  accept: 100_000n,
  vote: 10_000n,
  execute: 200_000n,
};

/** Everything needed to re-derive the DAO deployment. */
export type DaoDeployment = {
  /** The one-shot seed UTxO of the DAO's Settings instance. */
  seedUtxo: { txHash: string; outputIndex: number };
  /** Payment key hash allowed to propose/apply DAO settings changes. */
  authKeyHash: string;
  /** Minimum ms between proposing and applying a DAO settings change. */
  applyDelay: number;
  /** The governance token (policy id + hex name). */
  stakeTokenPolicy: string;
  stakeTokenName: string;
  thresholds: DaoThresholds;
  timings: DaoTimings;
};

/** The parameterised DAO scripts and their addresses/hashes. */
export type DaoScripts = {
  stake: ReturnType<typeof stakeScript>;
  proposal: ReturnType<typeof proposalScript>;
  vote: ReturnType<typeof voteScript>;
  stakeAddress: string;
  proposalAddress: string;
  voteAddress: string;
  stakeHash: string;
  proposalHash: string;
  voteHash: string;
  settingsPolicy: string;
  settingsAddress: string;
};

/** Derive the DAO scripts from a deployment (pure). */
export function daoScriptsFor(deployment: DaoDeployment, networkId: 0 | 1): DaoScripts {
  const settings = settingsScript({
    seedUtxo: deployment.seedUtxo,
    proposeAuth: { kind: "key", hash: deployment.authKeyHash },
    applyAuth: { kind: "key", hash: deployment.authKeyHash },
    applyDelay: deployment.applyDelay,
    settingsTokenName: SETTINGS_TOKEN_NAME,
  });
  const settingsPolicy = resolveScriptHash(settings.code, settings.version);
  const params = {
    stakeTokenPolicy: deployment.stakeTokenPolicy,
    stakeTokenName: deployment.stakeTokenName,
    settingsPolicy,
    settingsTokenName: SETTINGS_TOKEN_NAME,
  };
  const stake = stakeScript(params);
  const proposal = proposalScript(params);
  const vote = voteScript(params);
  return {
    stake,
    proposal,
    vote,
    stakeAddress: stakeScriptAddress(stake, networkId),
    proposalAddress: proposalScriptAddress(proposal, networkId),
    voteAddress: voteScriptAddress(vote, networkId),
    stakeHash: resolveScriptHash(stake.code, stake.version),
    proposalHash: resolveScriptHash(proposal.code, proposal.version),
    voteHash: resolveScriptHash(vote.code, vote.version),
    settingsPolicy,
    settingsAddress: settingsScriptAddress(settings, networkId),
  };
}

/** The `DaoSettings` value stored in the DAO's Settings UTxO. */
export function daoSettingsValue(scripts: DaoScripts, deployment: DaoDeployment): DaoSettings {
  return {
    thresholds: deployment.thresholds,
    timings: deployment.timings,
    stakeValidator: scripts.stakeHash,
    proposalValidator: scripts.proposalHash,
    voteValidator: scripts.voteHash,
  };
}

/** A fresh stake position datum for `ownerKeyHash`. */
export function stakeDatum(ownerKeyHash: string): StakePositionDatum {
  return {
    owner: { kind: "key", hash: ownerKeyHash },
    delegatee: null,
    locks: [],
  };
}

/**
 * A stake datum carrying the draft lock `createProposalParts` requires: the
 * lock names the proposal (`proposalId` = `nftNameFromRef(stakeUtxo.input)`)
 * and commits `stake` until `unlockTime`. `createProposalParts` rewrites the
 * unlock time to `validUntil + draftLength`; the caller supplies the value
 * it would have had.
 */
export function draftLockedStakeDatum(
  ownerKeyHash: string,
  proposalId: string,
  unlockTime: number,
  stake: bigint,
): StakePositionDatum {
  return {
    owner: { kind: "key", hash: ownerKeyHash },
    delegatee: null,
    locks: [{ proposalId, unlockTime, stake }],
  };
}

/**
 * A stake datum carrying the vote lock `voteParts` requires: the lock names
 * the proposal and commits `stake` until the end of the voting phase.
 */
export function voteLockedStakeDatum(
  ownerKeyHash: string,
  proposalId: string,
  unlockTime: number,
  stake: bigint,
): StakePositionDatum {
  return {
    owner: { kind: "key", hash: ownerKeyHash },
    delegatee: null,
    locks: [{ proposalId, unlockTime, stake }],
  };
}

/** A proposal datum for the given lifecycle stage. */
export function proposalDatum(
  deployment: DaoDeployment,
  startTime: number,
  status: ProposalDatum["status"],
  results: string[],
): ProposalDatum {
  return {
    thresholds: deployment.thresholds,
    timingConfig: deployment.timings,
    startTime,
    status,
    results,
  };
}

/** The UTxO produced by `txHash` at `address`, or undefined. */
export async function scriptOutputOf(
  provider: GiftCardProvider,
  txHash: string,
  address: string,
): Promise<UTxO | undefined> {
  const utxos = await provider.fetchUTxOs(txHash);
  return utxos.find((u) => u.output.address === address);
}

export type DaoInput = {
  provider: GiftCardProvider;
  network: NetworkInput;
  wallet: TxWallet;
  networkId: 0 | 1;
  scripts: DaoScripts;
  deployment: DaoDeployment;
};

/**
 * The DAO lifecycle, bound to one wallet (the payer/signer) and one
 * deployment. Each method builds an UNSIGNED transaction; the caller signs
 * and submits it, then resolves the resulting UTxOs with `scriptOutputOf`.
 */
export class DaoGovernance {
  private readonly provider: GiftCardProvider;
  private readonly wallet: TxWallet;
  private readonly networkId: 0 | 1;
  private readonly scripts: DaoScripts;
  private readonly deployment: DaoDeployment;
  private readonly builder: TxBuilder;

  constructor(input: DaoInput) {
    this.provider = input.provider;
    this.wallet = input.wallet;
    this.networkId = input.networkId;
    this.scripts = input.scripts;
    this.deployment = input.deployment;
    this.builder = new TxBuilder({ network: input.network, provider: input.provider });
  }

  /**
   * Launch the DAO's Settings instance carrying the `DaoSettings` value.
   * The settings output carries 2 ADA (the datum is large; the library's
   * 1.5 ADA default is below its min-UTxO). Resolve the produced settings
   * UTxO after submission with `scriptOutputOf(txHash, settingsAddress)`.
   *
   * The seed UTxO comes from the deployment (not from the payer's first
   * UTxO): the DAO scripts are derived from that seed, so the launch must
   * spend exactly it, or the launched instance's policy would not match the
   * scripts. Set a real seed in the deployment before calling this.
   */
  launchDaoSettings = async (): Promise<BuiltTx> => {
    const { utxos } = await this.builder.readPayer(this.wallet);
    const seed = utxos.find(
      (u) =>
        u.txHash === this.deployment.seedUtxo.txHash &&
        u.outputIndex === this.deployment.seedUtxo.outputIndex,
    );
    if (seed === undefined) {
      throw new Error(
        `Deployment seed UTxO ${this.deployment.seedUtxo.txHash}#${this.deployment.seedUtxo.outputIndex} not found in wallet`,
      );
    }
    const settings = settingsScript({
      seedUtxo: this.deployment.seedUtxo,
      proposeAuth: { kind: "key", hash: this.deployment.authKeyHash },
      applyAuth: { kind: "key", hash: this.deployment.authKeyHash },
      applyDelay: this.deployment.applyDelay,
      settingsTokenName: SETTINGS_TOKEN_NAME,
    });
    const datum: SettingsDatum = {
      current: daoSettingsToData(daoSettingsValue(this.scripts, this.deployment)),
      next: null,
      nextApply: null,
    };
    return this.builder.build(
      launchParts({
        script: settings,
        seedUtxo: toMeshUtxo(seed),
        datum,
        applyAuth: { kind: "key", hash: this.deployment.authKeyHash },
        networkId: this.networkId,
        minUtxoLovelace: 2_000_000n,
      }),
      { payer: this.wallet },
    );
  };

  /** Open a stake position locking `stakeQuantity` of the governance token. */
  createStakePosition = async (
    ownerKeyHash: string,
    stakeQuantity: bigint,
    stakeTokenUnit: string,
  ): Promise<BuiltTx> => {
    const { utxos } = await this.builder.readPayer(this.wallet);
    const seed = utxos[0];
    if (seed === undefined) throw new Error("No UTxOs found in wallet");
    return this.builder.build(
      createStakePositionParts({
        script: this.scripts.stake,
        seedUtxo: toMeshUtxo(seed),
        owner: { keyHash: ownerKeyHash },
        datum: stakeDatum(ownerKeyHash),
        stakedTokens: [{ unit: stakeTokenUnit, quantity: stakeQuantity.toString() }],
        networkId: this.networkId,
      }),
      { payer: this.wallet },
    );
  };

  /**
   * Create a spend proposal from a stake position. `startTime` is the create
   * transaction's validity upper bound (a slot start); the draft lock in the
   * stake datum unlocks at `startTime + draftLength`. The stake datum must
   * already carry the draft lock — build it with `draftLockedStakeDatum`
   * (proposal id = `nftNameFromRef(stakeUtxo.input)`) — and the proposal
   * datum's `Draft` status must carry `cosigningStake` equal to the
   * creator's staked balance.
   */
  createProposal = async (input: {
    stakeUtxo: UTxO;
    stakeDatum: StakePositionDatum;
    settingsUtxo: UTxO;
    proposalDatum: ProposalDatum;
    validFrom: number;
    validUntil: number;
  }): Promise<BuiltTx> => {
    return this.builder.build(
      createProposalParts({
        proposalScript: this.scripts.proposal,
        stakeScript: this.scripts.stake,
        stakeUtxo: input.stakeUtxo,
        stakeDatum: input.stakeDatum,
        settingsUtxo: input.settingsUtxo,
        proposalDatum: input.proposalDatum,
        validFrom: input.validFrom,
        validUntil: input.validUntil,
        networkId: this.networkId,
      }),
      { payer: this.wallet },
    );
  };

  /** Cosign a draft with a second stake position. */
  cosignProposal = async (input: {
    proposalUtxo: UTxO;
    datum: ProposalDatum;
    proposalDatum: ProposalDatum;
    settingsUtxo: UTxO;
    stakeUtxo: UTxO;
    stakeDatum: StakePositionDatum;
    validFrom: number;
  }): Promise<BuiltTx> => {
    return this.builder.build(
      cosignProposalParts({
        script: this.scripts.proposal,
        proposalUtxo: input.proposalUtxo,
        settingsUtxo: input.settingsUtxo,
        datum: input.datum,
        validFrom: input.validFrom,
        proposalDatum: input.proposalDatum,
        stakeScript: this.scripts.stake,
        stakeUtxo: input.stakeUtxo,
        stakeDatum: input.stakeDatum,
      }),
      { payer: this.wallet },
    );
  };

  /** Promote a draft to Voting once the cosigning stake meets the threshold. */
  acceptDraft = async (input: {
    proposalUtxo: UTxO;
    datum: ProposalDatum;
    continuationDatum: ProposalDatum;
    validFrom: number;
  }): Promise<BuiltTx> => {
    return this.builder.build(
      acceptDraftParts({
        script: this.scripts.proposal,
        proposalUtxo: input.proposalUtxo,
        datum: input.datum,
        validFrom: input.validFrom,
        continuationDatum: input.continuationDatum,
      }),
      { payer: this.wallet },
    );
  };

  /** Vote for `option` with a stake position. */
  vote = async (input: {
    stakeUtxo: UTxO;
    stakeDatum: StakePositionDatum;
    proposalUtxo: UTxO;
    proposalDatum: ProposalDatum;
    settingsUtxo: UTxO;
    voteDatum: VoteDatum;
    validFrom: number;
  }): Promise<BuiltTx> => {
    return this.builder.build(
      voteParts({
        voteScript: this.scripts.vote,
        stakeScript: this.scripts.stake,
        stakeUtxo: input.stakeUtxo,
        stakeDatum: input.stakeDatum,
        proposalUtxo: input.proposalUtxo,
        proposalDatum: input.proposalDatum,
        settingsUtxo: input.settingsUtxo,
        voteDatum: input.voteDatum,
        validFrom: input.validFrom,
        networkId: this.networkId,
      }),
      { payer: this.wallet },
    );
  };

  /** Move a proposal from Voting to Tally after the voting phase closed. */
  endVotingStage = async (input: {
    proposalUtxo: UTxO;
    datum: ProposalDatum;
    continuationDatum: ProposalDatum;
    validFrom: number;
  }): Promise<BuiltTx> => {
    return this.builder.build(
      endVotingStageParts({
        script: this.scripts.proposal,
        proposalUtxo: input.proposalUtxo,
        datum: input.datum,
        validFrom: input.validFrom,
        continuationDatum: input.continuationDatum,
      }),
      { payer: this.wallet },
    );
  };

  /** Fold vote artifacts into the proposal's tally. */
  tally = async (input: {
    proposalUtxo: UTxO;
    datum: ProposalDatum;
    continuationDatum: ProposalDatum;
    settingsUtxo: UTxO;
    votes: { voteUtxo: UTxO; ownerAddress: string }[];
    validFrom: number;
  }): Promise<BuiltTx> => {
    return this.builder.build(
      tallyParts({
        script: this.scripts.proposal,
        proposalUtxo: input.proposalUtxo,
        settingsUtxo: input.settingsUtxo,
        datum: input.datum,
        validFrom: input.validFrom,
        continuationDatum: input.continuationDatum,
        voteScript: this.scripts.vote,
        votes: input.votes,
      }),
      { payer: this.wallet },
    );
  };

  /**
   * Close the poll, declaring the winner effect (omit it when there is no
   * executable winner). The winning effect runs as a withdraw-0 in the same
   * transaction; the caller appends further parts (e.g. the treasury spend)
   * to the returned parts before building.
   *
   * The library's parts carry their own `validity` (lower bound only).
   * MeshJS rejects a build holding two validity parts, so when the caller
   * supplies its own window — e.g. the treasury spend parts, whose window
   * also carries the upper bound the on-chain period check needs — pass
   * `includeValidity: false`. The supplied window must then satisfy
   * `validFrom >= tallyEnd` itself.
   */
  endProposalParts(input: {
    proposalUtxo: UTxO;
    datum: ProposalDatum;
    validFrom: number;
    winnerEffect?: { script: PlutusScript };
    includeValidity?: boolean;
  }) {
    const parts = endProposalParts({
      script: this.scripts.proposal,
      proposalUtxo: input.proposalUtxo,
      datum: input.datum,
      validFrom: input.validFrom,
      winnerEffect: input.winnerEffect,
    });
    if (input.includeValidity === false) {
      // Parts may nest (PartEntry is recursive), so strip at every depth.
      // (`Array.isArray` does not narrow readonly arrays, so the kind
      // check below uses `in` instead of relying on that narrowing.)
      const stripValidity = (entries: readonly PartEntry[]): PartEntry[] =>
        entries.flatMap((p): PartEntry[] => {
          if (Array.isArray(p)) return [stripValidity(p)];
          if (p === false || p === null || p === undefined) return [p];
          return "kind" in p && p.kind === "validity" ? [] : [p];
        });
      return stripValidity(parts);
    }
    return parts;
  }

  /** Build a transaction from parts with this wallet as payer. */
  build = async (parts: Parameters<TxBuilder["build"]>[0]): Promise<BuiltTx> => {
    return this.builder.build(parts, { payer: this.wallet });
  };
}

/** The proposal NFT name for a stake position UTxO. */
export { nftNameFromRef };
