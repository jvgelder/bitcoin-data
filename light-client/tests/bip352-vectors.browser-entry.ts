import { CLIENT_SCAN_POLICY } from 'sp-light-client/resources';
// Loaded by tests/bip352-vectors.browser.mjs through the Vite dev server: runs the
// official BIP352 receive vectors on the browser build of tiny-secp256k1 (WASM).
import * as tinysecp from 'tiny-secp256k1';
import vectors from './fixtures/bip352ReceiveVectors.json';
import { mod, scalarToBytes32 } from 'sp-light-client-core/crypto';
import { bytesToHex } from '@bitcoindata/common';
import { ReceiveScanner } from 'sp-light-client-core/scanning';
import { importWalletKeyMaterial } from '../src/wallet/keys/walletKeys';

interface Expected {
  pub_key: string;
  priv_key_tweak: string;
}
const byKey = (a: Expected, b: Expected) => a.pub_key.localeCompare(b.pub_key);

export async function runReceiveVectors(): Promise<{ total: number; failures: string[]; ms: number }> {
  const failures: string[] = [];
  const start = performance.now();
  for (const vector of vectors.cases) {
    try {
      const keys = importWalletKeyMaterial({
        privateScanKey: vector.keys.scan_priv_key,
        privateSpendKey: vector.keys.spend_priv_key,
      });
      const scanner = new ReceiveScanner(keys, CLIENT_SCAN_POLICY, vector.labels);
      if (bytesToHex(scanner.sharedSecret(vector.scanPoint)) !== vector.sharedSecret) throw new Error('shared secret');
      const matches = await scanner.scanScripts(
        vector.scanPoint,
        vector.outputs.map((key) => `5120${key}`),
      );
      if (vector.expectedCount != null) {
        if (matches.length !== vector.expectedCount)
          throw new Error(`count ${matches.length} != ${vector.expectedCount}`);
      } else {
        const got = matches
          .map((m) => ({ pub_key: m.scriptPubKey.slice(4), priv_key_tweak: m.spendTweak }))
          .sort(byKey);
        if (JSON.stringify(got) !== JSON.stringify([...(vector.expected as Expected[])].sort(byKey)))
          throw new Error('outputs');
      }
      for (const match of matches) {
        const key = mod(BigInt(`0x${keys.privateSpendKey}`) + BigInt(`0x${match.spendTweak}`));
        if (bytesToHex(tinysecp.pointFromScalar(scalarToBytes32(key), true)!).slice(2) !== match.scriptPubKey.slice(4))
          throw new Error('spend key');
      }
    } catch (error) {
      failures.push(`${vector.name}: ${(error as Error).message}`);
    }
  }
  return { total: vectors.cases.length, failures, ms: performance.now() - start };
}
