/**
 * Downloads and stages the open-licensed metric-compatible Office + Chinese (CJK) font suite
 * into `node_modules/.cache/dsh-vm/libreoffice-wasm/fonts/` and updates `prebuilds.json`.
 *
 * Font suite (all open-licensed: OFL-1.1, Apache-2.0, MPL-2.0, Bitstream Vera, GPLv2+FE):
 * - Carlito (Regular/Bold/Italic/BoldItalic)          -> 1:1 metric match for Calibri / Aptos
 * - Caladea (Regular/Bold/Italic/BoldItalic)          -> 1:1 metric match for Cambria
 * - Liberation Sans (Regular/Bold/Italic/BoldItalic)  -> 1:1 metric match for Arial / Helvetica
 * - Liberation Serif (Regular/Bold/Italic/BoldItalic) -> 1:1 metric match for Times New Roman
 * - Liberation Mono (Regular/Bold/Italic/BoldItalic)  -> 1:1 metric match for Courier New
 * - Liberation Sans Narrow (4 faces)                  -> 1:1 metric match for Arial Narrow
 * - OpenSymbol (`opens___.ttf`)                       -> Word/PPT bullets & math symbols
 * - DejaVu Sans / Serif / Sans Mono                   -> Broad Unicode symbols & dingbats
 * - Noto Sans SC (Regular/Bold SubsetOTF)             -> 微软雅黑 / 等线 / 黑体 / PingFang SC
 * - Noto Serif SC (Regular/Bold SubsetOTF)            -> 宋体 / 仿宋 / Songti SC
 * - LXGW WenKai (Regular TTF)                         -> 楷体 / KaiTi / STKaiti
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const CACHE_DL_DIR = join(PROJECT_ROOT, 'node_modules/.cache/dsh-vm/font-tarballs')
const LO_WASM_DIR = join(PROJECT_ROOT, 'node_modules/.cache/dsh-vm/libreoffice-wasm')
const FONTS_OUT_DIR = join(LO_WASM_DIR, 'fonts')

interface ArchiveSource {
  readonly name: string
  readonly url: string
  readonly sha256?: string
}

const ARCHIVES: readonly ArchiveSource[] = [
  {
    name: '368f114c078f94214a308a74c7e991bc-crosextrafonts-20130214.tar.gz',
    url: 'https://dev-www.libreoffice.org/src/368f114c078f94214a308a74c7e991bc-crosextrafonts-20130214.tar.gz',
    sha256: 'c48d1c2fd613c9c06c959c34da7b8388059e2408d2bb19845dc3ed35f76e4d09',
  },
  {
    name: 'c74b7223abe75949b4af367942d96c7a-crosextrafonts-carlito-20130920.tar.gz',
    url: 'https://dev-www.libreoffice.org/src/c74b7223abe75949b4af367942d96c7a-crosextrafonts-carlito-20130920.tar.gz',
    sha256: '4bd12b6cbc321c1cf16da76e2c585c925ce956a08067ae6f6c64eff6ccfdaf5a',
  },
  {
    name: 'liberation-fonts-ttf-2.1.5.tar.gz',
    url: 'https://dev-www.libreoffice.org/src/liberation-fonts-ttf-2.1.5.tar.gz',
    sha256: '7191c669bf38899f73a2094ed00f7b800553364f90e2637010a69c0e268f25d0',
  },
  {
    name: 'liberation-narrow-fonts-ttf-1.07.6.tar.gz',
    url: 'https://dev-www.libreoffice.org/src/liberation-narrow-fonts-ttf-1.07.6.tar.gz',
    sha256: '8879d89b5ff7b506c9fc28efc31a5c0b954bbe9333e66e5283d27d20a8519ea3',
  },
  {
    name: '33e1e61fab06a547851ed308b4ffef42-dejavu-fonts-ttf-2.37.zip',
    url: 'https://dev-www.libreoffice.org/src/33e1e61fab06a547851ed308b4ffef42-dejavu-fonts-ttf-2.37.zip',
    sha256: '7576310b219e04159d35ff61dd4a4ec4cdba4f35c00e002a136f00e96a908b0a',
  },
]

const DIRECT_FILES: readonly { readonly outName: string; readonly url: string; readonly sha256?: string }[] = [
  {
    outName: 'opens___.ttf',
    url: 'https://dev-www.libreoffice.org/extern/f543e6e2d7275557a839a164941c0a86e5f2c3f2a0042bfc434c88c6dde9e140-opens___.ttf',
    sha256: 'f543e6e2d7275557a839a164941c0a86e5f2c3f2a0042bfc434c88c6dde9e140',
  },
  {
    outName: 'NotoSansSC-Regular.otf',
    url: 'https://github.com/notofonts/noto-cjk/raw/main/Sans/SubsetOTF/SC/NotoSansSC-Regular.otf',
    sha256: 'faa6c9df652116dde789d351359f3d7e5d2285a2b2a1f04a2d7244df706d5ea9',
  },
  {
    outName: 'NotoSansSC-Bold.otf',
    url: 'https://github.com/notofonts/noto-cjk/raw/main/Sans/SubsetOTF/SC/NotoSansSC-Bold.otf',
    sha256: 'c6cb5a93abaa9edc8ee7463b7ebb7f42d618d40e6ed2f7a5371c97b0b64767c0',
  },
  {
    outName: 'NotoSerifSC-Regular.otf',
    url: 'https://github.com/notofonts/noto-cjk/raw/main/Serif/SubsetOTF/SC/NotoSerifSC-Regular.otf',
    sha256: 'e8f396decc1f0963a016a989c3d8852e863d1350996f573860a80767c83a1cd3',
  },
  {
    outName: 'NotoSerifSC-Bold.otf',
    url: 'https://github.com/notofonts/noto-cjk/raw/main/Serif/SubsetOTF/SC/NotoSerifSC-Bold.otf',
    sha256: '24693d48bdb9152f0a06b02af625638a1097abd6de4010ebba027f6e82710527',
  },
  {
    outName: 'LXGWWenKai-Regular.ttf',
    url: 'https://github.com/lxgw/LxgwWenKai/releases/download/v1.501/LXGWWenKai-Regular.ttf',
    sha256: 'fea0004a42506f6b1583c4dfe35a13ce1cff0bbda32bb70629b3f9aafd8a8a6a',
  },
]

const WANTED_ARCHIVE_FONTS: Readonly<Record<string, string>> = {
  'Carlito-Regular.ttf': 'Carlito',
  'Carlito-Bold.ttf': 'Carlito',
  'Carlito-Italic.ttf': 'Carlito',
  'Carlito-BoldItalic.ttf': 'Carlito',
  'Caladea-Regular.ttf': 'Caladea',
  'Caladea-Bold.ttf': 'Caladea',
  'Caladea-Italic.ttf': 'Caladea',
  'Caladea-BoldItalic.ttf': 'Caladea',
  'LiberationSans-Regular.ttf': 'Liberation Sans',
  'LiberationSans-Bold.ttf': 'Liberation Sans',
  'LiberationSans-Italic.ttf': 'Liberation Sans',
  'LiberationSans-BoldItalic.ttf': 'Liberation Sans',
  'LiberationSerif-Regular.ttf': 'Liberation Serif',
  'LiberationSerif-Bold.ttf': 'Liberation Serif',
  'LiberationSerif-Italic.ttf': 'Liberation Serif',
  'LiberationSerif-BoldItalic.ttf': 'Liberation Serif',
  'LiberationMono-Regular.ttf': 'Liberation Mono',
  'LiberationMono-Bold.ttf': 'Liberation Mono',
  'LiberationMono-Italic.ttf': 'Liberation Mono',
  'LiberationMono-BoldItalic.ttf': 'Liberation Mono',
  'LiberationSansNarrow-Regular.ttf': 'Liberation Sans Narrow',
  'LiberationSansNarrow-Bold.ttf': 'Liberation Sans Narrow',
  'LiberationSansNarrow-Italic.ttf': 'Liberation Sans Narrow',
  'LiberationSansNarrow-BoldItalic.ttf': 'Liberation Sans Narrow',
  'DejaVuSans.ttf': 'DejaVu Sans',
  'DejaVuSans-Bold.ttf': 'DejaVu Sans',
  'DejaVuSerif.ttf': 'DejaVu Serif',
  'DejaVuSansMono.ttf': 'DejaVu Sans Mono',
}

const DIRECT_FAMILIES: Readonly<Record<string, string>> = {
  'opens___.ttf': 'OpenSymbol',
  'NotoSansSC-Regular.otf': 'Noto Sans SC',
  'NotoSansSC-Bold.otf': 'Noto Sans SC',
  'NotoSerifSC-Regular.otf': 'Noto Serif SC',
  'NotoSerifSC-Bold.otf': 'Noto Serif SC',
  'LXGWWenKai-Regular.ttf': 'LXGW WenKai',
}

function sha256File(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

async function fetchToCache(name: string, url: string, expectedSha256?: string): Promise<string> {
  mkdirSync(CACHE_DL_DIR, { recursive: true })
  const dest = join(CACHE_DL_DIR, name)
  if (existsSync(dest)) {
    if (!expectedSha256 || sha256File(dest) === expectedSha256) return dest
    rmSync(dest, { force: true })
  }
  console.log(`Downloading ${name}...`)
  const res = await fetch(url, { redirect: 'follow' })
  if (!res.ok) throw new Error(`Failed to download ${url}: HTTP ${String(res.status)}`)
  const bytes = new Uint8Array(await res.arrayBuffer())
  writeFileSync(dest, bytes)
  if (expectedSha256) {
    const actual = sha256File(dest)
    if (actual !== expectedSha256) {
      rmSync(dest, { force: true })
      throw new Error(`SHA-256 mismatch for ${name}: expected ${expectedSha256}, got ${actual}`)
    }
  }
  return dest
}

function collectFontFiles(dir: string, out: Map<string, string>): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) collectFontFiles(full, out)
    else if (entry.isFile() && /\.(?:ttf|otf)$/i.test(entry.name)) out.set(entry.name, full)
  }
}

export async function ensureOfficeFonts() {
  const fontFaces = [
    ...Object.entries(WANTED_ARCHIVE_FONTS).map(([name, family]) => ({ file: `fonts/${name}`, family })),
    ...DIRECT_FILES.map(item => ({ file: `fonts/${item.outName}`, family: DIRECT_FAMILIES[item.outName]! })),
  ]
  if (fontFaces.every(f => existsSync(join(LO_WASM_DIR, f.file)))) return fontFaces
  mkdirSync(FONTS_OUT_DIR, { recursive: true })
  const unpackDir = join(CACHE_DL_DIR, '_unpacked')
  rmSync(unpackDir, { recursive: true, force: true })
  mkdirSync(unpackDir, { recursive: true })

  for (const arch of ARCHIVES) {
    const archivePath = await fetchToCache(arch.name, arch.url, arch.sha256)
    const sub = join(unpackDir, arch.name)
    mkdirSync(sub, { recursive: true })
    if (arch.name.endsWith('.zip')) {
      execFileSync('unzip', ['-q', '-o', archivePath, '-d', sub])
    } else {
      execFileSync('tar', ['-xzf', archivePath, '-C', sub])
    }
  }

  const found = new Map<string, string>()
  collectFontFiles(unpackDir, found)

  for (const fontFile of Object.keys(WANTED_ARCHIVE_FONTS)) {
    const src = found.get(fontFile)
    if (!src) throw new Error(`Expected font ${fontFile} not found in unpacked archives`)
    copyFileSync(src, join(FONTS_OUT_DIR, fontFile))
  }

  for (const item of DIRECT_FILES) {
    const cached = await fetchToCache(item.outName, item.url, item.sha256)
    copyFileSync(cached, join(FONTS_OUT_DIR, item.outName))
  }

  rmSync(unpackDir, { recursive: true, force: true })

  return fontFaces
}

async function main() {
  const prebuildsPath = join(LO_WASM_DIR, 'prebuilds.json')
  const stagedOrdered = await ensureOfficeFonts()
  const manifest = JSON.parse(readFileSync(prebuildsPath, 'utf8')) as {
    engine: Record<string, unknown>
    [k: string]: unknown
  }
  manifest.engine = {
    ...manifest.engine,
    fonts: stagedOrdered.map(f => f.file),
    fontFaces: stagedOrdered,
  }
  writeFileSync(prebuildsPath, `${JSON.stringify(manifest, null, 2)}\n`)

  let totalBytes = 0
  for (const f of stagedOrdered) {
    totalBytes += readFileSync(join(LO_WASM_DIR, f.file)).byteLength
  }
  console.log(
    `Staged ${String(stagedOrdered.length)} font files (${(totalBytes / 1048576).toFixed(2)} MiB total) into ${FONTS_OUT_DIR}`,
  )
}

if (fileURLToPath(import.meta.url) === process.argv[1]) await main()
