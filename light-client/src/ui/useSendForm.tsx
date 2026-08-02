import { useState } from 'react';
import { useLightClientActions, useLightClientSelector } from './LightClientProvider';
import type { SendStep } from './sendFormModel';
import type { SendMessage } from './send/types';
import { useRecipientDrafts } from './send/useRecipientDrafts';
import { useSendPlan } from './send/useSendPlan';
import { useSendBroadcast } from './send/useSendBroadcast';

export function useSendForm(onDone: () => void) {
  const state = {
    walletKey: useLightClientSelector((s) => s.walletKey),
    network: useLightClientSelector((s) => s.network),
    connectionRevision: useLightClientSelector((s) => s.connectionRevision),
    walletAccountingHead: useLightClientSelector((s) => s.walletAccountingHead),
    reorgPending: useLightClientSelector((s) => s.reorgPending),
    spendableUtxos: useLightClientSelector((s) => s.spendableUtxos),
    transactions: useLightClientSelector((s) => s.transactions),
    demo: useLightClientSelector((s) => s.demo),
    providers: useLightClientSelector((s) => s.providers),
    tip: useLightClientSelector((s) => s.tip),
    labels: useLightClientSelector((s) => s.labels),
    addressBook: useLightClientSelector((s) => s.addressBook),
  };
  const actions = useLightClientActions();
  const [step, setStep] = useState<SendStep>('compose');
  const [message, setMessage] = useState<SendMessage>();
  const feedback = { setStep, setMessage };
  const drafts = useRecipientDrafts(state.network, feedback);
  const plan = useSendPlan(state, drafts.payments, feedback);
  const broadcast = useSendBroadcast({ state, actions, payments: drafts.payments, plan, ...feedback, onDone });

  function startOver() {
    plan.resetPlan();
    drafts.resetDrafts();
    setStep('compose');
  }

  const paymentOptions = {
    amountInput: drafts.amountInput,
    setAmountInput: drafts.setAmountInput,
    amountUnit: drafts.amountUnit,
    setAmountUnit: drafts.updateAmountUnit,
    note: drafts.note,
    setNote: drafts.setNote,
    feeMode: plan.feeMode,
    setFeeMode: plan.setFeeMode,
    feeRates: plan.feeRates,
    customFeeRate: plan.customFeeRate,
    setCustomFeeRate: plan.setCustomFeeRate,
    spendFromLabelId: plan.spendFromLabelId,
    setSpendFromLabelId: plan.setSpendFromLabelId,
    spendableGroups: plan.spendableGroups,
  };
  return {
    state,
    step,
    setStep,
    composeMode: drafts.composeMode,
    setComposeMode: drafts.setComposeMode,
    payments: drafts.payments,
    reviewedRequest: drafts.reviewedRequest,
    pasteText: drafts.pasteText,
    setPasteText: drafts.setPasteText,
    recipients: drafts.recipients,
    updateRecipient: drafts.updateRecipient,
    addRecipientRow: drafts.addRecipientRow,
    removeRecipientRow: drafts.removeRecipientRow,
    pasteDetection: drafts.pasteDetection,
    handleScan: drafts.handleScan,
    handleEnterReview: drafts.handleEnterReview,
    handlePasteReview: drafts.handlePasteReview,
    confirmMissingAmount: drafts.confirmMissingAmount,
    paymentOptions,
    feeRate: plan.feeRate,
    changeAddress: plan.changeAddress,
    setChangeAddress: plan.setChangeAddress,
    signing: plan.signing,
    showPsbt: plan.showPsbt,
    sendDirect: broadcast.sendDirect,
    startOver,
    psbtPlan: plan.psbtPlan,
    signedPsbtText: plan.signedPsbtText,
    setSignedPsbtText: plan.setSignedPsbtText,
    handleSignedScan: plan.handleSignedScan,
    broadcasting: broadcast.broadcasting,
    broadcastSigned: broadcast.broadcastSigned,
    message,
  };
}

export type SendForm = ReturnType<typeof useSendForm>;
