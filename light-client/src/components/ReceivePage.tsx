import { useEffect, useMemo, useState } from 'react';
import { silentPaymentAddressForLabel, walletLabelIdToBip352Label } from '../keys/silentPaymentAddress';
import { buildBitcoinUri } from '../payments/paymentRequest';
import { QrCode } from '../qr/QrCode';
import { useLightClientState } from '../state/LightClientProvider';
import { Card, EmptyState, Field, GhostButton, Input, Select } from './ui';
import { CopyIcon } from './icons';

const SATS_PER_BTC = 100_000_000;

function CopyButton({ text, label = 'Copy' }: { text: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return undefined;
    const timer = setTimeout(() => setCopied(false), 1_500);
    return () => clearTimeout(timer);
  }, [copied]);
  return (
    <GhostButton
      className="inline-flex items-center gap-2"
      onClick={() => {
        navigator.clipboard
          .writeText(text)
          .then(() => setCopied(true))
          .catch(() => setCopied(false));
      }}
    >
      <CopyIcon />
      {copied ? 'Copied!' : label}
    </GhostButton>
  );
}

export function ReceivePage() {
  const state = useLightClientState();
  const receivingLabels = useMemo(() => state.labels.filter((label) => label.id !== 1), [state.labels]);
  const [labelId, setLabelId] = useState(receivingLabels[0]?.id ?? 2);
  const [address, setAddress] = useState<string>();
  const [error, setError] = useState<string>();
  const [amountBtc, setAmountBtc] = useState('');
  const [message, setMessage] = useState('');

  useEffect(() => {
    let active = true;
    setAddress(undefined);
    setError(undefined);
    if (!state.walletKey) return undefined;
    silentPaymentAddressForLabel(state.walletKey, labelId, state.manifest?.network)
      .then((next) => {
        if (active) setAddress(next);
      })
      .catch((err) => {
        if (active) setError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      active = false;
    };
  }, [labelId, state.manifest?.network, state.walletKey]);

  const request = useMemo(() => {
    if (!address) return undefined;
    try {
      const trimmed = amountBtc.trim();
      let amountSat: number | undefined;
      if (trimmed) {
        if (!/^\d+(\.\d{1,8})?$/.test(trimmed)) throw new Error('Amount must be a BTC value with up to 8 decimal places.');
        const [whole, fraction = ''] = trimmed.split('.');
        amountSat = Number(whole) * SATS_PER_BTC + Number(fraction.padEnd(8, '0'));
        if (amountSat <= 0) throw new Error('Amount must be greater than zero.');
      }
      return { uri: buildBitcoinUri({ address, amountSat, message }), error: undefined };
    } catch (err) {
      return { uri: undefined, error: err instanceof Error ? err.message : String(err) };
    }
  }, [address, amountBtc, message]);

  if (!state.walletKey) {
    return <Card title="Receive"><EmptyState>Load a wallet before creating a receive address.</EmptyState></Card>;
  }

  return (
    <Card title="Receive" subtitle="Select a wallet label, then share the Silent Payment address or a BIP-21 payment request. The /change label is intentionally hidden from receive because it is reserved for wallet change.">
      <div className="space-y-5">
        <Field label="Label">
          <Select value={labelId} onChange={(event) => setLabelId(Number(event.target.value))}>
            {receivingLabels.map((label) => (
              <option key={label.id} value={label.id}>/{label.path.join('/')} · label {walletLabelIdToBip352Label(label.id)}</option>
            ))}
          </Select>
        </Field>
        {error ? <p className="text-sm text-rose-200">{error}</p> : null}
        {address ? (
          <>
            <div className="grid gap-5 lg:grid-cols-[auto_1fr]">
              <QrCode value={address} title="Silent Payment address" />
              <div>
                <div className="text-xs uppercase tracking-wide text-slate-500">Silent Payment address</div>
                <div className="mt-2 break-all rounded-2xl border border-slate-800 bg-slate-950/60 p-4 font-mono text-sm text-slate-100">{address}</div>
                <div className="mt-3"><CopyButton text={address} label="Copy address" /></div>
                <p className="mt-3 text-sm text-slate-400">Address contains public scan and public spend keys. Wallet-specific private scan/spend keys are not sent to the light server.</p>
              </div>
            </div>

            <section className="rounded-2xl border border-slate-800 bg-slate-950/40 p-4">
              <h3 className="font-semibold text-slate-100">Payment request (BIP-21)</h3>
              <p className="mt-1 text-sm text-slate-400">Optionally attach an amount and message; the request encodes as a bitcoin: URI.</p>
              <div className="mt-4 grid gap-4 sm:grid-cols-2">
                <Field label="Amount (BTC, optional)">
                  <Input value={amountBtc} onChange={(event) => setAmountBtc(event.target.value)} placeholder="0.001" inputMode="decimal" />
                </Field>
                <Field label="Message (optional)">
                  <Input value={message} onChange={(event) => setMessage(event.target.value)} placeholder="Invoice #42" />
                </Field>
              </div>
              {request?.error ? <p className="mt-3 text-sm text-rose-200">{request.error}</p> : null}
              {request?.uri ? (
                <div className="mt-4 grid gap-5 lg:grid-cols-[auto_1fr]">
                  <QrCode value={request.uri} title="bitcoin: payment request" />
                  <div>
                    <div className="text-xs uppercase tracking-wide text-slate-500">bitcoin: URI</div>
                    <div className="mt-2 break-all rounded-2xl border border-slate-800 bg-slate-950/60 p-4 font-mono text-sm text-slate-100">{request.uri}</div>
                    <div className="mt-3"><CopyButton text={request.uri} label="Copy request" /></div>
                  </div>
                </div>
              ) : null}
            </section>
          </>
        ) : !error ? (
          <EmptyState>Generating address…</EmptyState>
        ) : null}
      </div>
    </Card>
  );
}
