// Deploy TreasuryGuard to Cardano Preprod.
//
// Runs the full deployment in order, mirroring the devnet end-to-end test
// (off-chain/src/treasury.integration.test.ts) with production parameters:
//   1. launch the pause Settings (unpaused)
//   2. mint the TGOV governance token (one-shot, 2,000,000 supply)
//   3. launch the DAO's Settings instance
//   4. create the treasury with the production spending policy
//   5. register a demo spend effect (100 ADA to the deployer)
//
// Writes the deployment record to ../frontend/deployment.json (script
// addresses, policy IDs, settings refs, tx hashes, and the exact
// frontend/.env lines) and the pause Settings deployment to
// off-chain/settings.json (the existing `just settings-init` convention).
//
// SAFETY — this submits real transactions on a public testnet, so it refuses
// to run unless everything is explicit:
//   • CARDANO_NETWORK must be `preprod` in ../.env
//   • INDEXER_URL must be empty (no local devnet attached)
//   • MNEMONIC must be set (off-chain/.env.local, gitignored) — the funded
//     deploy wallet. The script NEVER generates a wallet or prints a key:
//     the user supplies the wallet via MeshWallet from their own key file.
//   • DEPLOY_TO_PREPROD=1 must be set (explicit opt-in, so a stray run
//     cannot fire transactions)
//   • the wallet must hold >= 10,100 tADA (treasury fund + fees + buffer)
//   • it refuses to re-run over an existing completed deployment unless
//     --force is passed (re-minting TGOV would create a second token policy)
// A plan is printed and the user must type DEPLOY to continue (or pass
// --yes). Nothing is submitted before that confirmation.
//
// Provider: Koios public Preprod by default (no key); a Demeter Blockfrost
// key (DEMETER_API_KEY) takes precedence — the same choice the frontend
// makes in frontend/src/config.ts.
//
// Usage (from off-chain/):
//   npx tsx src/deploy-preprod.ts [--yes] [--force]
// or:
//   just -f off-chain/Justfile deploy-preprod
// See ../DEPLOY.md for the full runbook (faucet, funding, verification).

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

import { config as loadDotenv } from "dotenv";
import {
  BlockfrostProvider,
  deserializeAddress,
  KoiosProvider,
  MeshWallet,
  resolveScriptHash,
  type BuiltTx,
  type UTxO,
} from "@meshsdk/core";

import {
  hasBundledBlueprint,
  LANGUAGE_VERSION,
  type GiftCardProvider,
} from "./contract.js";
import {
  launchSettings,
  ProtocolSettings,
  type SettingsDeployment,
} from "./settings.js";
import {
  daoScriptsFor,
  DaoGovernance,
  scriptOutputOf,
  type DaoDeployment,
  type DaoThresholds,
  type DaoTimings,
} from "./dao.js";
import { TreasuryContract, type TreasuryPolicy } from "./treasury.js";
import { saveDeployment, waitForTx } from "./node.js";

// ---------------------------------------------------------------------------
// Production parameters (Preprod)
// ---------------------------------------------------------------------------

/** Governance thresholds, in staked TGOV — same as frontend/.env.example. */
const PROD_THRESHOLDS: DaoThresholds = {
  create: 100_000n,
  cosign: 50_000n,
  accept: 100_000n,
  vote: 10_000n,
  execute: 200_000n,
};

/** Phase lengths, POSIX ms — one day each (devnet used 10 s phases). */
const PROD_TIMINGS: DaoTimings = {
  draftLength: 86_400_000,
  votingLength: 86_400_000,
  tallyLength: 86_400_000,
};

/** Minimum ms between proposing and applying a Settings change (10 min):
 * short enough to demo the pause flow, long enough to be a real delay. */
const APPLY_DELAY_MS = 600_000;

const GOV_TOKEN_NAME = "TGOV";
const GOV_TOKEN_NAME_HEX = "54474f56";
const GOV_SUPPLY = 2_000_000n;
/** Initial treasury funding. 9,900 ADA, not 10,000: one faucet claim is
 * 10,000.2 tADA, and the five deployment transactions need ~100 ADA of
 * fees + min-UTxO buffer. The demo still works the same (100 ADA effect,
 * 500 ADA per-spend limit, 1,000 ADA/day cap). */
const TREASURY_FUND = 9_900_000_000n; // 9,900 ADA
/** Demo effect: a 100 ADA payout to the deployer, registered so a first
 * proposal lifecycle can run end-to-end immediately. Effects are per-spend;
 * the frontend registers a fresh effect for each new proposal. */
const DEMO_EFFECT_AMOUNT = 100_000_000n; // 100 ADA
/** Minimum deploy-wallet balance: treasury fund + fees + min-UTxO buffer. */
const MIN_BALANCE = 10_000_000_000n; // 10,000 ADA

/** The production spending policy. feeCap is 10 ADA, not 2: the devnet E2E
 * proved the real combined endProposal + treasury-spend transaction costs
 * ~2.42 ADA in fees, so a 2 ADA cap rejects every spend and bricks the
 * treasury. The cap must clear the real execute-tx fee with margin. */
const PRODUCTION_POLICY = (
  adminKeyHash: string,
  allowed: string[],
): TreasuryPolicy => ({
  adminKeyHash,
  allowedRecipients: allowed,
  perSpendLimit: 500_000_000n, // 500 ADA per spend
  periodIntervalMs: 86_400_000, // 1 day
  periodMaxSpend: 1_000_000_000n, // 1,000 ADA per day
  feeCap: 10_000_000n, // 10 ADA
});

// ---------------------------------------------------------------------------
// Deployment record (what ../frontend/deployment.json holds)
// ---------------------------------------------------------------------------

type PreprodDeployment = {
  network: "preprod";
  deployedAt: string;
  deployerAddress: string;
  settings: SettingsDeployment & {
    policyId: string;
    tokenName: string;
    address: string;
    launchTxHash: string;
  };
  govToken: {
    policyId: string;
    tokenName: string;
    tokenNameHex: string;
    supply: string;
    unit: string;
    mintTxHash: string;
  };
  dao: {
    seedUtxo: { txHash: string; outputIndex: number };
    authKeyHash: string;
    applyDelay: number;
    stakeTokenPolicy: string;
    stakeTokenName: string;
    thresholds: Record<string, number>;
    timings: Record<string, number>;
    stakeHash: string;
    proposalHash: string;
    voteHash: string;
    settingsPolicy: string;
    stakeAddress: string;
    proposalAddress: string;
    voteAddress: string;
    settingsAddress: string;
    launchTxHash: string;
  };
  treasury: {
    address: string;
    scriptHash: string;
    policy: {
      adminKeyHash: string;
      allowedRecipients: string[];
      perSpendLimit: string;
      periodIntervalMs: number;
      periodMaxSpend: string;
      feeCap: string;
    };
    fundLovelace: string;
    createTxHash: string;
    utxo: { txHash: string; outputIndex: number };
  };
  demoEffect: {
    recipient: string;
    amountLovelace: string;
    scriptHash: string;
    registerTxHash: string;
  };
  txHashes: Record<string, string>;
  frontendEnv: Record<string, string>;
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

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

function ada(lovelace: bigint): string {
  return `${(lovelace / 1_000_000n).toString()} ADA`;
}

async function askConfirm(question: string): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await new Promise<string>((resolve) => {
    rl.question(question, resolve);
  });
  rl.close();
  return answer.trim() === "DEPLOY";
}

/** Sign a built transaction with its payer and submit it. */
async function signAndSubmit(built: BuiltTx): Promise<string> {
  await built.sign();
  await built.submit();
  return built.txHash;
}

function step(n: number, title: string): void {
  console.log(`\n[${n}/5] ${title}`);
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) {
    console.log(
      "Deploy TreasuryGuard to Cardano Preprod.\n\n" +
        "  npx tsx src/deploy-preprod.ts [--yes] [--force]\n\n" +
        "Required environment (see ../DEPLOY.md):\n" +
        "  CARDANO_NETWORK=preprod in ../.env\n" +
        "  MNEMONIC in .env.local (the funded deploy wallet — never printed)\n" +
        "  DEPLOY_TO_PREPROD=1 (explicit opt-in)\n" +
        "Optional:\n" +
        "  DEMETER_API_KEY — Demeter Blockfrost key for preprod; without it\n" +
        "    the public Koios Preprod API is used (no key needed).\n" +
        "  KOIOS_API_KEY — free registered Koios token (higher rate limit).\n" +
        "Flags:\n" +
        "  --yes    skip the interactive confirmation\n" +
        "  --force  overwrite an existing completed deployment record\n",
    );
    return;
  }
  const skipConfirm = args.includes("--yes");
  const force = args.includes("--force");

  const scriptDir = dirname(fileURLToPath(import.meta.url));
  const repoRoot = resolve(scriptDir, "..", "..");
  const deploymentPath = join(repoRoot, "frontend", "deployment.json");
  const settingsPath = join(repoRoot, "off-chain", "settings.json");

  // --- Guards: refuse to run unless everything is explicit. No network
  // calls happen before this block, so a bare invocation fails fast. ---
  for (const path of [join(repoRoot, ".env"), ".env.local", ".env"]) {
    if (existsSync(path)) loadDotenv({ path, override: false });
  }
  const network = (process.env.CARDANO_NETWORK ?? "").trim();
  if (network !== "preprod") {
    throw new Error(
      `CARDANO_NETWORK must be "preprod" (got "${network || "(unset)"}"). ` +
        "This script deploys to Preprod only — set it in ../.env.",
    );
  }
  if ((process.env.INDEXER_URL ?? "").trim() !== "") {
    throw new Error(
      "INDEXER_URL is set — a local devnet is attached. Unset it in ../.env: " +
        "this script deploys to Preprod, not to a devnet.",
    );
  }
  const mnemonicRaw = (process.env.MNEMONIC ?? "").trim();
  if (!mnemonicRaw) {
    throw new Error(
      "MNEMONIC is not set. Put the funded deploy wallet's seed phrase in " +
        "off-chain/.env.local (gitignored) — the script never generates a " +
        "wallet and never prints the key. See ../DEPLOY.md.",
    );
  }
  if ((process.env.DEPLOY_TO_PREPROD ?? "").trim() !== "1") {
    throw new Error(
      "DEPLOY_TO_PREPROD is not 1. Set DEPLOY_TO_PREPROD=1 in .env.local to " +
        "confirm you mean to submit real transactions to Preprod.",
    );
  }
  if (!hasBundledBlueprint()) {
    throw new Error(
      "No blueprint bundled. Build the on-chain component first: " +
        "just -f ../on-chain/Justfile build",
    );
  }
  if (!force && existsSync(deploymentPath)) {
    try {
      const existing = JSON.parse(
        readFileSync(deploymentPath, "utf-8"),
      ) as Partial<PreprodDeployment>;
      if (existing.treasury?.createTxHash) {
        throw new Error(
          `A completed Preprod deployment already exists in ${deploymentPath} ` +
            `(treasury tx ${existing.treasury.createTxHash}). Re-running would ` +
            "mint a second TGOV supply and launch duplicate instances. " +
            "Pass --force only if you mean to deploy a fresh instance.",
        );
      }
    } catch (err) {
      if (err instanceof Error && err.message.includes("already exists")) throw err;
      // Unparseable / placeholder record: safe to overwrite.
    }
  }

  // --- Provider: Koios public Preprod by default, Demeter when keyed. ---
  const demeterKey = (process.env.DEMETER_API_KEY ?? "").trim();
  const koiosKey = (process.env.KOIOS_API_KEY ?? "").trim();
  const provider: GiftCardProvider = demeterKey
    ? new BlockfrostProvider(
        `https://${demeterKey}.cardano-preprod.blockfrost-m1.demeter.run/api/v0`,
      )
    : new KoiosProvider("preprod", koiosKey || (undefined as unknown as string));
  console.log(
    `Provider: ${demeterKey ? "Demeter Blockfrost (preprod)" : "Koios public (preprod)"}`,
  );

  const wallet = new MeshWallet({
    networkId: 0,
    fetcher: provider,
    submitter: provider,
    key: { type: "mnemonic", words: mnemonicRaw.split(/\s+/) },
  });
  await wallet.init();
  const deployerAddress = await wallet.getChangeAddress();
  const deployerKeyHash = keyHashOf(deployerAddress);

  const balance = (
    await provider.fetchAddressUTxOs(deployerAddress)
  ).reduce((sum, u) => sum + lovelaceOf(u), 0n);
  if (balance < MIN_BALANCE) {
    throw new Error(
      `Deploy wallet holds ${ada(balance)} — need at least ${ada(MIN_BALANCE)} ` +
        `(10,000 ADA treasury fund + fees + buffer). Claim 10,000 tADA from ` +
        "https://faucet.preprod.world.dev.cardano.org for this address, and " +
        "from a second address (send it here) if needed. See ../DEPLOY.md.",
    );
  }

  console.log("\nTreasuryGuard Preprod deployment plan:");
  console.log(`  deployer:        ${deployerAddress}`);
  console.log(`  balance:         ${ada(balance)}`);
  console.log(`  treasury fund:   ${ada(TREASURY_FUND)}`);
  console.log(`  gov token:       ${GOV_TOKEN_NAME} x ${GOV_SUPPLY.toString()}`);
  console.log(`  policy:          per-spend ${ada(500_000_000n)}, ` +
    `period cap ${ada(1_000_000_000n)}/day, fee cap ${ada(10_000_000n)}`);
  console.log(`  DAO phases:      1 day draft / 1 day voting / 1 day tally`);
  console.log(`  Settings delay:  ${APPLY_DELAY_MS / 1000}s`);
  console.log(`  demo effect:     ${ada(DEMO_EFFECT_AMOUNT)} to the deployer`);
  console.log("  transactions:    5 (Settings, mint, DAO launch, treasury, effect)");
  if (!skipConfirm) {
    console.log("\nNothing has been submitted yet.");
    if (!(await askConfirm('Type DEPLOY to submit these transactions: '))) {
      console.log("Aborted — nothing submitted.");
      return;
    }
  }

  // --- 1. Launch the pause Settings (unpaused). ---
  step(1, "Launch pause Settings");
  const launch = await launchSettings({
    provider,
    wallet,
    network: "preprod",
    applyDelay: APPLY_DELAY_MS,
    paused: false,
  });
  const settingsTx = await signAndSubmit(launch.built);
  await waitForTx(provider, settingsTx, deployerAddress, 600_000);
  saveDeployment(launch.deployment, settingsPath);
  const settings = new ProtocolSettings({
    provider,
    wallet,
    network: "preprod",
    deployment: launch.deployment,
  });
  const settingsState = await settings.read();
  if (settingsState.paused) throw new Error("Settings launched paused — aborting.");
  console.log(`  tx: ${settingsTx}`);
  console.log(`  policy: ${settings.ref.policyId}  address: ${settings.ref.address}`);
  console.log(`  saved to off-chain/settings.json`);

  // --- 2. Mint the governance token. The treasury contract needs the DAO's
  // proposal policy, which is only known once the DAO scripts are derived
  // from the token policy — so mint with a throwaway instance (the mint
  // does not touch the proposal policy) and rebuild it below. ---
  step(2, "Mint TGOV");
  const minting = new TreasuryContract({
    provider,
    network: "preprod",
    wallet,
    settings: settings.ref,
    proposalPolicy: "00".repeat(28),
  });
  const minted = await minting.mintGovToken(GOV_TOKEN_NAME, GOV_SUPPLY);
  const mintTx = await signAndSubmit(minted.built);
  await waitForTx(provider, mintTx, deployerAddress, 600_000);
  const govUnit = minted.unit;
  console.log(`  tx: ${mintTx}`);
  console.log(`  policy: ${minted.policyId}  unit: ${govUnit}`);

  // --- 3. Derive the DAO scripts and launch the DAO's Settings instance.
  // The DAO settings seed must be fixed BEFORE deriving the scripts: the
  // settings policy (and hence the stake/proposal/vote scripts) is
  // parameterised by it, and the launch spends exactly that UTxO. ---
  step(3, "Launch DAO Settings");
  const ownerUtxos = await provider.fetchAddressUTxOs(deployerAddress);
  const daoSeed = ownerUtxos[0];
  if (daoSeed === undefined) throw new Error("No UTxOs found in deploy wallet");
  const deployment: DaoDeployment = {
    seedUtxo: {
      txHash: daoSeed.input.txHash,
      outputIndex: daoSeed.input.outputIndex,
    },
    authKeyHash: deployerKeyHash,
    applyDelay: APPLY_DELAY_MS,
    stakeTokenPolicy: minted.policyId,
    stakeTokenName: GOV_TOKEN_NAME_HEX,
    thresholds: PROD_THRESHOLDS,
    timings: PROD_TIMINGS,
  };
  const daoScripts = daoScriptsFor(deployment, 0);
  const treasury = new TreasuryContract({
    provider,
    network: "preprod",
    wallet,
    settings: settings.ref,
    proposalPolicy: daoScripts.proposalHash,
  });
  const dao = new DaoGovernance({
    provider,
    network: "preprod",
    wallet,
    networkId: 0,
    scripts: daoScripts,
    deployment,
  });
  const daoLaunch = await dao.launchDaoSettings();
  const daoTx = await signAndSubmit(daoLaunch);
  await waitForTx(provider, daoTx, deployerAddress, 600_000);
  const daoSettingsUtxo = await scriptOutputOf(
    provider,
    daoTx,
    daoScripts.settingsAddress,
  );
  if (daoSettingsUtxo === undefined) {
    throw new Error("DAO settings launch produced no UTxO — aborting.");
  }
  console.log(`  tx: ${daoTx}`);
  console.log(`  proposal policy: ${daoScripts.proposalHash}`);
  console.log(`  stake: ${daoScripts.stakeAddress}`);
  console.log(`  proposal: ${daoScripts.proposalAddress}`);
  console.log(`  vote: ${daoScripts.voteAddress}`);

  // --- 4. Create and fund the treasury. The executor's change address (the
  // deployer) must be allow-listed: the allow-list check covers every
  // non-treasury output, including change. ---
  step(4, "Create treasury");
  const policy = PRODUCTION_POLICY(deployerKeyHash, [deployerAddress]);
  const create = await treasury.createTreasury(policy, TREASURY_FUND);
  const createTx = await signAndSubmit(create);
  await waitForTx(provider, createTx, deployerAddress, 600_000);
  const treasuryUtxo = await treasury.getTreasuryUtxo(policy);
  if (treasuryUtxo === undefined) {
    throw new Error("Treasury UTxO not found after create — aborting.");
  }
  if (lovelaceOf(treasuryUtxo) !== TREASURY_FUND) {
    throw new Error("Treasury UTxO holds an unexpected amount — aborting.");
  }
  const { treasuryAddress, treasuryHash } = treasury.getScripts();
  console.log(`  tx: ${createTx}`);
  console.log(`  address: ${treasuryAddress}`);
  console.log(`  script hash: ${treasuryHash}`);
  console.log(`  funded: ${ada(TREASURY_FUND)}`);

  // --- 5. Register the demo effect's stake credential (required before the
  // effect can run as a withdrawal in `endProposal`). ---
  step(5, "Register demo effect");
  const effectScript = treasury.effectCbor(deployerAddress, DEMO_EFFECT_AMOUNT);
  const effectHash = resolveScriptHash(effectScript.code, LANGUAGE_VERSION);
  const register = await treasury.registerEffect(effectScript);
  const registerTx = await signAndSubmit(register);
  await waitForTx(provider, registerTx, deployerAddress, 600_000);
  console.log(`  tx: ${registerTx}`);
  console.log(`  effect hash: ${effectHash} (100 ADA -> deployer)`);

  // --- Record the deployment. ---
  const record: PreprodDeployment = {
    network: "preprod",
    deployedAt: new Date().toISOString(),
    deployerAddress,
    settings: {
      ...launch.deployment,
      policyId: settings.ref.policyId,
      tokenName: settings.ref.tokenName,
      address: settings.ref.address,
      launchTxHash: settingsTx,
    },
    govToken: {
      policyId: minted.policyId,
      tokenName: GOV_TOKEN_NAME,
      tokenNameHex: GOV_TOKEN_NAME_HEX,
      supply: GOV_SUPPLY.toString(),
      unit: govUnit,
      mintTxHash: mintTx,
    },
    dao: {
      seedUtxo: deployment.seedUtxo,
      authKeyHash: deployment.authKeyHash,
      applyDelay: deployment.applyDelay,
      stakeTokenPolicy: deployment.stakeTokenPolicy,
      stakeTokenName: deployment.stakeTokenName,
      thresholds: {
        create: Number(PROD_THRESHOLDS.create),
        cosign: Number(PROD_THRESHOLDS.cosign),
        accept: Number(PROD_THRESHOLDS.accept),
        vote: Number(PROD_THRESHOLDS.vote),
        execute: Number(PROD_THRESHOLDS.execute),
      },
      timings: { ...PROD_TIMINGS },
      stakeHash: daoScripts.stakeHash,
      proposalHash: daoScripts.proposalHash,
      voteHash: daoScripts.voteHash,
      settingsPolicy: daoScripts.settingsPolicy,
      stakeAddress: daoScripts.stakeAddress,
      proposalAddress: daoScripts.proposalAddress,
      voteAddress: daoScripts.voteAddress,
      settingsAddress: daoScripts.settingsAddress,
      launchTxHash: daoTx,
    },
    treasury: {
      address: treasuryAddress,
      scriptHash: treasuryHash,
      policy: {
        adminKeyHash: policy.adminKeyHash,
        allowedRecipients: policy.allowedRecipients,
        perSpendLimit: policy.perSpendLimit.toString(),
        periodIntervalMs: policy.periodIntervalMs,
        periodMaxSpend: policy.periodMaxSpend.toString(),
        feeCap: policy.feeCap.toString(),
      },
      fundLovelace: TREASURY_FUND.toString(),
      createTxHash: createTx,
      utxo: {
        txHash: treasuryUtxo.input.txHash,
        outputIndex: treasuryUtxo.input.outputIndex,
      },
    },
    demoEffect: {
      recipient: deployerAddress,
      amountLovelace: DEMO_EFFECT_AMOUNT.toString(),
      scriptHash: effectHash,
      registerTxHash: registerTx,
    },
    txHashes: {
      settingsLaunch: settingsTx,
      govTokenMint: mintTx,
      daoLaunch: daoTx,
      treasuryCreate: createTx,
      effectRegister: registerTx,
    },
    frontendEnv: {
      VITE_SETTINGS_DEPLOYMENT: JSON.stringify(launch.deployment),
      VITE_DAO_DEPLOYMENT: JSON.stringify({
        ...deployment,
        thresholds: {
          create: Number(PROD_THRESHOLDS.create),
          cosign: Number(PROD_THRESHOLDS.cosign),
          accept: Number(PROD_THRESHOLDS.accept),
          vote: Number(PROD_THRESHOLDS.vote),
          execute: Number(PROD_THRESHOLDS.execute),
        },
      }),
      VITE_GOV_TOKEN_UNIT: govUnit,
      VITE_TREASURY_ADDRESS: treasuryAddress,
    },
  };
  writeFileSync(deploymentPath, `${JSON.stringify(record, null, 2)}\n`);

  console.log(`\n✓ TreasuryGuard deployed to Preprod.`);
  console.log(`  record: ${deploymentPath}`);
  console.log(`  treasury: ${treasuryAddress}`);
  console.log(`  gov token unit: ${govUnit}`);
  console.log(`\nNext steps (see ../DEPLOY.md):`);
  console.log(`  1. Paste these into frontend/.env (copy frontend/.env.example first):`);
  for (const [k, v] of Object.entries(record.frontendEnv)) {
    console.log(`     ${k}=${v}`);
  }
  console.log(`  2. Copy the script addresses / policy IDs into README.md.`);
  console.log(`  3. Run the frontend: just frontend`);
  console.log(`  4. Distribute TGOV to DAO members (the deployer holds all ${GOV_SUPPLY.toString()}).`);
  // Keep the process alive just long enough for stdout to flush.
  await wait(100);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
