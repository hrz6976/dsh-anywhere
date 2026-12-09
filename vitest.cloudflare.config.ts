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
              assets: {
                directory: './dist',
                binding: 'ASSETS',
                routerConfig: {
                  has_user_worker: true,
                },
              },
            },
          }),
        ],
        test: {
          name: 'cloudflare-worker',
          include: ['tests/cloudflare/worker.test.ts'],
        },
      },
    ],
  },
})
