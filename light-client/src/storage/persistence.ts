/**
 * Validated small preferences and diagnostic heartbeats. Missing/corrupt storage
 * uses fresh defaults; writes expose failure. Wallet commits are separate.
 */
import type { AppSettingsState } from '../wallet/types';
import { validHeaderCheckInterval } from '../settings/headerSettings';
import { archiveKey, type ArchiveIdentity } from 'sp-light-client/client';
import type { WalletKeyMaterial } from '../wallet/keys/walletKeys';

import { canonicalTimestamp, recordObject, smallRecord, type StorageResult } from './storageRecord';

const APP_SETTING_KEYS = [
  'backgroundScanEnabled',
  'notificationsEnabled',
  'notificationAmounts',
  'backgroundBlockCheck',
] as const;

const settingsRecord = smallRecord<AppSettingsState>({
  name: 'app-settings',
  maxChars: 1024,
  defaults: () => ({
    backgroundScanEnabled: false,
    notificationsEnabled: false,
    notificationAmounts: false,
    backgroundBlockCheck: false,
  }),
  parse(value) {
    if (!recordObject(value) || !APP_SETTING_KEYS.every((key) => typeof value[key] === 'boolean')) return;
    if (value.fullHeaderVerification !== undefined && typeof value.fullHeaderVerification !== 'boolean') return;
    if (value.headerCheckInterval !== undefined && !validHeaderCheckInterval(value.headerCheckInterval)) return;
    return {
      ...(typeof value.fullHeaderVerification === 'boolean'
        ? { fullHeaderVerification: value.fullHeaderVerification }
        : {}),
      ...(validHeaderCheckInterval(value.headerCheckInterval)
        ? { headerCheckInterval: value.headerCheckInterval }
        : {}),
      backgroundScanEnabled: value.backgroundScanEnabled as boolean,
      notificationsEnabled: value.notificationsEnabled as boolean,
      notificationAmounts: value.notificationAmounts as boolean,
      backgroundBlockCheck: value.backgroundBlockCheck as boolean,
    };
  },
});

export function loadAppSettings(): AppSettingsState {
  return settingsRecord.read().value;
}
export function saveAppSettings(settings: AppSettingsState): StorageResult {
  return settingsRecord.write(settings);
}

export function progressScope(archive: ArchiveIdentity, wallet?: WalletKeyMaterial): string {
  // Public key identity only. No private key enters a storage key or record.
  if (wallet && (!wallet.scanPublicKey || !wallet.spendPublicKey))
    throw new Error('wallet public scan identity is required');
  return JSON.stringify([archiveKey(archive), wallet ? [wallet.scanPublicKey, wallet.spendPublicKey] : 'diagnostics']);
}
interface SessionRecord {
  openedAt: string;
  lastActiveAt: string;
}

const sessionRecord = smallRecord<SessionRecord>({
  name: 'session',
  maxChars: 256,
  defaults: () => ({ openedAt: '', lastActiveAt: '' }),
  parse(value) {
    if (
      !recordObject(value) ||
      !canonicalTimestamp(value.openedAt) ||
      !canonicalTimestamp(value.lastActiveAt) ||
      Date.parse(value.lastActiveAt) < Date.parse(value.openedAt)
    )
      return;
    return { openedAt: value.openedAt, lastActiveAt: value.lastActiveAt };
  },
});

/** Diagnostic heartbeat only; not evidence of a durable wallet commit. */
export function beginSession(now = new Date().toISOString()): { startedAt: string; previousLastActiveAt?: string } {
  if (!canonicalTimestamp(now)) throw new Error('invalid session timestamp');
  const previous = sessionRecord.read();
  sessionRecord.write({ openedAt: now, lastActiveAt: now });
  return {
    startedAt: now,
    previousLastActiveAt: previous.status === 'stored' ? previous.value.lastActiveAt : undefined,
  };
}

export function recordSessionHeartbeat(openedAt: string, now = new Date().toISOString()): StorageResult {
  return sessionRecord.write({ openedAt, lastActiveAt: now });
}
