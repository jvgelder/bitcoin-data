# Caravan adaptations

Source: https://github.com/caravan-bitcoin/caravan/pull/496
Pinned revision: `b3b39754619a9cc06d9c92801927e5639bbd60e7`.
Copyright (c) 2024 Caravan. MIT license: [LICENSE-Caravan](LICENSE-Caravan).

- `src/spending/dleq.ts`: verification flow/equations adapted from
  `packages/caravan-psbt/src/psbtv2/dleq.ts`. Uses the existing secp256k1 point wrapper,
  Uint8Array and tagged hashes. Uses zero-capable public multiplication;
  compressed keys remain strictly checked. No Node crypto import or fallback
  randomness; generation still requires host-provided auxiliary randomness.
- `src/spending/silentPayments.ts`: bytewise ordering and output-index tie break
  adapted from `groupSilentPaymentOutputs` in `psbtv2/silentpayment.ts`.
  Scan-key ordering is retained for the existing public API.

These are adapted excerpts, not an upstream package dependency. Review upstream
changes explicitly; do not update them automatically. The larger Caravan PSBT
class and its bitcoinjs v6 dependency were not imported. Existing bounded PSBT
parsing, proof coverage and wallet-intent validation remain authoritative.
