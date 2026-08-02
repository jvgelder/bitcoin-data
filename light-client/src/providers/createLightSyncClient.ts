import { LightBlockClient } from 'sp-light-client/client';
import type { ApiAuthOptions } from 'sp-light-client/types';
import { decodeOwnedLightMessages } from './lightDecodeWorker';
import { RangeDecodeSession } from './rangeDecodeSession';
import { hostFetch } from './transport';

/** Browser transport and worker decoder configuration. */
export function createLightSyncClient(baseUrl: string, auth?: ApiAuthOptions): LightBlockClient {
  return new LightBlockClient(baseUrl, {
    fetch: hostFetch,
    auth,
    decoder: {
      decode: decodeOwnedLightMessages,
      createRangeSession: (count, signal) => new RangeDecodeSession(count, signal),
    },
  });
}
