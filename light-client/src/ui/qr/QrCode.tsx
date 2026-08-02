import { errorMessage } from '@bitcoindata/common';
import { useEffect, useState } from 'react';
import QRCode from 'qrcode';
import { EmptyState } from '../ui';

export function QrCode({ value, title }: { value: string; title?: string }) {
  // Results are tagged with their input so a stale render is never shown for a new value.
  const [result, setResult] = useState<{ value: string; dataUrl?: string; error?: string }>();

  useEffect(() => {
    let active = true;
    QRCode.toDataURL(value, { errorCorrectionLevel: 'M', margin: 2, width: 320 })
      .then((url) => {
        if (active) setResult({ value, dataUrl: url });
      })
      .catch((err: unknown) => {
        if (active) setResult({ value, error: errorMessage(err) });
      });
    return () => {
      active = false;
    };
  }, [value]);

  const { dataUrl, error } = result?.value === value ? result : {};
  if (error) return <EmptyState>Could not render QR code: {error}</EmptyState>;
  if (!dataUrl) return <EmptyState>Rendering QR code…</EmptyState>;

  return (
    <div className="inline-flex flex-col items-center gap-3 rounded-2xl border border-slate-800 bg-white p-4 text-slate-950">
      <img src={dataUrl} alt={title ?? 'QR code'} width={320} height={320} className="h-72 w-72 rounded-xl" />
      {title ? <div className="max-w-72 break-all text-center text-xs text-slate-600">{title}</div> : null}
    </div>
  );
}
