import { Buffer } from 'node:buffer'
import { FsError, FsTargetKey, FsVersion, type FsInfo, type FsTarget } from '@deepseek-ai/dsh-fs'
import { quote } from '../../../src/shared/ssh-workspace.ts'
import type { RemoteSshExecResult } from '../../../src/worker/remote/protocol.ts'

type Execute = (workspace: string, command: string, signal: AbortSignal) => Promise<RemoteSshExecResult>
const chunkSize = 512 * 1024

// The upstream service authorizes a session and its roots. Translate only descendants
// of that session's own root, including for single-file and relative resource reads.
export function sshFiles(root: string, execute: Execute) {
  function relative(path: string) {
    if (path === root) return []
    const parts = path.slice(root.length + 1).split('/')
    if (!path.startsWith(root + '/') || parts.some(p => !p || p === '.' || p === '..' || p.includes('\0'))) {
      throw new Error('Outside the SSH workspace')
    }
    return parts
  }

  function target(displayPath: string) {
    relative(displayPath)
    return { displayPath, targetKey: FsTargetKey(displayPath) }
  }

  function run(path: string, command: string, signal?: AbortSignal) {
    const parts = relative(path)
    const name = parts.pop()
    // Verify every component on the same connection as the operation. Never
    // follow a directory link, even if the caller bypassed the tree listing.
    const steps = parts.map(p => `[ ! -L ${quote('./' + p)} ] && cd ${quote('./' + p)} || exit 1`)
    steps.push('f=' + quote(name ? './' + name : '.'), '[ ! -L "$f" ] || exit 1', command)
    return execute(root, steps.join('\n'), signal ?? new AbortController().signal)
  }

  async function output(path: string, command: string, signal?: AbortSignal) {
    const result = await run(path, command, signal)
    if (result.exitCode) throw new Error(result.stderr || 'SSH file operation failed')
    return result.stdout
  }

  // One access object per RPC. Reuse the initial no-follow probe for stat.
  const metadata = new Map<string, FsInfo>()
  async function stat(path: string, signal?: AbortSignal) {
    if (metadata.has(path)) return metadata.get(path)
    const value = (await output(path, `if [ -d "$f" ]; then echo directory
elif [ -f "$f" ]; then stat -c '%s:%Y:%i' "$f" 2>/dev/null || stat -f '%z:%m:%i' "$f"
fi`, signal)).trim()
    if (!value) return undefined
    if (value === 'directory') metadata.set(path, { type: 'directory', version: FsVersion(value) })
    else {
      const size = Number(value.split(':')[0])
      if (!Number.isSafeInteger(size) || size < 0) throw new Error('Invalid SSH file size')
      metadata.set(path, { type: 'file', version: FsVersion(value), size })
    }
    return metadata.get(path)
  }

  async function readByteRange({ displayPath }: FsTarget, { offset, length }: { offset: number; length: number }, signal?: AbortSignal) {
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 1) throw new Error('Invalid SSH file range')
    const data = await output(displayPath, `[ -f "$f" ] && [ -r "$f" ] || exit 1
tail -c +${offset + 1} < "$f" | head -c ${length} | base64`, signal)
    const bytes = Buffer.from(data, 'base64')
    const size = metadata.get(displayPath)?.size
    if (size !== undefined && bytes.length !== Math.min(length, Math.max(0, size - offset))) throw new Error('SSH file changed while reading')
    return bytes
  }

  async function* text(file: FsTarget, signal?: AbortSignal) {
    const decoder = new TextDecoder('utf-8', { fatal: true })
    for (let offset = 0; ; offset += chunkSize) {
      const data = await readByteRange(file, { offset, length: chunkSize }, signal)
      const last = data.length < chunkSize
      let decoded
      try {
        decoded = decoder.decode(data, { stream: !last })
      } catch {
        throw new FsError('Invalid UTF-8', 'FS_NOT_TEXT')
      }
      yield decoded
      if (last) return
    }
  }

  return {
    fs: {
      async resolve(path: string) { return target(path) },
      processPath(file: FsTarget) { return file.displayPath },
      lstat: (path: string, _options?: unknown, signal?: AbortSignal) => stat(path, signal),
      stat: (file: FsTarget, signal?: AbortSignal) => stat(file.displayPath, signal),
      async listDir({ displayPath }: FsTarget, signal?: AbortSignal) {
        const list = await output(displayPath, 'cd "$f" || exit 1\n'
          + 'for f in * .[!.]* ..?*; do [ -L "$f" ] && continue; '
          + 'if [ -d "$f" ]; then printf "%s/\\0" "$f"; elif [ -f "$f" ]; then printf "%s\\0" "$f"; fi; done; :', signal)
        return list.split('\0').filter(Boolean).map(entry => {
          const directory = entry.endsWith('/')
          const name = directory ? entry.slice(0, -1) : entry
          if (name.includes('/')) throw new Error('Invalid SSH directory entry')
          return { name, type: directory ? 'directory' as const : 'file' as const, target: target(displayPath + '/' + name) }
        })
      },
      async streamText(file: FsTarget, signal?: AbortSignal) { return text(file, signal) },
      readByteRange,
      async readBytes(file: FsTarget, signal: AbortSignal | undefined, maxBytes: number) {
        const size = (await stat(file.displayPath, signal))?.size
        if (size === undefined) throw new Error('SSH file not found')
        if (size > maxBytes) throw new FsError('SSH file too large', 'FS_TOO_LARGE')
        return readByteRange(file, { offset: 0, length: Math.max(1, size) }, signal)
      },
    },
    remote: {
      maxMessageBytes: Number.MAX_SAFE_INTEGER,
      async search({ argv, cwd }: { argv: readonly string[]; cwd: string }, signal: AbortSignal) {
        const result = await run(cwd, 'cd "$f" || exit 1\nexec rg --no-config ' + argv.map(quote).join(' '), signal)
        return { ...result, signal: null, stdoutTruncated: false, stderrTruncated: false }
      },
    },
  }
}
