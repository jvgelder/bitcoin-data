/**
 * New-transaction notifications. On Android, page-constructed Notifications
 * are unsupported inside Chrome, so the service worker registration path is
 * preferred with the constructor as a desktop fallback.
 */
import type { WalletTransaction } from './state/types';
import { formatSats } from './utils/format';

export function notificationsSupported(): boolean {
  return typeof Notification !== 'undefined';
}

export async function ensureNotificationPermission(): Promise<boolean> {
  if (!notificationsSupported()) return false;
  if (Notification.permission === 'granted') return true;
  if (Notification.permission === 'denied') return false;
  try {
    return (await Notification.requestPermission()) === 'granted';
  } catch {
    return false;
  }
}

async function show(title: string, body: string): Promise<void> {
  if (!notificationsSupported() || Notification.permission !== 'granted') return;
  try {
    const registration = 'serviceWorker' in navigator ? await navigator.serviceWorker.getRegistration() : undefined;
    if (registration) {
      await registration.showNotification(title, { body, icon: './icons/icon-192.png', tag: 'sp-wallet-tx' });
      return;
    }
    new Notification(title, { body, icon: './icons/icon-192.png', tag: 'sp-wallet-tx' });
  } catch {
    // Notifications are best-effort.
  }
}

export async function notifyNewTransactions(transactions: WalletTransaction[]): Promise<void> {
  const received = transactions.filter((tx) => tx.direction === 'received');
  if (received.length === 0) return;
  if (received.length === 1) {
    await show('New transaction found', `Received ${formatSats(received[0].amountSat)} (txid ${received[0].txid.slice(0, 12)}…)`);
    return;
  }
  const totalSat = received.reduce((total, tx) => total + tx.amountSat, 0);
  await show('New transactions found', `${received.length} incoming transactions totaling ${formatSats(totalSat)}.`);
}
