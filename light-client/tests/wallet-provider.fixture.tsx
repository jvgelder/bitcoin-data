import { createElement, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { LightClientProvider } from '../src/ui/LightClientProvider';
import { useLightClientActions, useLightClientSelector, useLightClientState } from '../src/ui/useLightClient';
import { LightBlockClient } from 'sp-light-client/client';
import { EsploraClient } from '../src/providers/esploraClient';
import { GENESIS_HASHES } from 'bitcoin-headers';
import { initialLightClientState } from '../src/wallet/lightClientState';
import { progressScope } from '../src/storage/persistence';
import { WalletPersistence } from '../src/storage/walletPersistence';
import { readWalletRecord } from '../src/storage/walletDatabase';

const hash = GENESIS_HASHES.regtest;
const archive = { network: 'regtest' as const, startHeight: 0, startBlockHash: hash, firstTid: 0 };
export const scope = progressScope(archive);
let changeTip = false;
LightBlockClient.prototype.getHealth = async () => ({ ok: true });
LightBlockClient.prototype.getManifest = async () => ({
  network: 'regtest',
  start_height: 0,
  tip: { height: 0, block_hash: hash },
});
LightBlockClient.prototype.getTip = async () => ({ height: 0, block_hash: changeTip ? '11'.repeat(32) : hash });
LightBlockClient.prototype.getBlock = async () => ({ height: 0, block_hash: hash, first_tid: 0 }) as never;
EsploraClient.prototype.getBlockHashByHeight = async () => hash;
let latest: ReturnType<typeof useLightClientState>;
let actions: ReturnType<typeof useLightClientActions>;
function Capture() {
  latest = useLightClientState();
  actions = useLightClientActions();
  return null;
}
let networkCommits = 0;
function NetworkCapture() {
  const network = useLightClientSelector((state) => state.network);
  useEffect(() => {
    networkCommits += 1;
  });
  return createElement('span', null, network);
}
const root = createRoot(document.body.appendChild(document.createElement('div')));
export async function mount() {
  const owner = new WalletPersistence();
  await owner.load(scope);
  if (
    !(await owner.save({
      ...initialLightClientState,
      network: 'regtest',
      archiveIdentity: archive,
      progressScope: scope,
      settings: { ...initialLightClientState.settings, rangeCount: 7 },
      headerCheckpoint: { height: 0, hash },
    }))
  )
    throw new Error(owner.error);
  flushSync(() =>
    root.render(createElement(LightClientProvider, null, createElement(Capture), createElement(NetworkCapture))),
  );
  flushSync(() => actions.setNetwork('regtest'));
  await actions.connect();
  await new Promise((r) => setTimeout(r, 30));
  if (latest.status !== 'idle' || latest.tip?.block_hash !== hash || latest.settings.rangeCount !== 7)
    throw new Error(`Mounted restore failed: ${String(latest.error)}`);
}
export async function checkSelector() {
  const commits = networkCommits;
  const events = latest.events;
  flushSync(() => actions.clearEvents());
  await new Promise((resolve) => setTimeout(resolve, 30));
  if (latest.events === events || latest.events.length !== 0) throw new Error('Expected an event-log update');
  if (networkCommits !== commits) throw new Error('Unchanged network selector re-rendered');
}
export async function failedReconnect() {
  const owner = new WalletPersistence();
  await owner.load(scope);
  if (!(await owner.save({ ...latest, settings: { ...latest.settings, rangeCount: 23 } })))
    throw new Error(owner.error);
  const before = await readWalletRecord(scope);
  changeTip = true;
  await actions.connect();
  await new Promise((r) => setTimeout(r, 30));
  if (latest.status !== 'error' || !latest.error?.includes('Served snapshot tip changed'))
    throw new Error(`Expected snapshot tip failure: ${String(latest.error)}`);
  const after = await readWalletRecord(scope);
  if (JSON.stringify(before) !== JSON.stringify(after)) throw new Error('Failed restore overwrote newer tab state');
  changeTip = false;
  await actions.connect();
  await new Promise((r) => setTimeout(r, 30));
  if (latest.settings.rangeCount !== 23) throw new Error('Reconnect did not load winning tab state');
}
export async function reset() {
  await actions.resetLocalSync();
  for (let i = 0; i < 100; i++) {
    const record = await readWalletRecord(scope);
    if (!record.raw) {
      root.unmount();
      return;
    }
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('Mounted reset did not commit');
}
