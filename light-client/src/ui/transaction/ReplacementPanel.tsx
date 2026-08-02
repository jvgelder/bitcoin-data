import { Transaction } from 'bitcoinjs-lib';
import type { WalletTransaction } from '@silent-payments/wallet/accounting';
import type { UnsignedPsbtPlan } from '@silent-payments/wallet/spending';
import { QrCode } from '../qr/QrCode';
import { formatSats } from '../../utils/format';
import { Button, Field, Input, PrimaryButton } from '../ui';
import type { useReplacement } from './useReplacement';
import { Info } from './Info';

export function ReplacementPanel({
  replacement,
  transaction,
}: {
  replacement: ReturnType<typeof useReplacement>;
  transaction: WalletTransaction;
}) {
  const {
    state,
    canRbf,
    retry,
    busy,
    extraFeeSat,
    setExtraFeeSat,
    relayRate,
    setRelayRate,
    plan,
    signed,
    signedPsbt,
    setSignedPsbt,
    rbfMessage,
    prepareLocal,
    exportPsbt,
    resumeSaved,
    importSigned,
    sendReplacement,
  } = replacement;
  return canRbf || (signed && retry) ? (
    <section className="mt-5 space-y-4 rounded-2xl border border-slate-800 bg-slate-950/40 p-4">
      <h3 className="font-semibold text-slate-100">Increase fee with RBF</h3>
      <p className="text-sm text-slate-400">
        The same inputs and recipient outputs are preserved. The additional fee comes from verified wallet change. Node
        policy and other mempool transactions may affect acceptance.
      </p>
      {!retry ? (
        <>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Additional fee sats">
              <Input
                disabled={busy}
                type="number"
                min={1}
                step={1}
                value={extraFeeSat}
                onChange={(e) => setExtraFeeSat(e.target.value)}
              />
            </Field>
            {!transaction.demo ? (
              <Field
                label="Incremental relay rate sat/vB"
                hint="A configurable node policy; 1 sat/vB is the initial conservative assumption."
              >
                <Input
                  disabled={busy}
                  type="number"
                  min={0.1}
                  step={0.1}
                  value={relayRate}
                  onChange={(e) => setRelayRate(e.target.value)}
                />
              </Field>
            ) : null}
          </div>
          <div className="flex flex-wrap justify-end gap-2">
            {transaction.replacesTxid ? (
              <Button disabled={busy} onClick={resumeSaved}>
                Review saved replacement retry
              </Button>
            ) : null}
            {!transaction.demo ? (
              <Button disabled={busy} onClick={exportPsbt}>
                Replacement PSBT
              </Button>
            ) : null}
            <PrimaryButton
              disabled={busy || (!transaction.demo && state.walletKey?.mode !== 'full-private')}
              onClick={() => void prepareLocal()}
            >
              {busy ? 'Preparing…' : transaction.demo ? 'Demo preview' : 'Sign replacement locally'}
            </PrimaryButton>
          </div>
        </>
      ) : null}
      {plan ? (
        <>
          <div className="grid gap-3 sm:grid-cols-3">
            <Info label="New fee" value={formatSats(plan.feeSat)} />
            <Info label="Remaining change" value={formatSats(plan.changeSat)} />
            <Info label="New fee rate" value={`${(plan.feeSat / bipSize(plan)).toFixed(2)} sat/vB`} />
          </div>
          {!signed ? (
            <>
              <QrCode value={plan.psbtBase64} title="Replacement PSBT" />
              <Field label="Unsigned replacement PSBT">
                <textarea
                  readOnly
                  rows={4}
                  value={plan.psbtBase64}
                  className="w-full rounded-xl bg-slate-950 p-3 font-mono text-xs"
                />
              </Field>
              <Field label="Signed replacement PSBT">
                <textarea
                  rows={4}
                  value={signedPsbt}
                  onChange={(e) => setSignedPsbt(e.target.value)}
                  className="w-full rounded-xl bg-slate-950 p-3 font-mono text-xs"
                />
              </Field>
              <Button disabled={busy} onClick={importSigned}>
                Verify signed replacement
              </Button>
            </>
          ) : null}
        </>
      ) : null}
      {signed ? (
        <div className="space-y-3">
          <p className="break-all font-mono text-xs text-slate-400">{signed.txid}</p>
          <PrimaryButton disabled={busy} onClick={() => void sendReplacement()}>
            {busy ? 'Sending…' : retry ? 'Retry saved replacement' : 'Send replacement'}
          </PrimaryButton>
        </div>
      ) : null}
      {rbfMessage ? <p className={messageClass(rbfMessage.tone)}>{rbfMessage.text}</p> : null}
    </section>
  ) : rbfMessage ? (
    <p className={messageClass(rbfMessage.tone)}>{rbfMessage.text}</p>
  ) : null;
}

function bipSize(plan: UnsignedPsbtPlan): number {
  const tx = new Transaction();
  tx.version = 2;
  for (const c of plan.selectedUtxos) {
    tx.addInput(new Uint8Array(32), c.vout, 0xfffffffd);
    tx.setWitness(tx.ins.length - 1, [new Uint8Array(65)]);
  }
  for (const o of plan.expectedOutputs) {
    const script = new Uint8Array(o.scriptPubKey.length / 2);
    tx.addOutput(script, BigInt(o.amountSat));
  }
  return tx.virtualSize();
}

function messageClass(tone: 'success' | 'error' | 'info'): string {
  if (tone === 'success')
    return 'mt-4 rounded-xl border border-emerald-800 bg-emerald-950/40 p-3 text-sm text-emerald-100';
  if (tone === 'error') return 'mt-4 rounded-xl border border-rose-800 bg-rose-950/40 p-3 text-sm text-rose-100';
  return 'mt-4 rounded-xl border border-sky-800 bg-sky-950/40 p-3 text-sm text-sky-100';
}
