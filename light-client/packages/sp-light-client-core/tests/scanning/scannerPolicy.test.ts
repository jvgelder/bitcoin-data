import { expect, it } from 'vitest';
import { Point, scalarToBytes32, bip352LabelTweak } from 'sp-light-client-core/crypto';
import { taggedHash } from 'sp-light-client-core/hash';
import { bytesToHex } from '@bitcoindata/common';
import { ReceiveScanner } from 'sp-light-client-core/scanning';
import { wallet, scanPoint as point } from '../support/receive';
import { TEST_SCAN_POLICY, TestCounter } from '../support/scanPolicy';

const scanSecret = scalarToBytes32(7n);
const key = { privateScanKey: wallet.privateScanKey, spendPublicKey: wallet.spendPublicKey };

it('prepares the same labeled receive points asynchronously', async () => {
  const synchronous = new ReceiveScanner(key, TEST_SCAN_POLICY, [3]);
  const asyncScanner = await ReceiveScanner.create(key, TEST_SCAN_POLICY, [3]);
  const tweak = BigInt(
    `0x${bytesToHex(taggedHash('BIP0352/SharedSecret', synchronous.sharedSecret(point), new Uint8Array(4)))}`,
  );
  const output = Point.BASE.multiply(13n)
    .add(Point.BASE.multiply(tweak))
    .add(Point.BASE.multiply(bip352LabelTweak(scanSecret, 3)));
  const script = `5120${bytesToHex(output.toBytes(true).slice(1))}`;
  expect(await asyncScanner.scanScripts(point, [script])).toEqual(await synchronous.scanScripts(point, [script]));
});

it('bounds label preparation and supports cancellation during it', async () => {
  await expect(
    ReceiveScanner.create(key, TEST_SCAN_POLICY, Array(TEST_SCAN_POLICY.maxLabels + 1).fill(1)),
  ).rejects.toThrow('too many');
  const controller = new AbortController();
  setTimeout(() => controller.abort(new Error('stop')), 0);
  await expect(
    ReceiveScanner.create(
      key,
      TEST_SCAN_POLICY,
      Array.from({ length: 100 }, (_, i) => i + 1),
      controller.signal,
    ),
  ).rejects.toThrow('stop');
});

it('uses the supplied scan policy instead of hardcoded client limits', async () => {
  const policy = {
    ...TEST_SCAN_POLICY,
    maxLabels: 1,
    createScannerBudget: (signal?: AbortSignal) =>
      TEST_SCAN_POLICY.createScannerBudget(signal, new TestCounter(0, 'work budget')),
  };
  expect(() => new ReceiveScanner(key, policy, [1, 2])).toThrow('too many receive labels');
  await expect(ReceiveScanner.create(key, policy, [1, 2])).rejects.toThrow('too many receive labels');
  const scanner = new ReceiveScanner(key, policy);
  await expect(scanner.scanScripts(point, [`5120${'01'.repeat(32)}`])).rejects.toThrow('work budget');
});
