import type { ChainTip } from '@bitcoindata/common';
import type { ConfirmedOutput, ReceiveDerivation } from 'sp-light-client-core/scanning';

export type WalletOutputStatus = 'tracked' | 'spend-signal' | 'confirmed-spent';

export interface WalletSpendableUtxo {
  id: string;
  txid: string;
  vout: number;
  valueSat: number;
  scriptPubKey: string;
  confirmed: boolean;
  labelId: number;
  address?: string;
  source?: 'scanner' | 'history-import' | 'demo';
  /**
   * Set when the output is already used by a local/unconfirmed spend.
   * Reserved outputs are still wallet history, but they are not open/unused
   * balance and should not be selected for a new spend.
   */
  reservedByTxid?: string;
  derivedPrivateKey?: string;
  tid?: number;
  creationHeight?: number;
  creationBlockHash?: string;
  coinbase?: boolean;
  confirmations?: number;
  silentPayment?: ReceiveDerivation;
}

export interface WalletOutputState {
  uid: number;
  status: WalletOutputStatus;
  addedAt: string;
  spendSignalHeight?: number;
  lastSeenSpentIdHeight?: number;
  confirmedOutput?: ConfirmedOutput;
  silentPayment?: ReceiveDerivation;
  confirmedSpendingBlock?: { height: number; hash: string; txid: string };
  /** Contiguous verified creation and light spent-ID coverage. */
  verifiedThroughHeight?: number;
  reservedByTxid?: string;
}

export interface WalletTransaction {
  id: string;
  txid: string;
  direction: 'sent' | 'received';
  amountSat: number;
  feeSat?: number;
  dateTime: string;
  labelId: number;
  confirmations?: number;
  note?: string;
  rawTxHex?: string;
  rbfChangeOutputIndex?: number;
  /** Locally saved replacement intent; these links do not prove mempool replacement. */
  replacesTxid?: string;
  replacementAttemptTxid?: string;
  /** Exact body/header-verified conflict; invalidated and rebuilt on chain replay. */
  confirmedConflict?: { height: number; hash: string; txid: string };
  /** Local relay-rate assumption used when preparing this replacement. */
  rbfIncrementalRelayFeeSatVb?: number;
  demo?: boolean;
  source?: 'scanner';
  blockHeight?: number;
  blockHash?: string;
  walletInputSat?: number;
  walletOutputSat?: number;
  /** Exact fee is known only when all transaction inputs belong to this wallet. */
  amountIncludesFee?: boolean;
}

/** Only accounting inputs; host-specific fields remain outside the component.
 * Receive observations must already pass the host's header/body/input proof gates.
 */
export interface WalletAccountingState {
  /** Host policy; the browser selects three confirmations. */
  minimumConfirmations?: number;
  walletOutputs: WalletOutputState[];
  spendableUtxos: WalletSpendableUtxo[];
  transactions: WalletTransaction[];
  walletAccountingHead?: { height: number; hash: string; nextTid: number };
  tip?: ChainTip;
  local: { lastHeight?: number };
  recovery?: { reservations: readonly (readonly [string, string])[] };
  reorgPending?: {
    ancestor: number;
    height: number;
    hash: string;
    reservations: readonly (readonly [string, string])[];
  };
  wallet: { balanceSat: number; lastOnlineHeight?: number; lastOnlineAt?: string };
}

/** Widen fields recalculated by accounting, retaining unrelated host metadata. */
export type WalletAccountingResult<S extends WalletAccountingState> = Omit<
  S,
  'walletOutputs' | 'spendableUtxos' | 'transactions' | 'walletAccountingHead' | 'wallet'
> &
  Pick<WalletAccountingState, 'walletOutputs' | 'spendableUtxos' | 'transactions' | 'walletAccountingHead'> & {
    wallet: Omit<S['wallet'], 'balanceSat' | 'lastOnlineHeight' | 'lastOnlineAt'> & WalletAccountingState['wallet'];
  };
