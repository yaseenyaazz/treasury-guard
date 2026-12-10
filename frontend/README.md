# TreasuryGuard frontend

Vite + React + TypeScript dApp for the TreasuryGuard DAO treasury (Cardano
DevEx Hackathon). It reuses the off-chain builders in `../off-chain/src` —
the same code the integration tests exercise — so a transaction the UI builds
is the transaction the tests prove.

## Run

```bash
just frontend            # from the repo root — Vite dev server, http://localhost:5173
# or, from here:
just -f frontend/Justfile dev
```

The app runs against **Preprod**. Connect a CIP-30 wallet (Eternl, Lace,
Typhon, …) with the in-app button; the wallet signs every transaction — the
app never holds keys.

## Configure (`.env`)

```bash
cp frontend/.env.example frontend/.env
```

| Variable | What it is |
| --- | --- |
| `VITE_CARDANO_NETWORK` | Always `preprod` for the hackathon. |
| `VITE_KOIOS_API_KEY` | Optional. Koios is the default provider and works with no key (public tier, 5,000 req/day). A free registered token raises the limit and enables browser CORS. |
| `VITE_DEMETER_API_KEY` | Optional. A Demeter Blockfrost key for cardano-preprod; when set it takes precedence over Koios. Free at https://demeter.run (no card). |
| `VITE_SETTINGS_DEPLOYMENT` | JSON from `just -f off-chain/Justfile settings-init` (pause Settings instance). |
| `VITE_DAO_DEPLOYMENT` | JSON for the DAO Settings instance (seed UTxO, auth key, gov token, thresholds, timings). |
| `VITE_GOV_TOKEN_UNIT` | Governance token unit (policy id + hex name), from the mint tx. |
| `VITE_TREASURY_ADDRESS` | Informational only — the app derives the treasury address from the deployment and warns on mismatch. |

Until the deployment variables are filled in (after the Preprod deployment),
the app runs in a **"deployment not configured"** state that says exactly
what is missing instead of failing. Payroll (linear vesting) reads work
without any deployment, because the vesting script is fixed in
`@contracts-library/meshjs`.

Never put mnemonics or private keys in `.env` or any file here.

## What the tabs do

- **Dashboard** — treasury balance, the on-chain spending policy (allow-list,
  per-spend limit, period cap + spent-this-period, fee cap), pause state.
  Create the treasury (policy + initial funding) and fund it. Emergency
  pause / unpause: propose then apply, through the Settings contract — the
  deployment's auth key signs both steps, and the change only applies after
  the apply delay.
- **Proposals** — list of DAO proposals with phase and vote status. Propose a
  spend as a guided lifecycle: 1) register the payout effect, 2) stake TGOV,
  3) create the proposal, then accept the draft and vote (option 0 = the
  spend). Each step is its own signed transaction.
- **Execute** — for proposals past voting: end the voting stage, tally the
  votes, then execute. Execution closes the proposal and — if option 0 won —
  pays the recipient from the treasury in the same transaction, under the
  on-chain policy checks. The recipient/amount must match the proposal's
  effect exactly; the app checks the effect hash before building. Proposals
  created in another session need the recipient/amount typed in by hand.
- **Payroll** — linear-vesting positions at the ContractsLibrary vesting
  script: totals, vested-so-far, schedule, and claim for the beneficiary.
  Create a lock (beneficiary, amount, start/end/recovery).

## How it is wired

- **Import strategy (deliberate):** the views import the off-chain builders
  as TypeScript sources via relative imports
  (`../../../off-chain/src/treasury.ts` etc.). Vite transpiles them and tsc
  type-checks them with `moduleResolution: bundler` +
  `allowImportingTsExtensions`. This reuses the audited builders instead of
  duplicating their logic in the frontend. It is a documented deviation from
  the repo `AGENTS.md` golden rule 5 ("components talk to the contract, not
  to each other"): the alternative — a second implementation of the treasury
  and DAO transactions — would drift from the tested code. The blueprint
  remains the on-chain→off-chain contract: the builders read it through the
  generated `../off-chain/src/blueprint.generated.ts`, which the build
  regenerates from `../blueprint/plutus.json` when absent.
- **Root `just frontend`:** the repo `AGENTS.md` says dev targets are never
  aggregated at the top level; the hackathon rules require `just frontend` as
  the single documented run command, so the root Justfile exposes exactly
  that one long-running recipe (plus terminating `build-frontend` /
  `test-frontend` helpers).
- **Off-chain dependencies:** the off-chain builders resolve `@meshsdk/*`
  from `../off-chain/node_modules` (their own install — run
  `npm install` in `off-chain/` if it is missing; the frontend Justfile's
  `build`/`test`/`dev` recipes do this automatically when needed). The
  frontend and off-chain pins are the same versions (`@meshsdk/core`
  2.0.1, `@contracts-library/meshjs` 0.2.0). Note `@meshsdk/react`
  2.0.0-beta.2 (no stable 2.0.0 exists) bundles its own older Mesh
  packages (common 1.9.0-beta.98, wallet 2.0.0-beta.5) — do **not** dedupe
  them; the two Mesh generations coexist in the bundle.
- **Wallet as payer:** the connected CIP-30 wallet from `useWallet()` is
  passed to the builders as the `TxWallet` payer/signer. `tsc` verifies the
  assignment; `BuiltTx.sign()` calls the wallet's `signTx` at runtime.
- **Allow-list round-trip:** the treasury datum stores credentials, not
  bech32 text, but `fundTreasury`/`spendParts` need the full datum with a
  bech32 allow-list. The off-chain `decodeTreasuryDatum` now decodes the
  datum back to bech32 (via Mesh's `serializeAddressObj`), so the UI hands
  the decoded datum straight back to the builders for the continuation
  datum — no hand-rolled bech32 anywhere in the frontend. The round-trip
  is covered by a test in `src/treasury-datum.test.ts` (encode a policy,
  decode it, compare every field including the allow-list). That test runs
  in the Node environment, not jsdom: `serializeAddressObj` fails under
  jsdom's realm (`radix2.encode input should be Uint8Array`), a vitest
  artifact — it works in plain Node and in the Vite browser bundle.
- **Dev server needs a postinstall repair:** `libsodium-wrappers-sumo`
  0.7.16 ships an ESM wrapper importing `./libsodium-sumo.mjs`, but the
  published tarball lacks that file (it lives in the sibling
  `libsodium-sumo` package). The production build works around it with a
  Vite alias, but the dev server's esbuild optimizer resolves the relative
  import natively and fails on first page load. `scripts/fix-libsodium.mjs`
  (run as `postinstall`) copies the real file into both wrapper copies
  (top-level and under `@meshsdk/react`) whenever it is missing, so a fresh
  `npm install` leaves a working tree. The alias and the `shimResolver`
  hook in `vite.config.ts` stay as belt-and-braces for the build.
- **Tallying limitation:** tallying needs each vote owner's address, which
  the chain does not record. The UI can only tally votes cast by the
  connected wallet; tallying someone else's votes must be done from that
  voter's wallet.

## Build / test

```bash
npm run build    # tsc --noEmit && vite build — must pass with 0 errors
npm test         # vitest: app mount smoke test + config parsing + treasury datum round-trip
```

Known build quirks, both worked around in `vite.config.ts` (see comments
there):

- `libsodium-wrappers-sumo` 0.7.16 ships a broken ESM wrapper (imports a
  `./libsodium-sumo.mjs` the tarball does not contain). Aliased to the file
  in the sibling `libsodium-sumo` package.
- MeshJS's `core-cst` bundle imports Node built-ins (`crypto`,
  `events`, `buffer`, `stream`). `vite-plugin-node-polyfills` provides
  them; a `pre` plugin resolves its shim imports to absolute paths because
  the injected imports otherwise fail to resolve from the off-chain tree.
- The build is heavy (two Mesh generations in one bundle) — the build/dev
  scripts set `NODE_OPTIONS=--max-old-space-size=3072`.

## TODO (Preprod wiring — later step)

- Fill in `.env` after the Preprod deployment (Settings + DAO instances,
  gov token unit, treasury address).
- Live-test on Preprod with faucet tADA: create → fund → propose → vote →
  execute an approved spend → pause → blocked spend rejected.
- Cosigning a draft from a second wallet is not in the UI yet (accept works
  directly when the creator's stake meets the accept threshold).
