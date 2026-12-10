# Deploying TreasuryGuard to Preprod

`just test` is green on the devnet (30/30). This runbook deploys the same
contracts to Cardano **Preprod** so the judges can use the live app. One
command does the whole deployment; this file is the preparation around it
(funding the wallet, verifying, wiring the frontend).

**Do not deploy from this VM.** The deploy needs a funded Preprod wallet and
submits real transactions — run it on your own machine (WSL), where the
wallet lives.

## 0. Prereqs (your machine)

```bash
cd ~/hunter/treasury-guard
git pull            # get the latest commit (deploy script + this runbook)
just build          # Aiken + MeshJS build; must pass with 0 errors
```

You also need:

- A **Preprod wallet** with a seed phrase you control — e.g. Eternl or Lace
  switched to the Preprod testnet. Create a fresh one for the deployment
  (do not reuse a mainnet wallet).
- Node 22+, `just`, and the repo's `off-chain/node_modules` (`just build`
  installs them).

## 1. Fund the deploy wallet (faucet)

The Preprod faucet gives **10,000 tADA per request, one request per address
per 24 hours**: https://faucet.preprod.world.dev.cardano.org

The deployment needs **at least ~10,100 tADA** in the deploy wallet (10,000
ADA treasury fund + fees + min-UTxO buffer), so one claim is not quite
enough. Do this:

1. Get your deploy wallet's receiving address (Eternl → Receive, Preprod
   network — it starts `addr_test1…`).
2. Claim 10,000 tADA to it — paste the address on the faucet page, or:
   ```bash
   curl -X POST "https://faucet.preprod.world.dev.cardano.org/send-money/<addr_test1...>?api_key=ooseiteiquo7Wie9oochooyiequi4ooc"
   ```
3. Claim a second 10,000 tADA to a **different** address (another wallet, or
   a second address in the same wallet), then send **at least 1,000 tADA**
   of it to the deploy address. Two claims ≈ 20,000 tADA total leaves room
   for the deployment plus later demo transactions.
4. Check the balance at https://preprod.cardanoscan.io (paste the address).
   Wait for the faucet transaction to confirm (~1 min) before deploying.

If the faucet says "already claimed", that address claimed in the last 24h
— use a different address and wait out the day for that one.

## 2. Configure the environment

Root `.env` (already set in the repo — verify the line):

```bash
CARDANO_NETWORK=preprod
# INDEXER_URL must be EMPTY (no local devnet attached)
```

`off-chain/.env.local` (create it — **gitignored, never commit it**):

```bash
# Seed phrase of the FUNDED deploy wallet (12/24 words, space-separated).
# The deploy script reads it via MeshWallet and never prints it.
MNEMONIC=<your deploy wallet seed phrase>

# Explicit opt-in: without this the deploy script refuses to run.
DEPLOY_TO_PREPROD=1

# Optional: a Demeter Blockfrost key for cardano-preprod (https://demeter.run,
# free, no card). Without it the public Koios Preprod API is used (no key
# needed, 5,000 req/day).
DEMETER_API_KEY=<redacted>
```

## 3. Run the deployment

```bash
just deploy-preprod
# (or: just -f off-chain/Justfile deploy-preprod)
```

The script prints a plan (deployer address, balance, policy, 5 transactions)
and asks you to type `DEPLOY` to continue. Then it runs, in order:

| # | Step | What happens |
|---|------|--------------|
| 1 | Launch pause Settings | Mints the Settings NFT, `pause_protocol = false`, apply delay 10 min |
| 2 | Mint TGOV | One-shot mint of 2,000,000 TGOV to the deployer |
| 3 | Launch DAO Settings | DAO instance (1-day draft/voting/tally phases) |
| 4 | Create treasury | 10,000 ADA at the treasury script address, production policy |
| 5 | Register demo effect | 100 ADA payout effect to the deployer, so a first proposal lifecycle can run end-to-end immediately |

Expected output: a `tx:` line per step, then `✓ TreasuryGuard deployed to
Preprod.` and the `frontend/.env` lines to paste. Allow **10–30 minutes**
on the Koios public tier (it can be slow to index — each step waits up to
10 minutes for confirmation); with a Demeter key it is typically 2–5
minutes total (20 s Preprod blocks + indexer lag).

**Production policy** (see `spec/spec.md`):

| Parameter | Value | Why |
|---|---|---|
| per-spend limit | 500 ADA | a single spend stays well under the fund |
| period cap | 1,000 ADA / day | daily outflow bound |
| fee cap | **10 ADA** | the devnet E2E proved the real combined execute tx costs ~2.42 ADA — a 2 ADA cap rejects every spend and bricks the treasury |
| allow-list | deployer address | the executor's change address must be allow-listed or the spend fails |
| admin | deployer key | policy updates + Close; see README security notes |

**What it writes:**

- `frontend/deployment.json` — the full record: script addresses, policy
  IDs, settings refs, tx hashes, and the `frontendEnv` block.
- `off-chain/settings.json` — the pause Settings deployment (same file
  `just settings-init` writes). This overwrites any devnet settings there;
  that is intended — this is the Preprod deployment.

**If it fails mid-way:** the script prints which step failed and the tx
hashes so far. Do not just re-run it — a re-run would mint a second TGOV
supply (the script refuses to overwrite a completed record). Read the error,
fix the cause (usually funding or indexer lag), and if a step genuinely needs
repeating, re-run with `--force` only after checking on Cardanoscan what
already landed.

## 4. Verify

```bash
# 1. The record exists and has real values (no nulls):
cat frontend/deployment.json

# 2. The treasury UTxO is on chain (paste the treasury address):
#    https://preprod.cardanoscan.io/address/<treasury-address>
#    Expect: one UTxO, 10,000 ADA, inline datum.

# 3. The gov token exists (paste the unit):
#    https://preprod.cardanoscan.io/token/<gov-token-unit>
#    Expect: 2,000,000 TGOV.
```

## 5. Wire the frontend

```bash
cp frontend/.env.example frontend/.env   # if you have not already
```

Paste the four lines the deploy script printed into `frontend/.env`:

```bash
VITE_SETTINGS_DEPLOYMENT={...}
VITE_DAO_DEPLOYMENT={...}
VITE_GOV_TOKEN_UNIT=<policy-id>54474f56
VITE_TREASURY_ADDRESS=<treasury-address>
```

Then:

```bash
just frontend            # http://localhost:5173 — the app should show the
                         # deployment as configured, not "not configured"
```

Click through: Dashboard (treasury balance 10,000 ADA), Proposals (the
guided lifecycle), Emergency pause. The deployer holds all 2,000,000 TGOV,
so the deployer alone can stake, propose, vote, and execute the demo spend.

## 6. After the deploy

- **Copy the real addresses / policy IDs into `README.md`** (the
  "Preprod deployment" section lists them as TODO until then) and push.
- **Distribute TGOV** to DAO members: send TGOV from the deployer wallet
  (Eternl → Send, paste the token unit + amount) to each member's Preprod
  address. Members need TGOV to stake, propose, and vote. Keep enough for
  the demo lifecycle (create 100k, vote 10k, execute 200k thresholds).
- **Do not lose the deploy wallet.** Its key is the admin (policy updates,
  Close) and the DAO auth key. A lost admin key means the treasury cannot
  be updated or closed — funds stay locked under the deployed policy.

## Troubleshooting

- `MNEMONIC is not set` / `DEPLOY_TO_PREPROD is not 1` — the script refuses
  on purpose. Fill in `off-chain/.env.local` (step 2).
- `Deploy wallet holds X — need at least 10,100 ADA` — top up from the
  faucet (step 1) and wait for confirmation.
- `tx ... was not confirmed in time` — the indexer is lagging, not
  necessarily failed. Check the tx hash on Cardanoscan; if it is on chain,
  re-run the script — it will refuse on the completed record, so use
  `--force` only after confirming which steps already landed.
- `A completed Preprod deployment already exists` — the guard against
  double-deploying. See "If it fails mid-way" above.
- Koios `429` / rate limit — wait a minute and re-run; or set
  `DEMETER_API_KEY` (or a free `KOIOS_API_KEY`) for a higher limit.
- Faucet `already claimed` — that address claimed in the last 24h; use
  another address.
