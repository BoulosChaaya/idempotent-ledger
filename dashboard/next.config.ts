import path from 'node:path';
import type { NextConfig } from 'next';

// Next.js 16 (docs bundled at node_modules/next/dist/docs). Read-only operator
// dashboard; see docs/observability-design.md §10 and decision 0014.
const nextConfig: NextConfig = {
  // A self-contained server (.next/standalone/server.js) with only the files
  // it needs: a small runtime image without the full node_modules.
  output: 'standalone',
  // This folder is the whole app. Without these, Next finds the ledger's own
  // pnpm-lock.yaml one level up, treats the repo as a monorepo, and nests the
  // standalone output under dashboard/. (In the Docker build only this folder
  // is the context, so it's the root anyway; this keeps local builds the same.)
  turbopack: { root: path.join(__dirname) },
  outputFileTracingRoot: path.join(__dirname),
  // Don't advertise the framework and version to every response.
  poweredByHeader: false,
  reactStrictMode: true,
  async headers() {
    return [
      {
        source: '/:path*',
        headers: [
          // The Content-Security-Policy is set per request in proxy.ts (it
          // needs a fresh nonce); these are the static ones.
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'Referrer-Policy', value: 'no-referrer' },
          { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=()' },
          // Operator data: never stored by a browser or proxy cache.
          { key: 'Cache-Control', value: 'no-store' },
        ],
      },
    ];
  },
};

export default nextConfig;
