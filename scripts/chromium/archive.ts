import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

export const chromiumCommands = ['chromium-headless-shell', 'chromium-node', 'chromium-python']

// Keep each tracked file under GitHub's 100 MiB limit. The VM installs a single gzip.
export const chromiumParts = [1, 2].map(i => resolve(import.meta.dirname, '../../prebuilds/chromium.tar.gz.' + i))

export function chromiumArchive() {
  return Buffer.concat(chromiumParts.map(path => readFileSync(path)))
}
