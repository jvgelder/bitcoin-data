import { detectPaymentInput } from '../wallet/payments/paymentRequest';
import { QrScanner } from './qr/QrScanner';
import { AddressPicker } from './AddressPicker';
import { EditIcon, PasteIcon, PlusIcon, ScanQrIcon, TrashIcon } from './icons';
import type { AddressBookEntry } from '../wallet/types';
import { formatSats } from '../utils/format';
import { Button, Field, Input, PrimaryButton, Select } from './ui';
import type { SendForm } from './useSendForm';
import type { ComposeMode, FeeMode, AmountUnit, SpendableGroup, RecipientDraft } from './sendFormModel';

export function ComposePayment({ form }: { form: SendForm }) {
  const {
    state,
    composeMode,
    setComposeMode,
    recipients,
    updateRecipient,
    removeRecipientRow,
    addRecipientRow,
    pasteText,
    setPasteText,
    pasteDetection,
    handleScan,
    handleEnterReview,
    handlePasteReview,
    paymentOptions,
  } = form;
  const { amountUnit } = paymentOptions;
  return (
    <div className="space-y-5">
      <div className="grid gap-2 sm:grid-cols-3">
        {(['scan', 'enter', 'paste'] as ComposeMode[]).map((mode) => (
          <Button
            key={mode}
            className={`inline-flex items-center justify-center gap-2 ${composeMode === mode ? 'border-indigo-500 bg-indigo-950 text-indigo-100' : ''}`}
            onClick={() => setComposeMode(mode)}
          >
            {mode === 'scan' ? <ScanQrIcon /> : mode === 'enter' ? <EditIcon /> : <PasteIcon />}
            {mode === 'scan' ? 'Scan' : mode === 'enter' ? 'Enter' : 'Paste'}
          </Button>
        ))}
      </div>

      {composeMode === 'scan' ? (
        <section className="rounded-2xl border border-slate-800 bg-slate-950/40 p-4">
          <h3 className="font-semibold text-slate-100">Scan QR</h3>
          <p className="mt-1 text-sm text-slate-400">
            Detects bitcoin URIs, BIP73 payment URLs, standard addresses, Silent Payment addresses, and PSBT v0/v2 data.
          </p>
          <div className="mt-4">
            <QrScanner onScan={(value) => void handleScan(value)} />
          </div>
        </section>
      ) : null}

      {composeMode === 'enter' ? (
        <section className="rounded-2xl border border-slate-800 bg-slate-950/40 p-4">
          <h3 className="font-semibold text-slate-100">Enter payment</h3>
          <p className="mt-1 text-sm text-slate-400">
            Search saved names from the address book, or enter any address. Add more recipients to pay several addresses
            in one transaction.
          </p>
          <div className="mt-4 grid gap-3">
            {recipients.map((row, index) => (
              <RecipientRow
                key={row.key}
                index={index}
                row={row}
                amountUnit={amountUnit}
                addressBook={state.addressBook}
                network={state.network}
                canRemove={recipients.length > 1}
                onChange={(patch) => updateRecipient(row.key, patch)}
                onRemove={() => removeRecipientRow(row.key)}
              />
            ))}
            <div>
              <Button className="inline-flex items-center gap-2" onClick={addRecipientRow}>
                <PlusIcon />
                Add recipient
              </Button>
            </div>
            <PaymentOptions hideAmount {...paymentOptions} />
            <div className="flex justify-end">
              <PrimaryButton onClick={handleEnterReview}>Review</PrimaryButton>
            </div>
          </div>
        </section>
      ) : null}

      {composeMode === 'paste' ? (
        <section className="rounded-2xl border border-slate-800 bg-slate-950/40 p-4">
          <h3 className="font-semibold text-slate-100">Paste request</h3>
          <Field label="Address, bitcoin URI, BIP73 URL, Silent Payment address, or PSBT">
            <textarea
              value={pasteText}
              onChange={(event) => setPasteText(event.target.value)}
              rows={5}
              className="w-full rounded-xl border border-slate-700 bg-slate-950/70 px-3 py-2 font-mono text-xs text-slate-100"
            />
          </Field>
          <p className="mt-2 text-xs text-slate-500">Detected: {pasteDetection.summary}</p>
          <div className="mt-4">
            <PaymentOptions {...paymentOptions} />
          </div>
          <div className="mt-4 flex justify-end">
            <PrimaryButton onClick={() => void handlePasteReview()}>Review</PrimaryButton>
          </div>
        </section>
      ) : null}
    </div>
  );
}

function PaymentOptions(props: {
  /** Hide the single-amount field when per-recipient amounts are used. */
  hideAmount?: boolean;
  amountInput: string;
  setAmountInput: (value: string) => void;
  amountUnit: AmountUnit;
  setAmountUnit: (value: AmountUnit) => void;
  note: string;
  setNote: (value: string) => void;
  feeMode: FeeMode;
  setFeeMode: (value: FeeMode) => void;
  feeRates: { slow: number; fast: number };
  customFeeRate: number;
  setCustomFeeRate: (value: number) => void;
  spendFromLabelId: number | 'all';
  setSpendFromLabelId: (value: number | 'all') => void;
  spendableGroups: SpendableGroup[];
}) {
  return (
    <div className="grid gap-3">
      <div className="grid gap-3 sm:grid-cols-2">
        {props.hideAmount ? (
          <Field label="Amount unit" hint="Applies to every recipient amount above.">
            <Select
              value={props.amountUnit}
              onChange={(event) => props.setAmountUnit(event.target.value as AmountUnit)}
            >
              <option value="sats">sats</option>
              <option value="btc">BTC</option>
            </Select>
          </Field>
        ) : (
          <Field
            label={props.amountUnit === 'sats' ? 'Amount sats' : 'Amount BTC'}
            hint="Use sats for exact values, or BTC in millionth-BTC increments. An amount in a payment URI takes precedence."
          >
            <div className="grid gap-2 sm:grid-cols-[1fr_auto]">
              <Input
                value={props.amountInput}
                inputMode={props.amountUnit === 'sats' ? 'numeric' : 'decimal'}
                type={props.amountUnit === 'sats' ? 'number' : 'text'}
                min={props.amountUnit === 'sats' ? 1 : undefined}
                step={props.amountUnit === 'sats' ? 1 : undefined}
                onChange={(event) => props.setAmountInput(event.target.value)}
                placeholder={props.amountUnit === 'sats' ? '100000' : '0.001000'}
              />
              <Select
                value={props.amountUnit}
                onChange={(event) => props.setAmountUnit(event.target.value as AmountUnit)}
              >
                <option value="sats">sats</option>
                <option value="btc">BTC</option>
              </Select>
            </div>
          </Field>
        )}
        <Field label="Note">
          <Input
            value={props.note}
            onChange={(event) => props.setNote(event.target.value)}
            placeholder="Invoice, contact, memo"
          />
        </Field>
      </div>
      <div className="rounded-2xl border border-slate-800 bg-slate-950/50 p-3">
        <div className="mb-2 text-xs font-medium uppercase tracking-wide text-slate-500">Fee rate</div>
        <div className="grid gap-2 sm:grid-cols-3">
          <Button
            className={props.feeMode === 'slow' ? 'border-indigo-500 bg-indigo-950 text-indigo-100' : ''}
            onClick={() => props.setFeeMode('slow')}
          >
            Slow · {props.feeRates.slow} sat/vB
          </Button>
          <Button
            className={props.feeMode === 'fast' ? 'border-indigo-500 bg-indigo-950 text-indigo-100' : ''}
            onClick={() => props.setFeeMode('fast')}
          >
            Fast · {props.feeRates.fast} sat/vB
          </Button>
          <Button
            className={props.feeMode === 'custom' ? 'border-indigo-500 bg-indigo-950 text-indigo-100' : ''}
            onClick={() => props.setFeeMode('custom')}
          >
            Custom
          </Button>
        </div>
        {props.feeMode === 'custom' ? (
          <div className="mt-3 max-w-xs">
            <Input
              type="number"
              min={1}
              value={props.customFeeRate}
              onChange={(event) => props.setCustomFeeRate(Number(event.target.value))}
            />
          </div>
        ) : null}
      </div>
      <Field label="Spend from label" hint="Outputs are grouped by their stable wallet label id.">
        <Select
          value={String(props.spendFromLabelId)}
          onChange={(event) =>
            props.setSpendFromLabelId(event.target.value === 'all' ? 'all' : Number(event.target.value))
          }
        >
          <option value="all">All labels</option>
          {props.spendableGroups.map((group) => (
            <option key={group.labelId} value={group.labelId}>
              {group.name} · {formatSats(group.totalSat)} · {group.count} output{group.count === 1 ? '' : 's'}
            </option>
          ))}
        </Select>
      </Field>
      <div className="grid gap-2 sm:grid-cols-2">
        {props.spendableGroups.map((group) => (
          <button
            key={group.labelId}
            type="button"
            onClick={() => props.setSpendFromLabelId(group.labelId)}
            className={`rounded-xl border p-3 text-left text-sm transition ${props.spendFromLabelId === group.labelId ? 'border-indigo-500 bg-indigo-950/50' : 'border-slate-800 bg-slate-950/40 hover:border-slate-600'}`}
          >
            <div className="font-medium text-slate-100">{group.name}</div>
            <div className="mt-1 text-xs text-slate-500">
              {group.count} output{group.count === 1 ? '' : 's'} · {formatSats(group.totalSat)}
            </div>
          </button>
        ))}
      </div>
    </div>
  );
}

function RecipientRow({
  index,
  row,
  amountUnit,
  addressBook,
  network,
  canRemove,
  onChange,
  onRemove,
}: {
  index: number;
  row: RecipientDraft;
  amountUnit: AmountUnit;
  addressBook: AddressBookEntry[];
  network: string;
  canRemove: boolean;
  onChange: (patch: Partial<RecipientDraft>) => void;
  onRemove: () => void;
}) {
  const detection = detectPaymentInput(row.address, network);
  return (
    <div className="rounded-xl border border-slate-800/70 bg-slate-950/60 p-3">
      <div className="grid gap-3 sm:grid-cols-[2fr_1fr_auto]">
        <Field label={`Recipient ${index + 1}`}>
          <AddressPicker value={row.address} onChange={(address) => onChange({ address })} addressBook={addressBook} />
        </Field>
        <Field label={`Amount (${amountUnit})`}>
          <Input
            value={row.amountInput}
            onChange={(event) => onChange({ amountInput: event.target.value })}
            placeholder={amountUnit === 'sats' ? '25000' : '0.00025'}
            inputMode="decimal"
          />
        </Field>
        <div className="flex items-end">
          <Button
            className="inline-flex items-center gap-2 border-rose-900 text-rose-200 hover:bg-rose-950 disabled:opacity-40"
            onClick={onRemove}
            disabled={!canRemove}
            aria-label={`Remove recipient ${index + 1}`}
          >
            <TrashIcon />
          </Button>
        </div>
      </div>
      {row.address.trim() ? <p className="mt-2 text-xs text-slate-500">Detected: {detection.summary}</p> : null}
    </div>
  );
}
