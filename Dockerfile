# syntax=docker/dockerfile:1
# Three targets from one file:
#   dev      all dependencies + sources: runs migrations (dbmate) and tests
#   build    compiles TypeScript
#   runtime  production dependencies + compiled JS only, runs as non-root
# Debian (glibc), not Alpine: the Kafka client in Phase 3 is native (decision 0002).

FROM node:22-bookworm-slim AS base
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH
RUN corepack enable
WORKDIR /app

FROM base AS dev
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile
COPY . .

FROM dev AS build
RUN pnpm build

FROM base AS runtime
ENV NODE_ENV=production
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile --prod
COPY --from=build /app/dist ./dist
# The official node image ships an unprivileged "node" user.
USER node
EXPOSE 3000
CMD ["node", "dist/main.js"]
