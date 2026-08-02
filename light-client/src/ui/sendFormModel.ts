import { isOpenSpendableUtxo } from '@silent-payments/wallet/accounting';
import type { WalletSpendableUtxo } from '@silent-payments/wallet/accounting';
import { formatBtcFromSats } from '../utils/format';
import { randomId } from '../utils/environment';

export type SendStep = 'compose' | 'review' | 'psbt' | 'scan-signed' | 'ready-broadcast';

export type ComposeMode = 'scan' | 'enter' | 'paste';

export type FeeMode = 'slow' | 'fast' | 'custom';

export type AmountUnit = 'btc' | 'sats';

export const DEFAULT_FEES = { slow: 3, fast: 15 };

export function amountInputToBtcString(value: string, unit: AmountUnit): string {
  const clean = value.trim();
  if (!clean) return '';
  if (unit === 'sats') {
    if (!/^\d+$/.test(clean)) throw new Error('Satoshi amount must be a whole number.');
    const sats = Number(clean);
    if (!Number.isSafeInteger(sats) || sats <= 0) throw new Error('Satoshi amount must be greater than zero.');
    return formatBtcFromSats(sats).replace(/ BTC$/, '');
  }
  if (!/^\d+(\.\d{1,6})?$/.test(clean)) {
    throw new Error('BTC amount must use at most 6 decimal places here. Switch to sats for exact satoshi amounts.');
  }
  return clean;
}

export function btcSixToSats(value: string): number {
  if (!/^\d+(\.\d{1,6})?$/.test(value.trim())) {
    throw new Error('BTC amount must use at most 6 decimal places.');
  }
  const [whole, fraction = ''] = value.trim().split('.');
  const sats = Number(whole) * 100_000_000 + Number(fraction.padEnd(8, '0'));
  if (!Number.isSafeInteger(sats) || sats <= 0) throw new Error('BTC amount must be greater than zero.');
  return sats;
}

export function formatBtcSixFromSats(sats: number): string {
  if (!Number.isSafeInteger(sats) || sats < 0) return '';
  const value = (sats / 100_000_000).toFixed(6);
  return value.replace(/\.?0+$/, '') || '0';
}

export interface SpendableGroup {
  labelId: number;
  name: string;
  totalSat: number;
  count: number;
}

export interface RecipientDraft {
  key: string;
  address: string;
  amountInput: string;
}

export function makeRecipientDraft(): RecipientDraft {
  return {
    key: randomId('r'),
    address: '',
    amountInput: '',
  };
}

export function groupUtxosByLabel(
  utxos: WalletSpendableUtxo[],
  labels: { id: number; path: string[] }[],
): SpendableGroup[] {
  const labelMap = new Map(labels.map((label) => [label.id, label.id === 1 ? '/change' : `/${label.path.join('/')}`]));
  const groups = new Map<number, SpendableGroup>();
  for (const utxo of utxos.filter(isOpenSpendableUtxo)) {
    const current = groups.get(utxo.labelId) ?? {
      labelId: utxo.labelId,
      name: labelMap.get(utxo.labelId) ?? `/label-${utxo.labelId}`,
      totalSat: 0,
      count: 0,
    };
    current.totalSat += utxo.valueSat;
    current.count += 1;
    groups.set(utxo.labelId, current);
  }
  return [...groups.values()].sort((a, b) => a.labelId - b.labelId);
}
