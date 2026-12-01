/**
 * Reproducible builder for `dsh-browser`'s pre-baked Alpine Linux `.erofs` distro image.
 *
 * Zero host OS dependencies beyond Node + `zig` (already required for `dsh-fsd`):
 * 1. Compiles `unkernel`'s pinned, patched `erofs-utils` (with `zstd` + `lz4` + `--MZ-front`)
 *    natively for the host OS (`mkfs.erofs`, `fsck.erofs`) via `zig cc` (cached).
 * 2. Boots stock `alpine.erofs` inside `unkernel/node` (with `directBackend()` networking),
 *    installs `/usr/local/bin/dsh-fsd`, agent CLI tools (`bash`, `git`, `ripgrep`, `bubblewrap`,
 *    `poppler-utils`, `zip`, `unzip`, `curl`, `jq`), Python 3, and office/data libraries.
 * 3. Mounts a clean read-only overlay of ONLY `upper:stock-alpine` (excluding `/kw/layer`)
 *    and streams `tar -cf - --numeric-owner` out to a temporary tar file on the host
 *    (bypassing macOS APFS case-insensitivity and root ownership requirements).
 * 4. Runs native multi-threaded host `mkfs.erofs --tar=f -zzstd,level=15 -C131072 -Efragments`
 *    (with `--MZ --MZ-front` so all metadata sits at offset 0 for fast HTTP Range boot),
 *    validates with `fsck.erofs`, stamps the 128-byte `KWDISTRO` header, boot-verifies inside
 *    `unkernel/node`, and caches by SHA-256 in `node_modules/.cache/dsh-vm/images/`.
 */
import { execFile, execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { arch, cpus, platform } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

const BUILDER_VERSION = 'v1'
const ALPINE_COMMUNITY_REPO = 'https://dl-cdn.alpinelinux.org/alpine/v3.24/community'

export const ALPINE_APK_PACKAGES = [
  'bash',
  'ca-certificates',
  'curl',
  'git',
  'jq',
  'poppler-utils',
  'ripgrep',
  'bubblewrap',
  'unzip',
  'zip',
  'python3',
  'py3-pip',
  'py3-requests',
  'py3-lxml',
  'py3-pillow',
  'py3-openpyxl',
  'py3-pypdf',
  'py3-xlsxwriter',
  'py3-numpy',
  'py3-matplotlib',
  'py3-pandas',
] as const

export const ALPINE_PIP_PACKAGES = [
  'python-docx',
  'python-pptx',
  'seaborn',
  'tabulate',
  'markdown',
  'toml',
  'json5',
  'python-dotenv',
  'xmltodict',
  'qrcode',
  'pyjwt',
] as const

const EROFS_LIB_FILES = [
  'config', 'io', 'cache', 'super', 'inode', 'xattr', 'exclude', 'namei', 'data', 'compress',
  'compressor', 'zmap', 'decompress', 'compress_hints', 'hashmap', 'sha256', 'blobchunk', 'dir',
  'fragments', 'dedupe', 'uuid_unparse', 'uuid', 'tar', 'block_list', 'rebuild', 'diskbuf',
  'bitops', 'dedupe_ext', 'vmdk', 'metabox', 'global', 'importer', 'base64', 'kite_deflate',
  'compressor_deflate', 'compressor_lz4', 'compressor_lz4hc', 'compressor_libzstd', 'xxhash',
  'workqueue', 'gzran', 'remotes/oci', 'remotes/docker_config',
] as const

interface ToolPins {
  erofsVersion: string
  erofsUrl: string
  erofsSha256: string
  lz4Version: string
  lz4Url: string
  lz4Sha256: string
  zstdVersion: string
  zstdUrl: string
  zstdSha256: string
}

function parsePins(pinsPath: string): ToolPins {
  const vars: Record<string, string> = {}
  for (const raw of readFileSync(pinsPath, 'utf8').split('\n')) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const eq = line.indexOf('=')
    if (eq === -1) continue
    const k = line.slice(0, eq).trim()
    let v = line.slice(eq + 1).trim().replace(/^"(.*)"$/, '$1')
    v = v.replace(/\$([A-Z0-9_]+)/g, (_, name: string) => vars[name] ?? '')
    vars[k] = v
  }
  return {
    erofsVersion: vars.EROFS_UTILS_VERSION!,
    erofsUrl: vars.EROFS_UTILS_URL!,
    erofsSha256: vars.EROFS_UTILS_SHA256!,
    lz4Version: vars.LZ4_VERSION!,
    lz4Url: vars.LZ4_URL!,
    lz4Sha256: vars.LZ4_SHA256!,
    zstdVersion: vars.ZSTD_VERSION!,
    zstdUrl: vars.ZSTD_URL!,
    zstdSha256: vars.ZSTD_SHA256!,
  }
}

async function fetchVerified(url: string, dest: string, expectedSha256: string): Promise<void> {
  if (existsSync(dest)) {
    const got = createHash('sha256').update(readFileSync(dest)).digest('hex')
    if (got === expectedSha256) return
    rmSync(dest, { force: true })
  }
  const res = await fetch(url)
  if (!res.ok) throw new Error(`Failed to fetch ${url}: HTTP ${String(res.status)}`)
  const bytes = new Uint8Array(await res.arrayBuffer())
  const got = createHash('sha256').update(bytes).digest('hex')
  if (got !== expectedSha256) {
    throw new Error(`SHA-256 mismatch for ${url}: got ${got}, expected ${expectedSha256}`)
  }
  writeFileSync(dest, bytes)
}

async function runPool<T>(items: readonly T[], concurrency: number, fn: (item: T) => Promise<void>): Promise<void> {
  let idx = 0
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (idx < items.length) {
      const i = idx++
      await fn(items[i]!)
    }
  }))
}

function collectCFiles(dir: string): string[] {
  return readdirSync(dir)
    .filter(f => f.endsWith('.c'))
    .sort()
    .map(f => join(dir, f))
}

function generateConfigH(version: string, isDarwin: boolean): string {
  const common = `
#define PACKAGE_VERSION "${version}"
#define LZ4_ENABLED 1
#define LZ4HC_ENABLED 1
#define HAVE_LIBZSTD 1
#define HAVE_ZSTD_GETFRAMECONTENTSIZE 1
#define EROFS_MT_ENABLED 1
#define HAVE_DIRENT_H 1
#define HAVE_FCNTL_H 1
#define HAVE_GETOPT_H 1
#define HAVE_INTTYPES_H 1
#define HAVE_LIMITS_H 1
#define HAVE_PTHREAD_H 1
#define HAVE_STDDEF_H 1
#define HAVE_STDINT_H 1
#define HAVE_STDLIB_H 1
#define HAVE_STRING_H 1
#define HAVE_SYS_IOCTL_H 1
#define HAVE_SYS_MMAN_H 1
#define HAVE_SYS_RESOURCE_H 1
#define HAVE_SYS_STAT_H 1
#define HAVE_SYS_TIME_H 1
#define HAVE_SYS_UIO_H 1
#define HAVE_SYS_XATTR_H 1
#define HAVE_UNISTD_H 1
#define HAVE_STRUCT_STAT_ST_RDEV 1
#define HAVE_GETRLIMIT 1
#define HAVE_GETTIMEOFDAY 1
#define HAVE_MEMSET 1
#define HAVE_REALPATH 1
#define HAVE_PWRITEV 1
#define HAVE_FSTATFS 1
#define HAVE_STRDUP 1
#define HAVE_STRERROR 1
#define HAVE_STRRCHR 1
#define HAVE_STRTOULL 1
#define HAVE_SYSCONF 1
#define HAVE_UTIMENSAT 1
`.trimStart()

  if (isDarwin) {
    return common
  }

  return `${common}#define HAVE_ENDIAN_H 1
#define HAVE_LINUX_FALLOC_H 1
#define HAVE_LINUX_FS_H 1
#define HAVE_LINUX_TYPES_H 1
#define HAVE_LINUX_XATTR_H 1
#define HAVE_SYS_RANDOM_H 1
#define HAVE_SYS_SENDFILE_H 1
#define HAVE_SYS_STATFS_H 1
#define HAVE_SYS_SYSMACROS_H 1
#define HAVE_STRUCT_STAT_ST_ATIM 1
#define HAVE_MEMRCHR 1
#define HAVE_COPY_FILE_RANGE 1
#define HAVE_FALLOCATE 1
#define HAVE_GETRANDOM 1
#define HAVE_GETTID 1
#define HAVE_LGETXATTR 1
#define HAVE_LLISTXATTR 1
#define HAVE_LSETXATTR 1
#define HAVE_PREAD64 1
#define HAVE_PWRITE64 1
#define HAVE_POSIX_FADVISE 1
#define HAVE_SENDFILE 1
`
}

/**
 * Compile `unkernel`'s pinned `mkfs.erofs` + `fsck.erofs` natively for the host OS
 * using `zig cc` (cached in `node_modules/.cache/dsh-vm/erofs-tools/`).
 */
async function ensureHostErofsTools(projectRoot: string, zigBin: string): Promise<{ mkfs: string; fsck: string }> {
  const hostPlat = platform()
  const hostArch = arch()
  const isDarwin = hostPlat === 'darwin'
  const toolsDir = join(projectRoot, 'vendor/unkernel/guest/tools')
  const pins = parsePins(join(toolsDir, 'pins.sh'))
  const patchDir = join(toolsDir, 'erofs-utils-patches')
  const patches = readdirSync(patchDir).filter(f => f.endsWith('.patch')).sort().map(f => join(patchDir, f))
  const zigVer = execFileSync(zigBin, ['version'], { encoding: 'utf8' }).trim()

  const stampHash = createHash('sha256')
    .update(`${pins.erofsVersion}|${pins.lz4Version}|${pins.zstdVersion}|${zigVer}|${hostPlat}-${hostArch}|host-v1`)
  for (const p of patches) stampHash.update(readFileSync(p))
  const stamp = stampHash.digest('hex').slice(0, 16)

  const cacheRoot = join(projectRoot, 'node_modules/.cache/dsh-vm/erofs-tools')
  const dlDir = join(cacheRoot, 'downloads')
  const outDir = join(cacheRoot, `${hostPlat}-${hostArch}-${stamp}`)
  const mkfsPath = join(outDir, 'mkfs.erofs')
  const fsckPath = join(outDir, 'fsck.erofs')
  if (existsSync(mkfsPath) && existsSync(fsckPath)) {
    return { mkfs: mkfsPath, fsck: fsckPath }
  }

  mkdirSync(dlDir, { recursive: true })
  const erofsTar = join(dlDir, `erofs-utils-${pins.erofsVersion}.tar.gz`)
  const lz4Tar = join(dlDir, `lz4-${pins.lz4Version}.tar.gz`)
  const zstdTar = join(dlDir, `zstd-${pins.zstdVersion}.tar.gz`)

  console.log(`      building native host (${hostPlat}/${hostArch}) mkfs.erofs ${pins.erofsVersion} (zstd + lz4) via zig cc...`)
  await Promise.all([
    fetchVerified(pins.erofsUrl, erofsTar, pins.erofsSha256),
    fetchVerified(pins.lz4Url, lz4Tar, pins.lz4Sha256),
    fetchVerified(pins.zstdUrl, zstdTar, pins.zstdSha256),
  ])

  const workDir = join(cacheRoot, `build-${hostPlat}-${stamp}`)
  rmSync(workDir, { recursive: true, force: true })
  const srcDir = join(workDir, 'src')
  const objDir = join(workDir, 'obj')
  mkdirSync(srcDir, { recursive: true })
  mkdirSync(objDir, { recursive: true })

  for (const t of [erofsTar, lz4Tar, zstdTar]) {
    execFileSync('tar', ['-xzf', t, '-C', srcDir])
  }

  const eDir = join(srcDir, `erofs-utils-${pins.erofsVersion}`)
  const lDir = join(srcDir, `lz4-${pins.lz4Version}`, 'lib')
  const zDir = join(srcDir, `zstd-${pins.zstdVersion}`, 'lib')

  for (const p of patches) {
    execFileSync('patch', ['-d', eDir, '-p1', '--forward', '--batch', '--no-backup-if-mismatch', '-s'], {
      input: readFileSync(p),
    })
  }

  const configH = join(objDir, 'config.h')
  writeFileSync(configH, generateConfigH(pins.erofsVersion, isDarwin))

  const linuxArch = hostArch === 'arm64' ? 'aarch64' : 'x86_64'
  const baseCc = isDarwin
    ? ['cc', '-O2', '-g0', '-D_DARWIN_C_SOURCE']
    : ['cc', '-target', `${linuxArch}-linux-musl`, '-O2', '-g0', '-D_GNU_SOURCE', '-D_FILE_OFFSET_BITS=64']
  const erofsInc = ['-DHAVE_CONFIG_H', '-include', configH, `-I${objDir}`, `-I${join(eDir, 'include')}`, `-I${join(eDir, 'lib')}`, `-I${lDir}`, `-I${zDir}`]
  const zstdFlags = ['-DZSTD_DISABLE_ASM=1', '-DZSTD_MULTITHREAD=0', '-DZSTD_LEGACY_SUPPORT=0']

  interface Job { src: string; obj: string; flags: string[]; isMain?: 'mkfs' | 'fsck' }
  const jobs: Job[] = []
  const mkObj = (file: string) => join(objDir, file.slice(srcDir.length + 1).replace(/\.c$/, '.o').replace(/[/\\]/g, '_'))

  for (const name of EROFS_LIB_FILES) {
    const src = join(eDir, 'lib', `${name}.c`)
    jobs.push({ src, obj: mkObj(src), flags: erofsInc })
  }
  for (const prog of ['mkfs', 'fsck'] as const) {
    const src = join(eDir, prog, 'main.c')
    jobs.push({ src, obj: mkObj(src), flags: erofsInc, isMain: prog })
  }
  for (const name of ['lz4.c', 'lz4hc.c']) {
    const src = join(lDir, name)
    jobs.push({ src, obj: mkObj(src), flags: [] })
  }
  for (const sub of ['common', 'compress', 'decompress']) {
    for (const src of collectCFiles(join(zDir, sub))) {
      jobs.push({ src, obj: mkObj(src), flags: zstdFlags })
    }
  }

  await runPool(jobs, Math.max(2, cpus().length), async (job) => {
    await execFileAsync(zigBin, [...baseCc, ...job.flags, '-w', '-c', '-o', job.obj, job.src])
  })

  const commonObjs = jobs.filter(j => j.isMain === undefined).map(j => j.obj)
  mkdirSync(outDir, { recursive: true })
  const linkFlags = isDarwin ? ['-lpthread'] : ['-static', '-s', '-lpthread']
  for (const prog of ['mkfs', 'fsck'] as const) {
    const mainObj = jobs.find(j => j.isMain === prog)!.obj
    const dest = prog === 'mkfs' ? mkfsPath : fsckPath
    execFileSync(zigBin, [...baseCc, '-o', dest, mainObj, ...commonObjs, ...linkFlags], { stdio: 'inherit' })
  }

  rmSync(workDir, { recursive: true, force: true })
  return { mkfs: mkfsPath, fsck: fsckPath }
}

/** Write the 128-byte `KWDISTRO` header at offset 0 of an EROFS image (before the 1024-byte superblock). */
function writeKwDistroHeader(image: Uint8Array, distroName: string, imageId: string, prefetchBytes: number): void {
  if (image.byteLength < 1024) throw new Error('EROFS image smaller than 1024 bytes')
  image.fill(0, 0, 128)
  const dv = new DataView(image.buffer, image.byteOffset, 128)
  const enc = new TextEncoder()
  image.set(enc.encode('KWDISTRO'), 0)
  dv.setUint32(8, 1, true)
  dv.setUint32(12, 128, true)
  dv.setBigUint64(16, BigInt(image.byteLength), true)
  dv.setBigUint64(24, BigInt(prefetchBytes), true)
  image.set(enc.encode(distroName).subarray(0, 31), 32)
  image.set(enc.encode(imageId).subarray(0, 63), 64)
}

function deterministicUuid(seed: string): string {
  const h = createHash('sha256').update(seed).digest('hex')
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`
}

export interface BuildAlpineErofsOptions {
  projectRoot: string
  kernelWasmPath: string
  stockAlpinePath: string
  fsdBinaryPath: string
  zigBin?: string
}

export interface BuildAlpineErofsResult {
  erofsPath: string
  imageId: string
  sizeBytes: number
  cached: boolean
}

export async function ensureCustomAlpineErofs(opts: BuildAlpineErofsOptions): Promise<BuildAlpineErofsResult> {
  const zigBin = opts.zigBin ?? process.env.ZIG ?? 'zig'
  const stockSha = createHash('sha256').update(readFileSync(opts.stockAlpinePath)).digest('hex')
  const fsdSha = createHash('sha256').update(readFileSync(opts.fsdBinaryPath)).digest('hex')
  const manifestHash = createHash('sha256')
    .update(JSON.stringify({
      version: BUILDER_VERSION,
      stockSha,
      fsdSha,
      apk: ALPINE_APK_PACKAGES,
      pip: ALPINE_PIP_PACKAGES,
    }))
    .digest('hex')
    .slice(0, 12)

  const imageId = `alpine-3.24-dsh-${manifestHash}`
  const cacheDir = join(opts.projectRoot, 'node_modules/.cache/dsh-vm/images')
  mkdirSync(cacheDir, { recursive: true })
  const erofsPath = join(cacheDir, `${imageId}.erofs`)

  if (existsSync(erofsPath)) {
    const sizeBytes = readFileSync(erofsPath).byteLength
    return { erofsPath, imageId, sizeBytes, cached: true }
  }

  const tools = await ensureHostErofsTools(opts.projectRoot, zigBin)
  const { createKernel, directBackend, NetStack } = await import('unkernel/node')

  console.log(`      building pre-baked Alpine EROFS (${imageId}) inside unkernel...`)
  const wasmBytes = readFileSync(opts.kernelWasmPath)
  const wasmModule = await WebAssembly.compile(wasmBytes)
  const vm = await createKernel({
    kernel: wasmModule,
    memoryMiB: 1536,
    distro: opts.stockAlpinePath,
    log: () => {},
    onOutput: () => {},
    net: new NetStack({ backend: directBackend(), hostLoopback: false, log: () => {} }),
  })

  const tarPath = join(cacheDir, `${imageId}.tar.tmp`)
  const tmpOut = `${erofsPath}.tmp`

  try {
    // 1. Install dsh-fsd into guest rootfs.
    const fsdRes = await vm.exec('/bin/sh', ['-ec', 'mkdir -p /usr/local/bin && cat > /usr/local/bin/dsh-fsd && chmod 0755 /usr/local/bin/dsh-fsd'], {
      user: 'root',
      input: readFileSync(opts.fsdBinaryPath),
      timeout: 60_000,
    })
    if (fsdRes.exitCode !== 0) throw new Error(`Failed writing /usr/local/bin/dsh-fsd: ${fsdRes.stderr}`)

    // 2. Install APK packages + pure-Python packages, smoke test, and mount clean overlay excluding /kw/layer.
    const apkList = ALPINE_APK_PACKAGES.join(' ')
    const pipList = ALPINE_PIP_PACKAGES.join(' ')
    const prepScript = `
      set -euo pipefail
      apk add --no-cache -X ${ALPINE_COMMUNITY_REPO} ${apkList}
      rm -f /usr/lib/python3.*/EXTERNALLY-MANAGED
      pip3 install --no-cache-dir ${pipList}

      # Trim heavy test suites from site-packages to keep image lean
      rm -rf /usr/lib/python3.*/site-packages/numpy/*/tests /usr/lib/python3.*/site-packages/numpy/tests \
             /usr/lib/python3.*/site-packages/pandas/tests /usr/lib/python3.*/site-packages/matplotlib/tests \
             /usr/lib/python3.*/site-packages/matplotlib/mpl-data/sample_data 2>/dev/null || true

      # Stamp image id for unkernel overlay tracking
      printf '%s\\n' '${imageId}' > /usr/lib/kw-image

      # Smoke-test key tools before exporting
      bash --version | head -n 1
      git --version
      rg --version | head -n 1
      bwrap --version
      pdftotext -v 2>&1 | head -n 1 || true
      python3 -c "import numpy, pandas, matplotlib, seaborn, openpyxl, docx, pptx, pypdf, xlsxwriter, requests, tabulate, markdown, toml, json5, dotenv, xmltodict, qrcode, jwt; print('PY_IMPORTS_OK')"

      # Clean caches & runtime artifacts out of the overlay upper layer
      U=/run/kw-lower/kw/tmp/upper
      rm -rf /var/cache/apk/* /root/.cache /tmp/pip-* /var/log/*
      rm -f "$U/etc/resolv.conf" "$U/etc/hosts" 2>/dev/null || true
      rm -rf "$U/tmp" "$U/run" "$U/proc" "$U/sys" "$U/dev" "$U/var/cache/apk" "$U/root/.cache" 2>/dev/null || true

      # Mount clean read-only overlay of ONLY (upper over stock alpine), excluding /kw/layer
      mkdir -p /tmp/export-root
      mount -t overlay overlay -o "ro,lowerdir=$U:/run/kw-lower/kw/distro" /tmp/export-root
    `

    const prepRes = await vm.exec('/bin/sh', ['-ec', prepScript], {
      user: 'root',
      timeout: 300_000,
    })
    if (prepRes.exitCode !== 0) {
      throw new Error(`Guest package setup failed (exit ${String(prepRes.exitCode)}):\nSTDOUT:\n${prepRes.stdout}\nSTDERR:\n${prepRes.stderr}`)
    }

    // 3. Stream rootfs tar directly from guest to host disk via vsock pipes.
    console.log('      streaming rootfs tar from guest...')
    const tarProc = await vm.spawn('tar', ['-cf', '-', '--numeric-owner', '-C', '/tmp/export-root', '.'], {
      pty: false,
      user: 'root',
    })
    const outStream = createWriteStream(tarPath)
    let tarStderr = ''
    const readOut = (async () => {
      const reader = tarProc.stdout.getReader()
      try {
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          if (value.byteLength === 0) continue
          if (!outStream.write(value)) {
            await new Promise<void>(resolve => outStream.once('drain', resolve))
          }
        }
      } finally {
        reader.releaseLock()
        await new Promise<void>((resolve, reject) => {
          outStream.end((err?: Error | null) => (err ? reject(err) : resolve()))
        })
      }
    })()
    const readErr = (async () => {
      const reader = tarProc.stderr.getReader()
      const dec = new TextDecoder()
      try {
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          tarStderr += dec.decode(value, { stream: true })
        }
      } finally {
        reader.releaseLock()
      }
    })()
    const [ended] = await Promise.all([tarProc.ended, readOut, readErr])
    if (ended.type !== 'exit' || ended.code !== 0) {
      throw new Error(`Guest tar failed (${JSON.stringify(ended)}): ${tarStderr}`)
    }
  } finally {
    await vm.stop()
  }

  try {
    // 4. Pack EROFS natively on host using all CPU cores (zstd level 15 + 128 KiB pclusters + fragments + MZ-front).
    console.log('      packing zstd EROFS natively on host...')
    const uuid = deterministicUuid(imageId)
    const baseArgs = [
      '--quiet',
      '--tar=f',
      '-zzstd,level=15',
      '-C131072',
      '-Efragments',
      '-L', 'kwroot',
      '-U', uuid,
      '-T', '1700000000',
      '--mkfs-time',
      '--preserve-mtime',
    ]

    // Probe required metazone block count via `--MZ --MZ-front=1`, then build with exact `--MZ-front=<N>`.
    let mzBlocks = 0
    rmSync(tmpOut, { force: true })
    try {
      await execFileAsync(tools.mkfs, [...baseArgs, '--MZ', '--MZ-front=1', tmpOut, tarPath])
      mzBlocks = 1
    } catch (err) {
      const stderr = String((err as { stderr?: string }).stderr ?? '')
      const m = stderr.match(/the metazone needs (\d+) blocks/)
      if (m) {
        mzBlocks = Number(m[1])
        rmSync(tmpOut, { force: true })
        execFileSync(tools.mkfs, [...baseArgs, '--MZ', `--MZ-front=${String(mzBlocks)}`, tmpOut, tarPath], { stdio: 'inherit' })
      } else {
        // Fallback without --MZ-front if upstream message differs
        rmSync(tmpOut, { force: true })
        execFileSync(tools.mkfs, [...baseArgs, tmpOut, tarPath], { stdio: 'inherit' })
      }
    }

    execFileSync(tools.fsck, [tmpOut], { stdio: 'inherit' })

    // 5. Stamp 128-byte KWDISTRO header: fetch whole if <= 16 MiB, else prefetch metadata zone (+ 256 KiB, 1 MiB aligned).
    const imageBytes = new Uint8Array(readFileSync(tmpOut))
    const prefetch = imageBytes.byteLength <= 16 * 1024 * 1024
      ? imageBytes.byteLength
      : mzBlocks > 0
        ? Math.min(imageBytes.byteLength, Math.ceil((mzBlocks * 4096 + 262144) / 1048576) * 1048576)
        : 0
    writeKwDistroHeader(imageBytes, 'alpine', imageId, prefetch)
    writeFileSync(tmpOut, imageBytes)
    execFileSync(tools.fsck, [tmpOut], { stdio: 'inherit' })

    // 6. Boot-test the newly built .erofs image inside unkernel before publishing to cache.
    const checkVm = await createKernel({
      kernel: wasmModule,
      memoryMiB: 512,
      distro: tmpOut,
      log: () => {},
      onOutput: () => {},
    })
    try {
      const checkRes = await checkVm.exec('/bin/sh', ['-ec', `
        test -x /usr/local/bin/dsh-fsd
        cat /usr/lib/kw-image
        bwrap --ro-bind / / --dev /dev --proc /proc --bind /tmp /tmp -- bash -c 'echo BWRAP_BOOT_OK; touch /etc/nope 2>&1 || true'
      `], { user: 'root', timeout: 60_000 })
      if (checkRes.exitCode !== 0 || !checkRes.stdout.includes('BWRAP_BOOT_OK') || !checkRes.stdout.includes('Read-only file system')) {
        throw new Error(`Built EROFS boot verification failed:\n${checkRes.stdout}\n${checkRes.stderr}`)
      }
    } finally {
      await checkVm.stop()
    }

    renameSync(tmpOut, erofsPath)
    return { erofsPath, imageId, sizeBytes: imageBytes.byteLength, cached: false }
  } finally {
    rmSync(tarPath, { force: true })
    rmSync(tmpOut, { force: true })
  }
}

// Allow standalone invocation: `tsx scripts/build-alpine-erofs.ts`
if (import.meta.url === `file://${process.argv[1]}`) {
  const projectRoot = join(import.meta.dirname, '..')
  const pkg = JSON.parse(readFileSync(join(projectRoot, 'package.json'), 'utf8')) as { dependencies: { unkernel: string } }
  const tag = `v${pkg.dependencies.unkernel.replace(/^[^0-9]*/, '')}`
  const stockAlpinePath = join(projectRoot, 'node_modules/.cache/dsh-vm', tag, 'alpine.erofs')
  const kernelWasmPath = join(projectRoot, 'dist/vm/unkernel.wasm')
  const fsdBinaryPath = join(projectRoot, 'dist/vm/dsh-fsd')
  const t0 = performance.now()
  const res = await ensureCustomAlpineErofs({ projectRoot, kernelWasmPath, stockAlpinePath, fsdBinaryPath })
  console.log(`Built ${res.imageId}: ${(res.sizeBytes / 1048576).toFixed(2)} MiB (cached=${String(res.cached)}) in ${((performance.now() - t0) / 1000).toFixed(1)}s → ${res.erofsPath}`)
}
