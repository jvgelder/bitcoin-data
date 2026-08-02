/**
 * Payment notifications. On Android, page-constructed Notifications are
 * unsupported inside Chrome, so the service worker registration path is
 * preferred with the constructor as a desktop fallback. Notifications can show
 * on a lock screen, so amounts are only included when the user opts in.
 */
import type { PaymentEvent } from './paymentEvents';
import { formatBtcFromSats } from '../utils/format';

const ICON = './icons/icon-192.png';
/** Tags replace an earlier notification of the same kind instead of stacking. */
const PENDING_TAG = 'sp-wallet-pending';
const CONFIRMED_TAG = 'sp-wallet-confirmed';

export function notificationsSupported(): boolean {
  return typeof Notification !== 'undefined';
}

/** Ask for permission. Call from a user action: Firefox only prompts after a click. */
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

async function show(title: string, body: string, tag: string): Promise<void> {
  if (!notificationsSupported() || Notification.permission !== 'granted') return;
  try {
    const registration = 'serviceWorker' in navigator ? await navigator.serviceWorker.getRegistration() : undefined;
    if (registration) {
      await registration.showNotification(title, { body, icon: ICON, tag });
      return;
    }
    new Notification(title, { body, icon: ICON, tag });
  } catch {
    // Notifications are best-effort.
  }
}

interface NotificationText {
  title: string;
  body: string;
}

const total = (events: PaymentEvent[]) => events.reduce((sum, event) => sum + event.amountSat, 0);

/** Text for newly discovered unconfirmed payments. */
export function pendingPaymentText(events: PaymentEvent[], showAmounts: boolean): NotificationText {
  const title = events.length === 1 ? 'Possible incoming payment' : `${events.length} possible incoming payments`;
  return {
    title,
    body: showAmounts
      ? `${formatBtcFromSats(total(events))}, unverified and not yet confirmed.`
      : 'Open the wallet for details.',
  };
}

/** Text for newly confirmed deposits. */
export function confirmedPaymentText(events: PaymentEvent[], showAmounts: boolean): NotificationText {
  const title = events.length === 1 ? 'Payment received' : `${events.length} payments received`;
  return {
    title,
    body: showAmounts ? `${formatBtcFromSats(total(events))} confirmed.` : 'Open the wallet for details.',
  };
}

export async function notifyPendingPayments(events: PaymentEvent[], showAmounts: boolean): Promise<void> {
  const text = pendingPaymentText(events, showAmounts);
  await show(text.title, text.body, PENDING_TAG);
}

export async function notifyConfirmedPayments(events: PaymentEvent[], showAmounts: boolean): Promise<void> {
  const text = confirmedPaymentText(events, showAmounts);
  await show(text.title, text.body, CONFIRMED_TAG);
}
