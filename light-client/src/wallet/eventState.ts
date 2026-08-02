import type { ClientEvent, ClientEventLevel, LightClientState } from './types';

const MAX_EVENTS = 120;

export function appendClientEvent(state: LightClientState, level: ClientEventLevel, message: string): LightClientState {
  return { ...state, events: addEvent(state.events, level, message) };
}

export function clearEvents(state: LightClientState): LightClientState {
  return { ...state, events: [] };
}

export function addEvent(events: ClientEvent[], level: ClientEventLevel, message: string): ClientEvent[] {
  return addManyEvents(events, [[level, message]]);
}

export function addManyEvents(events: ClientEvent[], additions: [ClientEventLevel, string][]): ClientEvent[] {
  const next = additions.reduce<ClientEvent[]>(
    (acc, [level, message]) => {
      acc.push({
        id: `${Date.now()}-${Math.random().toString(16).slice(2)}`,
        level,
        message,
        timestamp: new Date().toISOString(),
      });
      return acc;
    },
    [...events],
  );
  return next.slice(-MAX_EVENTS);
}
