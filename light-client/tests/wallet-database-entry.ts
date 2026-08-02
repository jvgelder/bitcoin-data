import * as dbApi from '../src/storage/walletDatabase';
import { WalletPersistence } from '../src/storage/walletPersistence';
import { initialLightClientState } from '../src/wallet/lightClientState';
import { progressScope } from '../src/storage/persistence';
import * as walletProvider from './wallet-provider.fixture';
import { runWorkerContracts } from './worker-transfer.fixture';

// Declare the full fixture dependency graph before Playwright starts testing.
// Late imports from page.evaluate() can trigger a Vite optimizer reload.
Object.assign(globalThis, {
  walletDatabaseFixture: {
    dbApi,
    WalletPersistence,
    initialLightClientState,
    progressScope,
    walletProvider,
    runWorkerContracts,
  },
});
