import { cloudflareTest } from '@cloudflare/vitest-plugin'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    projects: [
      {
        plugins: [
          cloudflareTest({
            main: './src/edge/worker.js',
            miniflare: {
              compatibilityDate: '2026-11-01',
              r2Buckets: ['DISTROS'],
              durableObjects: {
                WISP: { className: 'WispContainer', useSQLite: true },
              },
              assets: {
                directory: './dist',
                binding: 'ASSETS',
                routerConfig: {
                  has_user_worker: true,
                },
              },
              bindings: {
                WISP_DISABLED: '0',
              },
            },
          }),
        ],
        test: {
          name: 'cloudflare-worker',
          include: ['tests/cloudflare/worker.test.ts'],
        },
      },
      {
        test: {
          name: 'wisp-container',
          environment: 'node',
          include: ['tests/cloudflare/wisp-container.test.ts'],
        },
      },
    ],
  },
})
