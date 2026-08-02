import type { LightClientState } from '../wallet/types';

export const MAX_ROWS = 20_000;
export const PROFILE_FIELDS = ['fullOutputKeys', 'cutthrough', 'cutthroughStart'];

export type Snapshot = Pick<
  LightClientState,
  | 'local'
  | 'walletOutputs'
  | 'transactions'
  | 'spendableUtxos'
  | 'labels'
  | 'walletAccountingHead'
  | 'reorgPending'
  | 'settings'
  | 'profile'
  | 'headerCheckpoint'
  | 'trustedAnchor'
  | 'headerVerification'
  | 'walletUndo'
  | 'sampledHeaderDisagreement'
  | 'recovery'
> & {
  wallet: Pick<
    LightClientState['wallet'],
    | 'setupComplete'
    | 'setupKind'
    | 'selectedFiat'
    | 'fiatRatePerBtc'
    | 'lastOnlineHeight'
    | 'lastOnlineAt'
    | 'importedHistory'
  >;
};
export const outputNames =
  'uid status addedAt spendSignalHeight lastSeenSpentIdHeight confirmedOutput silentPayment confirmedSpendingBlock verifiedThroughHeight reservedByTxid'.split(
    ' ',
  );
export const creationNames =
  'tid txid vout scriptPubKey valueSat creationHeight creationBlockHash coinbase sameBlockSpendingTxid'.split(' ');
export const derivationNames = 'scanPoint k label isChange spendTweak outputPublicKey'.split(' ');
export const txNames =
  'id txid direction amountSat feeSat dateTime labelId confirmations note rawTxHex rbfChangeOutputIndex replacesTxid replacementAttemptTxid confirmedConflict rbfIncrementalRelayFeeSatVb source blockHeight blockHash walletInputSat walletOutputSat amountIncludesFee'.split(
    ' ',
  );
export const utxoNames =
  'id txid vout valueSat scriptPubKey confirmed labelId address source reservedByTxid tid creationHeight creationBlockHash coinbase confirmations'.split(
    ' ',
  );
