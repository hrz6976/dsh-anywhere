export type NodeCommand = 'node' | 'npm' | 'pnpm' | 'npx'

export interface EdgeLaunch {
  type: 'launch'
  archive: string
  mounts: string[]
  kwbox?: boolean
  command: 'ptc' | NodeCommand
  args: string[]
  cwd: string
  env: Record<string, string>
}

export type EdgeRequest = EdgeLaunch | { type: 'stdin'; bytes: Uint8Array | string } | { type: 'eof' | 'kill' | 'shutdown' }
export type EdgeResponse =
  | { type: 'stdout' | 'stderr'; bytes: Uint8Array }
  | { type: 'exit'; code: number }
  | { type: 'error'; message: string }
