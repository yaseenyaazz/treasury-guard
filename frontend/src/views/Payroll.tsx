import { useState } from "react";
import { deserializeAddress, TxBuilder, type TxWallet } from "@meshsdk/core";
import { claimParts, lockParts, vestedQuantity, type VestingDatum } from "@contracts-library/meshjs";

import type { GiftCardProvider } from "../../../off-chain/src/contract.ts";
import {
  chainTime,
  formatTime,
  lovelaceToAda,
  shortHash,
  signAndSubmit,
  waitForTx,
  type DecodedVesting,
} from "../chain.ts";
import { useTxRun, useVestingPositions } from "../hooks.ts";
import { Banner, Card, Field, Stat, TxStatus } from "../components/ui.tsx";

function adaToLovelace(ada: string): bigint {
  const [whole, frac = ""] = ada.trim().split(".");
  return BigInt(whole || "0") * 1_000_000n + BigInt((frac + "000000").slice(0, 6) || "0");
}

export default function Payroll({
  provider,
  wallet,
  walletAddress,
}: {
  provider: GiftCardProvider | null;
  wallet: TxWallet | null;
  walletAddress: string | undefined;
}) {
  const positions = useVestingPositions(provider);
  const tx = useTxRun();

  // --- create-lock form ---
  const [beneficiary, setBeneficiary] = useState("");
  const [amountAda, setAmountAda] = useState("100");
  const [start, setStart] = useState("");
  const [end, setEnd] = useState("");
  const [recovery, setRecovery] = useState("");

  const ownerKeyHash = (() => {
    if (!walletAddress) return "";
    try {
      return deserializeAddress(walletAddress).pubKeyHash ?? "";
    } catch {
      return "";
    }
  })();

  const createLock = async () => {
    if (!provider || !wallet || !ownerKeyHash) return;
    await tx.run(async (setPhase) => {
      const beneficiaryHash = deserializeAddress(beneficiary).pubKeyHash;
      if (!beneficiaryHash) throw new Error("Beneficiary must be a key address (script beneficiaries are not supported in this UI).");
      const datum: VestingDatum = {
        beneficiary: { kind: "key", hash: beneficiaryHash },
        locker: { kind: "key", hash: ownerKeyHash },
        vesting: [{ policyId: "", assetName: "", total: adaToLovelace(amountAda) }],
        startTime: new Date(start).getTime(),
        endTime: new Date(end).getTime(),
        recoveryTime: new Date(recovery).getTime(),
      };
      const builder = new TxBuilder({ network: "preprod", provider });
      const built = await builder.build(lockParts({ datum, networkId: 0 }), { payer: wallet });
      setPhase("signing");
      const txHash = await signAndSubmit(built);
      setPhase("submitted");
      await waitForTx(provider, txHash);
      positions.refresh();
      return txHash;
    });
  };

  const claim = async (position: DecodedVesting) => {
    if (!provider || !wallet) return;
    await tx.run(async (setPhase) => {
      const validFrom = await chainTime(provider);
      const builder = new TxBuilder({ network: "preprod", provider });
      const built = await builder.build(
        claimParts({ vestingUtxo: position.utxo, datum: position.datum, validFrom }),
        { payer: wallet },
      );
      setPhase("signing");
      const txHash = await signAndSubmit(built);
      setPhase("submitted");
      await waitForTx(provider, txHash);
      positions.refresh();
      return txHash;
    });
  };

  const now = Date.now();

  return (
    <div className="stack">
      <Card title="Payroll — linear vesting">
        <p>
          Salaries vest linearly between a start and end time. The beneficiary claims the vested
          portion whenever they like; whatever is left stays locked until it vests, and the locker
          can only recover the remainder after the recovery time. All positions live at the
          ContractsLibrary vesting script — no deployment config needed to read them.
        </p>
      </Card>

      <Card title="Create a vesting lock">
        <div className="row">
          <Field label="Beneficiary address">
            <input value={beneficiary} onChange={(e) => setBeneficiary(e.target.value)} placeholder="addr_test1q…" />
          </Field>
          <Field label="Amount (ADA)">
            <input value={amountAda} onChange={(e) => setAmountAda(e.target.value)} inputMode="decimal" />
          </Field>
        </div>
        <div className="row">
          <Field label="Vesting starts">
            <input type="datetime-local" value={start} onChange={(e) => setStart(e.target.value)} />
          </Field>
          <Field label="Fully vested">
            <input type="datetime-local" value={end} onChange={(e) => setEnd(e.target.value)} />
          </Field>
          <Field label="Locker recovery after">
            <input type="datetime-local" value={recovery} onChange={(e) => setRecovery(e.target.value)} />
          </Field>
        </div>
        <button
          className="btn primary"
          disabled={!walletAddress || !beneficiary || !start || !end || !recovery}
          onClick={createLock}
        >
          Lock
        </button>
        <TxStatus tx={tx} />
      </Card>

      {positions.loading ? <Banner kind="info">Loading vesting positions from Preprod…</Banner> : null}
      {positions.error ? <Banner kind="error">Could not load positions: {positions.error}</Banner> : null}
      {!positions.loading && !positions.error && (positions.data ?? []).length === 0 ? (
        <Banner kind="info">No vesting positions on Preprod yet. Create the first lock above.</Banner>
      ) : null}

      {(positions.data ?? []).map((position) => {
        const adaAsset = position.datum.vesting.find((a) => a.policyId === "" && a.assetName === "");
        const total = adaAsset?.total ?? 0n;
        const vested = vestedQuantity(total, position.datum.startTime, position.datum.endTime, now);
        const isBeneficiary =
          position.datum.beneficiary.kind === "key" && position.datum.beneficiary.hash === ownerKeyHash;
        const canClaim = isBeneficiary && now >= position.datum.startTime && vested > 0n;
        return (
          <Card key={`${position.utxo.input.txHash}#${position.utxo.input.outputIndex}`} title={`Vesting ${shortHash(position.utxo.input.txHash)}`}>
            <div className="grid">
              <Stat label="Total" value={lovelaceToAda(total)} />
              <Stat label="Vested so far" value={lovelaceToAda(vested)} sub={now < position.datum.startTime ? "vesting has not started" : now >= position.datum.endTime ? "fully vested" : "vesting in progress"} />
              <Stat label="Locked in UTxO" value={lovelaceToAda(position.lockedLovelace)} />
              <Stat label="Recovery" value={formatTime(position.datum.recoveryTime)} sub={now >= position.datum.recoveryTime ? "locker may recover the remainder" : "not yet"} />
            </div>
            <p className="muted">
              Beneficiary {position.datum.beneficiary.kind} <code>{shortHash(position.datum.beneficiary.hash)}</code>
              {" · "}locker {position.datum.locker.kind} <code>{shortHash(position.datum.locker.hash)}</code>
              {" · "}vests {formatTime(position.datum.startTime)} → {formatTime(position.datum.endTime)}
            </p>
            <div className="row">
              <button className="btn primary" disabled={!canClaim} onClick={() => claim(position)}>
                Claim vested
              </button>
              {!isBeneficiary && walletAddress ? (
                <span className="muted">Only the beneficiary can claim this position.</span>
              ) : null}
              {!walletAddress ? <span className="muted">Connect a wallet to claim.</span> : null}
            </div>
          </Card>
        );
      })}
      <TxStatus tx={tx} />
    </div>
  );
}
