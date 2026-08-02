import { useState } from 'react';
import { AddAddressForm } from './AddAddressForm';
import { findAddressBookEntry } from '../wallet/addressBookState';
import { QrCode } from './qr/QrCode';
import { QrScanner } from './qr/QrScanner';
import { formatSats } from '../utils/format';
import { Card, Field, PrimaryButton } from './ui';
import { useSendForm } from './useSendForm';
import { ComposePayment } from './ComposePayment';
import { ReviewPayment } from './ReviewPayment';
import { PaymentInfo as Info } from './PaymentInfo';

export function SendPage({ onDone }: { onDone: () => void }) {
  const form = useSendForm(onDone);
  const {
    step,
    setStep,
    psbtPlan,
    signedPsbtText,
    setSignedPsbtText,
    handleSignedScan,
    broadcasting,
    broadcastSigned,
    message,
  } = form;
  return (
    <div className="space-y-5">
      <Card
        title="Send"
        subtitle="Send to a Silent Payment or standard Bitcoin address. Scan, enter or paste a payment request."
      >
        {step === 'compose' ? <ComposePayment form={form} /> : null}

        {step === 'review' &&
          form.reviewedRequest?.detectedType === 'silent-payment' &&
          !findAddressBookEntry(form.state.addressBook, form.reviewedRequest.address) && (
            <SavePaymentAddress key={form.reviewedRequest.address} address={form.reviewedRequest.address} />
          )}
        {form.payments.length > 0 && step !== 'compose' ? <ReviewPayment form={form} /> : null}

        {step === 'psbt' && psbtPlan ? (
          <div className="mt-5 space-y-4">
            <div className="grid gap-5 lg:grid-cols-[auto_1fr]">
              <QrCode value={psbtPlan.psbtBase64} title="Unsigned PSBT" />
              <div className="space-y-3">
                <Info label="Selected inputs" value={String(psbtPlan.selectedUtxos.length)} />
                <Info label="Estimated fee" value={formatSats(psbtPlan.feeSat)} />
                <Info label="Change" value={formatSats(psbtPlan.changeSat)} />
                <Field label="Unsigned PSBT base64">
                  <textarea
                    readOnly
                    rows={7}
                    value={psbtPlan.psbtBase64}
                    className="w-full rounded-xl border border-slate-700 bg-slate-950/70 px-3 py-2 font-mono text-xs text-slate-100"
                  />
                </Field>
                <div className="flex justify-end">
                  <PrimaryButton onClick={() => setStep('scan-signed')}>Next: scan signed PSBT</PrimaryButton>
                </div>
              </div>
            </div>
          </div>
        ) : null}

        {step === 'scan-signed' ? (
          <div className="mt-5 space-y-4">
            <h3 className="font-semibold text-slate-100">Scan signed PSBT</h3>
            <p className="text-sm text-slate-400">
              Scan or paste the signed PSBT only. The client accepts PSBT base64 or PSBT hex, verifies that outputs
              match the original unsigned PSBT, then enables broadcast.
            </p>
            <QrScanner onScan={handleSignedScan} />
            <Field label="Paste signed PSBT">
              <textarea
                rows={5}
                value={signedPsbtText}
                onChange={(event) => setSignedPsbtText(event.target.value)}
                className="w-full rounded-xl border border-slate-700 bg-slate-950/70 px-3 py-2 font-mono text-xs text-slate-100"
              />
            </Field>
            <div className="flex justify-end">
              <PrimaryButton onClick={() => handleSignedScan(signedPsbtText)}>Verify signed PSBT</PrimaryButton>
            </div>
          </div>
        ) : null}

        {step === 'ready-broadcast' ? (
          <div className="mt-5 rounded-2xl border border-emerald-800 bg-emerald-950/30 p-4">
            <p className="text-sm text-emerald-100">
              Signed transaction prepared. Sending rechecks the selected inputs, outputs and signatures.
            </p>
            <div className="mt-4 flex justify-end">
              <PrimaryButton
                className="border-emerald-500 bg-emerald-500 hover:bg-emerald-400"
                disabled={broadcasting}
                onClick={() => void broadcastSigned()}
              >
                {broadcasting ? 'Sending…' : 'Send transaction'}
              </PrimaryButton>
            </div>
          </div>
        ) : null}

        {message ? <p className={messageClass(message.tone)}>{message.text}</p> : null}
      </Card>
    </div>
  );
}

function SavePaymentAddress({ address }: { address: string }) {
  const [dismissed, setDismissed] = useState(false);
  if (dismissed) return null;
  return (
    <section className="mb-5 space-y-3 rounded-xl border border-slate-700 bg-slate-950/50 p-4">
      <h3 className="font-semibold text-slate-100">Add this Silent Payment address to your address book?</h3>
      <p className="text-sm text-slate-400">Choose a name you recognize, or skip and continue with the payment.</p>
      <AddAddressForm initialAddress={address} onCancel={() => setDismissed(true)} />
    </section>
  );
}

function messageClass(tone: 'success' | 'error' | 'info'): string {
  if (tone === 'success')
    return 'mt-4 rounded-xl border border-emerald-800 bg-emerald-950/40 p-3 text-sm text-emerald-100';
  if (tone === 'error') return 'mt-4 rounded-xl border border-rose-800 bg-rose-950/40 p-3 text-sm text-rose-100';
  return 'mt-4 rounded-xl border border-sky-800 bg-sky-950/40 p-3 text-sm text-sky-100';
}
