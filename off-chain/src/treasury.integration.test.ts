import { existsSync } from "node:fs";

import { config as loadDotenv } from "dotenv";
import {
  deserializeAddress,
  MeshWallet,
  output,
  resolveScriptHash,
  TxBuilder,
  type BuiltTx,
  type UTxO,
  YaciProvider,
} from "@meshsdk/core";
import { describe, expect, it } from "vitest";
import { nftNameFromRef } from "@contracts-library/meshjs";

import { findSettingsUtxo, hasBundledBlueprint } from "./contract.js";
import { chainTime, launchSettings, ProtocolSettings } from "./settings.js";
import { resolveNetwork, topupOnDevnet, waitForTx, waitUntil } from "./node.js";
import {
  decodeTreasuryDatum,
  initialDatum,
  TreasuryContract,
  type TreasuryDatum,
  type TreasuryPolicy,
} from "./treasury.js";
import {
  daoScriptsFor,
  DaoGovernance,
  type DaoDeployment,
  DEVNET_THRESHOLDS,
  DEVNET_TIMINGS,
  draftLockedStakeDatum,
  proposalDatum,
  scriptOutputOf,
  voteLockedStakeDatum,
  type ProposalDatum,
} from "./dao.js";
import { LANGUAGE_VERSION } from "./contract.js";

// End-to-end TreasuryGuard test against a real local devnet (Yaci DevKit):
// launch the pause Settings, mint the governance token, launch the DAO,
// create and fund a treasury, run a full proposal lifecycle, execute an
// approved spend, then pause the protocol and prove a second approved spend
// is rejected. Gated like ./contract.integration.test.ts — it runs ONLY when
// a devnet is available (INDEXER_URL) and the on-chain blueprint has been
// built; otherwise it skips so `just test` stays green with no devnet.

for (const path of ["../.env", ".env.local", ".env"]) {
  if (existsSync(path)) loadDotenv({ path, override: false });
}

const indexerUrl = (process.env.INDEXER_URL ?? "").trim();
const adminUrl = (process.env.YACI_ADMIN_URL ?? "http://localhost:10000").trim();
const canRun = indexerUrl !== "" && hasBundledBlueprint();

const requireDevnet = (process.env.CARDANO_INIT_REQUIRE_DEVNET ?? "").trim() !== "";

if (requireDevnet && indexerUrl !== "" && !hasBundledBlueprint()) {
  describe("TreasuryGuard on a Yaci devnet", () => {
    it("must run under CARDANO_INIT_REQUIRE_DEVNET (devnet is live)", () => {
      throw new Error(
        "Devnet is live but no bundled blueprint — build the on-chain component first.",
      );
    });
  });
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Sign a built transaction with its payer and submit it. Returns the tx hash. */
async function signAndSubmit(built: BuiltTx): Promise<string> {
  await built.sign();
  await built.submit();
  return built.txHash;
}

/** Poll `fn` until `ok(result)` or we run out of tries. */
async function poll<T>(
  fn: () => Promise<T>,
  ok: (v: T) => boolean,
  tries = 60,
  ms = 1000,
): Promise<T> {
  let last!: T;
  for (let i = 0; i < tries; i++) {
    last = await fn();
    if (ok(last)) return last;
    await wait(ms);
  }
  throw new Error("timed out waiting for the devnet to reach the expected state");
}

function lovelaceOf(utxo: UTxO | undefined): bigint {
  if (utxo === undefined) return 0n;
  return BigInt(
    utxo.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0",
  );
}

function keyHashOf(address: string): string {
  const { pubKeyHash } = deserializeAddress(address);
  if (!pubKeyHash) throw new Error(`address ${address} has no payment key`);
  return pubKeyHash;
}

// Devnet timings: the proposal's create window and the slack added after each
// phase boundary before the next step's validity lower bound.
const CREATE_WINDOW_MS = 10_000;
const PHASE_SLACK_MS = 2_000;
// The pause proposal's validity window: short on purpose so the pause cycle
// (propose → wait → apply) takes ~20 s instead of the default 3 minutes.
const PAUSE_TTL_MS = 20_000;

const GOV_TOKEN_NAME = "TGOV";
const GOV_TOKEN_NAME_HEX = "54474f56";
const GOV_SUPPLY = 2_000_000n;
const OWNER_STAKE = 400_000n;
const VOTER_STAKE = 200_000n;
const PAYOUT = 100_000_000n; // 100 ADA
const TREASURY_FUND = 10_000_000_000n; // 10,000 ADA

const POLICY = (adminKeyHash: string, allowed: string[]): TreasuryPolicy => ({
  adminKeyHash,
  allowedRecipients: allowed,
  perSpendLimit: 500_000_000n,
  periodIntervalMs: 86_400_000,
  periodMaxSpend: 1_000_000_000n,
  // Raised from 2 ADA for the Dec 10 E2E run: the combined endProposal +
  // treasury-spend tx's fee looked to exceed 2 ADA (a ~2.42 ADA figure in
  // the failed evaluation's context), which would reject every spend.
  // The cap must clear the real execute-tx fee with margin; confirm the
  // run goes green before treating the number as settled.
  feeCap: 10_000_000n,
});

(canRun ? describe : describe.skip)("TreasuryGuard on a Yaci devnet", () => {
  it("executes an approved spend and blocks one while paused", async () => {
    const provider = new YaciProvider(indexerUrl, adminUrl);

    // Two wallets: the owner (admin, proposer, executor) and a voter who is
    // also the payout recipient. Fresh throwaway keys; the devnet faucet
    // funds them.
    const ownerWords = (() => {
      const brewed = MeshWallet.brew();
      return Array.isArray(brewed) ? brewed : String(brewed).split(" ");
    })();
    const voterWords = (() => {
      const brewed = MeshWallet.brew();
      return Array.isArray(brewed) ? brewed : String(brewed).split(" ");
    })();
    const ownerWallet = new MeshWallet({
      networkId: 0,
      fetcher: provider,
      submitter: provider,
      key: { type: "mnemonic", words: ownerWords },
    });
    const voterWallet = new MeshWallet({
      networkId: 0,
      fetcher: provider,
      submitter: provider,
      key: { type: "mnemonic", words: voterWords },
    });
    await ownerWallet.init();
    await voterWallet.init();
    const ownerAddress = await ownerWallet.getChangeAddress();
    const voterAddress = await voterWallet.getChangeAddress();
    const ownerKeyHash = keyHashOf(ownerAddress);
    const voterKeyHash = keyHashOf(voterAddress);

    await topupOnDevnet(provider, ownerAddress, "10");
    await topupOnDevnet(provider, ownerAddress, "10000");
    await topupOnDevnet(provider, ownerAddress, "10000");
    await topupOnDevnet(provider, voterAddress, "10");
    await topupOnDevnet(provider, voterAddress, "10000");
    await poll(
      () => provider.fetchAddressUTxOs(ownerAddress),
      (utxos) => utxos.length >= 3,
    );
    await poll(
      () => provider.fetchAddressUTxOs(voterAddress),
      (utxos) => utxos.length >= 2,
    );

    const network = await resolveNetwork(
      {
        network: "preview",
        networkId: 0,
        provider: { kind: "yaci", url: indexerUrl, adminUrl },
        mnemonic: ownerWords,
      },
      provider,
    );
    const settingsInput = { provider, wallet: ownerWallet, network };

    // 1. Launch the pause Settings (unpaused, apply delay 0).
    const launch = await launchSettings({ ...settingsInput, applyDelay: 0 });
    await waitForTx(provider, await signAndSubmit(launch.built));
    const settings = new ProtocolSettings({
      ...settingsInput,
      deployment: launch.deployment,
    });
    expect(await settings.read()).toEqual({ paused: false, pending: null });

    // 2. Mint the governance token. The treasury contract needs the DAO's
    // proposal policy, which is only known once the DAO scripts are derived
    // from the token policy — so mint with a throwaway instance (the mint
    // does not touch the proposal policy) and rebuild it below.
    const minting = new TreasuryContract({
      provider,
      network,
      wallet: ownerWallet,
      settings: settings.ref,
      proposalPolicy: "00".repeat(28),
    });
    const minted = await minting.mintGovToken(GOV_TOKEN_NAME, GOV_SUPPLY);
    await waitForTx(provider, await signAndSubmit(minted.built));
    const govUnit = minted.unit;
    expect(govUnit).toBe(minted.policyId + GOV_TOKEN_NAME_HEX);

    // 3. Send the voter their governance tokens.
    const transferBuilder = new TxBuilder({ network, provider });
    const transfer = await transferBuilder.build(
      [
        output({
          address: voterAddress,
          value: { lovelace: 2_000_000n, [govUnit]: 400_000n },
        }),
      ],
      { payer: ownerWallet },
    );
    await waitForTx(provider, await signAndSubmit(transfer));

    // 4. Derive the DAO scripts and launch the DAO's Settings instance.
    // The DAO settings seed must be fixed BEFORE deriving the scripts: the
    // settings policy (and hence the stake/proposal/vote scripts) is
    // parameterised by it, and the launch spends exactly that UTxO.
    const ownerUtxos = await provider.fetchAddressUTxOs(ownerAddress);
    const daoSeed = ownerUtxos[0];
    if (daoSeed === undefined) throw new Error("No UTxOs found in owner wallet");
    // MeshJS UTxOs carry the reference under `.input` — `.txHash` on the
    // UTxO itself is undefined, which crashed `daoScriptsFor` (the Settings
    // params encoded an undefined seed) the first time this ran on a devnet.
    const deployment: DaoDeployment = {
      seedUtxo: { txHash: daoSeed.input.txHash, outputIndex: daoSeed.input.outputIndex },
      authKeyHash: ownerKeyHash,
      applyDelay: 0,
      stakeTokenPolicy: minted.policyId,
      stakeTokenName: GOV_TOKEN_NAME_HEX,
      thresholds: DEVNET_THRESHOLDS,
      timings: DEVNET_TIMINGS,
    };
    const daoScripts = daoScriptsFor(deployment, 0);
    const treasury = new TreasuryContract({
      provider,
      network,
      wallet: ownerWallet,
      settings: settings.ref,
      proposalPolicy: daoScripts.proposalHash,
    });
    const daoOwner = new DaoGovernance({
      provider,
      network,
      wallet: ownerWallet,
      networkId: 0,
      scripts: daoScripts,
      deployment,
    });
    const daoVoter = new DaoGovernance({
      provider,
      network,
      wallet: voterWallet,
      networkId: 0,
      scripts: daoScripts,
      deployment,
    });

    const daoLaunch = await daoOwner.launchDaoSettings();
    await waitForTx(provider, await signAndSubmit(daoLaunch));
    const daoSettingsUtxo = await scriptOutputOf(
      provider,
      daoLaunch.txHash,
      daoScripts.settingsAddress,
    );
    expect(daoSettingsUtxo, "the DAO settings launch should produce a UTxO").toBeDefined();

    // 5. Create and fund the treasury (10,000 ADA). The executor's change
    // address (the owner) must be allow-listed: the allow-list check covers
    // every non-treasury output, including change.
    const policy = POLICY(ownerKeyHash, [ownerAddress, voterAddress]);
    const create = await treasury.createTreasury(policy, TREASURY_FUND);
    await waitForTx(provider, await signAndSubmit(create));
    let treasuryUtxo = await treasury.getTreasuryUtxo(policy);
    expect(treasuryUtxo, "the create tx should produce a treasury UTxO").toBeDefined();
    expect(lovelaceOf(treasuryUtxo)).toBe(TREASURY_FUND);
    let treasuryDatum: TreasuryDatum = initialDatum(policy);

    // 6. Register the spend effect's stake credential (required before the
    // effect can run as a withdrawal in `endProposal`).
    const effectScript = treasury.effectCbor(voterAddress, PAYOUT);
    const effectHash = resolveScriptHash(effectScript.code, LANGUAGE_VERSION);
    const register = await treasury.registerEffect(effectScript);
    await waitForTx(provider, await signAndSubmit(register));

    // One full proposal lifecycle (fresh stake positions each time — the
    // owner keeps enough free TGOV for a second run below).
    const runLifecycle = async (): Promise<{
      proposalUtxo: UTxO;
      tallyDatum: ProposalDatum;
      startTime: number;
    }> => {
      const ownerStakeTx = await daoOwner.createStakePosition(
        ownerKeyHash,
        OWNER_STAKE,
        govUnit,
      );
      await waitForTx(provider, await signAndSubmit(ownerStakeTx));
      const ownerStake = await scriptOutputOf(
        provider,
        ownerStakeTx.txHash,
        daoScripts.stakeAddress,
      );
      expect(ownerStake, "owner stake position should exist").toBeDefined();

      const voterStakeTx = await daoVoter.createStakePosition(
        voterKeyHash,
        VOTER_STAKE,
        govUnit,
      );
      await waitForTx(provider, await signAndSubmit(voterStakeTx));
      const voterStake = await scriptOutputOf(
        provider,
        voterStakeTx.txHash,
        daoScripts.stakeAddress,
      );
      expect(voterStake, "voter stake position should exist").toBeDefined();

      // Propose: the owner locks their whole stake position behind the draft.
      const validFrom = await chainTime(provider);
      const startTime = validFrom + CREATE_WINDOW_MS;
      const proposalId = nftNameFromRef(ownerStake!.input);
      const draftDatum = proposalDatum(
        deployment,
        startTime,
        { kind: "Draft", cosigningStake: OWNER_STAKE },
        [effectHash],
      );
      const createProposalTx = await daoOwner.createProposal({
        stakeUtxo: ownerStake!,
        stakeDatum: draftLockedStakeDatum(
          ownerKeyHash,
          proposalId,
          startTime + DEVNET_TIMINGS.draftLength,
          OWNER_STAKE,
        ),
        settingsUtxo: daoSettingsUtxo!,
        proposalDatum: draftDatum,
        validFrom,
        validUntil: startTime,
      });
      await waitForTx(provider, await signAndSubmit(createProposalTx));
      let proposalUtxo = await scriptOutputOf(
        provider,
        createProposalTx.txHash,
        daoScripts.proposalAddress,
      );
      expect(proposalUtxo, "the proposal should exist").toBeDefined();

      // Accept the draft (cosigning stake 400,000 >= accept 100,000).
      const votingDatum = proposalDatum(
        deployment,
        startTime,
        { kind: "Voting" },
        [effectHash],
      );
      const acceptTx = await daoOwner.acceptDraft({
        proposalUtxo: proposalUtxo!,
        datum: draftDatum,
        continuationDatum: votingDatum,
        validFrom: await chainTime(provider),
      });
      await waitForTx(provider, await signAndSubmit(acceptTx));
      proposalUtxo = await scriptOutputOf(
        provider,
        acceptTx.txHash,
        daoScripts.proposalAddress,
      );

      // Vote for option 0 with the voter's 200,000 TGOV (>= execute 200,000).
      const voteUtxoTx = await daoVoter.vote({
        stakeUtxo: voterStake!,
        stakeDatum: voteLockedStakeDatum(
          voterKeyHash,
          proposalId,
          startTime + DEVNET_TIMINGS.draftLength + DEVNET_TIMINGS.votingLength,
          VOTER_STAKE,
        ),
        proposalUtxo: proposalUtxo!,
        proposalDatum: votingDatum,
        settingsUtxo: daoSettingsUtxo!,
        voteDatum: {
          stakeOwner: { kind: "key", hash: voterKeyHash },
          proposal: proposalId,
          votedOption: 0,
          stake: VOTER_STAKE,
        },
        validFrom: await chainTime(provider),
      });
      await waitForTx(provider, await signAndSubmit(voteUtxoTx));
      const voteUtxo = await scriptOutputOf(
        provider,
        voteUtxoTx.txHash,
        daoScripts.voteAddress,
      );
      expect(voteUtxo, "the vote artifact should exist").toBeDefined();

      // End voting, then tally the single vote.
      const votingEnd =
        startTime + DEVNET_TIMINGS.draftLength + DEVNET_TIMINGS.votingLength;
      await waitUntil(provider, votingEnd + PHASE_SLACK_MS);
      const tallyDatum0 = proposalDatum(
        deployment,
        startTime,
        { kind: "Tally", votes: [0n] },
        [effectHash],
      );
      const endVotingTx = await daoOwner.endVotingStage({
        proposalUtxo: proposalUtxo!,
        datum: votingDatum,
        continuationDatum: tallyDatum0,
        validFrom: await chainTime(provider),
      });
      await waitForTx(provider, await signAndSubmit(endVotingTx));
      proposalUtxo = await scriptOutputOf(
        provider,
        endVotingTx.txHash,
        daoScripts.proposalAddress,
      );

      const tallyDatum = proposalDatum(
        deployment,
        startTime,
        { kind: "Tally", votes: [VOTER_STAKE] },
        [effectHash],
      );
      const tallyTx = await daoOwner.tally({
        proposalUtxo: proposalUtxo!,
        datum: tallyDatum0,
        continuationDatum: tallyDatum,
        settingsUtxo: daoSettingsUtxo!,
        votes: [{ voteUtxo: voteUtxo!, ownerAddress: voterAddress }],
        validFrom: await chainTime(provider),
      });
      await waitForTx(provider, await signAndSubmit(tallyTx));
      proposalUtxo = await scriptOutputOf(
        provider,
        tallyTx.txHash,
        daoScripts.proposalAddress,
      );
      expect(proposalUtxo, "the tallied proposal should exist").toBeDefined();
      return { proposalUtxo: proposalUtxo!, tallyDatum, startTime };
    };

    // Build the combined endProposal + treasury-spend transaction. MeshJS
    // rejects a build with two validity parts, so the treasury window is
    // the single one: endProposal's validity is omitted (it only carries a
    // lower bound, and this window's validFrom is past tallyEnd anyway).
    const buildExecuteSpend = async (
      proposalUtxo: UTxO,
      tallyDatum: ProposalDatum,
      startTime: number,
    ): Promise<BuiltTx> => {
      const tallyEnd =
        startTime +
        DEVNET_TIMINGS.draftLength +
        DEVNET_TIMINGS.votingLength +
        DEVNET_TIMINGS.tallyLength;
      await waitUntil(provider, tallyEnd + PHASE_SLACK_MS);
      const validFrom = await chainTime(provider);
      const validUntil = validFrom + 60_000;
      const pauseSettingsUtxo = await findSettingsUtxo(provider, settings.ref);
      expect(pauseSettingsUtxo, "the pause Settings UTxO should exist").toBeDefined();
      const newDatum = TreasuryContract.advanceDatum(
        treasuryDatum,
        PAYOUT,
        validFrom,
      );
      return daoOwner.build([
        ...treasury.spendParts({
          treasuryUtxo: treasuryUtxo!,
          datum: treasuryDatum,
          newDatum,
          effectHash,
          settingsUtxo: pauseSettingsUtxo!,
          recipient: voterAddress,
          payoutLovelace: PAYOUT,
          validFrom,
          validUntil,
        }),
        ...daoOwner.endProposalParts({
          proposalUtxo,
          datum: tallyDatum,
          validFrom,
          winnerEffect: { script: effectScript },
          includeValidity: false,
        }),
      ]);
    };

    // 7. First lifecycle → execute the approved spend.
    const first = await runLifecycle();
    const executeTx = await buildExecuteSpend(
      first.proposalUtxo,
      first.tallyDatum,
      first.startTime,
    );
    const executeHash = await signAndSubmit(executeTx);
    await waitForTx(provider, executeHash);
    const executeOuts = await provider.fetchUTxOs(executeHash);
    const payoutOut = executeOuts.find(
      (u) => u.output.address === voterAddress && lovelaceOf(u) === PAYOUT,
    );
    expect(payoutOut, "the execute tx should pay exactly 100 ADA to the voter").toBeDefined();
    treasuryUtxo = await treasury.getTreasuryUtxo(policy);
    expect(lovelaceOf(treasuryUtxo)).toBe(TREASURY_FUND - PAYOUT);
    // The decoded datum round-trips the whole policy, including the
    // allow-list — no stale copy is reattached.
    treasuryDatum = decodeTreasuryDatum(treasuryUtxo!.output.plutusData!);
    expect(treasuryDatum.allowedRecipients).toEqual(policy.allowedRecipients);
    expect(treasuryDatum.spentThisPeriod).toBe(PAYOUT);

    // 8. Pause the protocol.
    const pauseProposal = await settings.proposePaused(true, undefined, PAUSE_TTL_MS);
    await waitForTx(provider, await signAndSubmit(pauseProposal.built));
    await waitUntil(provider, pauseProposal.applyAfter);
    await waitForTx(provider, await signAndSubmit(await settings.apply()));
    expect(await settings.read()).toEqual({ paused: true, pending: null });

    // 9. Second lifecycle → the same approved spend must now be rejected:
    // the treasury validator reads the paused flag and refuses.
    const second = await runLifecycle();
    await expect(
      (async () => {
        const blocked = await buildExecuteSpend(
          second.proposalUtxo,
          second.tallyDatum,
          second.startTime,
        );
        await signAndSubmit(blocked);
      })(),
    ).rejects.toThrow();
    // And the treasury is untouched by the rejected attempt.
    const treasuryAfter = await treasury.getTreasuryUtxo(policy);
    expect(lovelaceOf(treasuryAfter)).toBe(TREASURY_FUND - PAYOUT);
  }, 600_000);
});
