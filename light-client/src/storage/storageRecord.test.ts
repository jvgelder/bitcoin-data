import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { canonicalTimestamp, recordObject, removeLocalRecord, smallRecord, storageKey } from './storageRecord';
import { beginSession, loadAppSettings, recordSessionHeartbeat, saveAppSettings } from './persistence';
import { addAddressBookEntry, loadAddressBook, removeAddressBookEntry } from '../wallet/addressBookState';
import { initialLightClientState } from '../wallet/lightClientState';
import { setAppSettings } from '../settings/appSettingsState';
import { clearStoredKeyMaterial } from './keyStore';
import { addressBookRecord } from './addressBookStorage';
import type { AppSettingsState } from '../wallet/types';

let values: Map<string, string>;
beforeEach(() => {
  values = new Map();
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => values.get(k) ?? null,
    setItem: (k: string, v: string) => values.set(k, v),
    removeItem: (k: string) => values.delete(k),
  });
});
afterEach(() => vi.unstubAllGlobals());
const record = () =>
  smallRecord({
    name: 'test-record',
    maxChars: 100,
    defaults: () => ({ enabled: false }),
    parse: (value: unknown) =>
      recordObject(value) && typeof value.enabled === 'boolean' ? { enabled: value.enabled } : undefined,
  });
const settings = {
  backgroundScanEnabled: true,
  notificationsEnabled: false,
  notificationAmounts: false,
  backgroundBlockCheck: false,
};
const stamp = '2026-10-15T08:00:00.000Z';
const entry = { id: 'one', name: 'Alice', address: 'bc1-test', createdAt: stamp, detectedType: 'unknown' as const };

it('uses exact current keys and rejects invalid record names and limits', () => {
  expect(storageKey('app-settings')).toBe('sp-light-client.app-settings.v1');
  for (const name of ['', 'wallet.v0', '../key', 'Upper', 'a'.repeat(65)]) expect(() => storageKey(name)).toThrow();
  for (const maxChars of [0, -1, 1.5, NaN, Infinity, 1024 * 1024 + 1])
    expect(() => smallRecord({ name: 'test', maxChars, defaults: () => 0, parse: () => 0 })).toThrow();
});
it('validates/project records on write/read and returns fresh defaults', () => {
  const r = record(),
    first = r.read();
  expect(first.status).toBe('missing');
  first.value.enabled = true;
  expect(r.read().value.enabled).toBe(false);
  expect(r.write({ enabled: true, privateScanKey: 'never-copy' } as { enabled: boolean })).toEqual({ ok: true });
  expect(values.get(storageKey('test-record'))).toBe('{"enabled":true}');
  const loaded = r.read();
  expect(loaded.status).toBe('stored');
  loaded.value.enabled = false;
  expect(r.read().value.enabled).toBe(true);
  expect(r.remove()).toEqual({ ok: true });
  expect(r.read().status).toBe('missing');
});
for (const raw of ['', 'bad json', 'null', '[]', '{"enabled":"true"}', 'x'.repeat(101)])
  it(`rejects invalid record ${raw.slice(0, 20)}`, () => {
    values.set(storageKey('test-record'), raw);
    expect(record().read()).toEqual({ status: 'invalid', value: { enabled: false } });
    expect(values.get(storageKey('test-record'))).toBe(raw); // Reads never silently delete data.
  });
it('reports unavailable storage without asserting success', () => {
  vi.stubGlobal('localStorage', undefined);
  const r = record();
  expect(r.read().status).toBe('unavailable');
  expect(r.write({ enabled: true })).toEqual({ ok: false, reason: 'unavailable' });
  expect(r.remove()).toEqual({ ok: false, reason: 'unavailable' });
  expect(removeLocalRecord('test-record').ok).toBe(false);
});
it('handles a throwing storage accessor', () => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    get() {
      throw new DOMException('Blocked', 'SecurityError');
    },
  });
  try {
    expect(record().read().status).toBe('storage');
    expect(record().write({ enabled: true })).toEqual({ ok: false, reason: 'storage' });
    expect(record().remove()).toEqual({ ok: false, reason: 'storage' });
  } finally {
    if (descriptor) Object.defineProperty(globalThis, 'localStorage', descriptor);
    else Reflect.deleteProperty(globalThis, 'localStorage');
  }
});
it('reports read, quota/write and removal failures', () => {
  vi.stubGlobal('localStorage', {
    getItem() {
      throw new Error('read');
    },
    setItem() {
      throw new DOMException('full', 'QuotaExceededError');
    },
    removeItem() {
      throw new Error('remove');
    },
  });
  const r = record();
  expect(r.read().status).toBe('storage');
  expect(r.write({ enabled: false })).toEqual({ ok: false, reason: 'storage' });
  expect(r.remove()).toEqual({ ok: false, reason: 'storage' });
});
it('rejects invalid/oversized writes and validator failures without replacing the old record', () => {
  const r = record();
  r.write({ enabled: true });
  const old = values.get(storageKey('test-record'));
  expect(r.write({ enabled: 'x' } as unknown as { enabled: boolean })).toEqual({ ok: false, reason: 'invalid' });
  expect(values.get(storageKey('test-record'))).toBe(old);
  const huge = smallRecord({
    name: 'huge',
    maxChars: 1,
    defaults: () => '',
    parse: (x: unknown) => (typeof x === 'string' ? x : undefined),
  });
  expect(huge.write('xx')).toEqual({ ok: false, reason: 'invalid' });
  expect(values.has(storageKey('huge'))).toBe(false);
  const broken = smallRecord({
    name: 'broken',
    maxChars: 100,
    defaults: () => [],
    parse() {
      throw new Error('validator');
    },
  });
  expect(broken.write([]).ok).toBe(false);
  values.set(storageKey('broken'), '[]');
  expect(broken.read().status).toBe('invalid');
});
it('requires booleans in settings and strips undeclared properties', () => {
  const key = storageKey('app-settings');
  for (const value of [
    null,
    [],
    true,
    {},
    { ...settings, backgroundScanEnabled: 'true' },
    { ...settings, notificationsEnabled: 1 },
  ]) {
    values.set(key, JSON.stringify(value));
    expect(loadAppSettings()).toEqual({
      backgroundScanEnabled: false,
      notificationsEnabled: false,
      notificationAmounts: false,
      backgroundBlockCheck: false,
    });
  }
  expect(saveAppSettings({ ...settings, privateSpendKey: 'x' } as AppSettingsState).ok).toBe(true);
  expect(JSON.parse(values.get(key)!)).toEqual(settings);
  const first = loadAppSettings();
  first.backgroundScanEnabled = false;
  expect(loadAppSettings()).toEqual(settings);
});
it('ignores corrupt session timestamps, validates heartbeat order and preserves current keys', () => {
  const key = storageKey('session');
  for (const value of [
    null,
    { openedAt: stamp, lastActiveAt: 1 },
    { openedAt: 'invalid', lastActiveAt: stamp },
    { openedAt: stamp, lastActiveAt: '2026-10-14T08:00:00.000Z' },
  ]) {
    values.set(key, JSON.stringify(value));
    expect(beginSession(stamp).previousLastActiveAt).toBeUndefined();
  }
  expect(recordSessionHeartbeat(stamp, 'bad')).toEqual({ ok: false, reason: 'invalid' });
  expect(recordSessionHeartbeat(stamp, '2026-10-15T09:00:00.000Z').ok).toBe(true);
  expect(beginSession('2026-10-15T10:00:00.000Z').previousLastActiveAt).toBe('2026-10-15T09:00:00.000Z');
  expect(() => beginSession('bad')).toThrow('timestamp');
});
it('validates calendar timestamps and small-record object shape', () => {
  for (const value of ['2026-02-30T00:00:00.000Z', '2026-10-15', '', 0, {}, undefined])
    expect(canonicalTimestamp(value)).toBe(false);
  expect(canonicalTimestamp(stamp)).toBe(true);
  expect(recordObject([])).toBe(false);
});
it('validates complete address books and returns fresh projected entries', () => {
  expect(addressBookRecord.write([entry]).ok).toBe(true);
  expect(loadAddressBook()).toEqual([entry]);
  const first = loadAddressBook();
  first[0].name = 'mutated';
  first.push({ ...entry, id: 'two' });
  expect(loadAddressBook()).toEqual([entry]);
  const extra = [{ ...entry, secret: 'drop' }];
  expect(addressBookRecord.write(extra).ok).toBe(true);
  expect(JSON.parse(values.get(storageKey('address-book'))!)).toEqual([entry]);
});
for (const changed of [
  { createdAt: 'bad' },
  { name: ' ' },
  { name: 'a'.repeat(201) },
  { address: 1 },
  { id: [] },
  { detectedType: 'anything' },
])
  it(`rejects corrupt address-book fields ${Object.keys(changed)[0]}`, () => {
    values.set(storageKey('address-book'), JSON.stringify([{ ...entry, ...changed }]));
    expect(loadAddressBook()).toEqual([]);
  });
it('rejects duplicate/oversized address books', () => {
  for (const second of [
    { ...entry },
    { ...entry, id: 'two', address: 'other', name: 'ALICE' },
    { ...entry, id: 'two', name: 'Bob' },
  ])
    expect(addressBookRecord.write([entry, second]).ok).toBe(false);
  expect(addressBookRecord.write(Array(1001).fill(entry)).ok).toBe(false);
});
it('keeps valid preference/address-book changes in memory and exposes failed saves as events', () => {
  vi.stubGlobal('localStorage', {
    setItem() {
      throw new Error('quota');
    },
  });
  const next = setAppSettings(initialLightClientState, { backgroundScanEnabled: true });
  expect(next.appSettings.backgroundScanEnabled).toBe(true);
  expect(next.events.at(-1)?.message).toContain('only in memory');
  const added = addAddressBookEntry(
    { ...initialLightClientState, addressBook: [] },
    { name: 'Alice', address: 'bc1-test' },
  );
  expect(added.addressBook).toHaveLength(1);
  expect(added.events.at(-1)?.message).toContain('only in memory');
  const removed = removeAddressBookEntry(added, added.addressBook[0].id);
  expect(removed.addressBook).toEqual([]);
  expect(removed.events.at(-1)?.level).toBe('warning');
  expect(() =>
    setAppSettings(initialLightClientState, { backgroundScanEnabled: 'yes' } as unknown as Partial<AppSettingsState>),
  ).toThrow('Invalid');
});
it('reports key-removal failure instead of deleting its saved-state indication', () => {
  values.set(storageKey('encrypted-key'), 'untouched');
  vi.stubGlobal('localStorage', {
    removeItem() {
      throw new Error('blocked');
    },
  });
  expect(clearStoredKeyMaterial()).toEqual({ ok: false, reason: 'storage' });
  expect(values.get(storageKey('encrypted-key'))).toBe('untouched');
  vi.stubGlobal('localStorage', { removeItem: (key: string) => values.delete(key) });
  expect(clearStoredKeyMaterial()).toEqual({ ok: true });
  expect(values.has(storageKey('encrypted-key'))).toBe(false);
});

it('persists optional full header mode and validates the sample interval', () => {
  const preferences = { ...settings, fullHeaderVerification: false, headerCheckInterval: 100_000 };
  expect(saveAppSettings(preferences).ok).toBe(true);
  expect(loadAppSettings()).toEqual(preferences);
  for (const headerCheckInterval of [0, -1, 1.5, Infinity, 8_000_000])
    expect(saveAppSettings({ ...preferences, headerCheckInterval }).ok).toBe(false);
  expect(saveAppSettings({ ...preferences, fullHeaderVerification: true, headerCheckInterval: 1 }).ok).toBe(true);
  expect(loadAppSettings()).toMatchObject({ fullHeaderVerification: true, headerCheckInterval: 1 });
});
