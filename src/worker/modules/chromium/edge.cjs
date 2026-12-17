const { registerHooks } = require('node:module')
const { pathToFileURL } = require('node:url')
const { createInterface } = require('node:readline')

// Edge.js has one pair of streams. C carries CDP, P the Python driver
// protocol, and O ordinary script output (which may include binary data).
const driver = process.env.PW_LANG_NAME === 'python' && process.argv[2] === 'run-driver'
const write = process.stdout.write.bind(process.stdout)
process.stdout.write = (chunk, encoding, callback) => {
  if (typeof encoding === 'function') {
    callback = encoding
    encoding = undefined
  }
  return write('O' + Buffer.from(chunk, encoding).toString('base64') + '\n', callback)
}

exports.driver = { send(message) { write('P' + message + '\n') } }
let transport
let input
function listen() {
  input = createInterface({ input: process.stdin, crlfDelay: Infinity })
  input.on('line', line => {
    const message = line.slice(1)
    if (line.startsWith('P')) exports.driver.onmessage(message)
    else transport?.onmessage?.(message)
  })
  input.on('close', () => exports.driver.onclose?.())
}
if (driver) listen()

exports.connect = (json = true) => {
  if (transport) throw Error('Only one headless Chromium per process is supported')
  if (!input) listen()
  const connection = {
    send(message) { write('C' + (json ? JSON.stringify(message) : message) + '\n') },
    close() {
      if (!driver) input.close()
      connection.onclose?.()
    },
  }
  transport = { onmessage: data => connection.onmessage?.(json ? JSON.parse(data) : data) }
  return connection
}

registerHooks({
  resolve(name, context, next) {
    if (name === 'playwright' || name === 'playwright-core') {
      const entry = context.conditions.includes('import') ? 'index.mjs' : 'index.js'
      return { shortCircuit: true, url: pathToFileURL(__dirname + '/playwright-core/' + entry).href }
    }
    if (name === 'puppeteer' || name === 'puppeteer-core')
      return { shortCircuit: true, url: pathToFileURL(__dirname + '/puppeteer.cjs').href }
    return next(name, context)
  },
})
