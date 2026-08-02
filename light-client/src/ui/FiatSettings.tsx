import { useEffect, useRef, useState } from 'react';
import { errorMessage } from '@bitcoindata/common';
import { fetchFiatRates, PRICE_SOURCES, type PriceSource } from '../providers/fiatRates';
import { hostFetch } from '../providers/transport';
import { setPublicFiatRates, usePublicFiatRates } from '../settings/fiatRates';
import { useLightClientActions, useLightClientSelector } from './LightClientProvider';
import type { FiatCurrency } from '../wallet/types';
import { Button, Card, Field, Input, PrimaryButton, Select } from './ui';

export function FiatSettings() {
  const wallet = useLightClientSelector((s) => s.wallet);
  const actions = useLightClientActions();
  const publicRates = usePublicFiatRates(wallet.selectedFiat);
  const [currency, setCurrency] = useState(wallet.selectedFiat);
  const [manualRate, setManualRate] = useState(String(wallet.fiatRatePerBtc || ''));
  const [source, setSource] = useState<PriceSource>(publicRates?.source ?? 'mempool.space');
  const [loading, setLoading] = useState(false);
  const request = useRef<AbortController | undefined>(undefined);
  useEffect(() => () => request.current?.abort(), []);
  const [message, setMessage] = useState<string>();
  const rate = Number(manualRate || 0);
  const validRate = Number.isFinite(rate) && rate >= 0 && rate <= 1e12;

  function saveManual() {
    if (!validRate) return;
    setPublicFiatRates(undefined);
    actions.setFiatDisplay(currency, rate);
    setMessage('Manual rate saved. Historical values require downloaded price history.');
  }

  async function download() {
    const controller = new AbortController();
    request.current?.abort();
    request.current = controller;
    setLoading(true);
    setMessage(undefined);
    try {
      const next = await fetchFiatRates(source, currency, hostFetch, controller.signal);
      controller.signal.throwIfAborted();
      actions.setFiatDisplay(currency, rate);
      setPublicFiatRates(next);
      setMessage(
        `Downloaded ${next.history.length} price samples. Current quote: ${new Date(next.current.time * 1000).toLocaleString()}.`,
      );
    } catch (error) {
      if (!controller.signal.aborted) setMessage(errorMessage(error));
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  }

  return (
    <Card
      title="Fiat display"
      subtitle="Optional public BTC prices for the balance and historical transaction values. No requests are made until you download prices."
    >
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Currency">
          <Select
            disabled={loading}
            value={currency}
            onChange={(event) => {
              setCurrency(event.target.value as FiatCurrency);
              setManualRate('');
            }}
          >
            <option value="EUR">Euro</option>
            <option value="USD">US dollar</option>
            <option value="GBP">British pound</option>
            <option value="CHF">Swiss franc</option>
          </Select>
        </Field>
        <Field label="Public price source">
          <Select disabled={loading} value={source} onChange={(event) => setSource(event.target.value as PriceSource)}>
            {(Object.keys(PRICE_SOURCES) as PriceSource[]).map((name) => (
              <option key={name}>{name}</option>
            ))}
          </Select>
        </Field>
        <Field label="Manual fallback rate per BTC" hint="Used for the balance only, never for historical values.">
          <Input
            disabled={loading}
            type="number"
            min={0}
            max={1e12}
            step="0.01"
            value={manualRate}
            onChange={(event) => setManualRate(event.target.value)}
          />
        </Field>
        <div className="flex flex-wrap items-end gap-2">
          <Button type="button" disabled={loading || !validRate} onClick={saveManual}>
            Use manual rate
          </Button>
          <PrimaryButton type="button" disabled={loading || !validRate} onClick={() => void download()}>
            {loading ? 'Downloading…' : 'Download prices'}
          </PrimaryButton>
        </div>
      </div>
      <p className="mt-3 text-xs text-slate-400">
        The selected provider sees your IP and currency, not your addresses, amounts or transaction dates. Rates are
        indicative, cached for this browser session and not used for signing or accounting. Older history can be weekly.
      </p>
      {publicRates && (
        <p className="mt-2 text-sm text-slate-300">
          Active source: {publicRates.source} · quote {new Date(publicRates.current.time * 1000).toLocaleString()}
        </p>
      )}
      {message && (
        <p role="status" className="mt-2 text-sm text-slate-300">
          {message}
        </p>
      )}
    </Card>
  );
}
