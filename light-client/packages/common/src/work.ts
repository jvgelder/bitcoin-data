/** Caller-owned work accounting. Algorithms never choose a host resource limit. */
export interface WorkCounter {
  readonly consumed: number;
  consume: (count: number) => void;
}

/** A budget may also schedule cooperative work between operations. */
export interface ScanWorkBudget extends WorkCounter {
  step: (count?: number) => Promise<void>;
}
