import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  resolve: {
    tsconfigPaths: true,
    alias: {
      '@deepseek-ai/dsh-fs': fileURLToPath(new URL('./vendor/deepseek-harness/packages/fs/fs/src/index.ts', import.meta.url)),
      '#unkernel': fileURLToPath(new URL('./vendor/unkernel/js', import.meta.url)),
      '#easytier-runtime': fileURLToPath(new URL('./vendor/easytier/easytier-js/runtime/src', import.meta.url)),
    },
  },
  test: {
    name: 'unit',
    environment: 'node',
    include: ['tests/unit/**/*.test.ts'],
    testTimeout: 120_000,
    hookTimeout: 120_000,
    server: {
      deps: {
        external: [/^@mercuryworkshop\/epoxy-tls/],
      },
    },
  },
})
