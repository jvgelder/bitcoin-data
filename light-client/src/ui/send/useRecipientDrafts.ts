import { errorMessage } from '@bitcoindata/common';
import { describePsbtInput } from '@silent-payments/wallet/spending';
import { useMemo, useState } from 'react';
import {
  detectPaymentInput,
  parseManualAddressPayment,
  resolveScannedPaymentRequest,
} from '../../wallet/payments/paymentRequest';
import type { LightClientState, PendingPaymentRequest } from '../../wallet/types';
import type { ComposeMode, AmountUnit, RecipientDraft } from '../sendFormModel';
import { amountInputToBtcString, btcSixToSats, formatBtcSixFromSats, makeRecipientDraft } from '../sendFormModel';
import type { SendFeedback } from './types';

export function useRecipientDrafts(network: LightClientState['network'], { setStep, setMessage }: SendFeedback) {
  const [composeMode, setComposeMode] = useState<ComposeMode>('scan');
  const [payments, setPayments] = useState<PendingPaymentRequest[]>([]);
  const [reviewedRequest, setReviewedRequest] = useState<PendingPaymentRequest>();
  const [pasteText, setPasteText] = useState('');
  const [recipients, setRecipients] = useState<RecipientDraft[]>(() => [makeRecipientDraft()]);
  const [amountInput, setAmountInput] = useState('');
  const [amountUnit, setAmountUnit] = useState<AmountUnit>('sats');
  const [note, setNote] = useState('');

  const pasteDetection = useMemo(() => detectPaymentInput(pasteText, network), [pasteText, network]);

  function hydratePaymentFields(request: PendingPaymentRequest): void {
    if (request.amountSat != null) {
      setAmountUnit('sats');
      setAmountInput(String(request.amountSat));
    }
    const requestNote = request.message ?? request.label;
    if (requestNote) setNote(requestNote);
  }

  function updateAmountUnit(nextUnit: AmountUnit): void {
    if (nextUnit === amountUnit) return;
    const clean = amountInput.trim();
    if (clean) {
      try {
        if (amountUnit === 'sats' && nextUnit === 'btc') {
          if (!/^\d+$/.test(clean)) throw new Error('Invalid sats amount.');
          setAmountInput(formatBtcSixFromSats(Number(clean)));
        } else if (amountUnit === 'btc' && nextUnit === 'sats') {
          setAmountInput(String(btcSixToSats(clean)));
        }
      } catch {
        // Keep the original input while the user fixes it.
      }
    }
    setAmountUnit(nextUnit);
  }

  function updateRecipient(key: string, patch: Partial<RecipientDraft>): void {
    setRecipients((current) => current.map((row) => (row.key === key ? { ...row, ...patch } : row)));
  }

  function addRecipientRow(): void {
    setRecipients((current) => [...current, makeRecipientDraft()]);
  }

  function removeRecipientRow(key: string): void {
    setRecipients((current) => (current.length > 1 ? current.filter((row) => row.key !== key) : current));
  }

  async function reviewPaymentInput(value: string, fromQrScan = false) {
    try {
      if (fromQrScan && detectPaymentInput(value, network).kind === 'psbt') {
        setMessage({
          tone: 'info',
          text: `Scanned ${describePsbtInput(value)}. Use this after creating an unsigned PSBT.`,
        });
        return;
      }
      const resolved = await resolveScannedPaymentRequest(value, undefined, network);
      const payment = fromQrScan ? resolved : withOptionalAmount(resolved);
      hydratePaymentFields(payment);
      if (payment.amountSat == null) {
        setAmountUnit('sats');
        setAmountInput('');
      }
      setPayments([payment]);
      setReviewedRequest(resolved);
      setStep('review');
      setMessage(undefined);
    } catch (error) {
      setMessage({ tone: 'error', text: errorMessage(error) });
    }
  }

  function handleScan(value: string) {
    return reviewPaymentInput(value, true);
  }

  function handlePasteReview() {
    return reviewPaymentInput(pasteText);
  }

  function handleEnterReview() {
    try {
      const active = recipients.filter((row) => row.address.trim() || row.amountInput.trim());
      if (active.length === 0) throw new Error('Add at least one recipient.');
      const parsed = active.map((row, index) => {
        try {
          return parseManualAddressPayment(
            row.address,
            amountInputToBtcString(row.amountInput, amountUnit),
            note,
            false,
            network,
          );
        } catch (error) {
          throw new Error(`Recipient ${index + 1}: ${errorMessage(error)}`, { cause: error });
        }
      });
      setPayments(parsed);
      setReviewedRequest(undefined);
      setStep('review');
      setMessage(undefined);
    } catch (error) {
      setMessage({ tone: 'error', text: errorMessage(error) });
    }
  }

  function withOptionalAmount(request: PendingPaymentRequest): PendingPaymentRequest {
    if (request.amountSat != null || !amountInput.trim()) return request;
    return {
      ...request,
      amountSat: parseManualAddressPayment(
        request.address,
        amountInputToBtcString(amountInput, amountUnit),
        request.message ?? note,
        false,
        network,
      ).amountSat,
      message: request.message ?? (note.trim() || undefined),
    };
  }

  function confirmMissingAmount() {
    try {
      const request = payments[0];
      if (payments.length !== 1 || request.amountSat != null) return;
      const payment = withOptionalAmount(request);
      if (payment.amountSat == null) throw new Error('Enter a payment amount.');
      setPayments([payment]);
      setMessage(undefined);
    } catch (error) {
      setMessage({ tone: 'error', text: errorMessage(error) });
    }
  }

  function resetDrafts() {
    setReviewedRequest(undefined);
    setAmountInput('');
    setNote('');
    setPayments([]);
  }

  return {
    composeMode,
    setComposeMode,
    payments,
    reviewedRequest,
    pasteText,
    setPasteText,
    recipients,
    updateRecipient,
    addRecipientRow,
    removeRecipientRow,
    pasteDetection,
    handleScan,
    handleEnterReview,
    handlePasteReview,
    confirmMissingAmount,
    amountInput,
    setAmountInput,
    amountUnit,
    updateAmountUnit,
    note,
    setNote,
    resetDrafts,
  };
}
