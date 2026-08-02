import { errorMessage } from '@bitcoindata/common';
import { useRef, useState } from 'react';
import { createUnsignedDemoRawTransaction } from '../../wallet/demo/transactions';
import type { useLightClientActions } from '../LightClientProvider';
import type { LightClientState, PendingPaymentRequest } from '../../wallet/types';
import type { WalletTransaction } from '@silent-payments/wallet/accounting';
import type { SendFeedback } from './types';
import type { useSendPlan } from './useSendPlan';

export function useSendBroadcast({
  state,
  actions,
  payments,
  plan,
  setStep,
  setMessage,
  onDone,
}: SendFeedback & {
  state: Pick<LightClientState, 'demo' | 'spendableUtxos'>;
  actions: ReturnType<typeof useLightClientActions>;
  payments: PendingPaymentRequest[];
  plan: ReturnType<typeof useSendPlan>;
  onDone: () => void;
}) {
  const {
    signingBusy,
    startSigning,
    createPlan,
    setSigning,
    psbtPlan,
    setPsbtPlan,
    signedTx,
    setSignedTx,
    spendFromLabelId,
  } = plan;
  const broadcastBusy = useRef(false);
  const [broadcasting, setBroadcasting] = useState(false);

  async function sendDirect() {
    if (signingBusy.current) return;
    signingBusy.current = true;
    try {
      const plan = createPlan();
      if (!plan) return;
      if (state.demo.enabled) {
        const demoTx = createUnsignedDemoRawTransaction(plan);
        recordSentTransaction(
          demoTx.txid,
          plan.feeSat,
          demoTx.rawTxHex,
          'Demo send created locally. No network broadcast was attempted.',
          plan,
        );
        setMessage({ tone: 'success', text: `Demo transaction created locally: ${demoTx.txid}` });
        onDone();
        return;
      }
      const controller = startSigning();
      setSigning(true);
      try {
        const completed = await actions.signSend(plan, controller.signal);
        controller.signal.throwIfAborted();
        setPsbtPlan(completed.plan);
        setSignedTx(completed.signed);
        setStep('ready-broadcast');
        setMessage({ tone: 'success', text: 'Signed locally and verified. Review the payment, then send.' });
      } finally {
        setSigning(false);
      }
    } catch (error) {
      setMessage({ tone: 'error', text: errorMessage(error) });
    } finally {
      signingBusy.current = false;
    }
  }

  async function broadcastSigned() {
    if (broadcastBusy.current) return;
    broadcastBusy.current = true;
    setBroadcasting(true);
    try {
      if (!signedTx || !psbtPlan) throw new Error('Scan and verify the signed PSBT first.');
      const intent = sentRecord(signedTx.txid, psbtPlan.feeSat, signedTx.rawTxHex);
      const result = await actions.broadcastSignedTransaction(psbtPlan, intent);
      setMessage({ tone: 'success', text: `Broadcast through ${result.providerName}: ${result.txid}` });
      onDone();
    } catch (error) {
      setMessage({ tone: 'error', text: errorMessage(error) });
    } finally {
      broadcastBusy.current = false;
      setBroadcasting(false);
    }
  }

  function sentRecord(
    txid: string,
    feeSat: number,
    rawTxHex?: string,
    noteOverride?: string,
    plan = psbtPlan,
  ): WalletTransaction {
    const totalSat = payments.reduce((total, entry) => total + (entry.amountSat ?? 0), 0);
    if (totalSat <= 0) throw new Error('Invalid send amount');
    const tx: WalletTransaction = {
      id: txid,
      txid,
      direction: 'sent',
      amountSat: totalSat,
      feeSat,
      dateTime: new Date().toISOString(),
      labelId: spendFromLabelId === 'all' ? (plan?.selectedUtxos[0]?.labelId ?? 1) : spendFromLabelId,
      confirmations: 0,
      rawTxHex,
      rbfChangeOutputIndex: rawTxHex && plan?.changeSat ? plan.expectedOutputs.length - 1 : undefined,
      demo: state.demo.enabled || undefined,
      note: noteOverride ?? payments[0]?.message,
    };
    return tx;
  }

  function recordSentTransaction(
    txid: string,
    feeSat: number,
    rawTxHex?: string,
    noteOverride?: string,
    plan = psbtPlan,
  ) {
    actions.addWalletTransaction(sentRecord(txid, feeSat, rawTxHex, noteOverride, plan));
    const spentIds = new Set((plan?.selectedUtxos ?? []).map((utxo) => utxo.id));
    actions.setSpendableUtxos(
      state.spendableUtxos.map((utxo) => (spentIds.has(utxo.id) ? { ...utxo, reservedByTxid: txid } : utxo)),
    );
  }

  return { sendDirect, broadcasting, broadcastSigned };
}
