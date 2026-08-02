import { historicalRate } from '../providers/fiatRates';
import { usePublicFiatRates } from '../settings/fiatRates';
import { pendingWalletReview } from '../sync/pendingWallet';
import { WALLET_CONFIRMATIONS, type WalletTransaction } from '@silent-payments/wallet/accounting';
import { formatDateTime, formatFiatFromSats, formatSats } from '../utils/format';
import { Badge, Button, Card, EmptyState } from './ui';
import { useReplacement } from './transaction/useReplacement';
import { ReplacementPanel } from './transaction/ReplacementPanel';
import { Info } from './transaction/Info';

export function TransactionDetail({
  transaction: selectedTransaction,
  onBack,
}: {
  transaction?: WalletTransaction;
  onBack: () => void;
}) {
  const replacement = useReplacement(selectedTransaction, onBack);
  const { state, transaction, canRbf } = replacement;
  const publicRates = usePublicFiatRates(state.wallet.selectedFiat);
  const rates = state.network === 'mainnet' || state.demo.enabled ? publicRates : undefined;
  if (!transaction)
    return (
      <Card title="Transaction">
        <EmptyState>Transaction not found.</EmptyState>
        <div className="mt-5">
          <Button onClick={onBack}>Back</Button>
        </div>
      </Card>
    );
  const label = state.labels.find((entry) => entry.id === transaction.labelId);
  const review = pendingWalletReview(state).find((row) => row.txid === transaction.txid);
  const historical = rates && historicalRate(rates.history, transaction.dateTime);
  const fiatValue =
    rates && historical
      ? `≈ ${formatFiatFromSats(transaction.amountSat, historical.rate, state.wallet.selectedFiat)} (${rates.source}, ${formatDateTime(new Date(historical.time * 1000).toISOString())})`
      : 'Historical rate unavailable; download prices in Settings.';
  return (
    <Card
      title="Transaction detail"
      subtitle="Confirmations come from verified blocks; a saved replacement attempt does not prove network acceptance."
    >
      <div className="mb-5 flex flex-wrap items-center gap-2">
        <Badge tone={transaction.direction === 'received' ? 'green' : 'yellow'}>{transaction.direction}</Badge>
        {state.reorgPending && !transaction.demo ? (
          <Badge tone="yellow">rechecking</Badge>
        ) : transaction.confirmedConflict ? (
          <Badge tone="yellow">
            {(state.walletAccountingHead?.height ?? 0) - transaction.confirmedConflict.height + 1 < WALLET_CONFIRMATIONS
              ? 'pending conflict'
              : 'confirmed conflict'}
          </Badge>
        ) : transaction.confirmations != null ? (
          <Badge tone={transaction.confirmations < WALLET_CONFIRMATIONS ? 'yellow' : undefined}>
            {transaction.confirmations < WALLET_CONFIRMATIONS ? 'pending · ' : ''}
            {transaction.confirmations} confirmations
          </Badge>
        ) : null}
        {!state.reorgPending && transaction.blockHeight != null ? <Badge>block {transaction.blockHeight}</Badge> : null}
        {review?.status === 'expired' ? <Badge tone="yellow">review required</Badge> : null}
        {transaction.demo ? <Badge tone="yellow">demo</Badge> : null}
        {canRbf ? <Badge tone="blue">RBF candidate</Badge> : null}
      </div>
      {review?.status === 'expired' ? (
        <p className="mb-4 text-sm text-amber-300">
          This intent is old and unconfirmed. Check its current status before retrying. Inputs remain reserved.
        </p>
      ) : null}
      <dl className="grid gap-4 text-sm sm:grid-cols-2">
        <Info
          label="Amount"
          value={`${formatSats(transaction.amountSat)}${transaction.feeSat != null ? ` (${formatSats(transaction.feeSat)} fee)` : ''}`}
        />
        {(state.network === 'mainnet' || state.demo.enabled) && (
          <Info label={`Historical value in ${state.wallet.selectedFiat}`} value={fiatValue} />
        )}
        <Info label="Date" value={formatDateTime(transaction.dateTime)} />
        <Info label="Label" value={label?.id === 1 ? 'change' : label ? `/${label.path.join('/')}` : 'unlabeled'} />
        <Info label="Transaction ID" value={transaction.txid} mono />
        {!state.reorgPending && transaction.confirmedConflict ? (
          <Info label="Confirmed conflicting transaction" value={transaction.confirmedConflict.txid} mono />
        ) : null}
        {transaction.replacesTxid ? (
          <Info label="Replacement intent for" value={transaction.replacesTxid} mono />
        ) : null}
        {transaction.replacementAttemptTxid ? (
          <Info label="Saved replacement attempt" value={transaction.replacementAttemptTxid} mono />
        ) : null}
      </dl>
      {transaction.note ? (
        <p className="mt-5 rounded-xl border border-slate-800 bg-slate-950/50 p-4 text-sm text-slate-300">
          {transaction.note}
        </p>
      ) : null}
      <ReplacementPanel replacement={replacement} transaction={transaction} />
      <div className="mt-5">
        <Button onClick={onBack}>Back to wallet</Button>
      </div>
    </Card>
  );
}
