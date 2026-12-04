import { isCompressedPubkeyHex, isP2trScriptHex } from 'sp-light-client-core/encoding';
import { isHash32Hex, isArray, type Untrusted } from '@bitcoindata/common';
import { int, text, optionalInt, optionalHash, only, oneOf } from './walletSnapshotChecks';
import { MAX_WALLET_RECORD_CHARS } from './walletDatabase';
import { outputNames, creationNames, derivationNames, txNames, utxoNames, type Snapshot } from './walletSnapshotTypes';

export function validateOutputRows(
  walletOutputs: readonly unknown[],
  afterAccounting: (height: number) => boolean,
): boolean {
  const ids = new Set<number>(),
    outpoints = new Set<string>();
  for (const o of walletOutputs) {
    if (
      !only(o, outputNames) ||
      !int(o.uid) ||
      o.uid > 0xffffffff ||
      ids.has(o.uid) ||
      !oneOf(o.status, ['tracked', 'spend-signal', 'confirmed-spent']) ||
      !text(o.addedAt) ||
      !optionalHash(o.reservedByTxid)
    )
      return false;
    ids.add(o.uid);
    const verified = o.verifiedThroughHeight;
    if (!optionalInt(verified) || !optionalInt(o.spendSignalHeight) || !optionalInt(o.lastSeenSpentIdHeight))
      return false;
    const c = o.confirmedOutput;
    let creationHeight: number | undefined;
    if (c) {
      if (
        !only(c, creationNames) ||
        c.tid !== o.uid ||
        !isHash32Hex(c.txid) ||
        !int(c.vout) ||
        c.vout > 65535 ||
        !int(c.valueSat) ||
        c.valueSat > 2100000000000000 ||
        !int(c.creationHeight) ||
        !isHash32Hex(c.creationBlockHash) ||
        !isP2trScriptHex(c.scriptPubKey) ||
        typeof c.coinbase !== 'boolean' ||
        !optionalHash(c.sameBlockSpendingTxid)
      )
        return false;
      const op = `${c.txid}:${c.vout}`;
      if (outpoints.has(op)) return false;
      if (verified != null && (verified < c.creationHeight || afterAccounting(verified))) return false;
      outpoints.add(op);
      creationHeight = c.creationHeight;
    } else if (o.silentPayment || verified != null) return false;
    const s = o.confirmedSpendingBlock;
    if (
      s &&
      (!only(s, ['height', 'hash', 'txid']) ||
        creationHeight === undefined ||
        !int(s.height) ||
        s.height < creationHeight ||
        !isHash32Hex(s.hash) ||
        !isHash32Hex(s.txid))
    )
      return false;
    if ((o.status === 'confirmed-spent') !== Boolean(s)) return false;
    const p = o.silentPayment;
    if (
      p &&
      (!only(p, derivationNames) ||
        !isCompressedPubkeyHex(p.scanPoint) ||
        !int(p.k) ||
        !optionalInt(p.label) ||
        typeof p.isChange !== 'boolean' ||
        !isHash32Hex(p.spendTweak) ||
        !isCompressedPubkeyHex(p.outputPublicKey))
    )
      return false;
  }
  return true;
}

/** Conflict evidence must be internally consistent before it can replace durable intent. */
export function validateConfirmedConflict(
  t: Untrusted<Snapshot['transactions'][number]>,
  afterAccounting: (height: number) => boolean,
): boolean {
  const conflict = t.confirmedConflict;
  return (
    conflict == null ||
    (only(conflict, ['height', 'hash', 'txid']) &&
      int(conflict.height) &&
      isHash32Hex(conflict.hash) &&
      isHash32Hex(conflict.txid) &&
      conflict.txid !== t.txid &&
      t.blockHeight == null &&
      Boolean(t.rawTxHex) &&
      t.source === 'scanner' &&
      !afterAccounting(conflict.height))
  );
}

export function validateTransactionRows(
  transactions: readonly unknown[],
  afterAccounting: (height: number) => boolean,
): boolean {
  const txids = new Set<string>();
  for (const t of transactions) {
    if (
      !only(t, txNames) ||
      !text(t.id) ||
      !isHash32Hex(t.txid) ||
      txids.has(t.txid) ||
      !oneOf(t.direction, ['sent', 'received']) ||
      !int(t.amountSat) ||
      !int(t.labelId) ||
      !text(t.dateTime) ||
      !optionalHash(t.blockHash) ||
      !optionalInt(t.blockHeight) ||
      ![t.feeSat, t.confirmations, t.walletInputSat, t.walletOutputSat].every(optionalInt)
    )
      return false;
    if (
      !optionalInt(t.rbfChangeOutputIndex) ||
      !optionalHash(t.replacesTxid) ||
      !optionalHash(t.replacementAttemptTxid) ||
      t.replacesTxid === t.txid ||
      t.replacementAttemptTxid === t.txid
    )
      return false;
    const relay = t.rbfIncrementalRelayFeeSatVb;
    if (relay != null && (typeof relay !== 'number' || !Number.isFinite(relay) || relay < 0.1 || relay > 10000))
      return false;
    if (
      t.rawTxHex != null &&
      (typeof t.rawTxHex !== 'string' ||
        t.rawTxHex.length > MAX_WALLET_RECORD_CHARS ||
        !/^(?:[0-9a-f]{2})+$/.test(t.rawTxHex))
    )
      return false;
    if (!validateConfirmedConflict(t, afterAccounting)) return false;
    txids.add(t.txid);
  }
  return true;
}

export function validateUtxoRows(spendableUtxos: readonly unknown[]): boolean {
  const utxos = new Set<string>();
  for (const u of spendableUtxos) {
    if (
      !only(u, utxoNames) ||
      !text(u.id) ||
      !isHash32Hex(u.txid) ||
      !int(u.vout) ||
      u.vout > 65535 ||
      !int(u.valueSat) ||
      u.valueSat > 2100000000000000 ||
      !text(u.scriptPubKey) ||
      !/^(?:[0-9a-f]{2})+$/.test(u.scriptPubKey) ||
      typeof u.confirmed !== 'boolean' ||
      !int(u.labelId) ||
      !optionalHash(u.reservedByTxid) ||
      ![u.tid, u.creationHeight, u.confirmations].every(optionalInt) ||
      !optionalHash(u.creationBlockHash) ||
      (u.source != null && !oneOf(u.source, ['scanner', 'history-import']))
    )
      return false;
    const op = `${u.txid}:${u.vout}`;
    if (utxos.has(op)) return false;
    utxos.add(op);
  }
  return true;
}

export function validateLabelRows(labelRows: readonly unknown[]): boolean {
  const labels = new Set<number>();
  for (const label of labelRows) {
    if (
      !only(label, ['id', 'path', 'createdAt', 'updatedAt']) ||
      !int(label.id) ||
      label.id < 1 ||
      label.id > 1000 ||
      labels.has(label.id) ||
      !isArray(label.path) ||
      label.path.length > 100 ||
      !label.path.every(text) ||
      !text(label.createdAt) ||
      !text(label.updatedAt)
    )
      return false;
    labels.add(label.id);
  }
  return true;
}
