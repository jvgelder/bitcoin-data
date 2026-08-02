# @silent-payments/wallet

Private reusable wallet logic retained from Stage 103, deliberately outside both scanning packages. `/accounting` provides balances, exact coverage, reservations, history and rollback projection. `/spending` provides coin selection, PSBT/BIP375 construction, DLEQ, signing, replacement rules and commit-before-relay lifecycle. It depends on the scanning core for shared crypto, types and network primitives; neither scanning library imports it. Storage, secret custody, entropy, provider policy and broadcast callbacks remain host capabilities. The `examples/offline-psbt.mjs` script illustrates offline spending. Build via `pnpm run build:core` in the client workspace.

Reservation collection and rewind projections accept a host-owned `WorkCounter` argument. The browser passes a fresh `ProcessingBudget` from `sp-light-client/resources`; the wallet package does not choose resource limits or depend on the HTTP client.
