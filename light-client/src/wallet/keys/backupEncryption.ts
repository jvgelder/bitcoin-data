import { bytesToHex, hexToBytes } from '@bitcoindata/common';

const ENCRYPTED_BACKUP_FORMAT = 'bitcoindata-sp-light-client-encrypted-backup';
// OWASP (2023+) recommends >= 600k iterations for PBKDF2-HMAC-SHA256.
const PBKDF2_ITERATIONS = 600_000;
// Bounds applied when reading `iterations` back from a backup file: the lower
// bound blocks downgrade-to-trivial-KDF tampering, the upper bound blocks DoS.
const PBKDF2_MIN_ITERATIONS = 100_000;
const PBKDF2_MAX_ITERATIONS = 10_000_000;

export async function maybeDecryptBackupText(text: string, password?: string): Promise<string> {
  const trimmed = text.trim();
  if (!trimmed.startsWith('{')) return text;
  const parsed = JSON.parse(trimmed) as Record<string, unknown>;
  if (parsed.format !== ENCRYPTED_BACKUP_FORMAT) return text;
  if (!password) throw new Error('This backup is encrypted. Enter the passphrase used when it was created.');
  return decryptBackupText(parsed, password);
}

export async function decryptBackupText(parsed: Record<string, unknown>, password: string): Promise<string> {
  const salt = hexToBytes(requiredString(parsed.salt, 'salt'));
  const iv = hexToBytes(requiredString(parsed.iv, 'iv'));
  const ciphertext = hexToBytes(requiredString(parsed.ciphertext, 'ciphertext'));
  const iterations = requiredIterations(parsed.iterations);
  const key = await deriveAesKey(password, salt, iterations);
  let decrypted: ArrayBuffer;
  try {
    decrypted = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: toArrayBuffer(iv), additionalData: backupAad() },
      key,
      toArrayBuffer(ciphertext),
    );
  } catch {
    throw new Error('Unable to decrypt backup: wrong passphrase or the file has been modified.');
  }
  return new TextDecoder().decode(decrypted);
}

function requiredIterations(value: unknown): number {
  const iterations = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : undefined;
  if (iterations == null || !Number.isInteger(iterations)) {
    throw new Error('Encrypted backup missing PBKDF2 iteration count.');
  }
  if (iterations < PBKDF2_MIN_ITERATIONS || iterations > PBKDF2_MAX_ITERATIONS) {
    throw new Error(
      `Encrypted backup iteration count ${iterations} is outside the accepted range [${PBKDF2_MIN_ITERATIONS}, ${PBKDF2_MAX_ITERATIONS}].`,
    );
  }
  return iterations;
}

export async function encryptBackupText(plainText: string, password: string): Promise<string> {
  if (!password) throw new Error('A passphrase is required to encrypt a backup.');
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveAesKey(password, salt, PBKDF2_ITERATIONS);
  const encoded = new TextEncoder().encode(plainText);
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: toArrayBuffer(iv), additionalData: backupAad() },
      key,
      toArrayBuffer(encoded),
    ),
  );
  const payload = {
    format: ENCRYPTED_BACKUP_FORMAT,
    kdf: 'PBKDF2-HMAC-SHA256',
    iterations: PBKDF2_ITERATIONS,
    cipher: 'AES-256-GCM',
    salt: bytesToHex(salt),
    iv: bytesToHex(iv),
    ciphertext: bytesToHex(ciphertext),
  };
  return `${JSON.stringify(payload, null, 2)}\n`;
}

async function deriveAesKey(password: string, salt: Uint8Array, iterations: number): Promise<CryptoKey> {
  const baseKey = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, [
    'deriveKey',
  ]);
  return crypto.subtle.deriveKey(
    {
      name: 'PBKDF2',
      hash: 'SHA-256',
      salt: toArrayBuffer(salt),
      iterations,
    },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

function backupAad(): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(ENCRYPTED_BACKUP_FORMAT);
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

function requiredString(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`Encrypted backup missing ${label}.`);
  return value.trim();
}
