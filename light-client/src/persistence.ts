/**
 * Small localStorage-backed persistence layer. Everything degrades to
 * in-memory defaults when storage is unavailable (private mode, quota, SSR
 * tooling), and every key is versioned so future format changes can migrate
 * or discard cleanly.
 */
import type { AppSettingsState, LocalSyncState } from './state/types';

const APP_SETTINGS_KEY = 'sp-light-client.app-settings.v1';
const SCAN_PROGRESS_KEY = 'sp-light-client.scan-progress.v1';
const SESSION_KEY = 'sp-light-client.session.v1';

function readJson<T>(key: string): T | undefined {
  try {
    const raw = globalThis.localStorage?.getItem(key);
    if (!raw) return undefined;
    return JSON.parse(raw) as T;
  } catch {
    return undefined;
  }
}

function writeJson(key: string, value: unknown): void {
  try {
    globalThis.localStorage?.setItem(key, JSON.stringify(value));
  } catch {
    // Persistence is best-effort by design.
  }
}

export const defaultAppSettings: AppSettingsState = {
  backgroundScanEnabled: false,
  notificationsEnabled: false,
};

export function loadAppSettings(): AppSettingsState {
  const stored = readJson<Partial<AppSettingsState>>(APP_SETTINGS_KEY);
  return { ...defaultAppSettings, ...stored };
}

export function saveAppSettings(settings: AppSettingsState): void {
  writeJson(APP_SETTINGS_KEY, settings);
}

/** The scan-progress subset of LocalSyncState that survives restarts. */
export type PersistedScanProgress = Pick<
  LocalSyncState,
  'lastHeight' | 'lastBlockHash' | 'totalBlocks' | 'totalCandidateOutputs' | 'totalTweaks' | 'totalSpentIds' | 'totalPayloadBytes'
>;

export function loadScanProgress(): PersistedScanProgress | undefined {
  const stored = readJson<PersistedScanProgress>(SCAN_PROGRESS_KEY);
  if (!stored || typeof stored !== 'object') return undefined;
  if (stored.lastHeight != null && !Number.isSafeInteger(stored.lastHeight)) return undefined;
  return stored;
}

export function saveScanProgress(local: LocalSyncState): void {
  const progress: PersistedScanProgress = {
    lastHeight: local.lastHeight,
    lastBlockHash: local.lastBlockHash,
    totalBlocks: local.totalBlocks,
    totalCandidateOutputs: local.totalCandidateOutputs,
    totalTweaks: local.totalTweaks,
    totalSpentIds: local.totalSpentIds,
    totalPayloadBytes: local.totalPayloadBytes,
  };
  writeJson(SCAN_PROGRESS_KEY, progress);
}

interface SessionRecord {
  openedAt: string;
  lastActiveAt: string;
}

/**
 * Tab-close events cannot be caught reliably, so the app records a heartbeat
 * instead: on startup this returns when the previous session was last seen
 * alive, then rewrites the record for the current session.
 */
export function beginSession(now = new Date().toISOString()): { startedAt: string; previousLastActiveAt?: string } {
  const previous = readJson<SessionRecord>(SESSION_KEY);
  writeJson(SESSION_KEY, { openedAt: now, lastActiveAt: now } satisfies SessionRecord);
  return { startedAt: now, previousLastActiveAt: previous?.lastActiveAt };
}

export function recordSessionHeartbeat(openedAt: string, now = new Date().toISOString()): void {
  writeJson(SESSION_KEY, { openedAt, lastActiveAt: now } satisfies SessionRecord);
}
