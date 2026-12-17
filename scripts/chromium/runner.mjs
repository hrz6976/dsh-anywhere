import { pathToFileURL } from 'node:url'
import { connect, PipeTransport } from 'puppeteer-core'

// stdout is Chromium's CDP input. Keep console output off the protocol stream.
console.log = console.info = console.debug = console.error
async function run() {
  const browser = await connect({ transport: new PipeTransport(process.stdout, process.stdin) })
  try {
    process.argv.splice(1, 1)
    const script = await import(pathToFileURL(process.argv[1]).href)
    await script.default(browser)
  } finally {
    await browser.close()
  }
}

run().then(() => process.exit(0), error => {
  console.error(error)
  process.exit(1)
})
