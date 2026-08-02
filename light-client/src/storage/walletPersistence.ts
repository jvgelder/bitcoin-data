import { errorMessage } from '@bitcoindata/common';
import { progressScope } from './persistence';
import type { LightClientState } from '../wallet/types';
import { readWalletRecord, writeWalletRecord } from './walletDatabase';
import { encodeWalletSnapshot, decodeWalletSnapshot } from './walletSnapshotCodec';
import type { Snapshot } from './walletSnapshotTypes';

export { MAX_WALLET_RECORD_CHARS } from './walletDatabase';
export { restoreWalletSnapshot, verifyRestoredHeaders } from './walletSnapshotRestore';

interface Pending {
  scope: string;
  state?: LightClientState;
  done: Promise<boolean>;
  resolve: (saved: boolean) => void;
}
/** One owner per mounted wallet provider. At most one active and one coalesced pending snapshot. */
export class WalletPersistence {
  private revision = new Map<string, number>();
  private blocked = new Map<string, string>();
  private failedReset?: string;
  private resetting?: string;
  private pending?: Pending;
  private current?: Pending;
  private active?: Promise<void>;
  error?: string;

  async load(scope: string): Promise<Snapshot | undefined> {
    await this.flush();
    // A failed reset must never reconnect into its old record.
    if (this.failedReset === scope) throw new Error('Saved wallet reset failed; retry reset before reconnecting');
    const record = await readWalletRecord(scope);
    this.resetting = undefined;
    this.blocked.clear();
    this.revision.clear(); // Only the active namespace is owned by this instance.
    this.revision.set(scope, record.revision);
    return decodeWalletSnapshot(scope, record.raw);
  }

  save(state: LightClientState): Promise<boolean> {
    if (!state.archiveIdentity) return Promise.resolve(true);
    if (
      state.progressScope !== progressScope(state.archiveIdentity, state.walletKey) ||
      this.resetting === state.progressScope
    )
      return Promise.resolve(false);
    return this.enqueue(state.progressScope, state);
  }

  clear(scope: string): Promise<boolean> {
    for (const operation of [this.current, this.pending])
      if (operation?.scope === scope && !operation.state) return operation.done;
    // A user may retry a failed removal using the same guarded revision.
    this.blocked.delete(scope);
    this.resetting = scope;
    return this.enqueue(scope);
  }

  private enqueue(scope: string, state?: LightClientState): Promise<boolean> {
    if (!this.revision.has(scope) || this.blocked.has(scope)) {
      this.error = this.blocked.get(scope) ?? 'Wallet storage ownership has not been loaded';
      return Promise.resolve(false);
    }
    if (this.pending) {
      // Clear is a barrier: later stale snapshots may not supersede it.
      if (this.pending.scope !== scope || !this.pending.state) return Promise.resolve(false);
      this.pending.state = state;
      return this.pending.done;
    }
    let resolve!: Pending['resolve'];
    const done = new Promise<boolean>((r) => {
      resolve = r;
    });
    this.pending = { scope, state, done, resolve };
    this.start();
    return done;
  }

  private start() {
    this.active ??= Promise.resolve()
      .then(() => this.drain())
      .finally(() => {
        this.active = undefined;
        if (this.pending) this.start();
      });
  }

  private async drain() {
    while (this.pending) {
      const pending = this.pending;
      this.current = pending;
      this.pending = undefined;
      try {
        if (this.blocked.has(pending.scope)) throw new Error(this.blocked.get(pending.scope));
        const raw = pending.state ? encodeWalletSnapshot(pending.state) : undefined;
        const revision = await writeWalletRecord(pending.scope, this.revision.get(pending.scope)!, raw);
        this.revision.set(pending.scope, revision);
        this.error = undefined;
        if (!pending.state && this.failedReset === pending.scope) this.failedReset = undefined;
        pending.resolve(true);
      } catch (error) {
        this.error = errorMessage(error);
        // Never silently adopt another tab's revision or resume after an ambiguous commit.
        this.blocked.set(pending.scope, this.error);
        if (!pending.state) this.failedReset = pending.scope;
        pending.resolve(false);
      } finally {
        this.current = undefined;
      }
    }
  }

  async flush(): Promise<void> {
    while (this.active) await this.active;
  }
}
