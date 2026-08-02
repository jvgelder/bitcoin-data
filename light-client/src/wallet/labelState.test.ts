import { expect, it } from 'vitest';
import { createNextLabel } from './labelState';
import { initialLightClientState } from './lightClientState';

it('allocates the last available label without overwriting it when all IDs are used', () => {
  const timestamp = '2026-01-01T00:00:00.000Z';
  const labels = Array.from({ length: 99 }, (_, index) => ({
    id: index + 1,
    path: [`label-${index + 1}`],
    createdAt: timestamp,
    updatedAt: timestamp,
  }));
  const full = createNextLabel({ ...initialLightClientState, labels }, ['last']);
  expect(full.labels.at(-1)).toMatchObject({ id: 100, path: ['last'] });
  const exhausted = createNextLabel(full, ['must-not-overwrite']);
  expect(exhausted.labels).toBe(full.labels);
  expect(exhausted.events.at(-1)).toMatchObject({ level: 'error' });
});
