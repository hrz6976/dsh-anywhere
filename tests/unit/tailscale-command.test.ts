import { describe, expect, it, vi } from 'vitest'
import type { HostCommandContext } from 'unkernel/web'
import { createTailscaleCommands } from '../../src/worker/vm/tailscale-command.ts'
import type { TailscaleWorkerClient } from '../../src/worker/tailscale/client.ts'
import type { TailscaleStatus } from '../../src/worker/tailscale/protocol.ts'

function runningStatus(): TailscaleStatus {
  return {
    phase: 'running',
    ipnState: 'Running',
    authUrl: null,
    error: null,
    config: {},
    netMap: {
      self: {
        id: 'self', name: 'browser.tail.ts.net.', hostName: 'browser', addresses: ['100.64.0.1'],
        machineKey: 'mk:self', nodeKey: 'nk:self', machineStatus: 'Authorized',
      },
      peers: [
        {
          id: 'peer-1', name: 'devbox.tail.ts.net.', hostName: 'devbox', os: 'linux',
          addresses: ['100.64.0.42'], machineKey: 'mk:p', nodeKey: 'nk:p', online: true,
          tailscaleSSHEnabled: true, exitNodeOption: true, exitNodeActive: true,
        },
        {
          id: 'peer-2', name: 'offline.tail.ts.net.', hostName: 'offline', os: 'macOS',
          addresses: ['100.64.0.43'], machineKey: 'mk:q', nodeKey: 'nk:q', online: false,
          tailscaleSSHEnabled: false, exitNodeOption: false, exitNodeActive: false,
        },
      ],
      lockedOut: false,
    },
  }
}

interface FakeCtx extends HostCommandContext {
  readonly out: string
  readonly err: string
}

function context(args: readonly string[], opts: { stdin?: string; signal?: AbortSignal } = {}): FakeCtx {
  const decoder = new TextDecoder()
  let out = ''
  let err = ''
  const stdin = opts.stdin === undefined
    ? new ReadableStream<Uint8Array>({ start(c) { c.close() } })
    : new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode(opts.stdin))
        c.close()
      },
    })
  const sink = (write: (chunk: string) => void) => new WritableStream<Uint8Array | string>({
    write(chunk) { write(typeof chunk === 'string' ? chunk : decoder.decode(chunk)) },
  })
  return {
    name: 'tailscale',
    args,
    env: {},
    cwd: '/root',
    pid: 1,
    uid: 0,
    gid: 0,
    isTTY: { stdin: false, stdout: false, stderr: false },
    cols: 0,
    rows: 0,
    stdin,
    stdout: sink((text) => { out += text }),
    stderr: sink((text) => { err += text }),
    signal: opts.signal ?? new AbortController().signal,
    get out() { return out },
    get err() { return err },
  }
}

function fakeClient(overrides: Partial<TailscaleWorkerClient> = {}): TailscaleWorkerClient {
  return {
    getStatus: vi.fn(async () => runningStatus()),
    netLookup: vi.fn(async (name: string) => name.startsWith('devbox') ? ['100.64.0.42', 'fd7a:115c:a1e0::42'] : []),
    netDialTcp: vi.fn(),
    ...overrides,
  } as unknown as TailscaleWorkerClient
}

async function run(args: readonly string[], client: TailscaleWorkerClient | null, ctx = context(args)): Promise<number> {
  const code = await createTailscaleCommands({ getClient: () => client }).tailscale!(ctx) as number
  return code
}

describe('tailscale guest command', () => {
  it('lists this node and its peers', async () => {
    const ctx = context(['status'])
    await createTailscaleCommands({ getClient: () => fakeClient() }).tailscale!(ctx)

    expect(ctx.out).toContain('# browser (this node, running)')
    expect(ctx.out).toContain('100.64.0.1')
    expect(ctx.out).toContain('devbox.tail.ts.net.  linux, online, exit node (active)')
    expect(ctx.out).toContain('offline.tail.ts.net.  macOS, offline')
    expect(ctx.err).toBe('')
  })

  it('emits JSON for status --json', async () => {
    const ctx = context(['status', '--json'])
    await createTailscaleCommands({ getClient: () => fakeClient() }).tailscale!(ctx)
    const parsed = JSON.parse(ctx.out) as { ipnState: string; peers: { name: string }[] }
    expect(parsed.ipnState).toBe('Running')
    expect(parsed.peers).toHaveLength(2)
  })

  it('reports not connected and points at Settings when the node is idle', async () => {
    const idle: TailscaleStatus = { ...runningStatus(), ipnState: 'NoState', netMap: null }
    const ctx = context(['status'])
    const code = await createTailscaleCommands({ getClient: () => fakeClient({ getStatus: vi.fn(async () => idle) }) })
      .tailscale!(ctx)
    expect(code).toBe(1)
    expect(ctx.err).toMatch(/Settings → Network → Private networks/)
  })

  it('prints the self address or resolves a peer name, honoring -4/-6', async () => {
    const self = context(['ip'])
    await createTailscaleCommands({ getClient: () => fakeClient() }).tailscale!(self)
    expect(self.out).toBe('100.64.0.1\n')

    const named = context(['ip', '-6', 'devbox'])
    await createTailscaleCommands({ getClient: () => fakeClient() }).tailscale!(named)
    expect(named.out).toBe('fd7a:115c:a1e0::42\n')
  })

  it('tells the user where to change the node instead of reconfiguring it', async () => {
    for (const [sub, hint] of [['up', /Settings → Network → Private networks/], ['logout', /Settings → Network → Private networks/], ['ssh', /Settings → Hosts → Remote hosts/]] as const) {
      const ctx = context([sub])
      const code = await createTailscaleCommands({ getClient: () => fakeClient() }).tailscale!(ctx)
      expect(code).toBe(2)
      expect(ctx.out).toBe('')
      expect(ctx.err).toMatch(/not available in the sandbox/)
      expect(ctx.err).toMatch(hint)
    }
  })

  it('shows usage for an unknown command and for help', async () => {
    const unknown = context(['frobnicate'])
    const code = await createTailscaleCommands({ getClient: () => fakeClient() }).tailscale!(unknown)
    expect(code).toBe(2)
    expect(unknown.err).toMatch(/unknown command "frobnicate"/)
    expect(unknown.err).toMatch(/Usage: tailscale/)

    const help = context(['help'])
    expect(await createTailscaleCommands({ getClient: () => fakeClient() }).tailscale!(help)).toBe(0)
    expect(help.out).toMatch(/status \[--json\]/)
  })

  it('says how to connect when no node is attached', async () => {
    const ctx = context(['status'])
    const code = await createTailscaleCommands({ getClient: () => null }).tailscale!(ctx)
    expect(code).toBe(1)
    expect(ctx.err).toMatch(/not connected/)
    expect(ctx.err).toContain('Plugins → Experimental plugins')
  })

  it('nc pipes stdin through the node to stdout', async () => {
    const client = fakeClient({
      netDialTcp: vi.fn((host: string, port: number, cb: { onData(d: Uint8Array): void; onClose(e: Error | null): void }) => {
        expect(`${host}:${String(port)}`).toBe('devbox:22')
        return {
          write(chunk: Uint8Array) {
            cb.onData(new TextEncoder().encode(`echo:${new TextDecoder().decode(chunk)}`))
            queueMicrotask(() => { cb.onClose(null) })
          },
          end: () => {},
          destroy: () => {},
        }
      }),
    })
    const ctx = context(['nc', 'devbox', '22'], { stdin: 'hello' })
    const code = await createTailscaleCommands({ getClient: () => client }).tailscale!(ctx)
    expect(code).toBe(0)
    expect(ctx.out).toBe('echo:hello')
  })
})
