import { networkInterfaces } from 'node:os'
import { defineConfig, devices } from '@playwright/test'

const PORT = Number(process.env.E2E_PORT ?? 4319)
const LAN_IP = Object.values(networkInterfaces()).flat().find(i => i?.family === 'IPv4' && !i.internal)?.address

export default defineConfig({
  testDir: './tests',
  timeout: 60_000,
  expect: { timeout: 20_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [['list']],
  use: {
    baseURL: `http://127.0.0.1:${String(PORT)}/`,
    locale: 'zh-CN',
    screenshot: 'only-on-failure',
    trace: 'retain-on-failure',
  },
  webServer: {
    command: 'node scripts/serve.mjs',
    url: `http://127.0.0.1:${String(PORT)}/`,
    reuseExistingServer: !process.env.CI,
    env: {
      PORT: String(PORT),
      HOST: '0.0.0.0',
    },
  },
  projects: [
    {
      name: 'chrome',
      use: {
        browserName: 'chromium',
        channel: process.env.CHROME_CHANNEL ?? 'chrome',
        viewport: { width: 1280, height: 800 },
        launchOptions: {
          args: LAN_IP === undefined ? [] : [`--unsafely-treat-insecure-origin-as-secure=http://${LAN_IP}:${String(PORT)}`],
        },
      },
    },
    {
      name: 'webkit',
      use: {
        ...devices['iPhone 13'],
      },
    },
  ],
})
