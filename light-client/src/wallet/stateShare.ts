import { ProcessingBudget } from 'sp-light-client/resources';
import { archiveKey, type ArchiveIdentity } from 'sp-light-client/client';
import { isCompressedPubkeyHex } from 'sp-light-client-core/encoding';
import {
  isHash32Hex,
  bytesToHex,
  asRecord,
  hasOnlyKeys,
  isArray,
  isNonNegativeInteger as integer,
  type Untrusted,
} from '@bitcoindata/common';
import { taggedHash } from 'sp-light-client-core/hash';
import { collectReservations } from '@silent-payments/wallet/accounting';
import { reconcileWalletAccounting } from '@silent-payments/wallet/accounting';
import { rescanFromHeight } from '../sync/syncState';
import { validBirthday, type RecoveryPlan } from '../sync/recoveryPlan';
import type { LightClientState } from './types';
export const SHARE_BYTES = 16_384;
const SHARE_FRAMES = 32,
  FRAME_CHARS = 700;
export interface StateShare {
  format: 'sp-public-state';
  archive: ArchiveIdentity;
  identity: [string, string];
  birthday?: RecoveryPlan['birthday'];
  labels?: { id: number; path: string[] }[];
  reservations?: [string, string][];
  /** Advisory only. Never imported as a local scan cursor. */
  checkpoint?: { height: number; hash: string };
}
const op = (v: unknown): v is string =>
  typeof v === 'string' && /^[0-9a-f]{64}:(0|[1-9][0-9]{0,4})$/.test(v) && Number(v.split(':')[1]) <= 65535;
export function parseStateShare(text: string): StateShare {
  if (typeof text !== 'string' || text.length > SHARE_BYTES || new TextEncoder().encode(text).length > SHARE_BYTES)
    throw new Error('shared state exceeds byte limit');
  const d: Untrusted<StateShare> | undefined = asRecord(JSON.parse(text));
  if (
    !d ||
    !hasOnlyKeys(d, ['format', 'archive', 'identity', 'birthday', 'labels', 'reservations', 'checkpoint']) ||
    d.format !== 'sp-public-state'
  )
    throw new Error('invalid shared-state format');
  const a: Untrusted<ArchiveIdentity> | undefined = asRecord(d.archive);
  if (
    !a ||
    !hasOnlyKeys(a, ['network', 'startHeight', 'startBlockHash', 'firstTid']) ||
    typeof a.network !== 'string' ||
    !['mainnet', 'testnet3', 'testnet4', 'signet', 'regtest'].includes(a.network) ||
    !integer(a.startHeight) ||
    a.startHeight > 7_999_999 ||
    !isHash32Hex(a.startBlockHash) ||
    a.firstTid !== 0
  )
    throw new Error('invalid shared archive');
  if (!isArray(d.identity) || d.identity.length !== 2 || !d.identity.every(isCompressedPubkeyHex))
    throw new Error('invalid public wallet identity');
  if (!validBirthday(d.birthday) || (d.birthday != null && !hasOnlyKeys(d.birthday, ['height', 'hash'])))
    throw new Error('invalid birthday');
  const labels = new Set<number>();
  if (d.labels != null) {
    if (!isArray(d.labels) || d.labels.length > 32) throw new Error('too many shared labels');
    for (const item of d.labels) {
      const l = asRecord(item);
      if (
        !l ||
        !hasOnlyKeys(l, ['id', 'path']) ||
        !integer(l.id) ||
        l.id < 1 ||
        l.id > 100 ||
        labels.has(l.id) ||
        !isArray(l.path) ||
        l.path.length > 8 ||
        !l.path.every((p) => typeof p === 'string' && p.length > 0 && p.length <= 64)
      )
        throw new Error('invalid shared label');
      labels.add(l.id);
    }
  }
  const reservations = new Set<string>();
  if (d.reservations != null) {
    if (!isArray(d.reservations) || d.reservations.length > 64) throw new Error('too many shared reservations');
    for (const r of d.reservations) {
      if (!isArray(r) || r.length !== 2 || !op(r[0]) || !isHash32Hex(r[1]) || reservations.has(r[0]))
        throw new Error('invalid shared reservation');
      reservations.add(r[0]);
    }
  }
  if (d.checkpoint) {
    const c = asRecord(d.checkpoint);
    if (!c || !hasOnlyKeys(c, ['height', 'hash']) || !integer(c.height) || c.height > 7_999_999 || !isHash32Hex(c.hash))
      throw new Error('invalid advisory checkpoint');
  }
  // Every field has been checked above.
  return d as StateShare;
}
export function exportStateShare(
  state: LightClientState,
  subset: { labels?: number[]; reservations?: boolean; birthday?: boolean; checkpoint?: boolean },
): StateShare {
  if (!state.archiveIdentity || !state.walletKey?.scanPublicKey || state.demo.enabled)
    throw new Error('Load real wallet keys and connect before sharing');
  const d: StateShare = {
    format: 'sp-public-state',
    archive: state.archiveIdentity,
    identity: [state.walletKey.scanPublicKey, state.walletKey.spendPublicKey],
  };
  if (
    subset.labels &&
    (subset.labels.length > 32 || subset.labels.some((id) => !state.labels.some((l) => l.id === id)))
  )
    throw new Error('Select at most 32 existing labels');
  if (subset.labels)
    d.labels = state.labels.filter((l) => subset.labels!.includes(l.id)).map((l) => ({ id: l.id, path: [...l.path] }));
  if (subset.reservations) d.reservations = [...collectReservations(state, new ProcessingBudget())];
  if (subset.birthday) d.birthday = state.recovery?.birthday;
  if (subset.checkpoint && state.local.lastHeight != null)
    d.checkpoint = { height: state.local.lastHeight, hash: state.local.lastBlockHash! };
  return parseStateShare(JSON.stringify(d));
}
/** Validate all conflicts first. Shared data cannot add creations, credit funds or advance a cursor. */
export function importStateShare(state: LightClientState, input: StateShare): LightClientState {
  const d = parseStateShare(JSON.stringify(input));
  if (
    !state.walletKey ||
    !state.archiveIdentity ||
    state.demo.enabled ||
    archiveKey(state.archiveIdentity) !== archiveKey(d.archive) ||
    state.network !== d.archive.network ||
    state.walletKey.scanPublicKey !== d.identity[0] ||
    state.walletKey.spendPublicKey !== d.identity[1]
  )
    throw new Error('shared state wallet/network/archive mismatch');
  const labels = [...state.labels];
  let added = false;
  for (const l of d.labels ?? []) {
    const old = labels.find((x) => x.id === l.id);
    if (old && JSON.stringify(old.path) !== JSON.stringify(l.path))
      throw new Error(`label ${l.id} conflicts; rename or resolve before importing`);
    if (!old) {
      const now = new Date().toISOString();
      labels.push({ ...l, createdAt: now, updatedAt: now });
      added = true;
    }
  }
  const known = collectReservations(state, new ProcessingBudget());
  const reservations = new Map(state.recovery?.reservations);
  for (const [outpoint, txid] of d.reservations ?? []) {
    if (known.has(outpoint) && known.get(outpoint) !== txid)
      throw new Error('conflicting reservation; resolve pending spend before importing');
    reservations.set(outpoint, txid);
  }
  if (reservations.size > 64) throw new Error('shared reservation state exceeds limit');
  const old = state.recovery?.birthday,
    incoming = d.birthday;
  if (old && old.height === incoming?.height && old.hash && incoming.hash && old.hash !== incoming.hash)
    throw new Error('conflicting birthday hash');
  const birthday =
    !old || (incoming && incoming.height < old.height)
      ? incoming
      : old.height === incoming?.height
        ? { ...old, hash: old.hash ?? incoming.hash }
        : old;
  if (birthday && birthday.height < state.archiveIdentity.startHeight)
    throw new Error('birthday predates archive; connect to an earlier archive');
  const base =
    !state.recovery || added || birthday?.height !== old?.height
      ? rescanFromHeight(state, state.archiveIdentity.startHeight)
      : state;
  return reconcileWalletAccounting({
    ...base,
    connectionRevision: base.connectionRevision + 1,
    labels: labels.sort((a, b) => a.id - b.id),
    recovery: { mode: state.recovery?.mode ?? 'full', birthday, reservations: [...reservations] },
  });
}
const base64 = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
const digest = (bytes: Uint8Array) => bytesToHex(taggedHash('bitcoindata/public-state-share/v1', bytes));
export function shareQrFrames(d: StateShare): string[] {
  const text = JSON.stringify(parseStateShare(JSON.stringify(d))),
    bytes = new TextEncoder().encode(text),
    encoded = base64(bytes);
  const total = Math.ceil(encoded.length / FRAME_CHARS);
  if (total > SHARE_FRAMES) throw new Error('too many QR frames');
  const id = digest(bytes);
  return Array.from(
    { length: total },
    (_, i) => `spstate1:${id}:${i + 1}/${total}:${encoded.slice(i * FRAME_CHARS, (i + 1) * FRAME_CHARS)}`,
  );
}
/** Bounded out-of-order reassembly. Checksums detect transport errors, not a trusted sender. */
export class StateShareCollector {
  private id?: string;
  private total = 0;
  private parts = new Map<number, string>();
  get count() {
    return this.parts.size;
  }
  get expected() {
    return this.total;
  }
  add(frame: string): StateShare | undefined {
    if (frame.length > FRAME_CHARS + 90) throw new Error('QR frame exceeds limit');
    const m = /^spstate1:([0-9a-f]{64}):([1-9][0-9]?)\/([1-9][0-9]?):([A-Za-z0-9_-]+)$/.exec(frame);
    if (!m) throw new Error('invalid QR frame');
    const index = Number(m[2]),
      total = Number(m[3]);
    if (
      total > SHARE_FRAMES ||
      index > total ||
      m[4].length > FRAME_CHARS ||
      (index !== total && m[4].length !== FRAME_CHARS)
    )
      throw new Error('invalid QR frame bounds');
    if (this.id && (m[1] !== this.id || total !== this.total))
      throw new Error('mixed QR sets; clear import before scanning another');
    if (this.parts.has(index) && this.parts.get(index) !== m[4]) throw new Error('conflicting QR fragment');
    this.id = m[1];
    this.total = total;
    this.parts.set(index, m[4]);
    if (this.parts.size !== total) return;
    const encoded = Array.from({ length: total }, (_, i) => this.parts.get(i + 1)!).join('');
    const raw = atob(encoded.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (encoded.length % 4)) % 4));
    const bytes = Uint8Array.from(raw, (c) => c.charCodeAt(0));
    if (bytes.length > SHARE_BYTES || base64(bytes) !== encoded || digest(bytes) !== this.id)
      throw new Error('shared QR checksum/length mismatch');
    return parseStateShare(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  }
}
