import { expect, it } from 'vitest'
import { DIRECT_HTTP_ROUTES, PROXY_ORIGINS } from '../../src/worker/net/http-routes.ts'

it.each([
  ['https://platform.deepseek.com/v1', true],
  ['https://API-INTERNAL.deepseek.com:443/start', true],
  ['https://harness.deepseek.com', true],
  ['https://api.deepseek.com', false],
  ['https://platform.deepseek.com.example.org', false],
  ['http://api-internal.deepseek.com', false],
  ['https://harness.deepseek.com:444', false],
] as const)('matches the exact browser origin of %s', (input, forced) => {
  expect(PROXY_ORIGINS.has(new URL(input).origin)).toBe(forced)
})

it('keeps VM HTTP registries separate from browser proxy policy', () => {
  expect(DIRECT_HTTP_ROUTES).toEqual({
    'registry.npmjs.org': 'https://registry.npmjs.org',
    'pypi.org': 'https://pypi.org',
  })
  for (const url of Object.values(DIRECT_HTTP_ROUTES)) expect(PROXY_ORIGINS.has(url)).toBe(false)
})
