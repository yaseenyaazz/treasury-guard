# treasury-guard

**TreasuryGuard** — a DAO treasury where every spend is enforced on-chain
by spending policies: recipient allow-list, per-spend cap, per-period cap,
and fee cap, voted in by token holders, with an emergency pause. Plus
payroll: contributors are paid on a linear vesting schedule from the same
treasury.

Built for the **Cardano DevEx Hackathon (Dec 10–13, 2026)** with
cardano-init + ContractsLibrary (DAO, Settings, Smart Wallet predicates,
linear vesting) and three small custom validators (`treasury`,
`treasury_effect`, `gov_token`). `just test` is green end-to-end on a local
devnet (38 on-chain checks, 28 off-chain unit tests, gift-card + treasury
integration tests). See `spec/spec.md` for the full protocol spec and
`DEPLOY.md` for the Preprod deployment runbook.

## Team

Solo: **yasi** — GitHub [@yaseenyaazz](https://github.com/yaseenyaazz),
contact yaseenyaazz0@gmail.com.

## Screenshots

![TreasuryGuard dashboard on Preprod: 9,900 ADA treasury under policy, per-spend limit 500 ADA, period cap 1,000 ADA, spent 0, fee cap 10 ADA, live proposal in voting](docs/dashboard.svg)

The dashboard against the live Preprod deployment: treasury balance under
policy, the four spending limits the validator enforces, and the live
100 ADA spend proposal (accepted, voted yes with 200,000 TGOV, heading to
tally and execution). Run it yourself with `just frontend`.

## How it works

A spend only leaves the treasury if **both** gates pass: the DAO voted for
it, and the treasury validator's spending policy allows it. Neither gate
alone is enough.

```mermaid
flowchart TD
    A[Member stakes TGOV] --> B[Create proposal<br/>register treasury_effect]
    B --> C[Draft phase]
    C --> D[Accept: stake reaches threshold]
    D --> E[Voting phase<br/>TGOV holders vote]
    E --> F[Tally phase]
    F --> G{Proposal won?}
    G -- No --> H[Rejected<br/>treasury untouched]
    G -- Yes --> I[Execute: endProposal + spend<br/>in one transaction]
    I --> J{treasury validator checks}
    J --> J1[DAO win proven<br/>via treasury_effect]
    J --> J2[Recipient on allow-list]
    J --> J3[Amount under per-spend cap]
    J --> J4[Period total under period cap]
    J --> J5[Fee under fee cap]
    J --> J6[Settings pause is OFF]
    J1 & J2 & J3 & J4 & J5 & J6 --> K{All checks pass?}
    K -- Yes --> L[Recipient paid<br/>treasury continues with<br/>updated period accumulator]
    K -- No --> M[Transaction rejected<br/>by the validator]
```

Emergency pause sits above everything: flip the Settings `pause_protocol`
flag and every spend fails until it is unpaused (after the Settings apply
delay), even for a proposal that already won its vote.

## Architecture

```mermaid
flowchart LR
    subgraph User["User"]
        W[Eternl wallet<br/>CIP-30]
    end
    subgraph FE["frontend/ — Vite + React"]
        UI[Dashboard · Proposals<br/>Execute · Pause · Payroll]
    end
    subgraph OFF["off-chain/ — MeshJS builders"]
        B[treasury.ts · dao.ts<br/>settings.ts · deploy]
    end
    subgraph ON["on-chain/ — Aiken validators"]
        T[treasury<br/>spending policy]
        TE[treasury_effect<br/>proves DAO win]
        GT[gov_token<br/>TGOV one-shot mint]
    end
    subgraph LIB["ContractsLibrary"]
        DAO[DAO<br/>proposals · stake · vote]
        SET[Settings<br/>emergency pause]
        VEST[Linear vesting<br/>payroll]
    end
    subgraph CHAIN["Cardano Preprod"]
        TU[Treasury UTxO<br/>9,900 ADA under policy]
        PU[Proposal / stake /<br/>vote UTxOs]
    end
    W --> UI
    UI --> B
    B -->|builds transactions| T
    B --> TE
    B --> GT
    B --> DAO
    B --> SET
    B --> VEST
    T --> TU
    TE --> TU
    DAO --> PU
    SET -.->|pause gate| T
    UI -.->|reads via Koios / Demeter| CHAIN
```

- **Custom validators** (`on-chain/`): `treasury` enforces the spending
  policy, `treasury_effect` proves the DAO poll was won and pins the
  recipient/amount, `gov_token` mints TGOV exactly once.
- **ContractsLibrary**: DAO governance, Settings emergency pause, and
  linear vesting for payroll — composed, not rewritten.
- **Off-chain builders** (`off-chain/`): the same TypeScript transaction
  builders the tests prove are the ones the frontend ships.
- **Frontend** (`frontend/`): one command, `just frontend`, against
  Preprod; reads chain state via Koios (no key) or Demeter.

## Preprod deployment

Network: **Preprod**. Deployment runbook: [`DEPLOY.md`](DEPLOY.md).
Deploy with `just deploy-preprod` — it writes the full record to
[`frontend/deployment.json`](frontend/deployment.json) and prints the
`frontend/.env` lines.

Deployed **2026-12-11** (Preprod). Values from
[`frontend/deployment.json`](frontend/deployment.json):

| Item | Value |
|---|---|
| Treasury address | `addr_test1wq3lzwpce6wj40m5ptl4248feafz4tnxgjp8s2er7y8ufeg985dn2` |
| Treasury script hash | `23f13838ce9d2abf740aff5554e9cf522aae664482782b23f10fc4e5` |
| Gov token unit (TGOV) | `3806f4d359ff27930fb1653e6c59f7b915832c7a1682e6b6ef6621b454474f56` |
| Gov token policy ID | `3806f4d359ff27930fb1653e6c59f7b915832c7a1682e6b6ef6621b4` |
| Pause Settings policy ID | `9ceda9e5c0c590b1417b91b3a75ec95fcfc1fbcc0810525bef0ac2e6` |
| Pause Settings address | `addr_test1wzwwm209crzepv2p0wgm8f67e90uls0mesypq5jmau9v9estctnem` |
| DAO Settings policy ID | `cce827bbee9dc7331da3920dcfbef388ec116fe6fd271e3b448afcfd` |
| DAO Settings address | `addr_test1wrxwsfama6wuwvca5wfqmna77wywcyt0um7jw83mgj90elg365anp` |
| DAO proposal script hash | `5ec08f8d527bece9b9b9f5ffaa1c07f0bc637ae3904e0826cff7486f` |
| DAO proposal address | `addr_test1wp0vprud2fa7e6deh86ll2suqlctccm6uwgyuzpxelm5smct90ft4` |
| DAO stake script hash | `a247bb08910c0c1b18cc950be73af0fbd8ff2628b4f2d137e5bca2c9` |
| DAO stake address | `addr_test1wz3y0wcgjyxqcxccej2shee67raa3lex9z6095fhuk729jgtzqy5y` |
| DAO vote script hash | `6f167813b43617e5695ab08a1a89263b90c3219585a31a70bbf934be` |
| DAO vote address | `addr_test1wph3v7qnksmp0etft2cg5x5fycaepsepjkz6xxnsh0unf0sgk5zwt` |
| Demo effect script hash | `fed21ea36ceb0bca819a078413a0a7f12853466401bbfc0dcfc98ee4` |
| Deployer address | `addr_test1qruqfkeqw6m588j79tarcprraf835d8nff54esrxnrf62yhe52agy9kqte9feeax5yst4xxt4hpaq7xs0nzz3z27pjwqsed7mt` |

Production policy: per-spend limit 500 ADA, period cap 1,000 ADA/day,
fee cap 10 ADA (the devnet E2E proved the real execute tx costs ~2.42 ADA,
so a 2 ADA cap would brick the treasury), DAO phases 1 day each, Settings
apply delay 10 minutes. Treasury funded with 9,900 tADA; TGOV supply
2,000,000.

## Repository layout

```
treasury-guard/
├── Justfile                    # Task orchestration
├── AGENTS.md                   # Guidance for AI coding agents (CLAUDE.md imports it)
├── on-chain/                   # Aiken
├── off-chain/                  # MeshJS (TypeScript)
├── devnet/                     # Yaci DevKit (TypeScript)
├── blueprint/                  # CIP-57 Plutus blueprint (drop or build plutus.json here)
├── spec/                       # Protocol specification (plain Markdown)
└── README.md
```

## Quick Start

```bash
just build    # Build all components (on-chain first, so the blueprint exists)
just test     # Build the blueprint, then run every component's tests in order
just clean    # Remove build artifacts
```

## Development

`build`, `test`, and `clean` run from the top level. Some components also expose a long-running `dev` — a watch mode, a local devnet, or a REPL. Not every component has one (it's optional), so check with `just -f <dir>/Justfile --list` and run it directly, e.g. `just -f <dir>/Justfile dev`.

When a component provisions a local devnet, its `dev` writes the connection details into `.env` and the off-chain component connects to it automatically; with no local devnet it falls back to Demeter's Blockfrost-compatible API (needs `DEMETER_API_KEY`). You never wire this by hand — it follows the presence of `INDEXER_URL` in `.env`.

## On-chain: Aiken

The `on-chain/` directory contains the smart contract logic written in Aiken.

```bash
just build-on-chain
just test-on-chain
```

## Off-chain: MeshJS

The `off-chain/` directory contains the transaction building and submission logic written in TypeScript.

```bash
just build-off-chain
just test-off-chain
```

## Frontend: Vite + React dApp

The `frontend/` directory is the TreasuryGuard dApp — dashboard, proposals,
execution, emergency pause, and payroll (linear vesting) — against **Preprod**.
It reuses the off-chain builders as TypeScript sources, so the transactions
it builds are the ones the off-chain tests prove.

```bash
just frontend            # Vite dev server, http://localhost:5173
just build-frontend      # tsc --noEmit && vite build
just test-frontend       # vitest (mount smoke test, config parsing, bech32 round-trip)
```

Configure it with `frontend/.env` (copy `frontend/.env.example`): Koios is
the default provider and needs no key; a Demeter Blockfrost key
(`VITE_DEMETER_API_KEY`) takes precedence when set. The deployment variables
(`VITE_SETTINGS_DEPLOYMENT`, `VITE_DAO_DEPLOYMENT`, `VITE_GOV_TOKEN_UNIT`)
are filled in after the Preprod deployment — until then the app shows what
is missing instead of failing. See `frontend/README.md` for the full
wiring notes, including the two documented deviations from `AGENTS.md`
(relative imports of the off-chain builders; the top-level `just frontend`
recipe the hackathon requires).

## contracts-library (beta)

The gift card is gated by a **Settings** instance from IOG's [contracts-library](https://github.com/input-output-hk/contracts-library): while its `pause_protocol` flag is `true`, no gift card can be redeemed. The Settings validator ships precompiled in `@contracts-library/meshjs`, so it isn't in `blueprint/plutus.json`. Drive it from the off-chain component, launching Settings before creating any gift card:

```bash
just -f off-chain/Justfile settings-init          # launch Settings (unpaused); saves settings.json
just -f off-chain/Justfile create <name> <lovelace>
just -f off-chain/Justfile pause                  # redeeming now fails
just -f off-chain/Justfile unpause
just -f off-chain/Justfile redeem <create-tx-hash>
```

The library is pre-release and not audited: its behavior and script hashes may change between v0.x versions.

## Devnet: Yaci DevKit

The `devnet/` directory runs a local throwaway chain via Yaci DevKit. `just test-integration` spins it up, runs an integration smoke test, and tears it down; `just -f devnet/Justfile dev` starts a persistent devnet that off-chain components connect to automatically (via `.env`).

```bash
just test-integration
```

## Network

The active network is controlled by a single variable — `CARDANO_NETWORK` in [`.env`](.env) — which every component reads at runtime. This project targets **preprod** (the hackathon network):

```bash
CARDANO_NETWORK=preprod
```
To target a different network, edit that one line to `preview`, `preprod`, or `mainnet` and re-run your component's `just` task. Public networks also require a [Demeter](https://demeter.run) API key for that network (`DEMETER_API_KEY`) — set it alongside `CARDANO_NETWORK` in `.env`. Without a key, the off-chain deploy script and the frontend fall back to the public Koios Preprod API (no key needed). To deploy to Preprod, see [`DEPLOY.md`](DEPLOY.md).

## Security notes (TreasuryGuard)

- **Admin is a single point of trust, by design.** The admin key in the treasury datum can update the spending policy and `Close` (drain) the treasury on its own signature — the same escape hatch as the library smart wallet. It cannot spend without a won DAO poll, cannot reset the period accumulator, and cannot unpause faster than the Settings `applyDelay`. A multisig admin is the follow-up if this key must not stand alone.
- **Deployment parameters are trusted — verify them.** The treasury script is parameterised by the pause-Settings policy, the DAO proposal policy, and (after the audit fixes) the effect's treasury hash. At deploy time, record the real script hashes and policy IDs in the README/deployment notes and check them against the on-chain instances before funding: a treasury built with the wrong parameters enforces the wrong rules.
- **Builders only touch datum-verified UTxOs.** Anyone can plant a UTxO at the treasury address with an attacker's datum; `getTreasuryUtxo` decodes each candidate and requires it to match the locally-known policy. Never fund, spend, or close a treasury UTxO found by address lookup alone. The on-chain one-shot NFT binding (see `spec/spec.md` § Threat model) is the planned follow-up.
- **Fee cap vs. liveness.** The fee cap is a per-transaction ceiling, not a guarantee: if the network fee for a valid spend exceeds `fee_cap`, the spend cannot execute until the admin raises the cap via `UpdatePolicy`. Keep the cap comfortably above the real fee.
- **Executor change must be allow-listed.** The allow-list check covers every non-treasury output, including the executor's change output — so whoever executes a spend must have their change address in `allowedRecipients`, or the spend fails.
- **Period-boundary validity windows.** A spend's validity window must sit inside a single period bucket; a window straddling a bucket boundary fails. Builders pick windows well inside the current bucket — do not hand-craft windows that cross one.
- **Audit fixes (Dec 10, 2026):** stake-credential re-anchoring of continuations rejected; dust tokens preserved in every continuation; full datum decode including the allow-list; planted-UTxO verification in `getTreasuryUtxo`; `Spend` redeemer binds the effect to this treasury's hash. See `spec/spec.md` for the rules and the deferred NFT design.
