/**
 * Reproducible two-layer EROFS builder for `dsh-browser`:
 *
 * 1. `alpine-core.erofs` (`LABEL=kwroot`, ~9–11 MiB):
 *    Stock Alpine 3.24 + `/usr/local/bin/dsh-fsd` + core coding-agent CLI tools
 *    (`bash`, `ca-certificates`, `curl`, `git`, `jq`, `ripgrep`, `bubblewrap`, `unzip`, `zip`).
 *    Small enough for fast cold boot and well under Cloudflare Workers `[assets]` 25 MiB cap.
 *
 * 2. `python-extra.erofs` (`LABEL=dshpython`, build intermediate):
 *    Clean delta layer over `alpine-core` containing `python3`, `pip`, scientific/office wheels
 *    (`numpy`, `pandas`, `matplotlib`, `seaborn`, `openpyxl`, `python-docx`, `python-pptx`,
 *    `pypdf`, `pillow`, `lxml`, `requests`, etc.), and `poppler-utils` (`pdftotext`).
 *    pack-python.ts extracts this verified delta into separately downloadable guest packages.
 */
import { execFile, execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  closeSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
import { arch, cpus, platform } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

import { ensureOfficeFonts } from './stage-office-fonts.ts'
import { fontsConfXml } from '../src/worker/modules/office/runner.ts'

export const MOUNT_PYTHON_LAYER_SNIPPET = [
  'pydev=""',
  'for b in /sys/class/block/wd*; do',
  '  [ -e "$b" ] || continue',
  '  d=/dev/${b##*/}',
  '  if [ "$(dd if="$d" bs=8 skip=136 count=2 2>/dev/null | tr -d \'\\0\')" = "dshpython" ]; then',
  '    pydev=$d',
  '    break',
  '  fi',
  'done',
  'if [ -n "$pydev" ] && ! mountpoint -q /run/dsh-python; then',
  '  mkdir -p /run/dsh-python',
  '  if mount -t erofs -o ro,cache_strategy=disabled "$pydev" /run/dsh-python 2>/dev/null || mount -t erofs -o ro "$pydev" /run/dsh-python; then',
  '    if mountpoint -q /data; then',
  '      py_id=$(dd if="$pydev" bs=16 skip=67 count=1 2>/dev/null | od -An -tx1 | tr -d " \\n")',
  '      prev_id=$(cat /data/dsh-usr/.layer-id 2>/dev/null || echo "")',
      '      if [ "$prev_id" != "$py_id" ]; then',
      '        rm -rf /data/dsh-usr/upper /data/dsh-usr/work',
      '        mkdir -p /data/dsh-usr/upper /data/dsh-usr/work',
      '        printf "%s\\n" "$py_id" > /data/dsh-usr/.layer-id',
      '      else',
      '        rm -rf /data/dsh-usr/work',
      '        mkdir -p /data/dsh-usr/upper /data/dsh-usr/work',
      '      fi',
  '      u_up=/data/dsh-usr/upper',
  '      u_wk=/data/dsh-usr/work',
  '    else',
  '      mkdir -p /run/dsh-usr/upper /run/dsh-usr/work',
  '      u_up=/run/dsh-usr/upper',
  '      u_wk=/run/dsh-usr/work',
  '    fi',
  '    mount -t overlay overlay -o "lowerdir=/run/kw-lower/kw/layer/usr:/run/dsh-python/usr:/run/kw-lower/kw/distro/usr,upperdir=$u_up,workdir=$u_wk,redirect_dir=off,index=off,xino=off,metacopy=off" /usr',
  '    if [ -d /run/dsh-python/etc/fonts ]; then',
  '      mkdir -p /etc/fonts',
  '      mountpoint -q /etc/fonts || mount --bind /run/dsh-python/etc/fonts /etc/fonts',
  '    fi',
  '  fi',
  'fi',
].join('\n')

const execFileAsync = promisify(execFile)

const BUILDER_VERSION = 'v4-guest-fonts'
const ALPINE_COMMUNITY_REPO = 'https://dl-cdn.alpinelinux.org/alpine/v3.24/community'

export const CORE_APK_PACKAGES = [
  'bash',
  'ca-certificates',
  'curl',
  'git',
  'jq',
  'ripgrep',
  'bubblewrap',
  'unzip',
  'zip',
] as const

export const PYTHON_EXTRA_APK_PACKAGES = [
  'fontconfig',
  'poppler-utils',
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

export const PYTHON_EXTRA_PIP_PACKAGES = [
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

export async function ensureHostErofsTools(projectRoot: string, zigBin: string): Promise<{ mkfs: string; fsck: string }> {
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

async function streamGuestTarToHost(
  vm: { spawn: (file: string, args: string[], opts: { pty: false; user: string }) => Promise<{ stdout: ReadableStream<Uint8Array>; stderr: ReadableStream<Uint8Array>; ended: Promise<{ type: string; code?: number }> }> },
  guestDir: string,
  tarPath: string,
): Promise<void> {
  const tarProc = await vm.spawn('tar', ['-cf', '-', '--numeric-owner', '-C', guestDir, '.'], {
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
}

interface TarSlice {
  readonly start: number
  readonly end: number
  readonly bucket: number
  readonly isRegularData: boolean
  readonly order: number
}

function parseTarSize(header: Uint8Array): number {
  const first = header[124]!
  if ((first & 0x80) !== 0) {
    let val = 0n
    for (let i = 125; i < 136; i += 1) val = (val << 8n) | BigInt(header[i]!)
    return Number(val)
  }
  const raw = Buffer.from(header.buffer, header.byteOffset + 124, 12).toString('latin1').replace(/\0.*$/, '').trim()
  return raw ? parseInt(raw, 8) : 0
}

function readNullTerm(buf: Uint8Array, off: number, len: number): string {
  let end = off
  const max = off + len
  while (end < max && buf[end] !== 0) end += 1
  return Buffer.from(buf.buffer, buf.byteOffset + off, end - off).toString('utf8')
}

function normalizeTarPath(raw: string): string {
  return raw.replace(/^(?:\.\/)+/, '').replace(/^\/+|\/+$/g, '')
}

/**
 * Reorder a POSIX/GNU tar file on disk so workload-critical regular files come first in physical
 * archive order (matching `vendor/unkernel/guest/tools/mktree.py --first`), enabling
 * `mkfs.erofs --sort=tar --nofrag-first=<N>` to lay out hot files contiguously without scattering
 * tail fragments into the end-of-image `packed_inode`.
 */
function clusterTarFile(
  srcTar: string,
  dstTar: string,
  classifyBucket: (relPath: string) => number,
  maxNofragBucket: number,
): number {
  const fileSize = statSync(srcTar).size
  const srcFd = openSync(srcTar, 'r')
  const slices: TarSlice[] = []
  const hdr = new Uint8Array(512)

  try {
    let pos = 0
    let pendingStart: number | null = null
    let gnuLongName: string | null = null
    let order = 0

    while (pos + 512 <= fileSize) {
      const n = readSync(srcFd, hdr, 0, 512, pos)
      if (n < 512) break
      let allZero = true
      for (let i = 0; i < 512; i += 1) {
        if (hdr[i] !== 0) { allZero = false; break }
      }
      if (allZero) break

      const size = parseTarSize(hdr)
      const blocks = Math.ceil(size / 512) * 512
      const nextPos = pos + 512 + blocks
      const typeflag = hdr[156]!

      // Keep GNU ('L', 'K') and PAX ('x', 'g') metadata headers glued to the entry they describe.
      if (typeflag === 0x4c || typeflag === 0x4b || typeflag === 0x78 || typeflag === 0x67) {
        if (pendingStart === null) pendingStart = pos
        if (typeflag === 0x4c && size > 0 && size <= 65536) {
          const nameBuf = new Uint8Array(size)
          readSync(srcFd, nameBuf, 0, size, pos + 512)
          gnuLongName = readNullTerm(nameBuf, 0, size)
        }
        pos = nextPos
        continue
      }

      const start = pendingStart ?? pos
      pendingStart = null
      let rawPath: string
      if (gnuLongName !== null) {
        rawPath = gnuLongName
        gnuLongName = null
      } else {
        const name = readNullTerm(hdr, 0, 100)
        const magic = readNullTerm(hdr, 257, 5)
        const prefix = magic === 'ustar' ? readNullTerm(hdr, 345, 155) : ''
        rawPath = prefix ? `${prefix}/${name}` : name
      }

      const relPath = normalizeTarPath(rawPath)
      const isReg = typeflag === 0 || typeflag === 0x30
      const isHardLink = typeflag === 0x31
      const rawBucket = classifyBucket(relPath)
      // Hardlinks ('1') must never be hoisted ahead of their target inode; directories/symlinks stay in tail bucket.
      const bucket = isHardLink
        ? maxNofragBucket + 2
        : isReg && size > 0
          ? rawBucket
          : maxNofragBucket + 1

      slices.push({
        start,
        end: nextPos,
        bucket,
        isRegularData: isReg && size > 0,
        order: order++,
      })
      pos = nextPos
    }

    slices.sort((a, b) => (a.bucket !== b.bucket ? a.bucket - b.bucket : a.order - b.order))
    const nofragFirstCount = slices.filter(s => s.isRegularData && s.bucket <= maxNofragBucket).length

    const dstFd = openSync(dstTar, 'w')
    const copyBuf = new Uint8Array(1024 * 1024)
    try {
      for (const s of slices) {
        let off = s.start
        while (off < s.end) {
          const chunkLen = Math.min(copyBuf.byteLength, s.end - off)
          const got = readSync(srcFd, copyBuf, 0, chunkLen, off)
          if (got <= 0) throw new Error(`Unexpected short read clustering tar ${srcTar}`)
          writeSync(dstFd, copyBuf, 0, got)
          off += got
        }
      }
      writeSync(dstFd, new Uint8Array(1024), 0, 1024)
    } finally {
      closeSync(dstFd)
    }

    return nofragFirstCount
  } finally {
    closeSync(srcFd)
  }
}

function classifyCoreBucket(relPath: string): number {
  if (
    relPath === 'usr/lib/kw-distro'
    || relPath === 'usr/lib/kw-image'
    || relPath === 'usr/local/bin/dsh-fsd'
    || relPath === 'sbin/init'
    || relPath === 'bin/busybox'
    || relPath === 'bin/bash'
    || relPath === 'usr/bin/bwrap'
    || relPath.startsWith('etc/')
    || relPath.startsWith('lib/ld-musl')
    || relPath.startsWith('lib/libc.musl')
    || relPath.startsWith('usr/lib/libreadline')
    || relPath.startsWith('usr/lib/libncurses')
    || relPath.startsWith('usr/lib/libcap')
    || relPath.startsWith('usr/share/terminfo/')
  ) {
    return 0
  }
  if (
    relPath.startsWith('usr/bin/')
    || relPath === 'usr/libexec/git-core/git'
    || relPath === 'usr/libexec/git-core/git-remote-https'
    || relPath.startsWith('usr/lib/lib')
  ) {
    return 1
  }
  return 2
}

function classifyPythonBucket(relPath: string): number {
  if (relPath.startsWith('usr/share/fonts/dsh/')) return 6
  if (relPath === '.layer-id') return 0
  // Bucket 0: python3 interpreter + libpython + core runtime shared libs + Python standard library
  if (
    relPath.startsWith('usr/bin/python')
    || relPath.startsWith('usr/lib/libpython')
    || relPath.startsWith('usr/lib/libffi')
    || relPath.startsWith('usr/lib/libstdc++')
    || relPath.startsWith('usr/lib/libgcc')
    || relPath.startsWith('usr/lib/libbz2')
    || relPath.startsWith('usr/lib/liblzma')
    || relPath.startsWith('usr/lib/libsqlite3')
    || (/^usr\/lib\/python3\.[^/]+\//.test(relPath) && !relPath.includes('/site-packages/') && !relPath.includes('/ensurepip/'))
  ) {
    return 0
  }
  // Bucket 1: NumPy + linear algebra shared libs
  if (
    relPath.includes('/site-packages/numpy')
    || relPath.startsWith('usr/lib/libopenblas')
    || relPath.startsWith('usr/lib/libblas')
    || relPath.startsWith('usr/lib/liblapack')
    || relPath.startsWith('usr/lib/libgfortran')
  ) {
    return 1
  }
  // Bucket 2: Pandas + datetime/tz dependencies
  if (/\/site-packages\/(?:pandas|dateutil|pytz|tzdata|six)\b/.test(relPath)) {
    return 2
  }
  // Bucket 3: Office / PDF / XML / Pillow stack
  if (
    /\/site-packages\/(?:openpyxl|et_xmlfile|docx|pptx|xlsxwriter|lxml|pypdf|PIL)\b/.test(relPath)
    || /^usr\/lib\/lib(?:xml2|xslt|exslt|jpeg|turbojpeg|png|webp|tiff|freetype|harfbuzz|lcms2)/.test(relPath)
  ) {
    return 3
  }
  // Bucket 4: Matplotlib / Seaborn / Fontconfig
  if (
    /\/site-packages\/(?:matplotlib|mpl_toolkits|seaborn|contourpy|kiwisolver|fontTools|pyparsing|cycler|packaging)\b/.test(relPath)
    || relPath.startsWith('etc/fonts/')
    || relPath.startsWith('usr/share/fonts/')
    || relPath.startsWith('usr/lib/libfontconfig')
  ) {
    return 4
  }
  // Bucket 5: Poppler CLI + remaining pip utilities (`requests`, `tabulate`, `markdown`, etc.)
  if (
    relPath.startsWith('usr/bin/pdf')
    || /^usr\/lib\/lib(?:poppler|cairo|pixman)/.test(relPath)
    || (!relPath.includes('/pip/') && !relPath.includes('/setuptools/') && !relPath.includes('.dist-info/'))
  ) {
    return 5
  }
  return 6
}

async function packTarToErofs(
  tools: { mkfs: string; fsck: string },
  tarPath: string,
  outPath: string,
  opts: {
    label: string
    distroName: string
    imageId: string
    prefetchMode: 'whole' | 'auto' | 'none'
    nofragFirstCount: number
  },
): Promise<number> {
  const uuid = deterministicUuid(opts.imageId)
  const baseArgs = [
    '--quiet',
    '--tar=f',
    '-zzstd,level=15',
    '-C131072',
    '-Efragments',
    '--sort=tar',
    ...(opts.nofragFirstCount > 0 ? [`--nofrag-first=${String(opts.nofragFirstCount)}`] : []),
    '-L', opts.label,
    '-U', uuid,
    '-T', '1700000000',
    '--mkfs-time',
    '--preserve-mtime',
  ]

  let mzBlocks = 0
  rmSync(outPath, { force: true })
  try {
    await execFileAsync(tools.mkfs, [...baseArgs, '--MZ', '--MZ-front=1', outPath, tarPath])
    mzBlocks = 1
  } catch (err) {
    const stderr = String((err as { stderr?: string }).stderr ?? '')
    const m = stderr.match(/the metazone needs (\d+) blocks/)
    if (m) {
      mzBlocks = Number(m[1])
      rmSync(outPath, { force: true })
      execFileSync(tools.mkfs, [...baseArgs, '--MZ', `--MZ-front=${String(mzBlocks)}`, outPath, tarPath], { stdio: 'inherit' })
    } else {
      rmSync(outPath, { force: true })
      execFileSync(tools.mkfs, [...baseArgs, outPath, tarPath], { stdio: 'inherit' })
    }
  }

  execFileSync(tools.fsck, [outPath], { stdio: 'inherit' })

  const imageBytes = new Uint8Array(readFileSync(outPath))
  const prefetch = opts.prefetchMode === 'none'
    ? 0
    : opts.prefetchMode === 'whole'
      ? imageBytes.byteLength
      : mzBlocks > 0
        ? Math.min(imageBytes.byteLength, Math.ceil((mzBlocks * 4096 + 524288) / 262144) * 262144)
        : Math.min(imageBytes.byteLength, 2 * 1024 * 1024)
  writeKwDistroHeader(imageBytes, opts.distroName, opts.imageId, prefetch)
  writeFileSync(outPath, imageBytes)
  execFileSync(tools.fsck, [outPath], { stdio: 'inherit' })
  return imageBytes.byteLength
}

export interface BuildAlpineErofsOptions {
  projectRoot: string
  kernelWasmPath: string
  stockAlpinePath: string
  fsdBinaryPath: string
  zigBin?: string
}

export interface BuildLayeredErofsResult {
  core: {
    erofsPath: string
    hash: string
    imageId: string
    sizeBytes: number
    cached: boolean
  }
  pythonExtra: {
    erofsPath: string
    hash: string
    imageId: string
    sizeBytes: number
    cached: boolean
  }
}

export async function ensureLayeredAlpineErofs(opts: BuildAlpineErofsOptions): Promise<BuildLayeredErofsResult> {
  const zigBin = opts.zigBin ?? process.env.ZIG ?? 'zig'
  const stockSha = createHash('sha256').update(readFileSync(opts.stockAlpinePath)).digest('hex')
  const fsdSha = createHash('sha256').update(readFileSync(opts.fsdBinaryPath)).digest('hex')

  const coreHash = createHash('sha256')
    .update(JSON.stringify({
      version: BUILDER_VERSION,
      stockSha,
      fsdSha,
      apk: CORE_APK_PACKAGES,
    }))
    .digest('hex')
    .slice(0, 12)

  const fontFaces = await ensureOfficeFonts()
  const fontRoot = join(opts.projectRoot, 'node_modules/.cache/dsh-vm/libreoffice-wasm')
  const fontConfig = fontsConfXml('/usr/share/fonts/dsh', '/usr/lib/fontconfig/cache')
  const mplSettings = {
    'font.sans-serif': 'Noto Sans SC, Carlito, Liberation Sans, DejaVu Sans',
    'axes.unicode_minus': 'False',
  }
  const fontHash = createHash('sha256').update(fontConfig).update(JSON.stringify(mplSettings))
  for (const { file } of fontFaces) fontHash.update(file).update(readFileSync(join(fontRoot, file)))
  const pyHash = createHash('sha256')
    .update(JSON.stringify({
      version: BUILDER_VERSION,
      coreHash,
      fonts: fontHash.digest('hex'),
      apk: PYTHON_EXTRA_APK_PACKAGES,
      pip: PYTHON_EXTRA_PIP_PACKAGES,
    }))
    .digest('hex')
    .slice(0, 12)

  const coreImageId = `alpine-3.24-core-${coreHash}`
  const pyImageId = `alpine-3.24-python-${pyHash}`

  const cacheDir = join(opts.projectRoot, 'node_modules/.cache/dsh-vm/images')
  mkdirSync(cacheDir, { recursive: true })
  const corePath = join(cacheDir, `${coreImageId}.erofs`)
  const pyPath = join(cacheDir, `${pyImageId}.erofs`)

  const coreExists = existsSync(corePath)
  const pyExists = existsSync(pyPath)
  if (coreExists && pyExists) {
    return {
      core: { erofsPath: corePath, hash: coreHash, imageId: coreImageId, sizeBytes: readFileSync(corePath).byteLength, cached: true },
      pythonExtra: { erofsPath: pyPath, hash: pyHash, imageId: pyImageId, sizeBytes: readFileSync(pyPath).byteLength, cached: true },
    }
  }

  const tools = await ensureHostErofsTools(opts.projectRoot, zigBin)
  const { createKernel, directBackend, NetStack, openDisk } = await import('unkernel/node')
  const wasmBytes = readFileSync(opts.kernelWasmPath)
  const wasmModule = await WebAssembly.compile(wasmBytes)

  // ── Stage 1: Build lean `alpine-core.erofs` (~10 MiB) ──────────────────────
  let coreSizeBytes = coreExists ? readFileSync(corePath).byteLength : 0
  if (!coreExists) {
    console.log(`      building lean core EROFS (${coreImageId}) inside unkernel...`)
    const coreTar = join(cacheDir, `${coreImageId}.tar.tmp`)
    const coreTmp = `${corePath}.tmp`
    const vm = await createKernel({
      kernel: wasmModule,
      memoryMiB: 1024,
      distro: opts.stockAlpinePath,
      log: () => {},
      onOutput: () => {},
      net: new NetStack({ backend: directBackend(), hostLoopback: false, log: () => {} }),
    })
    try {
      const fsdRes = await vm.exec('/bin/sh', ['-ec', 'mkdir -p /usr/local/bin && cat > /usr/local/bin/dsh-fsd && chmod 0755 /usr/local/bin/dsh-fsd'], {
        user: 'root',
        input: readFileSync(opts.fsdBinaryPath),
        timeout: 60_000,
      })
      if (fsdRes.exitCode !== 0) throw new Error(`Failed writing /usr/local/bin/dsh-fsd: ${fsdRes.stderr}`)

      const prepCore = `
        set -euo pipefail
        apk add --no-cache -X ${ALPINE_COMMUNITY_REPO} ${CORE_APK_PACKAGES.join(' ')}
        printf '%s\\n' '${coreImageId}' > /usr/lib/kw-image

        for dir in /bin /usr/bin /usr/local/bin; do
          for cmd in ffmpeg ffprobe soffice libreoffice dsoffice; do
            ln -sf /usr/bin/kwbox "$dir/$cmd"
          done
        done
        bash --version >/dev/null
        git --version >/dev/null
        rg --version >/dev/null
        bwrap --version >/dev/null
        jq --version >/dev/null
        curl --version >/dev/null

        U=/run/kw-lower/kw/tmp/upper
        rm -rf /var/cache/apk/* /root/.cache /var/log/*
        rm -f "$U/etc/resolv.conf" "$U/etc/hosts" 2>/dev/null || true
        rm -rf "$U/tmp" "$U/run" "$U/proc" "$U/sys" "$U/dev" "$U/var/cache/apk" "$U/root/.cache" 2>/dev/null || true

        mkdir -p /tmp/export-core
        mount -t overlay overlay -o "ro,lowerdir=$U:/run/kw-lower/kw/distro" /tmp/export-core
      `
      const r = await vm.exec('/bin/sh', ['-ec', prepCore], { user: 'root', timeout: 240_000 })
      if (r.exitCode !== 0) {
        throw new Error(`Core package setup failed (${String(r.exitCode)}):\n${r.stdout}\n${r.stderr}`)
      }
      await streamGuestTarToHost(vm as never, '/tmp/export-core', coreTar)
    } finally {
      await vm.stop()
    }

    const coreOrderedTar = `${coreTar}.ordered`
    try {
      const coreNofragCount = clusterTarFile(coreTar, coreOrderedTar, classifyCoreBucket, 1)
      console.log(`      clustered core tar (${String(coreNofragCount)} boot/CLI files hoisted to front)...`)
      coreSizeBytes = await packTarToErofs(tools, coreOrderedTar, coreTmp, {
        label: 'kwroot',
        distroName: 'alpine',
        imageId: coreImageId,
        prefetchMode: 'whole',
        nofragFirstCount: coreNofragCount,
      })
      renameSync(coreTmp, corePath)
    } finally {
      rmSync(coreTar, { force: true })
      rmSync(coreOrderedTar, { force: true })
      rmSync(coreTmp, { force: true })
    }
  }

  // ── Stage 2: Build delta `python-extra.erofs` (`LABEL=dshpython`, prefetch=0) ──
  let pySizeBytes = pyExists ? readFileSync(pyPath).byteLength : 0
  if (!pyExists) {
    console.log(`      building delta Python/PDF layer EROFS (${pyImageId}) over ${coreImageId}...`)
    const pyTar = join(cacheDir, `${pyImageId}.tar.tmp`)
    const pyTmp = `${pyPath}.tmp`
    const vm = await createKernel({
      kernel: wasmModule,
      memoryMiB: 1536,
      distro: corePath,
      log: () => {},
      onOutput: () => {},
      net: new NetStack({ backend: directBackend(), hostLoopback: false, log: () => {} }),
    })
    try {
      for (const { file } of fontFaces) {
        const put = await vm.exec('sh', ['-ec', 'mkdir -p /usr/share/fonts/dsh && cat > "/usr/share/fonts/dsh/$1"', 'sh', file.slice(6)], {
          input: readFileSync(join(fontRoot, file)), user: 'root', timeout: 60_000,
        })
        if (put.exitCode !== 0) throw new Error(`Failed to stage ${file}: ${put.stderr}`)
      }
      const prepPy = `
        set -euo pipefail
        apk add --no-cache -X ${ALPINE_COMMUNITY_REPO} ${PYTHON_EXTRA_APK_PACKAGES.join(' ')}
        rm -f /usr/lib/python3.*/EXTERNALLY-MANAGED
        pip3 install --no-cache-dir ${PYTHON_EXTRA_PIP_PACKAGES.join(' ')}

        cat > /etc/fonts/local.conf <<'FONTCONF'
${fontConfig}
FONTCONF
        mkdir -p /usr/lib/fontconfig/cache
        # Give the packaged cache priority over the writable system cache.
        sed -i 's@/var/cache/fontconfig@/usr/lib/fontconfig/cache@g' /etc/fonts/fonts.conf
        touch -t 202311142213.20 /usr/share/fonts/dsh
        fc-cache -f
        test "$(fc-match -f '%{family}' 'Microsoft YaHei')" = 'Noto Sans SC'
        for rc in /usr/lib/python3.*/site-packages/matplotlib/mpl-data/matplotlibrc; do
          ${Object.entries(mplSettings).map(([key, value]) =>
            `sed -i 's/^#* *${key.replace('.', '[.]')}:.*$/${key}: ${value}/' "$rc"`).join('\n          ')}
        done

        # Trim heavy test suites & sample data from site-packages
        rm -rf /usr/lib/python3.*/site-packages/numpy/*/tests /usr/lib/python3.*/site-packages/numpy/tests \
               /usr/lib/python3.*/site-packages/pandas/tests /usr/lib/python3.*/site-packages/matplotlib/tests \
               /usr/lib/python3.*/site-packages/matplotlib/mpl-data/sample_data 2>/dev/null || true

        pdftotext -v 2>&1 | head -n 1 || true
        python3 -c "import numpy, pandas, matplotlib, seaborn, openpyxl, docx, pptx, pypdf, xlsxwriter, requests, tabulate, markdown, toml, json5, dotenv, xmltodict, qrcode, jwt; print('PY_IMPORTS_OK')"

        # Prepare clean delta tree containing only /usr, /etc/fonts, and .layer-id
        U=/run/kw-lower/kw/tmp/upper
        mkdir -p "$U/usr/lib"
        if [ -d "$U/lib" ]; then
          for f in "$U/lib/"*; do
            [ -e "$f" ] || [ -L "$f" ] || continue
            base=$(basename "$f")
            if [ "$base" != "apk" ] && [ "$base" != "modules" ] && [ "$base" != "firmware" ]; then
              cp -a "$f" "$U/usr/lib/"
            fi
          done
          rm -rf "$U/lib"
        fi
        rm -rf "$U/var" "$U/tmp" "$U/run" "$U/proc" "$U/sys" "$U/dev" "$U/root" 2>/dev/null || true
        rm -f "$U/etc/resolv.conf" "$U/etc/hosts" 2>/dev/null || true
        # Strip any overlayfs character-device whiteouts so mkfs.erofs sees pure regular files/dirs/symlinks
        find "$U" -type c -delete 2>/dev/null || true
        printf '%s\\n' '${pyImageId}' > "$U/.layer-id"
      `
      const r = await vm.exec('/bin/sh', ['-ec', prepPy], { user: 'root', timeout: 300_000 })
      if (r.exitCode !== 0) {
        throw new Error(`Python extra layer setup failed (${String(r.exitCode)}):\n${r.stdout}\n${r.stderr}`)
      }
      await streamGuestTarToHost(vm as never, '/run/kw-lower/kw/tmp/upper', pyTar)
    } finally {
      await vm.stop()
    }

    const pyOrderedTar = `${pyTar}.ordered`
    try {
      const pyNofragCount = clusterTarFile(pyTar, pyOrderedTar, classifyPythonBucket, 5)
      console.log(`      clustered python-extra tar (${String(pyNofragCount)} runtime/library files hoisted by package locality)...`)
      pySizeBytes = await packTarToErofs(tools, pyOrderedTar, pyTmp, {
        label: 'dshpython',
        distroName: 'dshpython',
        imageId: pyImageId,
        prefetchMode: 'none',
        nofragFirstCount: pyNofragCount,
      })

      // Boot-verify BOTH layers mounted together (+ bwrap confinement!) before publishing to cache
      const pyDisk = await openDisk(pyTmp, { readOnly: true })
      const checkVm = await createKernel({
        kernel: wasmModule,
        memoryMiB: 512,
        distro: corePath,
        disks: [pyDisk],
        log: () => {},
        onOutput: () => {},
      })
      try {
        const mountRes = await checkVm.exec('/bin/sh', ['-ec', `${MOUNT_PYTHON_LAYER_SNIPPET}\ntest -x /usr/local/bin/dsh-fsd
for dir in /bin /usr/bin /usr/local/bin; do
  for cmd in ffmpeg ffprobe soffice libreoffice dsoffice; do test -x "$dir/$cmd"; done
done
test "$(fc-list -f '%{file}\\n' | grep -c '^/usr/share/fonts/dsh/')" -eq ${fontFaces.length}
test "$(fc-match -f '%{family}' 'Microsoft YaHei')" = 'Noto Sans SC'`], {
          user: 'root',
          timeout: 30_000,
        })
        if (mountRes.exitCode !== 0) {
          throw new Error(`Layered EROFS mount failed:\n${mountRes.stdout}\n${mountRes.stderr}`)
        }
        const pyRes = await checkVm.exec(
          'bwrap',
          [
            '--ro-bind', '/', '/',
            '--dev', '/dev',
            '--proc', '/proc',
            '--bind', '/tmp', '/tmp',
            '--setenv', 'MPLCONFIGDIR', '/tmp/mpl',
            '--',
            'python3',
            '-c',
            'import numpy as np, pandas, matplotlib, seaborn, openpyxl, docx, pptx, pypdf; print("LAYER_BWRAP_OK", int(np.arange(5).sum()))',
          ],
          { user: 'root', timeout: 60_000 },
        )
        const roRes = await checkVm.exec(
          'bwrap',
          ['--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--', 'touch', '/etc/nope'],
          { user: 'root', timeout: 15_000 },
        )
        if (
          pyRes.exitCode !== 0
          || !pyRes.stdout.includes('LAYER_BWRAP_OK 10')
          || roRes.exitCode === 0
          || !roRes.stderr.includes('Read-only file system')
        ) {
          throw new Error(
            `Layered EROFS boot verification failed:\npy=${pyRes.stdout}\n${pyRes.stderr}\nro=${roRes.stdout}\n${roRes.stderr}`,
          )
        }
      } finally {
        await checkVm.stop()
        await (pyDisk as { close?: () => Promise<void> | void }).close?.()
      }

      renameSync(pyTmp, pyPath)
    } finally {
      rmSync(pyTar, { force: true })
      rmSync(pyOrderedTar, { force: true })
      rmSync(pyTmp, { force: true })
    }
  }

  return {
    core: { erofsPath: corePath, hash: coreHash, imageId: coreImageId, sizeBytes: coreSizeBytes, cached: coreExists },
    pythonExtra: { erofsPath: pyPath, hash: pyHash, imageId: pyImageId, sizeBytes: pySizeBytes, cached: pyExists },
  }
}

export async function ensureStockAlpineErofs(projectRoot: string, unkernelVersion: string): Promise<string> {
  const tag = `v${unkernelVersion.replace(/^[^0-9]*/, '')}`
  const cacheDir = join(projectRoot, 'node_modules/.cache/dsh-vm', tag)
  mkdirSync(cacheDir, { recursive: true })
  const alpineCache = join(cacheDir, 'alpine.erofs')
  if (!existsSync(alpineCache)) {
    const url = `https://github.com/pithings/unkernel/releases/download/${tag}/alpine.erofs`
    const res = await fetch(url)
    if (!res.ok) throw new Error(`Failed to download ${url}: HTTP ${String(res.status)}`)
    writeFileSync(alpineCache, new Uint8Array(await res.arrayBuffer()))
  }
  return alpineCache
}

export function ensureGuestFsdBinary(projectRoot: string, zigBin = process.env.ZIG ?? 'zig'): string {
  const fsdSrc = join(projectRoot, 'src/guest/dsh-fsd.c')
  const fsdHash = createHash('sha256').update(readFileSync(fsdSrc)).digest('hex').slice(0, 16)
  const fsdCacheDir = join(projectRoot, 'node_modules/.cache/dsh-vm/fsd')
  mkdirSync(fsdCacheDir, { recursive: true })
  const fsdCached = join(fsdCacheDir, `dsh-fsd-${fsdHash}`)
  if (!existsSync(fsdCached)) {
    execFileSync(
      zigBin,
      ['cc', '-target', 'aarch64-linux-musl', '-mcpu=generic', '-static', '-O2', '-s', '-Wall', '-Wextra', '-Werror', '-o', fsdCached, fsdSrc],
      { stdio: 'inherit' },
    )
  }
  return fsdCached
}

export async function buildUpKernelWasm(projectRoot: string): Promise<{ upKernel: Uint8Array; rawByteLength: number }> {
  const { withoutSmpPatch } = await import(join(projectRoot, 'vendor/unkernel/js/core/kpatch.ts')) as {
    withoutSmpPatch: (bundle: Uint8Array) => Uint8Array
  }
  const rawKernel = readFileSync(join(projectRoot, 'node_modules/unkernel/dist/unkernel.wasm'))
  const upKernel = withoutSmpPatch(new Uint8Array(rawKernel.buffer, rawKernel.byteOffset, rawKernel.byteLength))
  return { upKernel, rawByteLength: rawKernel.byteLength }
}

// Allow standalone invocation: `tsx scripts/build-alpine-erofs.ts`
if (import.meta.url === `file://${process.argv[1]}`) {
  const projectRoot = join(import.meta.dirname, '..')
  const pkg = JSON.parse(readFileSync(join(projectRoot, 'package.json'), 'utf8')) as { dependencies: { unkernel: string } }
  const stockAlpinePath = await ensureStockAlpineErofs(projectRoot, pkg.dependencies.unkernel)
  const fsdBinaryPath = ensureGuestFsdBinary(projectRoot)
  let kernelWasmPath = join(projectRoot, 'dist/vm/unkernel.wasm')
  if (!existsSync(kernelWasmPath)) {
    const kernelCacheDir = join(projectRoot, 'node_modules/.cache/dsh-vm/kernel')
    mkdirSync(kernelCacheDir, { recursive: true })
    kernelWasmPath = join(kernelCacheDir, 'unkernel-up.wasm')
    const { upKernel } = await buildUpKernelWasm(projectRoot)
    writeFileSync(kernelWasmPath, upKernel)
  }
  const t0 = performance.now()
  const res = await ensureLayeredAlpineErofs({ projectRoot, kernelWasmPath, stockAlpinePath, fsdBinaryPath })
  console.log(
    `Built layered EROFS in ${((performance.now() - t0) / 1000).toFixed(1)}s:\n`
    + `  core:   ${res.core.imageId} (${(res.core.sizeBytes / 1048576).toFixed(2)} MiB, cached=${String(res.core.cached)})\n`
    + `  python: ${res.pythonExtra.imageId} (${(res.pythonExtra.sizeBytes / 1048576).toFixed(2)} MiB, cached=${String(res.pythonExtra.cached)})`,
  )
}
