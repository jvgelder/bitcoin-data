# ─────────────────────────────────────────────
# bitcoindata light-client – Development Container
# ─────────────────────────────────────────────
FROM --platform=$BUILDPLATFORM node:24.23.0-bookworm AS base

ENV PNPM_HOME=/pnpm \
    PATH=/pnpm:$PATH \
    VITE_HOST=0.0.0.0

# Corepack is bundled with Node and provides the pnpm shim declared in
# package.json. No native build toolchain is required for the current browser UI.
RUN corepack enable

WORKDIR /app

# ─────────────────────────────────────────────
# dev stage – used by podman/docker compose
# ─────────────────────────────────────────────
FROM base AS dev

# Copy the whole client so the build does not depend on which optional files
# (lockfile, pnpm workspace, packages/sp-light-client-core) the checkout has. Compose bind
# mounts the source tree over /app and keeps node_modules and the built client
# package in named volumes; this copy is for non-bind-mounted runs.
COPY . ./
# Scripts are skipped because the root postinstall builds packages/sp-light-client-core; it is
# built explicitly when present (the TypeScript workspace packages).
RUN pnpm config set store-dir /app/node_modules/.pnpm-store \
  && if [ -f pnpm-lock.yaml ]; then pnpm install --frozen-lockfile --ignore-scripts; \
     else pnpm install --ignore-scripts; fi \
  && if [ -f packages/sp-light-client-core/package.json ]; then pnpm run build:core; fi

# Compose publishes the selected container port; no fixed EXPOSE is needed.
CMD ["sh", "-lc", "pnpm exec vite --host \"${VITE_HOST:-0.0.0.0}\" --port \"${VITE_PORT:-5173}\" --strictPort"]
