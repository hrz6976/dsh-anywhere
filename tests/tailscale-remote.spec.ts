import { expect, test } from '@playwright/test'

test.describe('Tailscale Worker & Remote Mode recovery (chrome-only)', () => {
  test('saves remote hosts via Tailscale Worker, skips local VM in Remote Mode, and recovers to Local', async ({ page }) => {
    const requestedUrls: string[] = []
    page.on('request', (req) => { requestedUrls.push(req.url()) })

    await page.goto('/')
    // Wait for Local Mode UI to mount.
    await page.waitForFunction(() => Boolean((window as unknown as { __DSH_BROWSER__?: { hostMode?: string } }).__DSH_BROWSER__?.hostMode === 'local'))

    // Save and list a remote host via the Dedicated Tailscale Worker + IndexedDB.
    const saved = await page.evaluate(async () => {
      const api = (window as unknown as {
        __DSH_BROWSER__: {
          remoteHosts: {
            save(h: Record<string, unknown>): Promise<Record<string, unknown>>
            list(): Promise<Record<string, unknown>[]>
          }
          tailscale: { getStatus(): Promise<{ phase: string; ipnState: string }> }
        }
      }).__DSH_BROWSER__

      const status = await api.tailscale.getStatus()
      await api.remoteHosts.save({
        id: 'e2e-box',
        label: 'E2E Dev Box',
        host: 'devbox.tail.ts.net',
        port: 22,
        username: 'alice',
        authMethod: 'tailscale',
        mode: 'managed',
      })
      const list = await api.remoteHosts.list()
      return { status, list }
    })

    expect(saved.status.phase).toBe('idle')
    expect(saved.list.some(h => h.id === 'e2e-box')).toBe(true)

    // Switch active host to a missing remote host -> Remote Mode must NOT fetch local worker.js or vfs-image.
    requestedUrls.length = 0
    await page.evaluate(() => {
      localStorage.setItem('dsh-browser:active-host', 'remote:missing-host')
    })
    await page.reload()

    // Outside-Cordis recovery banner appears with Switch to Local button.
    const banner = page.locator('#dsh-remote-host-banner')
    await expect(banner).toBeVisible()
    expect(requestedUrls.some(u => u.includes('/dsh-browser/worker.js'))).toBe(false)
    expect(requestedUrls.some(u => u.includes('vfs-image.'))).toBe(false)
    expect(requestedUrls.some(u => u.includes('/dsh-browser/tailscale-worker.js'))).toBe(true)

    // Emergency `?host=local` escape hatch recovers directly to Local Mode.
    await page.goto('/?host=local')
    await page.waitForFunction(() => Boolean((window as unknown as { __DSH_BROWSER__?: { hostMode?: string } }).__DSH_BROWSER__?.hostMode === 'local'))

    // Clean up saved host and localStorage.
    await page.evaluate(async () => {
      localStorage.removeItem('dsh-browser:active-host')
      const api = (window as unknown as {
        __DSH_BROWSER__: { remoteHosts: { delete(id: string): Promise<unknown> } }
      }).__DSH_BROWSER__
      await api.remoteHosts.delete('e2e-box')
    })
  })
})
