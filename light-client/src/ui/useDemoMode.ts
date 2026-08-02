import { useState } from 'react';
import { errorMessage } from '@bitcoindata/common';
import { buildDemoWalletData } from '../wallet/demo/demoWallet';
import { useLightClientActions, useLightClientSelector } from './LightClientProvider';
import { enabledProviders } from '../settings/providerState';

export function useDemoMode(onEnabled?: () => void) {
  const providers = useLightClientSelector((s) => s.providers);
  const actions = useLightClientActions();
  const [demoBusy, setDemoBusy] = useState(false);
  const [demoMessage, setDemoMessage] = useState<string>();

  async function enableDemoMode() {
    setDemoBusy(true);
    setDemoMessage(undefined);
    try {
      const blockProviders = enabledProviders(providers.blockProviders, providers.activeBlockProviderId);
      const demoData = await buildDemoWalletData(blockProviders);
      actions.setDemoMode(true, demoData);
      if (onEnabled) onEnabled();
      else
        setDemoMessage(
          `Demo mode enabled with ${demoData.transactions.length} transactions and ${demoData.spendableUtxos.length} fake spendable outputs.`,
        );
    } catch (error) {
      setDemoMessage(errorMessage(error));
    } finally {
      setDemoBusy(false);
    }
  }
  return { demoBusy, demoMessage, enableDemoMode };
}
