import { describe, expect, it } from 'vitest';
import { decryptBackupText, encryptBackupText } from './backup';

describe('backup encryption', () => {
  it('round-trips, records the KDF cost, and rejects tampering', async () => {
    const encrypted = await encryptBackupText('secret keys here', 'hunter22');
    const parsed = JSON.parse(encrypted) as Record<string, unknown>;
    expect(parsed.iterations).toBe(600_000);
    await expect(decryptBackupText(parsed, 'hunter22')).resolves.toBe('secret keys here');
    await expect(decryptBackupText({ ...parsed, iterations: 1 }, 'hunter22')).rejects.toThrow(/range/);
    await expect(decryptBackupText(parsed, 'wrong')).rejects.toThrow(/passphrase|modified/);
  });
});
