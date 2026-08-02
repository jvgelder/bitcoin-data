# @bitcoindata/common

Internal, dependency-free shared TypeScript utilities. Owns generic byte conversions, input guards, error formatting, cancellation and cooperative yielding, network names and shared Bitcoin identity types, and structural work-counter interfaces. It defines no application budgets, header rules, BIP352 arithmetic or network clients.

Consumers import the public package root. Build with `pnpm --filter @bitcoindata/common build` or the workspace `pnpm run build:core`.
