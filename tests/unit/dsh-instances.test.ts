import { describe, expect, it } from 'vitest'
import { invitation, parseInstance, readInstances } from '../../src/shared/dsh-instances.ts'

const here = 'https://web.dpsk.dev'
const key = 'a-_'.repeat(14) + 'A'
const address = 'https://lab.example/dsh/'

describe('dsh web destinations', () => {
  it('keeps the host, port and reverse proxy mount when normalizing the root', () => {
    expect(parseInstance('  https://LAB.example:443/dsh  ', here)).toEqual({ address, href: address, kind: 'address' })
    expect(parseInstance('http://[::1]:4567', here)?.address).toBe('http://[::1]:4567/')
  })

  it('separates both upstream login formats from the saved address', () => {
    for (const [kind, suffix] of [['token', '?token=' + key], ['qr', '?login=qr#' + key]]) {
      expect(parseInstance(address + suffix, here)).toEqual({ address, href: address + suffix, kind })
    }
  })

  it('accepts only single-use invitations from both QR readers', () => {
    const suffix = '?login=qr#' + key
    expect(invitation('https://LAB.example/dsh' + suffix, here)).toBe(address + suffix)
    for (const code of [undefined, null, {}, address, address + '?token=' + key, address + suffix + 'x', here + suffix]) {
      expect(() => invitation(code, here)).toThrow('invalid')
    }
  })

  it('rejects unsafe destinations, incomplete invites and ambiguous credentials', () => {
    for (const value of [
      '', 'javascript:alert(1)', 'file:///tmp/a', '//host', 'https:host', 'https:///host', here + '/other',
      'https://user:pass@host', 'https://trusted\\@host', 'https://trusted\n.example/', 'http://0.0.0.0:4567',
      address + '?token=x', address + '?token=' + key + '&token=' + key, address + '?login=qr',
      address + '?login=qr#short', address + '?return=other', address + '#' + key, address + '?token=' + key + '#x',
    ]) expect(parseInstance(value, here)).toBeNull()
  })

  it('revalidates bookmarks before use and only reads the clean projection', () => {
    const saved = { name: 'Work', address }
    const raw = JSON.stringify([
      null, { address: 'javascript:alert(1)', name: 'x' }, { name: 'x', address: address + '?token=' + key },
      { name: 42, address }, { ...saved, href: address + '?token=' + key }, saved,
    ])
    expect(readInstances(raw, here)).toEqual([saved])
    for (const broken of [null, '{', 'true', '{}']) expect(readInstances(broken, here)).toEqual([])
  })
})
