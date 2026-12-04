import { asRecord, hasOnlyKeys } from '@bitcoindata/common';
import { progressScope } from './persistence';
import { MAX_WALLET_RECORD_CHARS } from './walletDatabase';
import {
  MAX_ROWS,
  PROFILE_FIELDS,
  outputNames,
  creationNames,
  derivationNames,
  txNames,
  utxoNames,
  type Snapshot,
} from './walletSnapshotTypes';
import { validateWalletSnapshot, validateSnapshotTree, validHeaderVerification } from './walletSnapshotValidation';
import type { LightClientState } from '../wallet/types';
import { validateConfirmedConflict } from './walletSnapshotRows';

export const fields = (value: object, names: string[]) =>
  Object.fromEntries(names.filter((n) => n in value).map((n) => [n, (value as Record<string, unknown>)[n]]));
/** Explicit public projection; no keys, credentials or arbitrary state fields. */
export function encodeWalletSnapshot(state: LightClientState): string {
  if (!state.archiveIdentity || state.progressScope !== progressScope(state.archiveIdentity, state.walletKey))
    throw new Error('Unbound wallet scope');
  if (
    [state.walletOutputs, state.transactions, state.spendableUtxos, state.labels].some((rows) => rows.length > MAX_ROWS)
  )
    throw new Error('Wallet row limit exceeded');
  if ((state.recovery?.reservations.length ?? 0) > 64 || (state.reorgPending?.reservations.length ?? 0) > MAX_ROWS)
    throw new Error('Wallet reservation limit exceeded');
  const head = state.walletAccountingHead;
  const afterAccounting = (height: number) => (head ? height > head.height : height >= state.settings.startHeight);
  const data: Snapshot = {
    recovery:
      state.recovery &&
      ({
        mode: state.recovery.mode,
        birthday: state.recovery.birthday && fields(state.recovery.birthday, ['height', 'hash']),
        reservations: state.recovery.reservations.map((r) => [r[0], r[1]]),
      } as unknown as Snapshot['recovery']),
    local: fields(
      state.local,
      'lastHeight lastBlockHash totalBlocks totalCandidateOutputs totalTweaks totalSpentIds totalPayloadBytes'.split(
        ' ',
      ),
    ) as unknown as Snapshot['local'],
    walletOutputs: state.walletOutputs.map((o) => ({
      ...fields(o, outputNames),
      confirmedOutput: o.confirmedOutput && fields(o.confirmedOutput, creationNames),
      silentPayment: o.silentPayment && fields(o.silentPayment, derivationNames),
      confirmedSpendingBlock: o.confirmedSpendingBlock && fields(o.confirmedSpendingBlock, ['height', 'hash', 'txid']),
    })) as unknown as Snapshot['walletOutputs'],
    transactions: state.transactions
      .filter((t) => !t.demo)
      .map((t) => {
        if (!validateConfirmedConflict(t, afterAccounting)) throw new Error('Invalid confirmed conflict');
        return fields(t, txNames);
      }) as unknown as Snapshot['transactions'],
    spendableUtxos: state.spendableUtxos
      .filter((u) => u.source !== 'demo')
      .map((u) => fields(u, utxoNames)) as unknown as Snapshot['spendableUtxos'],
    wallet: fields(state.wallet, [
      'setupComplete',
      'setupKind',
      'selectedFiat',
      'fiatRatePerBtc',
      'lastOnlineHeight',
      'lastOnlineAt',
      'importedHistory',
    ]) as unknown as Snapshot['wallet'],
    labels: state.labels.map((l) =>
      fields(l, ['id', 'path', 'createdAt', 'updatedAt']),
    ) as unknown as Snapshot['labels'],
    headerCheckpoint:
      state.headerCheckpoint &&
      (fields(state.headerCheckpoint, ['height', 'hash', 'work']) as unknown as Snapshot['headerCheckpoint']),
    trustedAnchor: state.trustedAnchor,
    headerVerification: state.headerVerification,
    walletUndo: state.walletUndo,
    sampledHeaderDisagreement: state.sampledHeaderDisagreement,
    walletAccountingHead:
      state.walletAccountingHead &&
      (fields(state.walletAccountingHead, [
        'height',
        'hash',
        'nextTid',
      ]) as unknown as Snapshot['walletAccountingHead']),
    reorgPending:
      state.reorgPending &&
      ({
        ...fields(state.reorgPending, ['ancestor', 'height', 'hash']),
        reservations: state.reorgPending.reservations.map((r) => [r[0], r[1]]),
      } as unknown as Snapshot['reorgPending']),
    settings: fields(state.settings, ['startHeight', 'rangeCount', 'rescanHeight']) as unknown as Snapshot['settings'],
    profile: fields(state.profile, PROFILE_FIELDS) as unknown as Snapshot['profile'],
  };
  // Retain the public-tree/secret guard; full domain row validation belongs on decode.
  if (!validateSnapshotTree(data) || !validHeaderVerification(state.archiveIdentity.network, data))
    throw new Error('Invalid or oversized wallet snapshot');
  const raw = JSON.stringify({ scope: state.progressScope, data });
  if (raw.length > MAX_WALLET_RECORD_CHARS) throw new Error('Wallet record limit exceeded');
  return raw;
}

export function decodeWalletSnapshot(scope: string, raw?: string): Snapshot | undefined {
  if (!raw || raw.length > MAX_WALLET_RECORD_CHARS) return;
  try {
    const value = asRecord(JSON.parse(raw));
    if (
      !value ||
      !hasOnlyKeys(value, ['scope', 'data']) ||
      value.scope !== scope ||
      !validateWalletSnapshot(value.data)
    )
      return;
    return value.data;
  } catch {
    return;
  }
}
