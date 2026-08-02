import type { LightClientState, WalletLabel } from './types';
import { addEvent } from './eventState';
import { rescanFromHeight } from '../sync/syncState';

export function upsertLabel(state: LightClientState, label: Pick<WalletLabel, 'id' | 'path'>): LightClientState {
  const cleanPath = cleanLabelPath(label.path);
  if (cleanPath.length === 0) return state;
  const nowIso = new Date().toISOString();
  const existing = state.labels.find((entry) => entry.id === label.id);
  const nextLabel: WalletLabel = existing
    ? { ...existing, path: cleanPath, updatedAt: nowIso }
    : { id: label.id, path: cleanPath, createdAt: nowIso, updatedAt: nowIso };
  const labels = existing
    ? state.labels.map((entry) => (entry.id === label.id ? nextLabel : entry))
    : [...state.labels, nextLabel];
  const base = !existing && state.archiveIdentity ? rescanFromHeight(state, state.archiveIdentity.startHeight) : state;
  return {
    ...base,
    labels: normalizeLabels(labels),
    events: addEvent(state.events, 'success', `Saved label ${label.id}`),
  };
}

export function createNextLabel(state: LightClientState, path: string[]): LightClientState {
  const usedLabelIds = new Set(state.labels.map((label) => label.id));
  let nextLabelId = 1;
  while (nextLabelId <= 100 && usedLabelIds.has(nextLabelId)) nextLabelId += 1;
  if (nextLabelId > 100) {
    return { ...state, events: addEvent(state.events, 'error', 'Maximum label id 100 reached') };
  }
  return upsertLabel(state, { id: nextLabelId, path });
}

export function normalizeLabels(labels: WalletLabel[]): WalletLabel[] {
  const byId = new Map<number, WalletLabel>();
  for (const label of labels) {
    const clean = { ...label, path: cleanLabelPath(label.path) };
    if (clean.path.length > 0) byId.set(clean.id, clean);
  }
  return [...byId.values()].sort((a, b) => a.id - b.id);
}

function cleanLabelPath(path: string[]): string[] {
  return path
    .map((part) => part.trim())
    .filter(Boolean)
    .filter((part, index) => !(index === 0 && part.toLowerCase() === 'root'));
}
