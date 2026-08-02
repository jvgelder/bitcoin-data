import { saveAppSettings } from '../storage/persistence';
import type { AppSettingsState, LightClientState } from '../wallet/types';
import { addEvent } from '../wallet/eventState';
import { markReorgPending } from '../sync/reorg';

export function setAppSettings(state: LightClientState, settings: Partial<AppSettingsState>): LightClientState {
  const appSettings = { ...state.appSettings, ...settings };
  if (
    (state.status === 'syncing' || state.status === 'connecting') &&
    (settings.fullHeaderVerification !== undefined || settings.headerCheckInterval !== undefined)
  )
    throw new Error('Stop synchronization before changing header verification settings');
  const saved = saveAppSettings(appSettings);
  if (!saved.ok && saved.reason === 'invalid') throw new Error('Invalid app settings.');
  const modeChanged = Boolean(appSettings.fullHeaderVerification) !== Boolean(state.appSettings.fullHeaderVerification);
  let next = { ...state, appSettings };
  if (modeChanged) {
    next = {
      ...next,
      connectionRevision: state.connectionRevision + 1,
      headerVerification: undefined,
      headerCheckpoint: undefined,
    };
    if (appSettings.fullHeaderVerification && state.tip && state.local.lastHeight != null)
      next = markReorgPending(next, 0, state.tip);
  }
  if (!modeChanged && appSettings.headerCheckInterval !== state.appSettings.headerCheckInterval)
    next = { ...next, connectionRevision: state.connectionRevision + 1 };
  return saved.ok
    ? next
    : {
        ...next,
        events: addEvent(
          next.events,
          'warning',
          'Settings changes are only in memory; browser storage did not save them.',
        ),
      };
}
