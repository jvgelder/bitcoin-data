import { findAddressBookEntry } from '../wallet/addressBookState';
import { paymentRequestDisplaySource, scriptTypeLabel } from '../wallet/payments/paymentRequest';
import { deriveOpenUtxoBalance } from '@silent-payments/wallet/accounting';
import { formatSats } from '../utils/format';
import { Button, Field, Input, PrimaryButton, Select } from './ui';
import type { SendForm } from './useSendForm';
import { PaymentInfo as Info } from './PaymentInfo';

export function ReviewPayment({ form }: { form: SendForm }) {
  const {
    state,
    step,
    payments,
    feeRate,
    changeAddress,
    setChangeAddress,
    signing,
    startOver,
    showPsbt,
    sendDirect,
    paymentOptions,
  } = form;
  const { feeMode, spendFromLabelId, setSpendFromLabelId, spendableGroups } = paymentOptions;
  const missingAmount = payments.some((payment) => payment.amountSat == null);
  return (
    <div className="space-y-4">
      <div className="rounded-2xl border border-slate-800 bg-slate-950/50 p-4">
        <div className="text-xs uppercase tracking-wide text-slate-500">
          {payments.length === 1 ? 'Payment request' : `Payment request · ${payments.length} recipients`}
        </div>
        <ul className="mt-2 space-y-2">
          {payments.map((entry, index) => {
            const saved = findAddressBookEntry(state.addressBook, entry.address);
            return (
              // Static, possibly duplicate recipients; position is the identity.
              <li
                // eslint-disable-next-line @eslint-react/no-array-index-key
                key={`${entry.address}-${index}`}
                className="rounded-xl border border-slate-800/70 bg-slate-950/60 p-3"
              >
                <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
                  <span className="font-medium text-slate-100">{saved ? saved.name : `Recipient ${index + 1}`}</span>
                  <span className="text-slate-300">
                    {entry.amountSat == null ? 'No amount' : formatSats(entry.amountSat)}
                  </span>
                </div>
                <div className="mt-1 break-all font-mono text-xs text-slate-400">{entry.address}</div>
              </li>
            );
          })}
        </ul>
        <div className="mt-3 grid gap-3 sm:grid-cols-4">
          <Info
            label="Total"
            value={formatSats(payments.reduce((total, entry) => total + (entry.amountSat ?? 0), 0))}
          />
          <Info
            label="Type"
            value={[...new Set(payments.map((entry) => scriptTypeLabel(entry.detectedType)))].join(', ')}
          />
          <Info label="Source" value={paymentRequestDisplaySource(payments[0].source)} />
          <Info label="Fee" value={`${feeRate} sat/vB (${feeMode})`} />
        </div>
      </div>
      {step === 'review' && missingAmount && (
        <form
          className="flex items-end gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            form.confirmMissingAmount();
          }}
        >
          <Field label="Amount (sats)">
            <Input
              required
              inputMode="numeric"
              value={paymentOptions.amountInput}
              onChange={(event) => paymentOptions.setAmountInput(event.target.value)}
              placeholder="100000"
            />
          </Field>
          <PrimaryButton type="submit">Set amount</PrimaryButton>
        </form>
      )}
      {step === 'review' && payments.some((payment) => payment.detectedType !== 'silent-payment') && (
        <p className="text-sm text-slate-400">
          Payments to the same standard Bitcoin address can be linked on-chain. Use a fresh recipient address when
          possible.
        </p>
      )}
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Spend from label">
          <Select
            value={String(spendFromLabelId)}
            onChange={(event) => setSpendFromLabelId(event.target.value === 'all' ? 'all' : Number(event.target.value))}
          >
            <option value="all">All labels · {formatSats(deriveOpenUtxoBalance(state.spendableUtxos))}</option>
            {spendableGroups.map((group) => (
              <option key={group.labelId} value={group.labelId}>
                {group.name} · {formatSats(group.totalSat)}
              </option>
            ))}
          </Select>
        </Field>
        <Field
          label="Change address"
          hint={
            state.demo.enabled
              ? 'Demo mode pre-fills a valid fake change address.'
              : 'Change returns to this wallet as a Silent Payment.'
          }
        >
          <Input
            disabled={!state.demo.enabled}
            value={state.demo.enabled ? changeAddress : 'Automatic wallet change'}
            onChange={(event) => setChangeAddress(event.target.value)}
            placeholder="bc1p... or bc1q..."
          />
        </Field>
      </div>
      {step === 'review' ? (
        <div className="flex flex-wrap justify-end gap-2">
          <Button onClick={startOver}>Start over</Button>
          <Button disabled={signing || missingAmount} onClick={showPsbt}>
            PSBT
          </Button>
          <PrimaryButton
            disabled={signing || missingAmount || (!state.demo.enabled && state.walletKey?.mode !== 'full-private')}
            onClick={() => void sendDirect()}
          >
            {signing ? 'Signing…' : state.demo.enabled ? 'Demo send' : 'Sign locally'}
          </PrimaryButton>
        </div>
      ) : null}
    </div>
  );
}
