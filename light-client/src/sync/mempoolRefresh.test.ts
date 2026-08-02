import { expect, it } from 'vitest';
import { LightBlockClientError, ProviderSelectionError } from 'sp-light-client/client';
import { mempoolNotice } from './mempoolRefresh';

it('separates optional mempool capability, temporary unavailability and verification errors', () => {
  const failure = (status: number, phase: 'request' | 'verification' = 'request') =>
    new ProviderSelectionError([
      { name: 'Local', phase, error: new LightBlockClientError('Mempool template unavailable', status) },
    ]);
  expect(mempoolNotice(failure(404)).kind).toBe('unsupported');
  expect(mempoolNotice(failure(503)).kind).toBe('unavailable');
  expect(mempoolNotice(failure(404, 'verification')).kind).toBe('error');
});
