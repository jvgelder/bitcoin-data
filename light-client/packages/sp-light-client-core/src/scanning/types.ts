import type { ConfirmedOutput } from './recovery.js';

export interface ReceiveDerivation {
  scanPoint: string;
  k: number;
  /** BIP352 m; absent for the base address, zero for change. */
  label?: number;
  isChange: boolean;
  /** Add this scalar to b_spend mod n; no spend private key is stored here. */
  spendTweak: string;
  outputPublicKey: string;
}

export interface ReceiveCandidate extends ReceiveDerivation {
  scriptPubKey: string;
}
export interface ScannedReceiveOutput extends ConfirmedOutput {
  silentPayment: ReceiveDerivation;
}
export interface ReceiveScanResult {
  height: number;
  blockHash: string;
  candidateCount: number;
  downloaded: boolean;
  outputs: ScannedReceiveOutput[];
}
export interface GroupPlan {
  outputCount: number;
  candidates: ReceiveCandidate[];
}
export interface ReceiveScanPlan {
  groups: GroupPlan[];
  candidateCount: number;
}

/** Watch-only capability: no spend private key or wallet/storage dependency. */
export interface ReceiveKeys {
  privateScanKey: string;
  spendPublicKey: string;
}
