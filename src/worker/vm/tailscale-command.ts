/**
 * Guest `tailscale` command: a read-only view of the browser's shared Tailscale node.
 *
 * The node runs once, in the Dedicated Tailscale Worker, and is shared by the page, `dsh-host`,
 * the VM and the Remote SSH Worker. This command answers questions about it (`status`, `ip`) and
 * carries traffic through it (`nc`); it never changes it — `up`, `down`, `login` and `logout`
 * belong to Settings → Network, where one tab owns the node.
 */
import type { CommandsOption, HostCommandContext } from 'unkernel/web'
import type { TailscaleWorkerClient } from '../tailscale/client.ts'
import type { TailscaleNetMap, TailscaleStatus } from '../tailscale/protocol.ts'

const USAGE = `Usage: tailscale <command>

Commands:
  status [--json]      Show this node and its tailnet peers
  ip [-4|-6] [name]    Show this node's address, or resolve a tailnet name
  nc <host> <port>     Open a TCP connection through the tailnet
  version              Show what runs the node
  help                 Show this message

Enable Tailscale under Plugins → Experimental plugins.
Connect the shared node under Settings → Network → Private networks.
Choose an Exit Node under Settings → Network → Internet egress. \`up\`,
\`down\`, \`login\`, and \`logout\` are not available inside the sandbox, and
\`ssh\` lives in Settings → Hosts → Remote hosts.
`

/** Commands that would reconfigure the shared node, with where the setting actually lives. */
const REJECTED: Readonly<Record<string, string>> = {
  up: 'connecting is managed by Settings → Network → Private networks',
  down: 'disconnecting is managed by Settings → Network → Private networks',
  login: 'signing in is managed by Settings → Network → Private networks',
  logout: 'signing out is managed by Settings → Network → Private networks',
  set: 'the Exit Node is chosen in Settings → Network → Internet egress',
  ssh: 'SSH sessions are configured in Settings → Hosts → Remote hosts; the sandbox can also run `ssh` directly',
  file: 'Taildrop is not implemented by the browser node',
  serve: 'Serve and Funnel are not implemented by the browser node',
  funnel: 'Serve and Funnel are not implemented by the browser node',
  cert: 'certificates are not implemented by the browser node',
}

function isFamilyAddress(address: string, family: 4 | 6): boolean {
  return family === 4 ? !address.includes(':') : address.includes(':')
}

function peerLabel(peer: TailscaleNetMap['peers'][number]): string {
  const notes: string[] = [peer.os || 'unknown']
  if (peer.online === true) notes.push('online')
  else if (peer.online === false) notes.push('offline')
  if (peer.exitNodeActive) notes.push('exit node (active)')
  else if (peer.exitNodeOption) notes.push('exit node option')
  return notes.join(', ')
}

function renderStatus(status: TailscaleStatus, netMap: TailscaleNetMap): string {
  const lines: string[] = []
  const { self } = netMap
  lines.push(`# ${self.hostName || self.name} (this node, ${status.ipnState.toLowerCase()})`)
  lines.push(`${self.addresses.join(' ').padEnd(18)} ${self.name}  ${self.machineStatus.toLowerCase()}`)
  if (netMap.peers.length > 0) {
    lines.push('')
    lines.push('# peers')
    for (const peer of [...netMap.peers].sort((a, b) => a.name.localeCompare(b.name))) {
      lines.push(`${peer.addresses.join(' ').padEnd(18)} ${peer.name}  ${peerLabel(peer)}`)
    }
  }
  if (netMap.lockedOut) lines.push('', 'This node is locked out of the tailnet.')
  return `${lines.join('\n')}\n`
}

async function write(ctx: HostCommandContext, text: string): Promise<void> {
  const writer = ctx.stdout.getWriter()
  await writer.write(text)
  writer.releaseLock()
}

async function fail(ctx: HostCommandContext, message: string, code: number): Promise<number> {
  const writer = ctx.stderr.getWriter()
  await writer.write(message.endsWith('\n') ? message : `${message}\n`)
  writer.releaseLock()
  return code
}

function notConnected(ctx: HostCommandContext): Promise<number> {
  return fail(ctx, 'tailscale: not connected. Enable Tailscale in Plugins → Experimental plugins, then connect in Settings → Network → Private networks.', 1)
}

async function status(ctx: HostCommandContext, client: TailscaleWorkerClient, args: readonly string[]): Promise<number> {
  const live = await client.getStatus()
  const netMap = live.netMap
  if (live.ipnState !== 'Running' || netMap === null) {
    return notConnected(ctx)
  }
  if (args.includes('--json')) return write(ctx, `${JSON.stringify({ ...live, ...netMap }, null, 2)}\n`).then(() => 0)
  return write(ctx, renderStatus(live, netMap)).then(() => 0)
}

async function ip(ctx: HostCommandContext, client: TailscaleWorkerClient, args: readonly string[]): Promise<number> {
  let family: 4 | 6 = 4
  const names: string[] = []
  for (const arg of args) {
    if (arg === '-4') family = 4
    else if (arg === '-6') family = 6
    else if (arg.startsWith('-')) return fail(ctx, `tailscale ip: unknown option "${arg}"\n\n${USAGE}`, 2)
    else names.push(arg)
  }
  if (names.length > 1) return fail(ctx, `tailscale ip: expected at most one name\n\n${USAGE}`, 2)

  let addresses: readonly string[]
  if (names.length === 0) {
    const live = await client.getStatus()
    if (live.ipnState !== 'Running' || live.netMap === null) return notConnected(ctx)
    addresses = live.netMap.self.addresses
  } else {
    try {
      addresses = await client.netLookup(names[0]!)
    } catch (error) {
      return fail(ctx, `tailscale ip: ${names[0]}: ${error instanceof Error ? error.message : String(error)}`, 1)
    }
  }
  const selected = addresses.filter(address => isFamilyAddress(address, family))
  if (selected.length === 0) {
    return fail(ctx, `tailscale ip: no IPv${String(family)} address for ${names[0] ?? 'this node'}`, 1)
  }
  return write(ctx, `${selected.join('\n')}\n`).then(() => 0)
}

async function nc(ctx: HostCommandContext, client: TailscaleWorkerClient, args: readonly string[]): Promise<number> {
  const [host, portText] = args
  const port = Number(portText)
  if (host === undefined || portText === undefined) return fail(ctx, `tailscale nc: expected <host> <port>\n\n${USAGE}`, 2)
  if (!Number.isInteger(port) || port < 1 || port > 65535) return fail(ctx, `tailscale nc: bad port "${portText}"`, 2)

  const stdout = ctx.stdout.getWriter()
  const stderr = ctx.stderr.getWriter()
  const opened = Promise.withResolvers<number>()
  let settled = false
  const settle = (code: number) => {
    if (settled) return
    settled = true
    opened.resolve(code)
  }

  const handle = client.netDialTcp(host, port, {
    onConnect() {},
    onData(data) { void stdout.write(data).catch(() => { settle(0) }) },
    onEnd() {},
    onDrain() {},
    onClose(error) {
      if (error !== null) void stderr.write(`tailscale nc: ${error.message}\n`).catch(() => {})
      settle(error === null ? 0 : 1)
    },
  })

  const abort = (): void => { handle.destroy(); settle(130) }
  ctx.signal.addEventListener('abort', abort, { once: true })

  // Forward stdin until it ends, then half-close: the remote decides when the session is over.
  const pump = (async () => {
    const reader = ctx.stdin.getReader()
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        handle.write(value)
      }
      handle.end()
    } catch {
      handle.destroy()
      settle(0)
    }
  })()

  const code = await opened.promise
  ctx.signal.removeEventListener('abort', abort)
  void pump
  stdout.releaseLock()
  stderr.releaseLock()
  return code
}

async function unsupported(ctx: HostCommandContext, name: string): Promise<number> {
  const hint = REJECTED[name]
  if (hint === undefined) return fail(ctx, `tailscale: unknown command "${name}"\n\n${USAGE}`, 2)
  return fail(
    ctx,
    `tailscale ${name}: this changes the browser's shared Tailscale node, so it is not available in the sandbox.\n${hint}.\nRun \`tailscale status\` to see the current node.`,
    2,
  )
}

/** Build the `tailscale` guest command; `getClient` returns the shared node client, if attached. */
export function createTailscaleCommands(opts: { getClient: () => TailscaleWorkerClient | null }): CommandsOption {
  return {
    tailscale: async (ctx: HostCommandContext) => {
      const [sub = 'status', ...rest] = ctx.args
      if (sub === 'help' || sub === '--help' || sub === '-h') return write(ctx, USAGE).then(() => 0)
      if (sub === 'version' || sub === '--version') {
        return write(ctx, 'tailscale (dsh-browser shim; the node runs as WebAssembly outside the sandbox)\n').then(() => 0)
      }
      const client = opts.getClient()
      if (client === null) return notConnected(ctx)
      switch (sub) {
        case 'status': return status(ctx, client, rest)
        case 'ip': return ip(ctx, client, rest)
        case 'nc': return nc(ctx, client, rest)
        default: return unsupported(ctx, sub)
      }
    },
  }
}
