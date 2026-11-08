# syntax=docker/dockerfile:1
# The operator dashboard (Phase 5e). Adapted from Next.js 16.4.5's official
# examples/with-docker: three stages, and the runtime holds only the
# standalone server (output: 'standalone' in next.config.ts), not node_modules.
# Same Node line and Debian base as the ledger's own image.

FROM node:22-bookworm-slim AS deps
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile

FROM node:22-bookworm-slim AS build
WORKDIR /app
RUN corepack enable
COPY --from=deps /app/node_modules ./node_modules
COPY . .
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1
RUN pnpm build

FROM node:22-bookworm-slim AS runtime
WORKDIR /app
# No anonymous usage reporting from a lab machine.
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 PORT=3000 HOSTNAME=0.0.0.0
COPY --from=build --chown=node:node /app/.next/standalone ./
COPY --from=build --chown=node:node /app/.next/static ./.next/static
# The official image's unprivileged user.
USER node
EXPOSE 3000
CMD ["node", "server.js"]
