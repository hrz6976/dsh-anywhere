import { expect, it } from 'vitest'
import { importsBrowser } from '../../src/worker/modules/chromium/index.ts'

it.each([
  'import { chromium } from "playwright"',
  'import puppeteer from "puppeteer"',
  "const { chromium } = await import('playwright-core')",
  'const p = require(/* use bundled driver */ "puppeteer-core")',
])('prepares Chromium before running %s', source => {
  expect(importsBrowser(source)).toBe(true)
})

it.each([
  'console.log("playwright")',
  '/* import puppeteer from "puppeteer" */',
  'require("./playwright")',
  'import "./puppeteer-helper.js"',
])('keeps the browser optional for %s', source => {
  expect(importsBrowser(source)).toBe(false)
})
