import { HeaderVerificationSettings } from './HeaderVerificationSettings';
import { TrustedAnchorCard } from './TrustedAnchorCard';
import { useDemoMode } from './useDemoMode';
import { useState } from 'react';
import { KeySaveStep, UnlockStoredKeyCard } from './KeyStorageSteps';
import { useStoredKey } from './useStoredKey';
import type { WalletSetupKind } from '../wallet/types';
import type { WalletKeyMaterial } from '../wallet/keys/walletKeys';
import { useLightClientActions, useLightClientSelector } from './LightClientProvider';
import { Card, PrimaryButton } from './ui';
import {
  ChoiceButton,
  GenerateCard,
  WatchOnlyCard,
  DescriptorCard,
  HistoryImportCard,
  CutthroughChoice,
  OfflineDateStep,
} from './OnboardingCards';

interface OnboardingFlowProps {
  onComplete: () => void;
  onImport: () => void;
}

type OnboardingChoice = 'generate' | 'watch-only' | 'descriptor' | 'history';

function useOnboarding(onComplete: () => void) {
  const startHeight = useLightClientSelector((s) => s.settings.startHeight);
  const actions = useLightClientActions();
  const [choice, setChoice] = useState<OnboardingChoice>();
  const [pendingKey, setPendingKey] = useState<WalletKeyMaterial>();
  const [needsCutthroughChoice, setNeedsCutthroughChoice] = useState(false);
  const [keySavePrompt, setKeySavePrompt] = useState<{ keyMaterial: WalletKeyMaterial; setupKind: WalletSetupKind }>();
  const storedKeyInfo = useStoredKey();
  const [needsOfflineDate, setNeedsOfflineDate] = useState(false);
  const { demoBusy, demoMessage, enableDemoMode } = useDemoMode(onComplete);

  function completeGenerated(keyMaterial: WalletKeyMaterial) {
    actions.setWalletKey(keyMaterial);
    setKeySavePrompt({ keyMaterial, setupKind: 'generated' });
  }

  function finishKeySave(setupKind: WalletSetupKind) {
    actions.completeWalletSetup({
      setupKind,
      importedHistory: false,
      ...(setupKind === 'generated' ? { balanceSat: 0 } : {}),
    });
    setKeySavePrompt(undefined);
    setPendingKey(undefined);
    onComplete();
  }

  function continueWithImportedKey(keyMaterial: WalletKeyMaterial) {
    actions.setWalletKey(keyMaterial);
    setPendingKey(keyMaterial);
    setNeedsCutthroughChoice(true);
  }

  function finishCutthrough(applyCutthrough: boolean) {
    if (applyCutthrough) {
      actions.setProfile({ cutthrough: true, cutthroughStart: startHeight });
    } else {
      actions.setProfile({ cutthrough: false, cutthroughStart: undefined });
    }
    setNeedsCutthroughChoice(false);
    if (pendingKey) {
      setKeySavePrompt({ keyMaterial: pendingKey, setupKind: choice === 'descriptor' ? 'descriptor' : 'watch-only' });
      return;
    }
    actions.completeWalletSetup({
      setupKind: choice === 'descriptor' ? 'descriptor' : 'watch-only',
      importedHistory: false,
    });
    onComplete();
  }

  function completeHistoryImport() {
    actions.completeWalletSetup({ setupKind: 'history-import', importedHistory: true });
    onComplete();
  }

  return {
    actions,
    choice,
    setChoice,
    pendingKey,
    needsCutthroughChoice,
    setNeedsCutthroughChoice,
    keySavePrompt,
    storedKeyInfo,
    needsOfflineDate,
    setNeedsOfflineDate,
    demoBusy,
    demoMessage,
    enableDemoMode,
    completeGenerated,
    finishKeySave,
    continueWithImportedKey,
    finishCutthrough,
    completeHistoryImport,
  };
}

export function OnboardingFlow({ onComplete, onImport }: OnboardingFlowProps) {
  const {
    actions,
    choice,
    setChoice,
    pendingKey,
    needsCutthroughChoice,
    setNeedsCutthroughChoice,
    keySavePrompt,
    storedKeyInfo,
    needsOfflineDate,
    setNeedsOfflineDate,
    demoBusy,
    demoMessage,
    enableDemoMode,
    completeGenerated,
    finishKeySave,
    continueWithImportedKey,
    finishCutthrough,
    completeHistoryImport,
  } = useOnboarding(onComplete);
  const fullHeaderVerification = useLightClientSelector((s) => s.appSettings.fullHeaderVerification);
  if (keySavePrompt) {
    return (
      <KeySaveStep
        keyMaterial={keySavePrompt.keyMaterial}
        setupKind={keySavePrompt.setupKind}
        onDone={() => finishKeySave(keySavePrompt.setupKind)}
      />
    );
  }

  if (needsCutthroughChoice && pendingKey) {
    return (
      <CutthroughChoice
        keyMaterial={pendingKey}
        onBack={() => setNeedsCutthroughChoice(false)}
        onContinue={finishCutthrough}
      />
    );
  }

  if (needsOfflineDate) {
    return <OfflineDateStep onBack={() => setNeedsOfflineDate(false)} onContinue={completeHistoryImport} />;
  }

  return (
    <div className="space-y-5">
      {storedKeyInfo ? (
        <UnlockStoredKeyCard
          info={storedKeyInfo}
          onUnlocked={(material, info) => {
            actions.setWalletKey(material);
            actions.completeWalletSetup({
              setupKind: info.setupKind ?? (material.mode === 'full-private' ? 'generated' : 'watch-only'),
              importedHistory: false,
            });
            onComplete();
          }}
        />
      ) : null}
      <HeaderVerificationSettings />
      {fullHeaderVerification && <TrustedAnchorCard />}
      <Card
        title="Start wallet setup"
        subtitle="Choose the key/import flow first. Sync and wallet screens appear after setup."
      >
        <div className="grid gap-3 md:grid-cols-2">
          <ChoiceButton
            active={choice === 'generate'}
            title="Generate Silent Payment address"
            badge="1.a"
            description="Create a new private scan key and private spend key, then immediately download a backup."
            onClick={() => setChoice('generate')}
          />
          <ChoiceButton
            active={choice === 'watch-only'}
            title="Watch-only scan wallet"
            badge="1.b"
            description="Import private scan key plus public spend key. Show balances; signing can happen elsewhere."
            onClick={() => setChoice('watch-only')}
          />
          <ChoiceButton
            active={choice === 'descriptor'}
            title="Import backup or SP descriptor"
            badge="1.c"
            description="Paste a generated backup, encrypted backup, BIP392-style sp(...) descriptor, or private scan/private spend key material."
            onClick={() => setChoice('descriptor')}
          />
          <ChoiceButton
            active={choice === 'history'}
            title="Import existing wallet history"
            badge="1.d"
            description="Import a wallet backup containing labels, scanned UTXOs/history, and optionally last online height."
            onClick={() => setChoice('history')}
          />
        </div>
      </Card>

      <Card
        title="Demo mode"
        subtitle="Explore our browser-based protocol demonstration with example balances and transactions."
      >
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <p className="text-sm text-slate-400">
            No real keys are needed. Demo data can fetch a few public transactions from your Esplora provider and falls
            back to local examples.
          </p>
          <PrimaryButton disabled={demoBusy} onClick={() => void enableDemoMode()}>
            Enable demo mode
          </PrimaryButton>
        </div>
        {demoMessage ? <p className="mt-3 text-sm text-rose-200">{demoMessage}</p> : null}
      </Card>

      {choice === 'generate' ? <GenerateCard onGenerated={completeGenerated} /> : null}
      {choice === 'watch-only' ? <WatchOnlyCard onLoaded={continueWithImportedKey} /> : null}
      {choice === 'descriptor' ? <DescriptorCard onLoaded={continueWithImportedKey} /> : null}
      {choice === 'history' ? (
        <HistoryImportCard
          onImported={(requiresDate) => {
            if (requiresDate) setNeedsOfflineDate(true);
            else completeHistoryImport();
          }}
          onOpenImportPage={onImport}
        />
      ) : null}
    </div>
  );
}
