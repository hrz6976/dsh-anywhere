/** Keep Wasmer and the parsed Edge package warm. A sandbox belongs to exactly one command. */
import type { Process, Sandbox } from '@wasmer/sdk/browser'
import type initWasmer from '../../../../node_modules/@wasmer/sdk/pkg/wasmer_sdk_js.js'
import type { WasmerCore } from '../../../../node_modules/@wasmer/sdk/pkg/wasmer_sdk_js.js'
import { installHostFileSystemWorkerBridge } from '../../../../node_modules/@wasmer/sdk/dist/host-filesystem.js'
import { installWispNetworkGlobals } from '../../../../node_modules/@wasmer/sdk/dist/wisp-network.js'
import { createWasmerMemory } from './memory.ts'
import { EdgeNetwork } from './network.ts'
import { configureGuestNetwork, guestNetwork } from '../../vm/guest-network.ts'
import { compileWasmResponse, DownloadProgressTracker, meteredBody } from '../../vm/fetch-progress.ts'
import type { EdgeLaunch, EdgeRequest, EdgeResponse } from './protocol.ts'

installHostFileSystemWorkerBridge()

// WASIX keeps links in a per-process overlay and does not forward chmod to
// native mounts. Issue these operations synchronously on a dedicated mount,
// including in Node children launched by npm scripts.
const kwboxFs = `
const fs = require('node:fs')
const { resolve } = require('node:path')
const { callbackify } = require('node:util')
const shared = path => /^\\/(workspaces|root|tmp)(\\/|$)/.test(path)
// WASIX stat follows host symlinks, hiding their targets from Node's
// module loader. Resolve the entrypoint before looking up relative imports.
const originalRealpath = fs.realpathSync
fs.realpathSync = function (name, options) {
  const path = resolve(String(name))
  if (!shared(path)) return originalRealpath(name, options)
  const encoding = typeof options === 'string' ? options : options?.encoding
  const bytes = fs.readFileSync('/.kwbox/realpath-' + encodeURIComponent(path))
  return encoding === 'buffer' ? bytes : bytes.toString(encoding || 'utf8')
}
fs.realpathSync.native = fs.realpathSync
for (const op of ['link', 'symlink', 'chmod']) {
  const original = fs[op + 'Sync']
  const sync = fs[op + 'Sync'] = function (a, b, ...rest) {
    const path = resolve(String(op === 'chmod' ? a : b))
    if (!shared(path)) return original(a, b, ...rest)
    const value = op === 'chmod' ? (typeof b === 'string' ? parseInt(b, 8) : b)
      : op === 'link' ? resolve(String(a)) : String(a)
    fs.writeFileSync('/.kwbox/metadata', JSON.stringify([op, path, value]))
  }
  fs.promises[op] = async (...args) => sync(...args)
  fs[op] = callbackify(fs.promises[op])
}
require('node:module').syncBuiltinESMExports()
`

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

async function fetchFile(url: string) {
  const response = await fetch(url, { cache: 'force-cache' })
  if (!response.ok) throw Error('Failed to fetch ' + url + ' (HTTP ' + response.status + ')')
  return response
}

async function createRuntime({ url, bytes }: EdgeLaunch['archive']) {
  // PTC uses the process streams for RPC and diagnostics. Send progress separately.
  const tracker = new DownloadProgressTracker('[dsh]', 'edge', {
    log() {}, report: download => send({ type: 'download', download }),
  }, { expectedBytes: bytes })
  tracker.start()
  try {
    const base = new URL('./wasmer/', self.location.href)
    const sdk: typeof import('@wasmer/sdk/browser') = await import(new URL('dist/index.js', base).href)
    const init: typeof initWasmer = (await import(new URL('pkg/wasmer_sdk_js.js', base).href)).default
    const wasm = await fetchFile(new URL('pkg/wasmer_sdk_js_bg.wasm', base).href)
    await init({
      module_or_path: await compileWasmResponse(wasm, tracker),
      memory: createWasmerMemory(),
    })
    const client = new sdk.Wasmer()
    // SDK 0.19.1 exposes native directory mounts on its lower-level builder only.
    const core = await (client as unknown as { getCore(): Promise<WasmerCore> }).getCore()
    const body = meteredBody(await fetchFile(url), tracker).pipeThrough(new DecompressionStream('gzip'))
    const pkg = await core.loadPackageBytes(new Uint8Array(await new Response(body).arrayBuffer()))
    return { sdk, client, core, pkg }
  } finally {
    tracker.finish()
  }
}

type Runtime = Awaited<ReturnType<typeof createRuntime>>
let runtime: Runtime | undefined

async function createSandbox(launch: EdgeLaunch, { sdk, client, core, pkg }: Runtime) {
  const builder = core.sandbox()
  builder.package(pkg)
  launch.mounts.forEach((path, index) => builder.mountHost(path, index + 1, false))
  if (launch.kwbox) {
    builder.mountHost('/.kwbox', 0, false)
    builder.file('kwbox.cjs', new TextEncoder().encode(kwboxFs))
  }
  if (launch.command === 'ptc') {
    const url = new URL('./ptc.mjs' + self.location.search, self.location.href)
    const bootstrap = await fetchFile(url.href)
    builder.file('ptc.mjs', new Uint8Array(await bootstrap.arrayBuffer()))
  }
  const network = launch.command === 'ptc' ? undefined : new EdgeNetwork(guestNetwork())
  if (network) {
    installWispNetworkGlobals()
    builder.networkWisp(network)
  } else builder.network('disabled')
  try {
    return new sdk.Sandbox(client, await builder.start(), undefined, network)
  } catch (error) {
    network?.close()
    throw error
  }
}

// The host waits for exit before posting another launch. An old stdin
// write may still settle, so bind it to the process that received it.
type CommandState = { ready: PromiseWithResolvers<Process>; input: Promise<void> }
let active: CommandState | undefined

async function launch(req: EdgeLaunch, state: CommandState) {
  runtime ??= await createRuntime(req.archive)
  const sandbox = await createSandbox(req, runtime)
  try {
    return await run(sandbox, req, state.ready)
  } finally {
    active = undefined
    await sandbox.close()
    if (req.command === 'ptc') await runtime.client.close()
  }
}

async function run(sandbox: Sandbox, req: EdgeLaunch, ready: PromiseWithResolvers<Process>) {
  const args = req.command === 'ptc' ? ['-e', relay, '--', ...req.args] : req.args
  const env = { ...req.env }
  if (req.kwbox) {
    env.NODE_OPTIONS = ['--require=/workspace/kwbox.cjs', env.NODE_OPTIONS].filter(Boolean).join(' ')
  }
  if (req.command === 'npm' || req.command === 'npx') {
    // Bound concurrent tarball extraction and cache writes on OPFS.
    env.npm_config_maxsockets ??= '4'
    env.npm_config_progress ??= 'false'
  }
  const cmd = sandbox.command(req.command === 'ptc' ? 'node' : req.command, args, { cwd: req.cwd, env })
  const proc = await cmd.spawn({ stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' })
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
  if (configureGuestNetwork(data)) return
  if (data.type === 'shutdown') {
    // Sandbox.close() leaves the Wasmer thread pool alive.
    void runtime?.client.close().catch(failed).finally(() => self.close())
  } else if (data.type === 'launch') {
    if (active) return failed('Edge.js worker is busy')
    active = { ready: Promise.withResolvers<Process>(), input: Promise.resolve() }
    void launch(data, active).then(code => send({ type: 'exit', code }), failed)
  } else if (active) {
    const state = active
    const onError = (error: unknown) => { if (state === active) failed(error) }
    if (data.type === 'kill') {
      void state.ready.promise.then(proc => proc.kill()).catch(onError)
      return
    }
    state.input = state.input.then(async () => {
      const { stdin } = await state.ready.promise
      if (data.type === 'stdin') await stdin!.write(data.bytes)
      else await stdin!.close()
    }).catch(onError)
  }
}
