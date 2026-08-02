import { CLIENT_REORG_DEPTH } from 'sp-light-client/resources';
import { isHash32Hex, isArray } from '@bitcoindata/common';
import { restoreWalletHeaders } from '../sync/headerVerificationState';

import { walletAnchor, validateAnchor } from '../settings/trustedAnchor';
import { validBirthday } from '../sync/recoveryPlan';
import { MAX_WALLET_RECORD_CHARS } from './walletDatabase';
import { MAX_ROWS, PROFILE_FIELDS, type Snapshot } from './walletSnapshotTypes';
import { int, text, optionalInt, optionalHash, only, rows, pair, hex, oneOf } from './walletSnapshotChecks';
import { validateOutputRows, validateTransactionRows, validateUtxoRows, validateLabelRows } from './walletSnapshotRows';
import type { LightClientState } from '../wallet/types';

export function validateSnapshotTree(value: unknown): boolean {
  // Bounded strings/tree and explicit secret exclusion also protect reads of altered records.
  let chars = 0,
    nodes = 0;
  const visit = (v: unknown, depth = 0): boolean => {
    if (depth > 12 || ++nodes > 500_000) return false;
    if (typeof v === 'string') {
      chars += v.length;
      return chars <= MAX_WALLET_RECORD_CHARS && v.length <= (depth <= 4 ? MAX_WALLET_RECORD_CHARS : 4096);
    }
    if (!v || typeof v !== 'object') return typeof v !== 'number' || Number.isFinite(v);
    return Object.entries(v).every(
      ([k, x]) => !/private|descriptor|apiKey|__proto__|constructor|prototype/i.test(k) && visit(x, depth + 1),
    );
  };
  return visit(value);
}

function validateWalletMetadata(d: Record<string, unknown>): boolean {
  const recovery = d.recovery;
  if (
    recovery &&
    (!only(recovery, ['mode', 'birthday', 'reservations']) ||
      !oneOf(recovery.mode, ['full', 'birthday', 'offline-gap']) ||
      !validBirthday(recovery.birthday) ||
      (recovery.birthday && !only(recovery.birthday, ['height', 'hash'])) ||
      (recovery.mode === 'birthday' && !recovery.birthday) ||
      !isArray(recovery.reservations) ||
      recovery.reservations.length > 64 ||
      !recovery.reservations.every(pair))
  )
    return false;
  const w = d.wallet;
  if (
    !only(w, [
      'setupComplete',
      'setupKind',
      'selectedFiat',
      'fiatRatePerBtc',
      'lastOnlineHeight',
      'lastOnlineAt',
      'importedHistory',
    ]) ||
    typeof w.setupComplete !== 'boolean' ||
    typeof w.importedHistory !== 'boolean' ||
    !oneOf(w.selectedFiat, ['EUR', 'USD', 'GBP', 'CHF']) ||
    typeof w.fiatRatePerBtc !== 'number' ||
    !Number.isFinite(w.fiatRatePerBtc) ||
    w.fiatRatePerBtc < 0 ||
    !optionalInt(w.lastOnlineHeight) ||
    (w.lastOnlineAt != null && !text(w.lastOnlineAt)) ||
    (w.setupKind != null && !oneOf(w.setupKind, ['generated', 'watch-only', 'descriptor', 'history-import']))
  )
    return false;
  return true;
}

export function validateWalletSnapshot(value: unknown): value is Snapshot {
  try {
    const d = value;
    if (
      !only(d, [
        'local',
        'walletOutputs',
        'transactions',
        'spendableUtxos',
        'labels',
        'walletAccountingHead',
        'reorgPending',
        'settings',
        'profile',
        'headerCheckpoint',
        'trustedAnchor',
        'headerVerification',
        'walletUndo',
        'sampledHeaderDisagreement',
        'wallet',
        'recovery',
      ]) ||
      !validateSnapshotTree(d) ||
      (d.sampledHeaderDisagreement !== undefined && !text(d.sampledHeaderDisagreement))
    )
      return false;
    const l = d.local;
    if (
      !only(
        l,
        'lastHeight lastBlockHash totalBlocks totalCandidateOutputs totalTweaks totalSpentIds totalPayloadBytes'.split(
          ' ',
        ),
      )
    )
      return false;
    const walletOutputs = rows(d.walletOutputs),
      transactions = rows(d.transactions),
      spendableUtxos = rows(d.spendableUtxos),
      labelRows = rows(d.labels);
    if (!walletOutputs || !transactions || !spendableUtxos || !labelRows) return false;
    if (
      !['totalBlocks', 'totalCandidateOutputs', 'totalTweaks', 'totalSpentIds', 'totalPayloadBytes'].every((k) =>
        int(l[k]),
      )
    )
      return false;
    if (
      !optionalInt(l.lastHeight) ||
      !optionalHash(l.lastBlockHash) ||
      (l.lastHeight == null) !== (l.lastBlockHash == null)
    )
      return false;
    if (l.lastHeight == null && l.totalBlocks !== 0) return false;

    const settings = d.settings,
      profile = d.profile;
    if (
      !only(settings, ['startHeight', 'rangeCount', 'rescanHeight']) ||
      !int(settings.startHeight) ||
      !int(settings.rescanHeight) ||
      !int(settings.rangeCount) ||
      settings.rangeCount < 1 ||
      settings.rangeCount > 1000
    )
      return false;
    if (
      !only(profile, PROFILE_FIELDS) ||
      typeof profile.fullOutputKeys !== 'boolean' ||
      typeof profile.cutthrough !== 'boolean' ||
      !optionalInt(profile.cutthroughStart)
    )
      return false;

    if (!validateWalletMetadata(d)) return false;

    const anchor = d.trustedAnchor;
    if (
      anchor !== undefined &&
      (!only(anchor, ['height', 'hash', 'bits', 'periodStartTime', 'work']) ||
        !int(anchor.height) ||
        !isHash32Hex(anchor.hash) ||
        !int(anchor.bits) ||
        !int(anchor.periodStartTime) ||
        !hex(anchor.work, /^[1-9a-f][0-9a-f]{0,63}$/))
    )
      return false;
    const checkpoint = d.headerCheckpoint;
    let verifiedCheckpoint: { height: number; hash: string } | undefined;
    if (checkpoint) {
      if (
        !only(checkpoint, ['height', 'hash', 'work']) ||
        !int(checkpoint.height) ||
        !isHash32Hex(checkpoint.hash) ||
        (checkpoint.work !== undefined && !hex(checkpoint.work, /^[1-9a-f][0-9a-f]{0,255}$/))
      )
        return false;
      verifiedCheckpoint = { height: checkpoint.height, hash: checkpoint.hash };
    }
    const h = d.walletAccountingHead;
    let head: { height: number; hash: string } | undefined;
    if (h) {
      if (
        !only(h, ['height', 'hash', 'nextTid']) ||
        !int(h.height) ||
        !isHash32Hex(h.hash) ||
        !int(h.nextTid) ||
        h.nextTid > 0xffffffff ||
        h.height !== l.lastHeight ||
        h.hash !== l.lastBlockHash
      )
        return false;
      if (
        !verifiedCheckpoint ||
        verifiedCheckpoint.height < h.height ||
        (verifiedCheckpoint.height === h.height && verifiedCheckpoint.hash !== h.hash)
      )
        return false;
      head = { height: h.height, hash: h.hash };
    }
    const startHeight = settings.startHeight;
    const afterAccounting = (height: number) => (head ? height > head.height : height >= startHeight);

    if (!validateOutputRows(walletOutputs, afterAccounting)) return false;
    if (!validateTransactionRows(transactions, afterAccounting)) return false;
    if (!validateUtxoRows(spendableUtxos)) return false;
    if (!validateLabelRows(labelRows)) return false;
    const r = d.reorgPending;
    if (
      r &&
      (!only(r, ['ancestor', 'height', 'hash', 'reservations']) ||
        !int(r.ancestor) ||
        !int(r.height) ||
        r.ancestor > r.height ||
        !isHash32Hex(r.hash) ||
        !isArray(r.reservations) ||
        r.reservations.length > MAX_ROWS ||
        !r.reservations.every(pair))
    )
      return false;
    return true;
  } catch {
    return false;
  }
}

/** Local database contents are trusted as a checkpoint, not a remote proof. */
export function validHeaderVerification(network: LightClientState['network'], data: Snapshot): boolean {
  try {
    const trusted = walletAnchor({ network, trustedAnchor: data.trustedAnchor });
    if (data.trustedAnchor || data.headerVerification) validateAnchor(network, trusted);
    const chain = restoreWalletHeaders({
      network,
      trustedAnchor: trusted,
      headerVerification: data.headerVerification,
    });
    if (data.local.lastHeight == null) return !data.walletAccountingHead && !data.walletUndo?.length;
    if (chain && (chain.height !== data.local.lastHeight || chain.hashAt(chain.height) !== data.local.lastBlockHash))
      return false;
    const undo = data.walletUndo ?? [];
    if (!Array.isArray(undo) || undo.length > CLIENT_REORG_DEPTH) return false;
    for (const [i, entry] of undo.entries()) {
      if (
        !only(entry, ['head', 'local']) ||
        !only(entry.head, ['height', 'hash', 'nextTid']) ||
        !int(entry.head.height) ||
        !int(entry.head.nextTid) ||
        entry.head.nextTid > 0xffffffff ||
        entry.head.height !== data.local.lastHeight - undo.length + i ||
        !isHash32Hex(entry.head.hash) ||
        (chain && chain.hashAt(entry.head.height) !== entry.head.hash) ||
        !only(entry.local, [
          'lastHeight',
          'lastBlockHash',
          'totalBlocks',
          'totalCandidateOutputs',
          'totalTweaks',
          'totalSpentIds',
          'totalPayloadBytes',
        ]) ||
        entry.local.lastHeight !== entry.head.height ||
        entry.local.lastBlockHash !== entry.head.hash ||
        !(['totalBlocks', 'totalCandidateOutputs', 'totalTweaks', 'totalSpentIds', 'totalPayloadBytes'] as const).every(
          (key) => int(entry.local[key]),
        )
      )
        return false;
    }
    return true;
  } catch {
    return false;
  }
}
