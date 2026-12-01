// The core image and Python packs are portable. Only refresh needs the native EROFS toolchain.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { ToolPackages, PackagePaths } from '../src/shared/protocol.ts'
import { buildUpKernelWasm, ensureGuestFsdBinary, ensureHostErofsTools, ensureLayeredAlpineErofs, ensureStockAlpineErofs } from './build-alpine-erofs.ts'
import { packPython, packageNames } from './pack-python.ts'
import { ensureOfficeFonts } from './stage-office-fonts.ts'

const root = resolve(import.meta.dirname, '..')
const directory = join(root, 'prebuilds')
const files = ['alpine-core.erofs', 'index.json', ...packageNames.map(name => name + '.tar.gz')]
const officeArchive = 'libreoffice-wasm.tar.gz'
const sumsFile = 'SHA256SUMS'
const zigVersion = '0.17.1'

function sha256(data: Uint8Array) {
  return createHash('sha256').update(data).digest('hex')
}

async function recipeInputs(kernel: Uint8Array) {
  const tools = 'vendor/unkernel/guest/tools'
  const patches = tools + '/erofs-utils-patches'
  const sources = [
    'scripts/build-alpine-erofs.ts', 'scripts/pack-python.ts', 'scripts/guest-prebuilds.ts',
    'scripts/stage-office-fonts.ts', 'src/guest/dsh-fsd.c', 'src/worker/modules/office/runner.ts',
    tools + '/pins.sh', ...readdirSync(join(root, patches)).filter(p => p.endsWith('.patch')).map(p => patches + '/' + p),
  ]
  const inputs: Record<string, string> = {}
  for (const path of sources.sort()) inputs[path] = sha256(readFileSync(join(root, path)))
  const fonts = await ensureOfficeFonts()
  for (const { file } of fonts) inputs[file] = sha256(readFileSync(join(root, 'node_modules/.cache/dsh-vm/libreoffice-wasm', file)))
  const lock = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8'))
  inputs.unkernel = lock.packages['node_modules/unkernel'].integrity
  inputs.kernel = sha256(kernel)
  inputs.zig = zigVersion
  return inputs
}

function hashes(dir: string) {
  return Object.fromEntries(files.map(file => [file, sha256(readFileSync(join(dir, file)))]))
}

function checksums(digests: Record<string, string>, inputHash: string) {
  const officeHash = sha256(readFileSync(join(directory, officeArchive)))
  return officeHash + '  ' + officeArchive + '\n'
    + files.map(file => digests[file] + '  ' + file + '\n').join('')
    + '# guest-inputs ' + inputHash + '\n'
}

async function refresh(kernel: Uint8Array, inputHash: string) {
  const zig = process.env.ZIG ?? 'zig'
  if (execFileSync(zig, ['version'], { encoding: 'utf8' }).trim() !== zigVersion) throw new Error('Guest refresh requires Zig ' + zigVersion)
  const tmp = mkdtempSync(join(directory, '.guest-'))
  try {
    const kernelWasmPath = join(tmp, 'kernel.wasm')
    writeFileSync(kernelWasmPath, kernel)
    const version = JSON.parse(readFileSync(join(root, 'node_modules/unkernel/package.json'), 'utf8')).version
    const images = await ensureLayeredAlpineErofs({
      projectRoot: root, imageDir: tmp, kernelWasmPath,
      stockAlpinePath: await ensureStockAlpineErofs(root, version),
      fsdBinaryPath: ensureGuestFsdBinary(root, zig),
    })
    const { fsck } = await ensureHostErofsTools(root, zig)
    const launchers = packPython(fsck, images.core.erofsPath, images.pythonExtra.erofsPath, tmp)
    renameSync(images.core.erofsPath, join(tmp, 'alpine-core.erofs'))
    writeFileSync(join(tmp, 'index.json'), JSON.stringify(launchers) + '\n')
    const digests = hashes(tmp)
    writeFileSync(join(tmp, sumsFile), checksums(digests, inputHash))
    for (const file of [...files, sumsFile]) renameSync(join(tmp, file), join(directory, file))
    return digests
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

async function guestPrebuilds(kernel: Uint8Array, checkOnly: boolean, force = false) {
  const inputs = await recipeInputs(kernel)
  const pairs = Object.keys(inputs).sort().map(label => [label, inputs[label]])
  const inputHash = sha256(Buffer.from(JSON.stringify(pairs)))
  const path = join(directory, sumsFile)
  const recorded = existsSync(path) ? readFileSync(path, 'utf8') : ''
  if (!force && recorded.split('\n').includes('# guest-inputs ' + inputHash)) {
    const digests = hashes(directory)
    if (checksums(digests, inputHash) !== recorded) {
      throw new Error('Guest prebuild checksum mismatch. Run npm run prebuilds:update -- --force to repair.')
    }
    return { inputHash, digests }
  }
  if (checkOnly) throw new Error('Missing prebuild for input SHA-256 ' + inputHash + '. Run npm run prebuilds:update.')
  return { inputHash, digests: await refresh(kernel, inputHash) }
}

export async function stageGuestPrebuilds(kernel: Uint8Array, vmDir: string, distrosDir: string) {
  const { digests } = await guestPrebuilds(kernel, false)
  const coreFileName = `alpine-core.${digests['alpine-core.erofs'].slice(0, 12)}.erofs`
  copyFileSync(join(directory, 'alpine-core.erofs'), join(vmDir, coreFileName))
  const paths: Record<string, PackagePaths> = JSON.parse(readFileSync(join(directory, 'index.json'), 'utf8'))
  const packages: ToolPackages = {}
  mkdirSync(join(distrosDir, 'packages'), { recursive: true })
  for (const name of packageNames) {
    const file = name + '.tar.gz'
    const hash = digests[file]
    const url = `packages/${name}.${hash.slice(0, 16)}.tar.gz`
    copyFileSync(join(directory, file), join(distrosDir, url))
    packages[name] = { ...paths[name], url, bytes: statSync(join(directory, file)).size, sha256: hash }
  }
  return { coreFileName, packages }
}

if (fileURLToPath(import.meta.url) === process.argv[1]) {
  const { upKernel } = await buildUpKernelWasm(root)
  const { inputHash } = await guestPrebuilds(upKernel, process.argv[2] === 'check', process.argv.includes('--force'))
  console.log('Verified guest prebuilds for input SHA-256 ' + inputHash)
}
