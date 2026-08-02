import { usePlanSession } from '../send/usePlanSession';
import { errorMessage } from '@bitcoindata/common';
import { type UnsignedPsbtPlan } from '@silent-payments/wallet/spending';
import { useMemo, useRef, useState } from 'react';
import type { WalletTransaction } from '@silent-payments/wallet/accounting';
import { useLightClientActions, useLightClientSelector } from '../LightClientProvider';
import { createDemoRbfReplacementFromRawTx } from '../../wallet/demo/transactions';
import { shortHash } from '../../utils/format';

export function useReplacement(selectedTransaction: WalletTransaction | undefined, onBack: () => void) {
  const state = {
    walletKey: useLightClientSelector((s) => s.walletKey),
    network: useLightClientSelector((s) => s.network),
    connectionRevision: useLightClientSelector((s) => s.connectionRevision),
    walletAccountingHead: useLightClientSelector((s) => s.walletAccountingHead),
    reorgPending: useLightClientSelector((s) => s.reorgPending),
    spendableUtxos: useLightClientSelector((s) => s.spendableUtxos),
    transactions: useLightClientSelector((s) => s.transactions),
    tip: useLightClientSelector((s) => s.tip),
    archiveIdentity: useLightClientSelector((s) => s.archiveIdentity),
    wallet: useLightClientSelector((s) => s.wallet),
    demo: useLightClientSelector((s) => s.demo),
    labels: useLightClientSelector((s) => s.labels),
    mempoolLifecycle: useLightClientSelector((s) => s.mempoolLifecycle),
    minimumConfirmations: useLightClientSelector((s) => s.minimumConfirmations),
  };
  const actions = useLightClientActions();
  const transaction = state.transactions.find((t) => t.txid === selectedTransaction?.txid) ?? selectedTransaction;
  const busyRef = useRef(false);
  const [busy, setBusy] = useState(false);
  const [extraFeeSat, setExtraFeeSat] = useState('500');
  const [relayRate, setRelayRate] = useState('1');
  const transactionId = transaction?.txid;
  const draft = useMemo(() => ({ extraFeeSat, relayRate, transactionId }), [extraFeeSat, relayRate, transactionId]);
  const { plan, signed, setPlan, setSigned, startSigning, reset } = usePlanSession(state, draft, true);
  const [signedInput, setSignedInput] = useState<{ draft: typeof draft; text: string }>();
  const signedPsbt = signedInput?.draft === draft ? signedInput.text : '';
  const setSignedPsbt = (text: string) => setSignedInput({ draft, text });
  const [rbfMessage, setRbfMessage] = useState<{ tone: 'error' | 'success' | 'info'; text: string }>();
  const canRbf =
    !!transaction &&
    !state.reorgPending &&
    transaction.direction === 'sent' &&
    !transaction.confirmedConflict &&
    transaction.blockHeight == null &&
    (transaction.confirmations ?? 0) === 0 &&
    !transaction.replacementAttemptTxid;
  const retry = !!signed && state.transactions.some((t) => t.txid === signed.txid && t.rawTxHex === signed.rawTxHex);
  function showRbfError(error: unknown) {
    setRbfMessage({ tone: 'error', text: errorMessage(error) });
  }
  function newPlan(): UnsignedPsbtPlan {
    if (!transaction || !canRbf) throw new Error('This send cannot be replaced now');
    const next = actions.prepareReplacement(transaction.txid, Number(extraFeeSat), Number(relayRate));
    reset();
    setPlan(next);
    return next;
  }
  async function prepareLocal() {
    if (busyRef.current || !transaction) return;
    busyRef.current = true;
    setBusy(true);
    try {
      if (transaction.demo) {
        if (!transaction.rawTxHex || transaction.rbfChangeOutputIndex == null)
          throw new Error('Demo change metadata is missing');
        const replacement = createDemoRbfReplacementFromRawTx(
          transaction.rawTxHex,
          transaction.rbfChangeOutputIndex,
          Number(extraFeeSat),
        );
        actions.addWalletTransaction({
          ...transaction,
          id: replacement.txid,
          txid: replacement.txid,
          feeSat: (transaction.feeSat ?? 0) + replacement.feeDeltaSat,
          rawTxHex: replacement.rawTxHex,
          dateTime: new Date().toISOString(),
          note: `Demo RBF preview for ${shortHash(transaction.txid)}. No network broadcast was attempted.`,
        });
        setRbfMessage({ tone: 'success', text: `Demo replacement created locally: ${replacement.txid}` });
        return;
      }
      const next = newPlan(),
        abort = startSigning();
      const signed = await actions.signReplacement(next, abort.signal);
      abort.signal.throwIfAborted();
      setSigned(signed);
      setRbfMessage({
        tone: 'success',
        text: 'Replacement signed and verified. Review the fee and change, then send.',
      });
    } catch (error) {
      showRbfError(error);
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }
  function exportPsbt() {
    try {
      newPlan();
      setRbfMessage({
        tone: 'info',
        text: 'Sign this replacement PSBT with an offline signer, then paste the signed result.',
      });
    } catch (error) {
      showRbfError(error);
    }
  }
  function resumeSaved() {
    try {
      if (!transaction?.rawTxHex) throw new Error('Saved raw replacement is missing');
      const next = actions.restoreReplacement(transaction.txid);
      reset();
      setPlan(next);
      setSigned({ rawTxHex: transaction.rawTxHex, txid: transaction.txid });
      setRbfMessage({ tone: 'info', text: 'Saved replacement rechecked. Sending will retry these exact bytes.' });
    } catch (error) {
      showRbfError(error);
    }
  }
  function importSigned() {
    try {
      if (!plan) throw new Error('Create the replacement PSBT first');
      const result = actions.importSignedReplacement(signedPsbt, plan);
      setPlan(result.plan);
      setSigned({ rawTxHex: result.rawTxHex, txid: result.txid });
      setRbfMessage({ tone: 'success', text: 'Offline replacement verified. Review, then send.' });
    } catch (error) {
      showRbfError(error);
    }
  }
  async function sendReplacement() {
    if (busyRef.current || !transaction) return;
    busyRef.current = true;
    setBusy(true);
    try {
      if (!signed || !plan || !state.tip || !state.archiveIdentity || transaction.demo)
        throw new Error('Prepare a verified real replacement first');
      const result = await actions.broadcastSignedReplacement(plan, signed);
      setRbfMessage({
        tone: 'success',
        text: `Replacement broadcast through ${result.providerName}: ${result.txid}. Confirmation is still pending.`,
      });
      onBack();
    } catch (error) {
      showRbfError(error);
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }
  return {
    state,
    transaction,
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
  };
}
