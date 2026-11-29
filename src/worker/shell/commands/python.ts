/**
 * `python3` / `python` / `pip` as just-bash custom commands, on Pyodide (CPython → WebAssembly).
 *
 * - Loaded from jsDelivr on first use (~5.5 MB) and kept for the Worker's lifetime; packages that a
 *   script imports (numpy, pandas, …) are loaded automatically, and `pip install` uses micropip.
 * - Python sees the harness filesystem directly: a small Emscripten filesystem driver backed by the
 *   Worker's MemoryVfs is mounted at `/dsh`, so files Python writes persist like any other write.
 * - Runs in the host Worker, outside the shell sandbox (demo scope, by decision).
 * - Runs are serialized (one interpreter); output is returned when the run finishes.
 */
import { defineCommand } from 'just-bash/browser'
import { requireActiveVfs } from '#dsh-runtime/storage/active.ts'
import { DSH_TMP } from '#dsh-runtime/storage/paths.ts'
import type { MemoryVfs } from '#dsh-runtime/index.ts'
import { relayFetchUrl } from '../../../shared/protocol.ts'
import { vfsPath } from '../vfs-fs.ts'

declare const __PYODIDE_VERSION__: string
const INDEX_URL = `https://cdn.jsdelivr.net/pyodide/v${__PYODIDE_VERSION__}/full/`

/* Minimal views of the Pyodide / Emscripten APIs used here. */
interface EmNode { name: string; parent: EmNode; mount: { opts: { root: string } }; id: number; mode: number; node_ops: object; stream_ops: object }
interface EmStream { node: EmNode; flags: number; position: number; vfsFile?: ReturnType<MemoryVfs['openFileSync']> }
interface EmFS {
  createNode(parent: EmNode | null, name: string, mode: number, dev?: number): EmNode
  isDir(mode: number): boolean
  mkdirTree(path: string): void
  rmdir(path: string): void
  symlink(oldpath: string, newpath: string): void
  mount(type: object, opts: object, mountpoint: string): void
  ErrnoError: new (errno: number) => Error
}
interface PyProxy {
  toJs(): unknown
  destroy(): void
}
type PyRunner = (
  mode: string,
  target: string,
  argv: PyProxy,
  cwd: string,
  env: PyProxy,
  stdin: PyProxy,
) => PyProxy
interface Pyodide {
  FS: EmFS
  runPython(code: string, options?: { globals?: unknown }): unknown
  runPythonAsync(code: string): Promise<unknown>
  loadPackagesFromImports(code: string, options?: { messageCallback?: (message: string) => void }): Promise<unknown>
  loadPackage(names: string | string[], options?: { messageCallback?: (message: string) => void }): Promise<unknown>
  setStdout(options: { write: (bytes: Uint8Array) => number; isatty?: boolean }): void
  setStderr(options: { write: (bytes: Uint8Array) => number; isatty?: boolean }): void
  setStdin(options: { read: (buffer: Uint8Array) => number; isatty?: boolean }): void
  globals: { set(name: string, value: unknown): void; delete?(name: string): void }
  toPy(value: unknown): PyProxy
}
interface PythonRuntime {
  py: Pyodide
  run: PyRunner
  findImports: (source: string) => PyProxy
  installWheel: (bytes: PyProxy) => void
}

interface WheelSpec {
  readonly wheels: readonly string[]
  readonly pyodide: readonly string[]
}

interface WheelsManifest {
  readonly imports: Readonly<Record<string, WheelSpec>>
  readonly packages?: Readonly<Record<string, WheelSpec>>
}

let wheelsManifestPromise: Promise<{ base: URL; manifest: WheelsManifest } | null> | undefined
const installedWheels = new Set<string>()

const normalizePackageName = (spec: string): string =>
  (spec.split(/[<>=!~[;]/, 1)[0] ?? spec).trim().toLowerCase().replace(/[-_.]+/g, '-')

function loadWheelsManifest(): Promise<{ base: URL; manifest: WheelsManifest } | null> {
  wheelsManifestPromise ??= (async () => {
    if (typeof self === 'undefined' || typeof self.location?.href !== 'string') return null
    const base = new URL('../wheels/', self.location.href)
    try {
      const res = await fetch(new URL('manifest.json', base))
      if (!res.ok) return null
      const manifest = await res.json() as WheelsManifest
      return { base, manifest }
    } catch {
      return null
    }
  })()
  return wheelsManifestPromise
}

async function installWheelSpecs(
  rt: PythonRuntime,
  base: URL,
  specs: readonly WheelSpec[],
  onMessage: (message: string) => void,
): Promise<void> {
  const pyodideDeps = new Set<string>()
  const wheelsToInstall: string[] = []
  const seenWheels = new Set<string>()
  for (const spec of specs) {
    for (const dep of spec.pyodide) pyodideDeps.add(dep)
    for (const whl of spec.wheels) {
      if (!installedWheels.has(whl) && !seenWheels.has(whl)) {
        seenWheels.add(whl)
        wheelsToInstall.push(whl)
      }
    }
  }
  if (pyodideDeps.size > 0) await rt.py.loadPackage([...pyodideDeps], { messageCallback: onMessage })
  if (wheelsToInstall.length === 0) return

  const fetched = await Promise.all(wheelsToInstall.map(async (whl) => {
    const res = await fetch(new URL(whl, base))
    if (!res.ok) throw new Error(`Failed to fetch wheel ${whl}: HTTP ${String(res.status)}`)
    return { whl, bytes: new Uint8Array(await res.arrayBuffer()) }
  }))
  for (const { whl, bytes } of fetched) {
    const pyBytes = rt.py.toPy(bytes)
    try {
      rt.installWheel(pyBytes)
      installedWheels.add(whl)
    } finally {
      pyBytes.destroy()
    }
  }
}

async function loadLocalWheels(
  rt: PythonRuntime,
  source: string,
  extraImports: readonly string[],
  onMessage: (message: string) => void,
): Promise<void> {
  const foundProxy = rt.findImports(source)
  let imports: string[]
  try {
    imports = [...(foundProxy.toJs() as Iterable<string>), ...extraImports]
  } finally {
    foundProxy.destroy()
  }
  if (imports.length === 0) return
  const loaded = await loadWheelsManifest()
  if (loaded === null) return

  const specs: WheelSpec[] = []
  for (const name of imports) {
    const spec = loaded.manifest.imports[name]
    if (spec !== undefined) specs.push(spec)
  }
  if (specs.length > 0) await installWheelSpecs(rt, loaded.base, specs, onMessage)
}

// Emscripten (WASI) errno values.
const ERRNO: Record<string, number> = { ENOENT: 44, EEXIST: 20, ENOTDIR: 54, EISDIR: 31, ENOTEMPTY: 55, EINVAL: 28, EACCES: 2, EPERM: 63, EBADF: 8 }
const S_IFDIR = 0o040000

/** An Emscripten filesystem type whose nodes are paths in the Worker VFS. */
function vfsFilesystem(FS: EmFS, vfs: () => MemoryVfs) {
  const errno = (error: unknown): Error => new FS.ErrnoError(ERRNO[(error as { code?: string }).code ?? ''] ?? ERRNO.EINVAL!)
  const guard = <T>(fn: () => T): T => { try { return fn() } catch (error) { if (error instanceof FS.ErrnoError) throw error; throw errno(error) } }
  const realPath = (node: EmNode): string => {
    const parts: string[] = []
    while (node.parent !== node) { parts.push(node.name); node = node.parent }
    const root = node.mount.opts.root
    return parts.length === 0 ? root : `${root}/${parts.reverse().join('/')}`
  }
  const statOf = (path: string) => vfs().statSync(path) as unknown as { mode: number; size: number; mtimeMs?: number; ctimeMs?: number; atimeMs?: number; mtime?: Date }

  const type: Record<string, unknown> = {}
  const createNode = (parent: EmNode | null, name: string, mode: number): EmNode => {
    const node = FS.createNode(parent, name, mode)
    node.node_ops = nodeOps
    node.stream_ops = streamOps
    return node
  }
  const nodeOps = {
    getattr: (node: EmNode) => guard(() => {
      const st = statOf(realPath(node))
      const mtime = new Date(Number(st.mtimeMs ?? st.mtime?.getTime() ?? 0))
      const at = (ms: number | undefined): Date => (ms === undefined ? mtime : new Date(Number(ms)))
      return { dev: 1, ino: node.id, mode: Number(st.mode), nlink: 1, uid: 0, gid: 0, rdev: 0, size: Number(st.size), atime: at(st.atimeMs), mtime, ctime: at(st.ctimeMs), blksize: 4096, blocks: Math.ceil(Number(st.size) / 4096) }
    }),
    setattr: (node: EmNode, attr: { mode?: number; size?: number }) => guard(() => {
      const path = realPath(node)
      if (attr.mode !== undefined) { vfs().chmodSync(path, attr.mode); node.mode = attr.mode }
      if (attr.size !== undefined) vfs().truncateSync(path, attr.size)
    }),
    lookup: (parent: EmNode, name: string) => guard(() => {
      const path = `${realPath(parent)}/${name}`
      if (!vfs().existsSync(path)) throw new FS.ErrnoError(ERRNO.ENOENT!)
      return createNode(parent, name, Number(statOf(path).mode))
    }),
    mknod: (parent: EmNode, name: string, mode: number) => guard(() => {
      const node = createNode(parent, name, mode)
      const path = realPath(node)
      if (FS.isDir(mode)) vfs().mkdirSync(path, { mode: mode & 0o7777 })
      else vfs().writeFileSync(path, new Uint8Array(), { mode: mode & 0o7777 })
      return node
    }),
    rename: (oldNode: EmNode, newDir: EmNode, newName: string) => guard(() => {
      vfs().renameSync(realPath(oldNode), `${realPath(newDir)}/${newName}`)
      oldNode.name = newName
    }),
    unlink: (parent: EmNode, name: string) => guard(() => { vfs().unlinkSync(`${realPath(parent)}/${name}`) }),
    rmdir: (parent: EmNode, name: string) => guard(() => {
      const path = `${realPath(parent)}/${name}`
      if ((vfs().readdirSync(path) as string[]).length > 0) throw new FS.ErrnoError(ERRNO.ENOTEMPTY!)
      vfs().rmSync(path, { recursive: false })
    }),
    readdir: (node: EmNode) => guard(() => ['.', '..', ...vfs().readdirSync(realPath(node)) as string[]]),
    symlink: () => { throw new FS.ErrnoError(ERRNO.EPERM!) },
    readlink: () => { throw new FS.ErrnoError(ERRNO.EINVAL!) },
  }
  const O_ACCMODE = 3
  const O_TRUNC = 512
  const O_APPEND = 1024
  const streamOps = {
    open: (stream: EmStream) => guard(() => {
      if (FS.isDir(stream.node.mode)) return
      const access = stream.flags & O_ACCMODE
      const flags = access === 0 ? 'r' : stream.flags & O_APPEND ? (access === 2 ? 'a+' : 'a') : access === 2 ? 'r+' : 'r+'
      stream.vfsFile = vfs().openFileSync(realPath(stream.node), flags)
      if (stream.flags & O_TRUNC && access !== 0) stream.vfsFile.truncate(0)
    }),
    close: () => {},
    read: (stream: EmStream, buffer: Uint8Array, offset: number, length: number, position: number) => guard(() => {
      const bytes = stream.vfsFile!.read(position, length)
      buffer.set(bytes, offset)
      return bytes.byteLength
    }),
    write: (stream: EmStream, buffer: Uint8Array, offset: number, length: number, position: number) => guard(() => {
      const at = stream.flags & O_APPEND ? Number(statOf(realPath(stream.node)).size) : position
      return stream.vfsFile!.write(at, buffer.slice(offset, offset + length))
    }),
    llseek: (stream: EmStream, offset: number, whence: number) => {
      let position = offset
      if (whence === 1) position += stream.position
      else if (whence === 2 && !FS.isDir(stream.node.mode)) position += Number(statOf(realPath(stream.node)).size)
      if (position < 0) throw new FS.ErrnoError(ERRNO.EINVAL!)
      return position
    },
  }
  type.mount = () => createNode(null, '/', S_IFDIR | 0o755)
  type.createNode = createNode
  type.node_ops = nodeOps
  type.stream_ops = streamOps
  return type
}

let inPythonRun = false
let xhrPatched = false

/** Route synchronous XMLHttpRequest calls made during Python execution through `/_relay/fetch`. */
function ensurePythonXhrProxy(): void {
  if (xhrPatched || typeof XMLHttpRequest === 'undefined') return
  xhrPatched = true
  const originalOpen = XMLHttpRequest.prototype.open
  XMLHttpRequest.prototype.open = function patchedOpen(
    this: XMLHttpRequest,
    method: string,
    url: string | URL,
    async?: boolean,
    username?: string | null,
    password?: string | null,
  ): void {
    const raw = typeof url === 'string' ? url : url.href
    const nextUrl = inPythonRun ? relayFetchUrl(raw).target : url
    if (async === undefined) originalOpen.call(this, method, nextUrl, true)
    else originalOpen.call(this, method, nextUrl, async, username ?? null, password ?? null)
  }
}

let pyodidePromise: Promise<PythonRuntime> | undefined

/** Load Pyodide once. The runtime's Node-like `process` global must read as a browser while it loads. */
function loadPython(): Promise<PythonRuntime> {
  pyodidePromise ??= (async () => {
    ensurePythonXhrProxy()
    const p = globalThis.process as unknown as Record<string, unknown>
    const saved = { browser: p.browser, type: p.type }
    p.browser = true
    p.type = 'renderer'
    let py: Pyodide
    try {
      const module = await import(/* @vite-ignore */ `${INDEX_URL}pyodide.mjs`) as { loadPyodide(o: object): Promise<Pyodide> }
      py = await module.loadPyodide({ indexURL: INDEX_URL, env: { HOME: '/dsh/home', TMPDIR: '/tmp', PYTHONUTF8: '1' } })
    } finally {
      p.browser = saved.browser
      p.type = saved.type
    }
    const vfs = requireActiveVfs() as MemoryVfs
    if (!vfs.existsSync(DSH_TMP)) vfs.mkdirSync(DSH_TMP, { recursive: true })
    const fsType = vfsFilesystem(py.FS, () => requireActiveVfs() as MemoryVfs)
    py.FS.mkdirTree('/dsh')
    py.FS.mount(fsType, { root: '/dsh' }, '/dsh')
    // Share `/tmp` with the shell's VFS temp directory (`DSH_TMP`), preferring a symlink so
    // `os.rename` between `/tmp` and `/dsh/...` stays on the same mount.
    try {
      py.FS.rmdir('/tmp')
      py.FS.symlink(DSH_TMP, '/tmp')
    } catch {
      py.FS.mkdirTree('/tmp')
      py.FS.mount(fsType, { root: DSH_TMP }, '/tmp')
    }
    const runnerGlobals = py.toPy({ __dsh_relay_url: (u: string) => relayFetchUrl(u).target })
    let helpers: PyProxy | undefined
    try {
      helpers = py.runPython(RUNNER, { globals: runnerGlobals }) as PyProxy
      const [run, findImports, installWheel] = helpers.toJs() as [PyRunner, (s: string) => PyProxy, (b: PyProxy) => void]
      return { py, run, findImports, installWheel }
    } finally {
      helpers?.destroy()
      runnerGlobals.destroy()
    }
  })()
  pyodidePromise.catch(() => { pyodidePromise = undefined })
  return pyodidePromise
}

let queue: Promise<unknown> = Promise.resolve()
const serialize = <T>(task: () => Promise<T>): Promise<T> => {
  const run = queue.then(task, task)
  queue = run.catch(() => undefined)
  return run
}

const RUNNER = `
import email.parser, http.client, importlib, io, os, site, sys, runpy, traceback, zipfile
from js import XMLHttpRequest, Uint8Array

_FORBIDDEN_HEADERS = frozenset({
    "host", "connection", "content-length", "accept-encoding",
    "user-agent", "origin", "referer",
})

class _DshHTTPResponse(io.RawIOBase):
    def __init__(self, status, reason, raw_headers, body_bytes):
        self.status = int(status)
        self.code = self.status
        self.reason = str(reason or "")
        self.version = 11
        self.chunked = False
        self.will_close = True
        self.strict = 0
        self.msg = email.parser.Parser(_class=http.client.HTTPMessage).parsestr(str(raw_headers or ""))
        self.headers = self.msg
        self._stream = io.BytesIO(body_bytes)
        self.length = len(body_bytes)
    def readable(self):
        return True
    def read(self, amt=None):
        return self._stream.read() if amt is None else self._stream.read(amt)
    def readinto(self, b):
        return self._stream.readinto(b)
    def readline(self, limit=-1):
        return self._stream.readline(limit)
    def getheader(self, name, default=None):
        return self.msg.get(name, default)
    def getheaders(self):
        return list(self.msg.items())
    def info(self):
        return self.msg
    def getcode(self):
        return self.status
    def isclosed(self):
        return self.closed
    def close(self):
        self._stream.close()
        super().close()

_OrigHTTPConnection = http.client.HTTPConnection

class _DshHTTPConnection(_OrigHTTPConnection):
    _scheme = "http"
    def __init__(self, host, port=None, timeout=None, **kwargs):
        self.host = host
        self.port = port
        self.timeout = timeout
        self.sock = None
        self._resp = None
    def set_debuglevel(self, level):
        self.debuglevel = level
    def connect(self):
        pass
    def close(self):
        self._resp = None
    def request(self, method, url, body=None, headers=None, **kwargs):
        if url.startswith(("http://", "https://")):
            full_url = url
        else:
            netloc = self.host if self.port is None else f"{self.host}:{self.port}"
            full_url = f"{self._scheme}://{netloc}{url if url.startswith('/') else '/' + url}"
        xhr = XMLHttpRequest.new()
        xhr.open(method, full_url, False)
        xhr.responseType = "arraybuffer"
        for k, v in (headers or {}).items():
            if k.lower() in _FORBIDDEN_HEADERS:
                continue
            try:
                xhr.setRequestHeader(k, str(v))
            except Exception:
                pass
        payload = None
        if body is not None:
            if isinstance(body, (bytes, bytearray, memoryview)):
                payload = Uint8Array.new(bytes(body))
            elif hasattr(body, "read"):
                data = body.read()
                payload = Uint8Array.new(data.encode("utf-8") if isinstance(data, str) else bytes(data))
            else:
                payload = str(body)
        xhr.send(payload)
        raw_body = bytes(Uint8Array.new(xhr.response).to_py()) if xhr.response is not None else b""
        self._resp = _DshHTTPResponse(xhr.status, xhr.statusText, xhr.getAllResponseHeaders(), raw_body)
    def getresponse(self):
        if self._resp is None:
            raise http.client.ResponseNotReady()
        return self._resp

class _DshHTTPSConnection(_DshHTTPConnection):
    _scheme = "https"
    default_port = 443

http.client.HTTPConnection = _DshHTTPConnection
http.client.HTTPSConnection = _DshHTTPSConnection
http.client._create_https_context = lambda http_version=None: None

try:
    import pyodide.http as _pyodide_http
    _orig_pyfetch = _pyodide_http.pyfetch
    def _dsh_pyfetch(url, **kwargs):
        return _orig_pyfetch(__dsh_relay_url(str(url)), **kwargs)
    _pyodide_http.pyfetch = _dsh_pyfetch
except Exception:
    pass

class _DshStdin(io.RawIOBase):
    def __init__(self, data):
        self._buf = memoryview(data)
        self._pos = 0
    def readable(self):
        return True
    def readinto(self, b):
        if self.closed:
            raise ValueError("I/O operation on closed file.")
        n = min(len(b), len(self._buf) - self._pos)
        if n > 0:
            b[:n] = self._buf[self._pos:self._pos + n]
            self._pos += n
        return n

class _DshOut(io.RawIOBase):
    def __init__(self, buf):
        self._buf = buf
    def writable(self):
        return True
    def write(self, b):
        if self.closed:
            raise ValueError("I/O operation on closed file.")
        self._buf.extend(b)
        return len(b)

def _write_err(err_buf, text):
    stream = sys.stderr
    try:
        if stream is not None and not getattr(stream, "closed", True):
            stream.write(text)
            stream.flush()
            return
    except Exception:
        pass
    err_buf.extend(text.encode("utf-8", "replace"))

def __dsh_run(mode, target, argv, cwd, env, stdin_data):
    orig_stdin, orig_stdout, orig_stderr = sys.stdin, sys.stdout, sys.stderr
    orig_d_stdin, orig_d_stdout, orig_d_stderr = sys.__stdin__, sys.__stdout__, sys.__stderr__
    orig_argv = sys.argv
    orig_path = sys.path[:]
    orig_env = os.environ.copy()
    orig_excepthook = sys.excepthook
    try:
        orig_cwd = os.getcwd()
    except OSError:
        orig_cwd = "/"

    out_buf = bytearray()
    err_buf = bytearray()
    in_stream = io.TextIOWrapper(io.BufferedReader(_DshStdin(bytes(stdin_data))), encoding="utf-8", errors="surrogateescape")
    out_stream = io.TextIOWrapper(io.BufferedWriter(_DshOut(out_buf)), encoding="utf-8", errors="surrogateescape", line_buffering=True)
    err_stream = io.TextIOWrapper(io.BufferedWriter(_DshOut(err_buf)), encoding="utf-8", errors="surrogateescape", line_buffering=True)

    sys.stdin = sys.__stdin__ = in_stream
    sys.stdout = sys.__stdout__ = out_stream
    sys.stderr = sys.__stderr__ = err_stream

    code = 0
    try:
        os.chdir(cwd)
        os.environ.clear()
        os.environ.update(env)
        sys.argv = list(argv)
        if mode == "code":
            g = {"__name__": "__main__", "__builtins__": __builtins__}
            exec(compile(target, "<string>", "exec"), g)
        elif mode == "module":
            runpy.run_module(target, run_name="__main__", alter_sys=True)
        else:
            sys.path.insert(0, os.path.dirname(os.path.abspath(target)))
            runpy.run_path(target, run_name="__main__")
    except SystemExit as e:
        if isinstance(e.code, int):
            code = e.code
        elif e.code is None:
            code = 0
        else:
            _write_err(err_buf, f"{e.code}\\n")
            code = 1
    except BaseException:
        _write_err(err_buf, traceback.format_exc())
        code = 1
    finally:
        for stream in (sys.stdout, sys.stderr, out_stream, err_stream):
            try:
                if stream is not None and not getattr(stream, "closed", True):
                    stream.flush()
            except Exception:
                pass
        sys.stdin, sys.stdout, sys.stderr = orig_stdin, orig_stdout, orig_stderr
        sys.__stdin__, sys.__stdout__, sys.__stderr__ = orig_d_stdin, orig_d_stdout, orig_d_stderr
        sys.argv = orig_argv
        sys.path[:] = orig_path
        os.environ.clear()
        os.environ.update(orig_env)
        sys.excepthook = orig_excepthook
        try:
            os.chdir(orig_cwd)
        except OSError:
            pass
    return [code, out_buf.decode("utf-8", "replace"), err_buf.decode("utf-8", "replace")]

def __dsh_find_imports(source):
    if not source:
        return []
    try:
        from pyodide.code import find_imports
        return list(find_imports(source))
    except Exception:
        return []

def __dsh_install_wheel(wheel_bytes):
    target = site.getsitepackages()[0]
    with zipfile.ZipFile(io.BytesIO(bytes(wheel_bytes))) as zf:
        zf.extractall(target)
    importlib.invalidate_caches()

[__dsh_run, __dsh_find_imports, __dsh_install_wheel]
`

const encoder = new TextEncoder()

/**
 * Decode just-bash's `ctx.stdin` into exact raw bytes.
 *
 * just-bash carries piped/redirected/heredoc stdin as a binary byte-string (1 UTF-8 byte per
 * UTF-16 code unit); passing it straight to Pyodide as a JS string double-encodes UTF-8 and
 * mangles CJK / non-ASCII text.
 */
function stdinToBytes(input: unknown): Uint8Array {
  if (input instanceof Uint8Array) return input
  if (typeof input !== 'string' || input.length === 0) return new Uint8Array()
  for (let i = 0; i < input.length; i += 1) {
    if (input.charCodeAt(i) > 0xff) return encoder.encode(input)
  }
  const bytes = new Uint8Array(input.length)
  for (let i = 0; i < input.length; i += 1) bytes[i] = input.charCodeAt(i)
  return bytes
}

async function runPython(args: string[], cwd: string, env: Record<string, string>, stdinBytes: Uint8Array) {
  if (args[0] === '--version' || args[0] === '-V') return { stdout: 'Python 3.13 (Pyodide)\n', stderr: '', exitCode: 0 }
  let mode: 'code' | 'module' | 'path' = 'code'
  let target: string
  let argv: string[]
  const flagless = args.filter(a => a !== '-u' && a !== '-B' && a !== '-I')
  if (flagless[0] === '-c') { mode = 'code'; target = flagless[1] ?? ''; argv = ['-c', ...flagless.slice(2)] }
  else if (flagless[0] === '-m') {
    if (flagless[1] === 'pip') return await pip(flagless.slice(2))
    mode = 'module'; target = flagless[1] ?? ''; argv = [target, ...flagless.slice(2)]
  } else if (flagless[0] !== undefined && flagless[0] !== '-') { mode = 'path'; target = flagless[0]; argv = flagless }
  else { mode = 'code'; target = new TextDecoder().decode(stdinBytes); argv = ['']; stdinBytes = new Uint8Array() }

  return await serialize(async () => {
    const rt = await loadPython()
    const { py, run } = rt
    const outDec = new TextDecoder()
    const errDec = new TextDecoder()
    let cStdout = ''
    let cStderr = ''
    py.setStdout({ isatty: false, write: (bytes) => { cStdout += outDec.decode(bytes, { stream: true }); return bytes.length } })
    py.setStderr({ isatty: false, write: (bytes) => { cStderr += errDec.decode(bytes, { stream: true }); return bytes.length } })
    // Auto-load local lazy wheels (office/PDF) and Pyodide built-in packages (numpy, pandas, …).
    let source = target
    if (mode === 'path') {
      try { source = new TextDecoder().decode(requireActiveVfs().readFileSync(vfsPath(target, cwd)) as Uint8Array) } catch { source = '' }
    }
    const logPackage = (m: string): void => {
      if (!m.includes('already loaded')) cStderr += `${m}\n`
    }
    const extraImports = mode === 'module' && target !== '' ? [target.split('.')[0]!] : []
    await loadLocalWheels(rt, mode === 'module' ? '' : source, extraImports, logPackage).catch((err: unknown) => {
      cStderr += `python: wheel load warning: ${err instanceof Error ? err.message : String(err)}\n`
    })
    await py.loadPackagesFromImports(source, { messageCallback: logPackage }).catch(() => undefined)
    const pyEnv = { TMPDIR: '/tmp', ...env }
    const pyArgv = py.toPy(argv)
    const pyEnvObj = py.toPy(pyEnv)
    const pyStdin = py.toPy(stdinBytes)
    let pyResult: PyProxy | undefined
    inPythonRun = true
    try {
      pyResult = run(mode, target, pyArgv, cwd, pyEnvObj, pyStdin)
      const [code, pyStdout, pyStderr] = pyResult.toJs() as [number, string, string]
      cStdout += outDec.decode()
      cStderr += errDec.decode()
      return { stdout: `${cStdout}${pyStdout}`, stderr: `${cStderr}${pyStderr}`, exitCode: typeof code === 'number' ? code : 1 }
    } finally {
      inPythonRun = false
      pyResult?.destroy()
      pyStdin.destroy()
      pyEnvObj.destroy()
      pyArgv.destroy()
    }
  })
}

async function pip(args: string[]) {
  const [sub, ...rest] = args
  if (sub !== 'install') return { stdout: '', stderr: 'pip: only `pip install <pkg>…` is supported (micropip)\n', exitCode: 2 }
  const packages = rest.filter(a => !a.startsWith('-'))
  if (packages.length === 0) return { stdout: '', stderr: 'pip: no packages specified\n', exitCode: 2 }
  return await serialize(async () => {
    const rt = await loadPython()
    const { py } = rt
    const outDec = new TextDecoder()
    const errDec = new TextDecoder()
    let stderr = ''
    py.setStdout({ isatty: false, write: (bytes) => { outDec.decode(bytes, { stream: true }); return bytes.length } })
    py.setStderr({ isatty: false, write: (bytes) => { stderr += errDec.decode(bytes, { stream: true }); return bytes.length } })

    const loaded = await loadWheelsManifest()
    const localSpecs: WheelSpec[] = []
    const remotePackages: string[] = []
    for (const raw of packages) {
      const spec = loaded?.manifest.packages?.[normalizePackageName(raw)]
      if (spec !== undefined) localSpecs.push(spec)
      else remotePackages.push(raw)
    }

    try {
      if (loaded !== null && localSpecs.length > 0) {
        await installWheelSpecs(rt, loaded.base, localSpecs, (m) => {
          if (!m.includes('already loaded')) stderr += `${m}\n`
        })
      }
      if (remotePackages.length > 0) {
        await py.loadPackage('micropip')
        const pyPkgs = py.toPy(remotePackages)
        py.globals.set('__dsh_pkgs', pyPkgs)
        try {
          await py.runPythonAsync('import micropip\nawait micropip.install(list(__dsh_pkgs))')
        } finally {
          py.globals.delete?.('__dsh_pkgs')
          pyPkgs.destroy()
        }
      }
      stderr += errDec.decode()
      return { stdout: `Successfully installed ${packages.join(' ')}\n`, stderr, exitCode: 0 }
    } catch (error) {
      stderr += errDec.decode()
      return { stdout: '', stderr: `${stderr}${error instanceof Error ? error.message : String(error)}\n`, exitCode: 1 }
    }
  })
}

const execute = async (args: string[], ctx: { cwd: string; env: Map<string, string>; stdin: unknown }) => {
  try {
    return await runPython(args, ctx.cwd, Object.fromEntries(ctx.env), stdinToBytes(ctx.stdin))
  } catch (error) {
    return { stdout: '', stderr: `python: ${error instanceof Error ? error.message : String(error)}\n`, exitCode: 1 }
  }
}

export const pythonCommands = [
  defineCommand('python3', (args, ctx) => execute(args, ctx)),
  defineCommand('python', (args, ctx) => execute(args, ctx)),
  defineCommand('pip', async (args) => await pip(args)),
  defineCommand('pip3', async (args) => await pip(args)),
]
