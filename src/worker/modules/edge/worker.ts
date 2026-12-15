/** A separate Worker owns each WASIX process. A retained PTC session reuses that process. */
import type { Process, Sandbox } from '@wasmer/sdk/browser'
import type initWasmer from '../../../../node_modules/@wasmer/sdk/pkg/wasmer_sdk_js.js'
import type { WasmerCore } from '../../../../node_modules/@wasmer/sdk/pkg/wasmer_sdk_js.js'
import { installHostFileSystemWorkerBridge } from '../../../../node_modules/@wasmer/sdk/dist/host-filesystem.js'
import type { EdgeLaunch, EdgeRequest, EdgeResponse } from './protocol.ts'

installHostFileSystemWorkerBridge()

// The upstream child speaks its private RPC protocol over FD 7. Keep raw program
// output off the protocol stream and pass it through the diagnostic pipe.
const relay = `
const child = require('node:child_process').spawn('/bin/node', process.argv.slice(1), {
  env: { DSH_SUBPROCESS_CONTROL: 'pipe' },
  stdio: ['ignore', 'pipe', 'pipe', 'ignore', 'ignore', 'ignore', 'ignore', 'pipe']
})
const control = child.stdio[7]
child.stdout.pipe(process.stderr)
child.stderr.pipe(process.stderr)
process.stdin.pipe(control, { end: false })
control.pipe(process.stdout, { end: false })
process.stdin.on('end', () => control.destroy())
child.on('exit', code => process.exit(code ?? 1))
`

const send = (message: EdgeResponse) => self.postMessage(message)

async function read(url: string, gzip = false) {
  const response = await fetch(url, { cache: 'force-cache' })
  if (!response.ok || !response.body) throw Error('Failed to fetch ' + url + ' (HTTP ' + response.status + ')')
  const body = gzip ? response.body.pipeThrough(new DecompressionStream('gzip')) : response.body
  return new Uint8Array(await new Response(body).arrayBuffer())
}

async function launch(req: EdgeLaunch) {
  const base = new URL('./wasmer/', self.location.href)
  const sdk: typeof import('@wasmer/sdk/browser') = await import(new URL('dist/index.js', base).href)
  // The SDK defaults to a 4 GiB shared memory reservation per runtime. On
  // WebKit a replacement can start before a terminated worker is reclaimed.
  const init: typeof initWasmer = (await import(new URL('pkg/wasmer_sdk_js.js', base).href)).default
  await init({
    module_or_path: new URL('pkg/wasmer_sdk_js_bg.wasm', base),
    memory: new WebAssembly.Memory({ initial: 25, maximum: 768 * 16, shared: true }),
  })
  const client = new sdk.Wasmer()
  try {
    const sandbox = await createSandbox(req, client, sdk)
    try {
      return await run(sandbox, req)
    } finally {
      await sandbox.close()
    }
  } finally {
    // Sandbox.close() leaves the shared Wasmer worker pool alive. Release it
    // before signalling exit so WebKit can start the next process.
    await client.close()
  }
}

async function createSandbox(launch: EdgeLaunch, client: Sandbox['wasmer'], sdk: typeof import('@wasmer/sdk/browser')) {
  // SDK 0.19.1 exposes native directory mounts on its lower-level builder only.
  const core = await (client as unknown as { getCore(): Promise<WasmerCore> }).getCore()
  const builder = core.sandbox()
  builder.package(await core.loadPackageBytes(await read(launch.archive, true)))
  launch.mounts.forEach((path, index) => builder.mountHost(path, index + 1, false))
  if (launch.command === 'ptc') {
    const url = new URL('./ptc.mjs' + self.location.search, self.location.href)
    builder.file('ptc.mjs', await read(url.href))
  }
  builder.network('disabled')
  return new sdk.Sandbox(client, await builder.start())
}

let proc: Process | undefined
let input = Promise.resolve()
const ready = Promise.withResolvers<Process>()

async function run(sandbox: Sandbox, req: EdgeLaunch) {
  const args = req.command === 'ptc' ? ['-e', relay, '--', ...req.args] : req.args
  const env = { ...req.env }
  const cmd = sandbox.command(req.command === 'ptc' ? 'node' : req.command, args, { cwd: req.cwd, env })
  proc = await cmd.spawn({ stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' })
  ready.resolve(proc)
  const drain = async (type: 'stdout' | 'stderr', stream: Process['stdout']) => {
    if (!stream) throw Error('Edge.js did not open ' + type)
    for await (const bytes of stream) send({ type, bytes })
  }
  const [result] = await Promise.all([proc.wait({ check: false }), drain('stdout', proc.stdout), drain('stderr', proc.stderr)])
  return result.exitCode
}

const failed = (error: unknown) => send({ type: 'error', message: String(error) })
self.onmessage = ({ data }: MessageEvent<EdgeRequest>) => {
  if (data.type === 'launch') {
    void launch(data).then(code => send({ type: 'exit', code }), failed)
  } else if (data.type === 'kill') {
    void proc?.kill().catch(failed)
  } else {
    input = input.then(async () => {
      const { stdin } = await ready.promise
      if (data.type === 'stdin') await stdin!.write(data.bytes)
      else await stdin!.close()
    }).catch(failed)
  }
}
