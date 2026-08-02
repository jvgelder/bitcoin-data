import type { AddressBookEntry, AddressScriptType } from '../wallet/types';
import { canonicalTimestamp, recordObject, smallRecord } from './storageRecord';

const types = new Set<AddressScriptType>(['p2tr', 'p2wpkh', 'p2wsh', 'p2sh', 'p2pkh', 'silent-payment', 'unknown']);
const text = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= max && value.trim() === value;

export const addressBookRecord = smallRecord<AddressBookEntry[]>({
  name: 'address-book',
  maxChars: 1024 * 1024,
  defaults: () => [],
  parse(value) {
    if (!Array.isArray(value) || value.length > 1000) return;
    const entries: AddressBookEntry[] = [],
      ids = new Set<string>(),
      names = new Set<string>(),
      addresses = new Set<string>();
    for (const item of value) {
      if (
        !recordObject(item) ||
        !text(item.id, 128) ||
        !text(item.name, 200) ||
        !text(item.address, 256) ||
        !canonicalTimestamp(item.createdAt) ||
        (item.detectedType !== undefined && !types.has(item.detectedType as AddressScriptType))
      )
        return;
      if (ids.has(item.id) || names.has(item.name.toLowerCase()) || addresses.has(item.address)) return;
      ids.add(item.id);
      names.add(item.name.toLowerCase());
      addresses.add(item.address);
      entries.push({
        id: item.id,
        name: item.name,
        address: item.address,
        createdAt: item.createdAt,
        ...(item.detectedType === undefined ? {} : { detectedType: item.detectedType as AddressScriptType }),
      });
    }
    return entries;
  },
});
