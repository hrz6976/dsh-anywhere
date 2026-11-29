# Handoff Note — 290112 · gemini · claude-just-bash-shell-tools-and-pty

> Companion to `290110-gemini-claude-session-overview-and-architecture.md`. Covers the complete replacement of upstream's minimal shell with `just-bash`, the `landlock-run` sandbox adapter, all custom CLI extensions (`git`, `python3`/`pip`, `pdftotext`, `zip`/`unzip`/`gzip`/`gunzip`), `curl`, and the interactive Terminal PTY.

---

## Architectural Evolution

1. **Initial state (upstream `webworker-runtime`)**: Upstream shipped a minimal text-only shell spawned in child Workers (no `for` loops, no `$?`, no `rg`, no `git`, no `node-pty`, no `os.userInfo`).
2. **Intermediate patches (discarded)**: Mid-session Claude first wrote a standalone JS ripgrep (`src/worker/ripgrep.ts`) and an IPC-based host git service (`src/worker/git/`).
3. **Final architecture (`just-bash@3.6.0` in the host Worker)**: After evaluating WebAssembly alternatives (BrowserPod 2.0: proprietary/metered + separate FS; Wasmer: requires COOP/COEP `SharedArrayBuffer` incompatible with GitHub Pages without headers + separate FS), the user directed adopting **`just-bash`** and implementing extra tools as `just-bash` custom commands. Claude cloned `just-bash` to `~/Documents/GitHub/just-bash` for reference, deleted the temporary `ripgrep.ts` / IPC git code, and built `src/worker/shell/`.

---

## Shell Core (`src/worker/shell/`)

### 1. `VfsFileSystem` (`src/worker/shell/vfs-fs.ts`)
Implements `just-bash`'s `IFileSystem` directly over the Worker's active `MemoryVfs` (`requireActiveVfs()`):
- Full binary fidelity (`readFileBuffer`, `encode`/`decode` supporting `utf8`, `binary`/`latin1`, `base64`, `hex`).
- Calls `await this.vfs.whenReadable(path)` before reads/stats/appends/renames so lazily-mounted VFS image archives materialize transparently.
- Every write flows directly through `MemoryVfs` → `OpfsMirror.sink`, so shell file mutations persist to OPFS automatically.
- Symlink-free (`symlink` throws `ENOTSUP`, `readlink` throws `EINVAL`).

### 2. `SandboxFileSystem` (`src/worker/shell/sandbox-fs.ts`)
Reproduces upstream's `landlock-run` permission confinement in one wrapper shared by every built-in and custom command (except Python, see below):
- Takes `Grants { readOnly: string[], readWrite: string[] }` parsed from `landlock-run --ro ... --rw ... -- <argv>`.
- Reads permitted under `ro ∪ rw`; writes/mkdir/rm/mv/chmod/utimes permitted only under `rw`.
- Maps `/tmp` and `/tmp/*` into the Worker's `DSH_TMP`; treats `/dev/null` as always readable/writable.
- Denials throw `Error("EACCES: permission denied, <syscall> '<path>'")` with `.code = 'EACCES'`, matching the exact dialect upstream's sandbox plugin parses to trigger escalation prompts.

### 3. `runner.ts` (`src/worker/shell/runner.ts`)
Factory `createShell({ cwd, env, grants })` constructs a `new Bash(...)` instance:
- Uses `vfsFileSystem` unconfined (user's interactive Terminal) or `new SandboxFileSystem(vfsFileSystem, grants, cwd)` (agent tool calls).
- Registers `CUSTOM_COMMANDS = [gitCommand, pdftotextCommand, ...archiveCommands, ...pythonCommands]`.
- Execution limits: `maxCommandCount: 100_000`, `maxLoopIterations: 1_000_000`, `maxCallDepth: 200`.
- Network config for `curl`: `{ dangerouslyAllowFullInternetAccess: true, denyPrivateRanges: false }`.
  - **Fix note**: `just-bash`'s default private-IP guard attempts DNS pinning, which is impossible in a browser, causing every `curl` call to fail with `Network access denied`. Turning `denyPrivateRanges: false` lets `curl` reach any URL permitted by the browser's own CORS & Private Network Access policies.

### 4. `child-process.ts` (`src/worker/shell/child-process.ts`)
Registered as `node:child_process` / `child_process` via `extendNodeBuiltins()` in `node-patches.ts`:
- Intercepts `spawn(program, args, options)`.
- If `basename(program) === 'landlock-run'`, parses grants with upstream `parseLandlockArguments(args)` and unwraps the inner `argv`.
- Routes `bash`, `sh`, `/dsh/bin/rg` (mapped to `rg`), and any command in `getCommandNames() ∪ CUSTOM_COMMANDS` to `ShellChildProcess` (subclass of upstream's `WorkerChildProcess`).
- **Ripgrep compatibility (`ripgrepArgs`)**: Strips `--no-config` and rewrites `--sort=modified` → `--sort=path` so upstream `glob` and `grep` tools work seamlessly on `just-bash`'s built-in `rg`.
- Anything unrecognized (launcher probes, `xdg-open`, etc.) falls through to upstream `child_process.spawn`.
- Supports `AbortController`-backed `kill()` and stdin passing via a `setTimeout(..., 0)` macrotask so synchronous `stdin.end()` completes before execution starts.

---

## Custom `just-bash` Commands (`src/worker/shell/commands/`)

### 1. `git` (`commands/git.ts` — 526 lines)
- **Dependencies**: `isomorphic-git@1.44.13` (`isomorphic-git/http/web`) + `diff@9.0.0` (`createTwoFilesPatch`).
- **Sandbox-aware**: Adapts `ctx.fs` (`IFileSystem`) into `isomorphic-git`'s `PromiseFsClient`, so in read-only mode `git init`/`commit` automatically fail with `EACCES` without per-command permission code.
- **Supported Porcelain (21 subcommands + `-C <dir>`)**: `init`, `clone` (`--depth`, `-b`, `--single-branch`), `status` (`-s`/`--short`/`--porcelain`, `-b`), `add` (`-A`/`--all`/`.`/pathspecs), `rm` (`--cached`), `commit` (`-m`, `-a`, `--allow-empty`), `log` (`-n`, `--oneline`), `diff` (`--cached`/`--staged`, `--stat`/`--name-only`), `show`, `branch` (`-d`/`-D`, `-m`, `-a`/`-r`), `checkout`, `switch`, `restore` (`--staged`, `--source`), `reset` (`--hard` + index reset), `remote` (`add`, `remove`/`rm`, `set-url`, `-v`), `fetch`, `pull` (`--ff-only`), `push` (`-f`/`--force`), `config` (get/set), `rev-parse` (`--show-toplevel`, `--is-inside-work-tree`, `--abbrev-ref`, `--short`), `ls-files`, `ls-remote`, `tag` (`-m`), `version`/`help`.
- **Networking & Auth**: Defaults `corsProxy` to `${RELAY}/git` (`setDefaultGitCorsProxy` called in `src/worker/main.ts`, overridable via `DSH_GIT_CORS_PROXY`); reads auth tokens from `GIT_TOKEN`, `GITHUB_TOKEN`, or `GH_TOKEN`.
- **Live Terminal Progress**: Because `just-bash` buffers stdout/stderr until command completion, cloning large repos (`git clone --depth 1 https://github.com/vercel-labs/just-bash` — 9 MB pack, ~2,000 files, ~7s in Chrome) appeared frozen. Added `setGitProgressSink()` throttled at 150 ms so `WorkerPty` overwrites a dimmed ANSI status line (`\r\x1b[2K\x1b[2m...`) live during clone/fetch/push and clears it before printing final output.

### 2. `python3` / `python` / `pip` / `pip3` (`commands/python.ts` — 267 lines)
- **Engine**: Pyodide `0.29.5` (CPython 3.13 WebAssembly), lazy-loaded once per Worker from jsDelivr (`https://cdn.jsdelivr.net/pyodide/v0.29.5/full/`, ~5.5 MB).
- **Load Workaround**: Temporarily sets `globalThis.process.browser = true` and `process.type = 'renderer'` during `loadPyodide()` so Pyodide doesn't mistake the Worker's Node-like `process` shim for Node.js.
- **Live VFS Mount**: Implements a custom Emscripten filesystem driver (`vfsFilesystem`) backed directly by `requireActiveVfs()` and mounted at `/dsh`. Files written by Python immediately persist through `OpfsMirror`.
  - *Bug fixed*: VFS `statSync()` didn't expose `atime`/`ctime` as `Date` instances, causing Emscripten `writeStat` WASM aborts; fixed by constructing `Date` objects from `mtimeMs`/`atimeMs`/`ctimeMs`.
- **Package Loading**: Automatically scans script source via `py.loadPackagesFromImports(source)` (e.g., `numpy`, `pandas`), and supports `pip install <pkg>...` / `python3 -m pip install ...` via `micropip` (tested with `numpy 2.2.5` and `pip install tabulate`).
- **Execution Model**: Serialized through a promise queue (`serialize`) on one interpreter; supports `-c`, `-m`, `<file.py>`, stdin scripts, and `-V`/`--version`.
- **Security Tradeoff (Explicit User Decision)**: Runs directly in the host Worker realm outside `SandboxFileSystem` (so Python `import js` or file I/O can reach host VFS/globals). Claude flagged this and proposed a dedicated Worker, and the user explicitly opted to skip isolation for demo simplicity ("we can skip the permission model for now since everything is in the user's sandbox and we are just for a demo").

### 3. `pdftotext` (`commands/pdftotext.ts` — 105 lines)
- **Engine**: `pdfjs-dist@6.5.438` lazy-loaded from jsDelivr (`legacy/build/pdf.min.mjs` + `pdf.worker.min.mjs`, plus `cmaps/` and `standard_fonts/`).
- **In-Thread Worker Patch**: In a Worker, `pdf.worker.min.mjs` auto-attaches to `self` and posts a `"ready"` message to the page, which breaks the harness WorkerTunnel. `loadPdfjs()` fetches the worker script text, replaces `"function"==typeof self.postMessage&&"onmessage"in self` with `false`, imports it from a temporary `Blob` URL into `globalThis.pdfjsWorker`, and runs PDF parsing in-thread.
- **CLI Surface**: `pdftotext [-f N] [-l N] [-nopgbrk] [-layout] [-q] <file.pdf> [<out.txt> | -]`. Defaults to `<file>.txt`, supports `-` stdout and `\f` page breaks. Reads/writes via `ctx.fs` (respects `SandboxFileSystem`).
- **pdf.js v6 Cleanup Fix**: Calls `await task.destroy()` on the loading task (not `doc.destroy()`).

### 4. `zip` / `unzip` / `gzip` / `gunzip` (`commands/archive.ts` — 95 lines)
- **Shipped during Claude's final usage-limit grace period** (deployed in build `7ed8266a3ead`, after `290013-claude-fixed-browser-pwa.md` was written).
- Built on `fflate` (already bundled from `../deepseek-harness/node_modules/fflate/esm/browser.js`) because `just-bash`'s own `gzip` requires `node:zlib` and `tar` is Node-only.
- Supports `zip [-r] [-q] <out.zip> <paths...>`, `unzip [-l] [-o] [-q] [-d dir] <in.zip>` (with `..` path traversal guard), `gzip [-k] [-d] [-c] <files...>`, `gunzip [-k] [-c] <files...>` (and stdin piping). All I/O goes through `ctx.fs`.
- **`tar` is NOT yet implemented** (deferred when usage limit expired).

---

## Interactive Terminal PTY (`src/worker/pty.ts`)

Upstream's `webworker-runtime` stubbed `node-pty` as unimplemented, and `terminal-controller` needed three pieces to work:
1. **`os.userInfo()`** in `src/worker/node-patches.ts` returning `shell: '/bin/bash'`.
2. **Executable shell stubs**: `src/worker/main.ts` seeds empty `0o755` files at `/bin/bash` and `/bin/sh` during VFS hydration so upstream's executable-file check passes.
3. **Lazy-loaded xterm packages**: `scripts/build.ts` adds `'@xterm/headless'` and `'@xterm/addon-serialize'` to `packVfsImage({ entries: ... })` so the reachability sweep includes them (fixing `Terminal allocation cleanup failed`).
4. **`WorkerPty` (`src/worker/pty.ts`, 161 lines)**: Line-disciplined `node-pty` shim over `createShell({ cwd, env })` (unconfined):
   - Echoes input, handles Enter, Backspace (`\x7f`/`\b`), Ctrl-C (aborts running command), Ctrl-U (clear line), Ctrl-D (EOF/exit), `clear`, `exit`.
   - Persists `cwd` (`result.env.PWD`) and exported `env` variables across entered lines.
   - Translates `\n` → `\r\n` for xterm and wires `setGitProgressSink` for live git transfer updates.
   - Limitation: Not a real TTY (no arrow-key history/line editing, no curses/TUI/interactive prompts).

---

## Known Gaps & Blockers

| Gap | Detail |
|---|---|
| `child_process.exec` / `execFile` | `src/worker/shell/child-process.ts` only overrides `spawn`; `exec`, `execFile`, `spawnSync`, `execSync`, `fork` still delegate to `upstream`. |
| Non-streaming shell output | `just-bash` returns `stdout`/`stderr` only when `shell.exec()` resolves (only `git` in `WorkerPty` streams progress via a side-channel sink). |
| `rg --sort=modified` | Mapped to `--sort=path` in `ripgrepArgs()` because `just-bash`'s `rg` only supports path sorting. |
| `tar` command missing | Deferred when Claude hit usage limit; `zip`/`unzip`/`gzip`/`gunzip` are live. |
| No `node` / `npm` runtime | Investigated by Claude: upstream's module loader expects pack-time-transformed CJS (running arbitrary ESM needs bundling an acorn transformer), no native addons/real child_process, and `npm install` would be a separate subsystem. |
| Python sandbox bypass | `python3`/`pip` run in the host Worker realm (accepted by user for demo); would require a separate Pyodide Worker + VFS RPC bridge to enforce `SandboxFileSystem`. |
| `pdf.js` auto-start string match | `pdftotext.ts` patches a minified literal in `pdfjs-dist@6.5.438`; bumping `PDFJS_VERSION` requires verifying the check string still matches. |
