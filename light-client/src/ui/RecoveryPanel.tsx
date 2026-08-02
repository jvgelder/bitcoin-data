import { errorMessage } from '@bitcoindata/common';
import { useRef, useState } from 'react';
import { useLightClientActions, useLightClientSelector } from './LightClientProvider';
import { shareQrFrames, StateShareCollector } from '../wallet/stateShare';
import type { RecoveryPlan } from '../sync/recoveryPlan';
import { QrCode } from './qr/QrCode';
import { QrScanner } from './qr/QrScanner';
import { Button, Card, Field, Input, Select, Toggle } from './ui';
export function RecoveryPanel() {
  const recovery = useLightClientSelector((s) => s.recovery);
  const walletLabels = useLightClientSelector((s) => s.labels);
  const actions = useLightClientActions();
  const [mode, setMode] = useState<RecoveryPlan['mode']>(recovery?.mode ?? 'full');
  const [height, setHeight] = useState(recovery?.birthday?.height.toString() ?? '');
  const [hash, setHash] = useState(recovery?.birthday?.hash ?? '');
  const [labels, setLabels] = useState(true),
    [reservations, setReservations] = useState(true),
    [birthday, setBirthday] = useState(true);
  const [labelIds, setLabelIds] = useState(walletLabels.map((l) => l.id).join(','));
  const [frames, setFrames] = useState<string[]>([]),
    [frame, setFrame] = useState(0),
    [message, setMessage] = useState('');
  const collector = useRef(new StateShareCollector());
  const attempt = (work: () => void) => {
    try {
      work();
    } catch (e) {
      setMessage(errorMessage(e));
    }
  };
  function scan(value: string) {
    attempt(() => {
      const data = collector.current.add(value);
      if (data) {
        actions.importStateShare(data);
        collector.current = new StateShareCollector();
        setMessage('Public state merged. Shared checkpoints do not advance your scan. Sync to verify recovery.');
      } else setMessage(`Received ${collector.current.count}/${collector.current.expected} QR frames.`);
    });
  }
  return (
    <Card
      title="Recovery and device sharing"
      subtitle="Connect the same wallet keys and archive on each device. QR shares public metadata only; back up keys separately."
    >
      <div className="space-y-4">
        <Field label="Recovery mode">
          <Select value={mode} onChange={(e) => setMode(e.target.value as RecoveryPlan['mode'])}>
            <option value="full">Full archive history</option>
            <option value="birthday">Available funds from birthday</option>
            <option value="offline-gap">Resume verified offline checkpoint</option>
          </Select>
        </Field>
        <Field label="Birthday block height (optional for full/resume)">
          <Input value={height} onChange={(e) => setHeight(e.target.value)} inputMode="numeric" />
        </Field>
        <Field label="Birthday block hash (optional)">
          <Input value={hash} onChange={(e) => setHash(e.target.value)} />
        </Field>
        <p className="text-sm text-slate-400">
          Full recovery starts at the archive origin with creation filters disabled. Birthday recovery may omit spent
          history. An archive starting after your birthday cannot recover earlier payments.
        </p>
        <Button
          onClick={() =>
            attempt(() => {
              if (height && !/^(0|[1-9][0-9]*)$/.test(height)) throw new Error('Enter an integer birthday height');
              actions.configureRecovery(mode, height ? { height: Number(height), hash: hash || undefined } : undefined);
              setMessage('Recovery prepared. Start sync to verify the chain and scan.');
            })
          }
        >
          Prepare recovery
        </Button>
        <Toggle checked={labels} onChange={setLabels} label="Share labels" />
        {labels ? (
          <Field label="Label IDs to share (comma separated, at most 32)">
            <Input value={labelIds} maxLength={128} onChange={(e) => setLabelIds(e.target.value)} />
          </Field>
        ) : null}
        <Toggle checked={reservations} onChange={setReservations} label="Share spend reservations" />
        <Toggle checked={birthday} onChange={setBirthday} label="Share birthday" />
        <Button
          onClick={() =>
            attempt(() => {
              setFrames(
                shareQrFrames(
                  actions.exportPublicState({
                    labels: labels
                      ? labelIds
                          .split(',')
                          .filter((x) => x.trim())
                          .map((x) => Number(x.trim()))
                      : undefined,
                    reservations,
                    birthday,
                    checkpoint: true,
                  }),
                ),
              );
              setFrame(0);
              setMessage('Public wallet identity and selected metadata are visible to anyone scanning these codes.');
            })
          }
        >
          Create public state QR
        </Button>
        {frames.length > 0 ? (
          <div className="space-y-3">
            <QrCode value={frames[frame]} title={`Public state ${frame + 1}/${frames.length}`} />
            <Button disabled={frame === 0} onClick={() => setFrame(frame - 1)}>
              Previous
            </Button>{' '}
            <Button disabled={frame === frames.length - 1} onClick={() => setFrame(frame + 1)}>
              Next
            </Button>
            <Input readOnly value={frames[frame]} aria-label="QR frame text" />
          </div>
        ) : null}
        <QrScanner onScan={scan} />
        <Button
          onClick={() => {
            collector.current = new StateShareCollector();
            setMessage('QR import cleared.');
          }}
        >
          Clear QR import
        </Button>
        {message ? (
          <p role="status" className="text-sm text-slate-300">
            {message}
          </p>
        ) : null}
      </div>
    </Card>
  );
}
