import type { ReceiveKeys, ReceiveProbeProfile, ReceiveScanPlan } from 'sp-light-client-core/scanning';
import type { DecodedLightBlock } from 'sp-light-client-core/types';

export type ReceiveBackend = 'reference' | 'native';

export type ReceiveWorkerRequest =
  | { kind: 'init'; keys: ReceiveKeys; labels: readonly number[]; backend: ReceiveBackend }
  | { kind: 'probe'; id: number; block: DecodedLightBlock };
export type ReceiveWorkerResponse =
  | { kind: 'ready' }
  | { kind: 'result'; id: number; plan: ReceiveScanPlan; profile: ReceiveProbeProfile }
  | { kind: 'error'; message: string };
