export const INSTANCE_KEY = 'dsh-browser:instances'

export interface SavedInstance {
  address: string
  name: string
}

// href may carry a reusable token or a single-use QR ticket. Only address
// belongs in the address book, including for hosts mounted under a prefix.
export interface InstanceTarget {
  address: string
  href: string
  kind: 'address' | 'token' | 'qr'
}

export function parseInstance(input: string, origin: string): InstanceTarget | null {
  const value = input.trim()
  if (!/^https?:\/\/[^/]/i.test(value) || /[\\\s\p{Cc}]/u.test(value)) return null
  let url: URL
  try { url = new URL(value) } catch { return null }
  if (url.origin === origin || url.username || url.password || url.hostname === '0.0.0.0' || url.hostname === '[::]') return null
  const suffix = url.search + url.hash
  url.search = url.hash = ''
  if (!url.pathname.endsWith('/')) url.pathname += '/'
  const address = url.href
  if (!suffix) return { address, href: address, kind: 'address' }
  if (/^\?token=[\w-]{43}$/.test(suffix)) return { address, href: address + suffix, kind: 'token' }
  if (/^\?login=qr#[\w-]{43}$/.test(suffix)) return { address, href: address + suffix, kind: 'qr' }
  return null
}

/** A camera scan or uploaded image must carry a single-use invitation. */
export function invitation(value: unknown, origin: string): string {
  const target = typeof value === 'string' && parseInstance(value, origin)
  if (!target || target.kind !== 'qr') throw new Error('invalid')
  return target.href
}

export function readInstances(raw: string | null, origin: string): SavedInstance[] {
  if (!raw) return []
  let data: unknown
  try { data = JSON.parse(raw) } catch { return [] }
  const saved: SavedInstance[] = []
  if (Array.isArray(data)) {
    for (const item of data) {
      if (typeof item?.name !== 'string' || typeof item.address !== 'string') continue
      const target = parseInstance(item.address, origin)
      if (target?.kind === 'address' && !saved.some(entry => entry.address === target.address)) {
        saved.push({ address: target.address, name: item.name })
      }
    }
  }
  return saved
}
