/** Experimental arithmetic bindings; counter policy belongs to the caller. */
export const NATIVE_MATCH_MAX_VALUES = 8;
const MATCH_RECORD_BYTES = 41;
export interface NativeMatch {
  index: number;
  fingerprint: number;
  key: Uint8Array;
}
export interface NativeMatchResult {
  matches: NativeMatch[];
  fingerprintMs: number;
}
export interface ScanModule {
  HEAPU8: Uint8Array;
  _malloc: (n: number) => number;
  _free: (p: number) => void;
  _sp_scan_create: (scan: number, labels: number, count: number, capacity: number, seed: number) => number;
  _sp_scan_destroy: (ctx: number) => void;
  _sp_scan_clear: (ctx: number) => void;
  _sp_scan_prepare: (ctx: number, tweaks: number, count: number) => number;
  _sp_scan_shared: (ctx: number, row: number, out: number) => number;
  _sp_scan_derive: (ctx: number, rows: number, counters: number, count: number, keys: number) => number;
  _sp_scan_match: (ctx: number, blockHash: number, keys: number, count: number, offsets: number, values: number, valuesCount: number, matches: number) => number;
  _sp_scan_tweak: (ctx: number, row: number, counter: number, out: number) => number;
}

export class NativeScanner {
  private ctx = 0;
  private prepared = 0;
  private buffers: { ptr: number; bytes: number }[] = [];
  private input = 0;
  private rows = 0;
  private counters = 0;
  private keys = 0;
  private scratch = 0;
  private blockHash = 0;
  private offsets = 0;
  private values = 0;
  private matches = 0;
  readonly labelCount: number;
  readonly maxFingerprintValues = NATIVE_MATCH_MAX_VALUES;

  constructor(
    private readonly m: ScanModule,
    scan: Uint8Array,
    labels: Uint8Array,
    readonly capacity: number,
  ) {
    this.labelCount = labels.length / 33;
    if (
      scan.length !== 32 ||
      !Number.isInteger(this.labelCount) ||
      this.labelCount < 1 ||
      !Number.isSafeInteger(capacity) ||
      capacity < 1 ||
      capacity * labels.length > 0x7fffffff
    )
      throw new Error('Invalid scanner parameters');
    if (!(m.HEAPU8 instanceof Uint8Array) || typeof m._sp_scan_match !== 'function')
      throw new Error('Native scanner ABI mismatch; rebuild the WASM assets');
    const seed = crypto.getRandomValues(new Uint8Array(32));
    try {
      const sk = this.alloc(32),
        lp = this.alloc(labels.length),
        rp = this.alloc(32);
      m.HEAPU8.set(scan, sk);
      m.HEAPU8.set(labels, lp);
      m.HEAPU8.set(seed, rp);
      this.ctx = m._sp_scan_create(sk, lp, this.labelCount, capacity, rp);
      m.HEAPU8.fill(0, sk, sk + 32);
      m.HEAPU8.fill(0, rp, rp + 32);
      if (!this.ctx) throw new Error('Scanner initialization failed');
      this.input = this.alloc(capacity * 33);
      this.rows = this.alloc(capacity * 4);
      this.counters = this.alloc(capacity * 4);
      this.keys = this.alloc(capacity * labels.length);
      this.scratch = this.alloc(33);
      this.blockHash = this.alloc(32);
      this.offsets = this.alloc((capacity + 1) * 4);
      this.values = this.alloc(capacity * NATIVE_MATCH_MAX_VALUES * 4);
      this.matches = this.alloc(capacity * this.labelCount * MATCH_RECORD_BYTES);
    } catch (error) {
      this.destroy();
      throw error;
    } finally {
      seed.fill(0);
    }
  }

  private alloc(bytes: number): number {
    if (!Number.isSafeInteger(bytes) || bytes < 1 || bytes > 0x7fffffff)
      throw new Error('Invalid buffer size');
    const ptr = this.m._malloc(bytes);
    if (!ptr) throw new Error('WASM allocation failed');
    this.buffers.push({ ptr, bytes });
    return ptr;
  }

  private assertRow(row: number): void {
    if (!this.ctx || !Number.isInteger(row) || row < 0 || row >= this.prepared)
      throw new Error('Invalid prepared row');
  }

  /** Replace the prepared batch; even an invalid replacement invalidates the old batch. */
  prepare(tweaks: Uint8Array): void {
    this.prepared = 0;
    const n = tweaks.length / 33;
    if (!this.ctx || !Number.isInteger(n) || n < 1 || n > this.capacity) {
      this.clear();
      throw new Error('Invalid batch');
    }
    const m = this.m;
    m.HEAPU8.set(tweaks, this.input);
    try {
      if (!m._sp_scan_prepare(this.ctx, this.input, n)) throw new Error('Invalid tweak batch');
      this.prepared = n;
    } finally {
      m.HEAPU8.fill(0, this.input, this.input + tweaks.length);
    }
  }

  /** Derive only active rows, in caller order. Output contains compressed keys.
   * The caller must advance a row only after a match and respect BIP352 K_max. */
  private writeRows(rows: Uint32Array, counters: Uint32Array): void {
    const n = rows.length;
    if (!this.ctx || n < 1 || n > this.capacity || counters.length !== n)
      throw new Error('Invalid derivation batch');
    const m = this.m;
    const view = new DataView(m.HEAPU8.buffer);
    for (let i = 0; i < n; i++) {
      this.assertRow(rows[i]);
      view.setUint32(this.rows + 4 * i, rows[i], true);
      view.setUint32(this.counters + 4 * i, counters[i], true);
    }
  }

  derive(rows: Uint32Array, counters: Uint32Array): Uint8Array {
    this.writeRows(rows, counters);
    const m = this.m;
    const n = rows.length;
    const bytes = n * this.labelCount * 33;
    try {
      if (!m._sp_scan_derive(this.ctx, this.rows, this.counters, n, this.keys))
        throw new Error('Invalid derivation batch');
      return m.HEAPU8.slice(this.keys, this.keys + bytes);
    } finally {
      m.HEAPU8.fill(0, this.keys, this.keys + bytes);
    }
  }

  /** Derive and filter without copying nonmatching candidate points out of WASM. */
  deriveMatches(
    rows: Uint32Array,
    counters: Uint32Array,
    blockHash: Uint8Array,
    fingerprints: readonly Uint32Array[],
  ): NativeMatchResult {
    this.writeRows(rows, counters);
    const n = rows.length;
    if (blockHash.length !== 32 || fingerprints.length !== n ||
        fingerprints.some((v) => v.length < 1 || v.length > NATIVE_MATCH_MAX_VALUES))
      throw new Error('Invalid native fingerprint batch');
    const m = this.m;
    const view = new DataView(m.HEAPU8.buffer);
    m.HEAPU8.set(blockHash, this.blockHash);
    let total = 0;
    view.setUint32(this.offsets, 0, true);
    for (let i = 0; i < n; i++) {
      for (const value of fingerprints[i]) view.setUint32(this.values + 4 * total++, value, true);
      view.setUint32(this.offsets + 4 * (i + 1), total, true);
    }
    const candidates = n * this.labelCount;
    try {
      if (!m._sp_scan_derive(this.ctx, this.rows, this.counters, n, this.keys))
        throw new Error('Invalid derivation batch');
      const started = performance.now();
      const count = m._sp_scan_match(this.ctx, this.blockHash, this.keys, n, this.offsets, this.values, total, this.matches) - 1;
      if (count < 0 || count > candidates) throw new Error('Invalid native fingerprint result');
      const matches: NativeMatch[] = [];
      const output = new DataView(m.HEAPU8.buffer);
      let previous = -1;
      for (let i = 0; i < count; i++) {
        const ptr = this.matches + i * MATCH_RECORD_BYTES;
        const index = output.getUint32(ptr, true);
        if (index <= previous || index >= candidates) throw new Error('Invalid native match order');
        previous = index;
        matches.push({ index, fingerprint: output.getUint32(ptr + 4, true), key: m.HEAPU8.slice(ptr + 8, ptr + MATCH_RECORD_BYTES) });
      }
      return { matches, fingerprintMs: performance.now() - started };
    } finally {
      m.HEAPU8.fill(0, this.keys, this.keys + candidates * 33);
      m.HEAPU8.fill(0, this.matches, this.matches + candidates * MATCH_RECORD_BYTES);
    }
  }

  /** Materialize the shared-secret scalar only on a match. Add the configured label scalar in the caller. */
  spendingScalar(row: number, counter: number): Uint8Array {
    this.assertRow(row);
    if (!Number.isInteger(counter) || counter < 0 || counter > 0xffffffff) throw new Error('Invalid counter');
    return this.readScratch(32, () => this.m._sp_scan_tweak(this.ctx, row, counter, this.scratch));
  }

  /** Diagnostics only: not needed by candidate scanning. */
  sharedSecret(row: number): Uint8Array {
    this.assertRow(row);
    return this.readScratch(33, () => this.m._sp_scan_shared(this.ctx, row, this.scratch));
  }

  private readScratch(bytes: number, read: () => number): Uint8Array {
    try {
      if (!read()) throw new Error('Native scanner read failed');
      return this.m.HEAPU8.slice(this.scratch, this.scratch + bytes);
    } finally {
      this.m.HEAPU8.fill(0, this.scratch, this.scratch + bytes);
    }
  }

  clear(): void {
    this.prepared = 0;
    if (this.ctx) this.m._sp_scan_clear(this.ctx);
  }

  destroy(): void {
    this.prepared = 0;
    if (this.ctx) {
      this.m._sp_scan_destroy(this.ctx);
      this.ctx = 0;
    }
    for (const { ptr, bytes } of this.buffers) {
      this.m.HEAPU8.fill(0, ptr, ptr + bytes);
      this.m._free(ptr);
    }
    this.buffers = [];
  }
}
