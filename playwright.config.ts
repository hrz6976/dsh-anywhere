import { networkInterfaces } from 'node:os'
import { defineConfig, devices } from '@playwright/test'

const PORT = Number(process.env.E2E_PORT ?? 4319)
const LAN_IP = Object.values(networkInterfaces()).flat().find(i => i?.family === 'IPv4' && !i.internal)?.address
const CI = process.env.CI !== undefined
const chrome = process.env.DSH_TEST_CHROME
if (chrome && (!['116', '126', '137'].includes(chrome) || !process.env.CHROME_EXECUTABLE)) {
  throw new Error('Set DSH_TEST_CHROME to 116, 126 or 137 and CHROME_EXECUTABLE to the matching Chrome binary')
}

export default defineConfig({
  testDir: './tests',
  testMatch: '**/*.spec.ts',
  timeout: 60_000,
  expect: { timeout: 20_000 },
  retries: CI ? 1 : 0,
  reporter: CI ? [['github'], ['html', { open: 'never' }]] : [['list']],
  use: {
    baseURL: `http://127.0.0.1:${String(PORT)}/`,
    locale: 'zh-CN',
    screenshot: 'only-on-failure',
    trace: 'retain-on-failure',
  },
  webServer: {
    command: 'node scripts/serve.mjs',
    url: `http://127.0.0.1:${String(PORT)}/`,
    reuseExistingServer: !CI,
    env: {
      PORT: String(PORT),
      HOST: '0.0.0.0',
    },
  },
  projects: [
    {
      // Every test owns a persistent Chromium profile, so OPFS is isolated and tests run in parallel.
      name: 'chrome',
      grep: chrome ? (chrome === '116' ? /@chat-only|@models/ : /@models|@sandbox/) : undefined,
      fullyParallel: true,
      use: {
        browserName: 'chromium',
        channel: process.env.CHROME_CHANNEL ?? 'chrome',
        viewport: { width: 1280, height: 800 },
        launchOptions: {
          executablePath: chrome ? process.env.CHROME_EXECUTABLE : undefined,
          args: [
            ...(LAN_IP ? [`--unsafely-treat-insecure-origin-as-secure=http://${LAN_IP}:${String(PORT)}`] : []),
            ...(chrome ? ['--headless=new'] : []),
            ...(chrome === '126' ? ['--js-flags=--experimental-wasm-jspi'] : []),
          ],
        },
      },
    },
    {
      // Playwright's WebKit shares OPFS across temporary profiles: one test at a time per runner,
      // while `fullyParallel` + `grepInvert` let CI shard the WebKit tests evenly across runners.
      name: 'webkit',
      fullyParallel: true,
      workers: 1,
      grepInvert: /chrome-only/,
      use: {
        ...devices['iPhone 13'],
      },
    },
  ],
})
