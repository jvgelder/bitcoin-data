import type { LightClientState } from '../wallet/types';

type ProgressState = Pick<
  LightClientState,
  'status' | 'settings' | 'local' | 'tip' | 'syncProgress' | 'archiveIdentity' | 'reorgPending' | 'syncPaused'
>;

export function syncProgressView(state: ProgressState) {
  const start =
    state.syncProgress?.startHeight ?? Math.max(state.settings.startHeight, state.archiveIdentity?.startHeight ?? 0);
  const target = state.syncProgress?.targetHeight ?? (state.status === 'syncing' ? undefined : state.tip?.height);
  const applied = state.syncProgress ? state.syncProgress.appliedHeight : state.local.lastHeight;
  const replay = !!state.reorgPending || !!state.syncProgress?.replay;
  const percent =
    target === undefined || replay
      ? undefined
      : Math.max(
          0,
          Math.min(100, target < start ? 100 : (((applied ?? start - 1) - start + 1) / (target - start + 1)) * 100),
        );
  let message = 'Ready to synchronize';
  if (state.status === 'connecting') message = 'Connecting to providers…';
  else if (state.status === 'error') message = 'Synchronization interrupted';
  else if (state.status === 'stopped' || state.syncPaused) message = 'Synchronization stopped';
  else if (replay) message = 'Rebuilding wallet history';
  else if (state.status === 'syncing')
    message =
      target === undefined
        ? 'Selecting archive snapshot…'
        : state.syncProgress?.phase === 'download'
          ? 'Downloading and decoding light blocks…'
          : state.syncProgress?.phase === 'verify'
            ? 'Verifying page headers…'
            : 'Scanning confirmed blocks…';
  else if (!state.archiveIdentity) message = 'Connect and scan your wallet';
  else if (percent === 100) message = 'Requested scan complete';
  return { target, percent, message };
}
