import puppeteer from 'puppeteer-core'

export const launch = async (options = {}) => {
  if (options.headless === false || (options.browser && options.browser !== 'chrome'))
    throw Error('Only headless Chromium is available')
  const transport = require('./edge.cjs').connect(false)
  const browser = await puppeteer.connect({ transport, defaultViewport: options.defaultViewport })
  browser.on('disconnected', () => transport.close())
  return browser
}
puppeteer.launch = launch
export default puppeteer
