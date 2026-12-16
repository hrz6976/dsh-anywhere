/**
 * Gaps in the upstream Worker's Node shims that the packed `web` profile actually hits.
 *
 * - `Buffer` (feross `buffer@6`) rejects the `base64url` encoding, which Node has supported since
 *   v15. DeepSeek account sign-in encodes its PKCE verifier, state and challenge as base64url, and
 *   the failure crashed the attempt with `errorCode: protocol`.
 * - The Worker `node:crypto` module lacks `timingSafeEqual`, which the OAuth callback handler uses
 *   to compare the returned `state`.
 *
 * - The Worker `node:os` module lacks `userInfo()`; the terminal panel resolves its default shell
 *   with it and failed with `(0, …userInfo) is not a function`.
 * - The PTC runtime calls `node:module.stripTypeScriptTypes` before starting the guest.
 * - The VFS only parses string open flags (`'wx'`), and `fs.constants` lacks `O_EXCL`. The attachment
 *   store opens staging files with `O_CREAT | O_EXCL | O_WRONLY`, so every composer upload failed
 *   with `ATTACHMENT_WRITE_FAILED` (`flags.slice is not a function`).
 *
 * All are patched here instead of in the upstream checkout so the fixes travel with this repo.
 */
import { Buffer } from 'buffer'
import { stripTypeScriptTypes } from './modules/edge/typescript.ts'
import * as workerModule from '#dsh-runtime/node/builtin_modules/implemented/module.ts'
import { execaModule } from './execa.ts'
import * as workerOfficeKit from './modules/office/kit.ts'
import { sharpModule } from './sharp.ts'
import { HOST_TMP, USER_HOME } from './opfs-vfs.ts'
import { sshToolModule } from './ssh-tool.ts'
import { vmBridgeModule } from './vm/bridge.ts'
import * as workerOs from '#dsh-runtime/node/builtin_modules/implemented/os.ts'
import * as workerCrypto from '#dsh-runtime/node/builtin_modules/implemented/crypto.ts'
import { MemoryVfs } from '#dsh-runtime/storage/memory.ts'
import { createReadStream, mountOperations } from './mounted-files.ts'
import * as fsPromises from '#dsh-runtime/node/builtin_modules/implemented/fs/promises.ts'
import * as workerFs from '#dsh-runtime/node/builtin_modules/implemented/fs.ts'
import type { StaticModuleFactory } from '#dsh-runtime/module-system/module-loader.ts'

const BASE64URL = /^base64url$/i

function base64ToUrl(value: string): string {
  return value.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

/** Teach the shared Buffer class the `base64url` encoding (decode reuses base64, which accepts `-_`). */
export function patchBufferBase64Url(): void {
  type Loose = (...args: unknown[]) => unknown
  const ctor = Buffer as unknown as Record<string, Loose>
  const proto = Buffer.prototype as unknown as { [key: string]: Loose; toString: Loose }
  if ((ctor.isEncoding as (e: string) => boolean)('base64url')) return

  const mapEncoding = (encoding: unknown): unknown => typeof encoding === 'string' && BASE64URL.test(encoding) ? 'base64' : encoding

  const from = ctor.from
  ctor.from = function patchedFrom(this: unknown, value: unknown, encodingOrOffset?: unknown, length?: unknown) {
    return from.call(this, value, typeof value === 'string' ? mapEncoding(encodingOrOffset) : encodingOrOffset, length)
  }
  const byteLength = ctor.byteLength
  ctor.byteLength = function patchedByteLength(this: unknown, value: unknown, encoding?: unknown) {
    return byteLength.call(this, value, mapEncoding(encoding))
  }
  const isEncoding = ctor.isEncoding
  ctor.isEncoding = function patchedIsEncoding(this: unknown, encoding: unknown) {
    return (typeof encoding === 'string' && BASE64URL.test(encoding)) || isEncoding.call(this, encoding)
  }
  const toString = proto.toString as Loose
  proto['toString'] = function patchedToString(this: unknown, encoding?: unknown, start?: unknown, end?: unknown) {
    if (typeof encoding === 'string' && BASE64URL.test(encoding)) {
      return base64ToUrl(toString.call(this, 'base64', start, end) as string)
    }
    return toString.call(this, encoding, start, end)
  }
  const write = proto.write as Loose
  proto.write = function patchedWrite(this: unknown, ...args: unknown[]) {
    return write.apply(this, args.map(mapEncoding))
  }
}

function toView(value: unknown, name: string): Uint8Array {
  if (value instanceof Uint8Array) return value
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
  if (value instanceof ArrayBuffer) return new Uint8Array(value)
  throw new TypeError(`The "${name}" argument must be an instance of ArrayBuffer, Buffer, TypedArray, or DataView.`)
}

/** Node's constant-time comparison; throws on length mismatch like Node does. */
export function timingSafeEqual(a: unknown, b: unknown): boolean {
  const left = toView(a, 'buf1')
  const right = toView(b, 'buf2')
  if (left.byteLength !== right.byteLength) {
    const error = new RangeError('Input buffers must have the same byte length') as RangeError & { code?: string }
    error.code = 'ERR_CRYPTO_TIMING_SAFE_EQUAL_LENGTH'
    throw error
  }
  let diff = 0
  for (let i = 0; i < left.byteLength; i += 1) diff |= left[i]! ^ right[i]!
  return diff === 0
}

type ModuleFace = Record<string, unknown> & { default: Record<string, unknown> }

/** Replace one builtin (with and without `node:`) by its upstream face plus `extra` members. */
function extendModule(table: Record<string, StaticModuleFactory>, name: string, base: ModuleFace, extra: Record<string, unknown>): void {
  const extended = Object.freeze({ ...base, ...extra, default: Object.freeze({ ...base.default, ...extra }) })
  const factory: StaticModuleFactory = () => extended
  table[name] = factory
  table[`node:${name}`] = factory
}

/** The Worker's single user; `shell` points at the Alpine VM's interactive shell. */
function userInfo(): { uid: number; gid: number; username: string; homedir: string; shell: string } {
  return { uid: 0, gid: 0, username: 'root', homedir: USER_HOME, shell: '/bin/bash' }
}

const ripgrepModule = Object.freeze({
  __esModule: true,
  rgPath: '/usr/bin/rg',
  default: Object.freeze({ rgPath: '/usr/bin/rg' }),
})

const undiciFetch = (...args: Parameters<typeof fetch>): Promise<Response> => globalThis.fetch(...args)
const undiciModule = Object.freeze({
  __esModule: true,
  fetch: undiciFetch,
  default: Object.freeze({ fetch: undiciFetch }),
})

/** Extend the Worker's builtin module table with `node:crypto`/`node:os` gaps, and native shims. */
export function extendNodeBuiltins(table: Record<string, StaticModuleFactory>): Record<string, StaticModuleFactory> {
  extendModule(table, 'module', workerModule as unknown as ModuleFace, { stripTypeScriptTypes })
  extendModule(table, 'crypto', workerCrypto as unknown as ModuleFace, { timingSafeEqual })
  extendModule(table, 'os', workerOs as unknown as ModuleFace, {
    userInfo,
    homedir: () => USER_HOME,
    tmpdir: () => HOST_TMP,
  })
  extendModule(table, 'fs/promises', fsPromises as unknown as ModuleFace, mountOperations)
  extendModule(table, 'fs', workerFs as unknown as ModuleFace, {
    createReadStream, promises: { ...workerFs.promises, ...mountOperations },
  })
  Object.assign(workerFs.realpathSync, { native: workerFs.realpathSync })
  table['@dsh-browser/ssh-tool'] = () => sshToolModule
  table['@dsh-browser/vm-bridge'] = () => vmBridgeModule
  // Search tools (`glob` / `grep`) spawn ripgrep via `ctx.subprocess` inside the Linux VM.
  table['@vscode/ripgrep'] = () => ripgrepModule
  // Route `@deepseek-ai/dsh-web-fetch-http`'s lazy `import('undici')` through the Worker's direct-first + Wisp fetch.
  table.undici = () => undiciModule
  // Image inspection & normalization over createImageBitmap + OffscreenCanvas (see sharp.ts).
  table.sharp = () => sharpModule
  // Office document → PDF preview conversion in pure JS via reamkit (see libreoffice-kit.ts).
  table['@deepseek-ai/libreoffice-kit'] = () => workerOfficeKit
  // Route `execa` CLI calls (git, gh, glab, etc.) to the Alpine Linux VM.
  table.execa = () => execaModule
  return table
}

/** Linux open(2) bits; the Worker's `fs.constants` already uses Linux values for the rest. */
const O = { WRONLY: 1, RDWR: 2, CREAT: 64, EXCL: 128, TRUNC: 512, APPEND: 1024 } as const

/** Teach the VFS numeric open flags and add the missing `fs.constants` members. */
export function patchNumericOpenFlags(): void {
  Object.assign(workerFs.constants as Record<string, number>, {
    O_EXCL: O.EXCL, O_NOCTTY: 256, O_NONBLOCK: 2048, O_DSYNC: 4096, O_SYNC: 1052672,
    O_DIRECTORY: 65536, O_NOFOLLOW: 131072, O_NOATIME: 262144,
  })
  type OpenFileSync = (this: MemoryVfs, path: string, flags?: string | number, mode?: number) => unknown
  const proto = MemoryVfs.prototype as unknown as { openFileSync: OpenFileSync }
  const original = proto.openFileSync
  proto.openFileSync = function openFileSync(path, flags = 'r', mode) {
    if (typeof flags !== 'number') return original.call(this, path, flags, mode)
    const plus = (flags & 3) === O.RDWR ? '+' : ''
    const excl = flags & O.EXCL ? 'x' : ''
    let text: string
    if (flags & O.APPEND) text = `a${plus}${excl}`
    else if (flags & O.CREAT) {
      // O_CREAT without O_TRUNC keeps existing bytes: no string flag says that, so pick by existence.
      text = excl || flags & O.TRUNC || !this.existsSync(path) ? `w${plus}${excl}` : 'r+'
    } else if ((flags & 3) === 0) text = 'r'
    else text = flags & O.TRUNC && this.existsSync(path) ? `w${plus}` : 'r+'
    return original.call(this, path, text, mode)
  }
}
