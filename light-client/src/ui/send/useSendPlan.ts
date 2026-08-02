import { usePlanSession } from './usePlanSession';
import { useFeeRates } from './useFeeRates';
import { errorMessage } from '@bitcoindata/common';
import type { UnsignedPsbtPlan } from '@silent-payments/wallet/spending';
import { useMemo, useRef, useState } from 'react';
import { useLightClientActions } from '../LightClientProvider';
import type { PlanSessionState } from './usePlanSession';
import { makeDemoChangeAddress } from '../../wallet/demo/demoWallet';
import { isOpenSpendableUtxo } from '@silent-payments/wallet/accounting';
import type { LightClientState, PendingPaymentRequest } from '../../wallet/types';
import type { FeeMode } from '../sendFormModel';
import { groupUtxosByLabel } from '../sendFormModel';
import type { SendFeedback } from './types';

export function useSendPlan(
  state: PlanSessionState & Pick<LightClientState, 'demo' | 'providers' | 'tip' | 'labels'>,
  payments: PendingPaymentRequest[],
  { setStep, setMessage }: SendFeedback,
) {
  const actions = useLightClientActions();
  const [feeMode, setFeeMode] = useState<FeeMode>('slow');
  const [customFeeRate, setCustomFeeRate] = useState(5);
  const feeRates = useFeeRates(state);
  const [spendFromLabelId, setSpendFromLabelId] = useState<number | 'all'>('all');
  const [changeAddress, setChangeAddress] = useState(() => (state.demo.enabled ? makeDemoChangeAddress() : ''));
  const signingBusy = useRef(false);
  const [signing, setSigning] = useState(false);
  const feeRate = feeMode === 'custom' ? customFeeRate : feeRates[feeMode];
  const draft = useMemo(
    () => ({ payments, feeRate, spendFromLabelId, changeAddress }),
    [payments, feeRate, spendFromLabelId, changeAddress],
  );
  const [signedInput, setSignedInput] = useState<{ draft: typeof draft; text: string }>();
  const signedPsbtText = signedInput?.draft === draft ? signedInput.text : '';
  const setSignedPsbtText = (text: string) => setSignedInput({ draft, text });
  const {
    plan: psbtPlan,
    signed: signedTx,
    setPlan: setPsbtPlan,
    setSigned: setSignedTx,
    startSigning,
    reset: resetPlan,
  } = usePlanSession(state, draft);

  const spendableGroups = useMemo(
    () => groupUtxosByLabel(state.spendableUtxos, state.labels),
    [state.spendableUtxos, state.labels],
  );
  const selectedUtxos = useMemo(() => {
    if (spendFromLabelId === 'all') return state.spendableUtxos.filter(isOpenSpendableUtxo);
    return state.spendableUtxos.filter((utxo) => isOpenSpendableUtxo(utxo) && utxo.labelId === spendFromLabelId);
  }, [spendFromLabelId, state.spendableUtxos]);

  function createPlan(): UnsignedPsbtPlan | undefined {
    if (payments.length === 0) return undefined;
    const args = {
      payments,
      utxos: selectedUtxos,
      changeAddress: changeAddress.trim() || undefined,
      feeRateSatVb: feeRate,
      networkName: state.network,
    };
    const plan = actions.prepareSend(args);
    resetPlan();
    setPsbtPlan(plan);
    return plan;
  }

  function showPsbt() {
    try {
      createPlan();
      setStep('psbt');
      setMessage(undefined);
    } catch (error) {
      setMessage({ tone: 'error', text: errorMessage(error) });
    }
  }

  function handleSignedScan(value: string) {
    try {
      if (!psbtPlan) throw new Error('Create the unsigned PSBT first.');
      const completed = actions.importSignedSend(value, psbtPlan);
      setPsbtPlan(completed.plan);
      setSignedTx(completed.signed);
      setStep('ready-broadcast');
      setMessage({
        tone: 'success',
        text: 'Signed transaction verified against the original payment and selected coins.',
      });
    } catch (error) {
      setMessage({ tone: 'error', text: errorMessage(error) });
    }
  }

  return {
    feeMode,
    setFeeMode,
    feeRates,
    customFeeRate,
    setCustomFeeRate,
    spendFromLabelId,
    setSpendFromLabelId,
    spendableGroups,
    feeRate,
    changeAddress,
    setChangeAddress,
    signing,
    setSigning,
    signingBusy,
    startSigning,
    createPlan,
    showPsbt,
    psbtPlan,
    setPsbtPlan,
    signedTx,
    setSignedTx,
    signedPsbtText,
    setSignedPsbtText,
    handleSignedScan,
    resetPlan,
  };
}
