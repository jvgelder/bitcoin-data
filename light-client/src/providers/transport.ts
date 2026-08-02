import type { FetchTransport } from 'sp-light-client/client';

/** Resolve the host fetch at call time; the library never selects a network transport. */
export const hostFetch: FetchTransport = (input, init) => fetch(input, init);
