/**
 * Build the portable `prebuilds/opencv.tar.gz` lazy guest package containing
 * a headless OpenCV (`cv2`) native AArch64 musl Python 3.14 extension linked
 * against the image codec libraries already shipped in `prebuilds/python.tar.gz`.
 *
 * Cross-compiled natively on the build host via `zig cc`/`zig c++` (`-target aarch64-linux-musl`),
 * `cmake`, and `ninja` — no Docker required.
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { cpus } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { OPENCV_VERSION } from '../src/shared/protocol.ts'

const OPENCV_TARBALL_URL = `https://github.com/opencv/opencv/archive/refs/tags/${OPENCV_VERSION}.tar.gz`
const ALPINE_REPOS = [
  'https://dl-cdn.alpinelinux.org/alpine/edge/main/aarch64',
  'https://dl-cdn.alpinelinux.org/alpine/edge/community/aarch64',
] as const

const SYSROOT_APKS = [
  'python3-dev',
  'py3-numpy-dev',
  'zlib',
  'zlib-dev',
  'libjpeg-turbo-dev',
  'libpng-dev',
  'tiff-dev',
  'libwebp-dev',
  'openjpeg-dev',
] as const

const OPENCV_MODULES = [
  'core',
  'imgproc',
  'imgcodecs',
  'calib3d',
  'features2d',
  'flann',
  'ml',
  'objdetect',
  'photo',
  'stitching',
  'video',
  'python3',
].join(',')

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

async function fetchBytes(url: string): Promise<Uint8Array> {
  const res = await fetch(url)
  if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${url}`)
  return new Uint8Array(await res.arrayBuffer())
}

async function fetchAlpineApkIndex(): Promise<Map<string, { repo: string; filename: string }>> {
  const index = new Map<string, { repo: string; filename: string }>()
  for (const repo of ALPINE_REPOS) {
    const tgz = await fetchBytes(`${repo}/APKINDEX.tar.gz`)
    const tmp = mkdtempSync('/tmp/dsh-apkindex-')
    try {
      const archive = join(tmp, 'APKINDEX.tar.gz')
      writeFileSync(archive, tgz)
      const txt = execFileSync('tar', ['-xzO', '-f', archive, 'APKINDEX'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
      for (const block of txt.trim().split('\n\n')) {
        let name = ''
        let version = ''
        for (const line of block.split('\n')) {
          if (line.startsWith('P:')) name = line.slice(2)
          else if (line.startsWith('V:')) version = line.slice(2)
        }
        if (name && version && !index.has(name)) {
          index.set(name, { repo, filename: `${name}-${version}.apk` })
        }
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  }
  return index
}

async function ensureCachedFile(cacheDir: string, filename: string, url: string): Promise<string> {
  mkdirSync(cacheDir, { recursive: true })
  const dest = join(cacheDir, filename)
  if (existsSync(dest)) return dest
  console.log(`Downloading ${filename}...`)
  const bytes = await fetchBytes(url)
  const partial = `${dest}.partial`
  writeFileSync(partial, bytes)
  renameSync(partial, dest)
  return dest
}

export async function buildOpencvPrebuild(projectRoot: string): Promise<string> {
  const prebuildsDir = join(projectRoot, 'prebuilds')
  const cacheDir = join(projectRoot, 'node_modules/.cache/dsh-vm/opencv')
  mkdirSync(prebuildsDir, { recursive: true })
  mkdirSync(cacheDir, { recursive: true })
  const outPath = join(prebuildsDir, 'opencv.tar.gz')

  const zig = process.env.ZIG ?? 'zig'
  const pythonHost = process.env.PYTHON3 ?? execFileSync('which', ['python3'], { encoding: 'utf8' }).trim()
  const zigVer = execFileSync(zig, ['version'], { encoding: 'utf8' }).trim()
  console.log(`Building headless OpenCV ${OPENCV_VERSION} for aarch64-linux-musl (zig ${zigVer})...`)

  const tarballPath = await ensureCachedFile(cacheDir, `opencv-${OPENCV_VERSION}.tar.gz`, OPENCV_TARBALL_URL)
  const apkIndex = await fetchAlpineApkIndex()
  const apkPaths: string[] = []
  for (const pkg of SYSROOT_APKS) {
    const info = apkIndex.get(pkg)
    if (!info) throw new Error(`Alpine APK not found in edge index: ${pkg}`)
    apkPaths.push(await ensureCachedFile(join(cacheDir, 'apks'), info.filename, `${info.repo}/${info.filename}`))
  }

  const work = mkdtempSync(join(cacheDir, '.build-'))
  try {
    const sysroot = join(work, 'sysroot')
    const srcRoot = join(work, 'src')
    const buildDir = join(work, 'build')
    const installDir = join(work, 'install')
    const stageDir = join(work, 'stage')
    mkdirSync(sysroot, { recursive: true })
    mkdirSync(srcRoot, { recursive: true })
    mkdirSync(buildDir, { recursive: true })

    // 1. Populate target sysroot with our prebuilt runtime libs/headers + Alpine -dev headers/symlinks.
    execFileSync('tar', ['-xzf', join(prebuildsDir, 'python.tar.gz'), '-C', sysroot, 'usr/lib', 'usr/include'])
    for (const apk of apkPaths) {
      // Alpine APKs are concatenated gzip streams; bsdtar/tar -xzf extracts the data stream cleanly.
      execFileSync('tar', ['-xzf', apk, '-C', sysroot, '--exclude=.PKGINFO', '--exclude=.SIGN.*', '--exclude=.post-*', '--exclude=.pre-*'], { stdio: 'pipe' })
    }
    // Remove APK cmake config modules that reference optional split subpackages (e.g. libtiffxx).
    rmSync(join(sysroot, 'usr/lib/cmake'), { recursive: true, force: true })
    // Also make sure libz.so.1 is in sysroot/usr/lib if zlib placed it in lib/.
    const libzInLib = join(sysroot, 'lib')
    if (existsSync(libzInLib)) {
      for (const f of readdirSync(libzInLib)) {
        if (f.startsWith('libz.so')) {
          const dst = join(sysroot, 'usr/lib', f)
          if (!existsSync(dst)) copyFileSync(join(libzInLib, f), dst)
        }
      }
    }

    // 2. Unpack OpenCV source.
    execFileSync('tar', ['-xzf', tarballPath, '-C', srcRoot])
    const srcDir = join(srcRoot, `opencv-${OPENCV_VERSION}`)

    // 3. Create thin zig cc / zig c++ compiler wrappers so CMake passes flags cleanly.
    // OpenCV's Python CMake appends `-Wl,--exclude-libs=ALL`, which Zig's LLD driver rejects.
    const filterScript = (cmd: string) => [
      '#!/bin/sh',
      'n=$#',
      'while [ "$n" -gt 0 ]; do',
      '  arg=$1',
      '  shift',
      '  case "$arg" in',
      '    -Wl,--exclude-libs*|--exclude-libs*) ;;',
      '    *) set -- "$@" "$arg" ;;',
      '  esac',
      '  n=$((n - 1))',
      'done',
      `exec ${cmd} "$@"`,
      '',
    ].join('\n')
    const zigCc = join(work, 'zig-cc.sh')
    const zigCxx = join(work, 'zig-cxx.sh')
    const zigAr = join(work, 'zig-ar.sh')
    const zigRanlib = join(work, 'zig-ranlib.sh')
    writeFileSync(zigCc, filterScript(`${zig} cc -target aarch64-linux-musl`))
    writeFileSync(zigCxx, filterScript(`${zig} c++ -target aarch64-linux-musl`))
    writeFileSync(zigAr, `#!/bin/sh\nexec ${zig} ar "$@"\n`)
    writeFileSync(zigRanlib, `#!/bin/sh\nexec ${zig} ranlib "$@"\n`)
    for (const s of [zigCc, zigCxx, zigAr, zigRanlib]) chmodSync(s, 0o755)

    const pyInclude = join(sysroot, 'usr/include/python3.14')
    const npInclude = join(sysroot, 'usr/lib/python3.14/site-packages/numpy/_core/include')
    const pyLib = join(sysroot, 'usr/lib/libpython3.14.so.1.0')
    if (!existsSync(join(pyInclude, 'Python.h'))) throw new Error(`Missing Python.h in ${pyInclude}`)
    if (!existsSync(join(npInclude, 'numpy/arrayobject.h'))) throw new Error(`Missing numpy headers in ${npInclude}`)
    if (!existsSync(pyLib)) throw new Error(`Missing libpython3.14.so.1.0 in ${sysroot}/usr/lib`)

    const sysInc = join(sysroot, 'usr/include')
    const sysLib = join(sysroot, 'usr/lib')
    const commonFlags = `-Os -ffunction-sections -fdata-sections -isystem ${sysInc}`
    const linkFlags = `-L${sysLib} -Wl,--gc-sections -Wl,-s -Wl,--allow-shlib-undefined`

    const cmakeArgs = [
      '-S', srcDir,
      '-B', buildDir,
      '-G', 'Ninja',
      '-DCMAKE_SYSTEM_NAME=Linux',
      '-DCMAKE_SYSTEM_PROCESSOR=aarch64',
      `-DCMAKE_C_COMPILER=${zigCc}`,
      `-DCMAKE_CXX_COMPILER=${zigCxx}`,
      `-DCMAKE_AR=${zigAr}`,
      `-DCMAKE_RANLIB=${zigRanlib}`,
      '-DCMAKE_BUILD_TYPE=MinSizeRel',
      `-DCMAKE_C_FLAGS=${commonFlags}`,
      `-DCMAKE_CXX_FLAGS=${commonFlags}`,
      `-DCMAKE_SHARED_LINKER_FLAGS=${linkFlags}`,
      `-DCMAKE_MODULE_LINKER_FLAGS=${linkFlags}`,
      '-DCMAKE_SKIP_RPATH=ON',
      `-DCMAKE_FIND_ROOT_PATH=${sysroot}/usr`,
      '-DCMAKE_FIND_ROOT_PATH_MODE_PROGRAM=NEVER',
      '-DCMAKE_FIND_ROOT_PATH_MODE_LIBRARY=ONLY',
      '-DCMAKE_FIND_ROOT_PATH_MODE_INCLUDE=ONLY',
      '-DCMAKE_FIND_ROOT_PATH_MODE_PACKAGE=ONLY',
      `-DCMAKE_INSTALL_PREFIX=${installDir}`,
      '-DBUILD_SHARED_LIBS=OFF',
      '-DCMAKE_POSITION_INDEPENDENT_CODE=ON',
      `-DBUILD_LIST=${OPENCV_MODULES}`,
      '-DBUILD_TESTS=OFF',
      '-DBUILD_PERF_TESTS=OFF',
      '-DBUILD_EXAMPLES=OFF',
      '-DBUILD_DOCS=OFF',
      '-DBUILD_opencv_apps=OFF',
      '-DBUILD_JAVA=OFF',
      '-DBUILD_opencv_java_bindings_generator=OFF',
      '-DBUILD_opencv_js_bindings_generator=OFF',
      '-DBUILD_opencv_objc_bindings_generator=OFF',
      '-DWITH_QT=OFF',
      '-DWITH_GTK=OFF',
      '-DWITH_FFMPEG=OFF',
      '-DWITH_GSTREAMER=OFF',
      '-DWITH_VTK=OFF',
      '-DWITH_OPENCL=OFF',
      '-DWITH_IPP=OFF',
      '-DWITH_ITT=OFF',
      '-DWITH_EIGEN=OFF',
      '-DWITH_ADE=OFF',
      '-DWITH_LAPACK=OFF',
      '-DWITH_OPENEXR=OFF',
      '-DWITH_JASPER=OFF',
      '-DWITH_1394=OFF',
      '-DWITH_V4L=OFF',
      '-DWITH_PROTOBUF=OFF',
      '-DWITH_QUIRC=OFF',
      '-DWITH_OBSENSOR=OFF',
      '-DWITH_FLATBUFFERS=OFF',
      '-DWITH_KLEIDICV=OFF',
      '-DWITH_CAROTENE=OFF',
      '-DWITH_ZLIB=ON',
      '-DBUILD_ZLIB=OFF',
      `-DZLIB_INCLUDE_DIR=${sysInc}`,
      `-DZLIB_LIBRARY=${sysLib}/libz.so`,
      '-DWITH_JPEG=ON',
      '-DBUILD_JPEG=OFF',
      `-DJPEG_INCLUDE_DIR=${sysInc}`,
      `-DJPEG_LIBRARY=${sysLib}/libjpeg.so`,
      '-DWITH_PNG=ON',
      '-DBUILD_PNG=OFF',
      `-DPNG_PNG_INCLUDE_DIR=${sysInc}`,
      `-DPNG_LIBRARY=${sysLib}/libpng16.so`,
      '-DWITH_TIFF=ON',
      '-DBUILD_TIFF=OFF',
      `-DTIFF_INCLUDE_DIR=${sysInc}`,
      `-DTIFF_LIBRARY=${sysLib}/libtiff.so`,
      '-DWITH_WEBP=ON',
      '-DBUILD_WEBP=OFF',
      `-DWEBP_INCLUDE_DIR=${sysInc}`,
      `-DWEBP_LIBRARY=${sysLib}/libwebp.so`,
      '-DWITH_OPENJPEG=ON',
      '-DBUILD_OPENJPEG=OFF',
      `-DOPENJPEG_INCLUDE_DIR=${sysInc}/openjpeg-2.5`,
      `-DOPENJPEG_LIBRARY=${sysLib}/libopenjp2.so`,
      `-DOpenJPEG_DIR=${sysLib}`,
      '-DBUILD_opencv_python2=OFF',
      '-DBUILD_opencv_python3=ON',
      '-DBUILD_opencv_python_bindings_generator=ON',
      `-DPYTHON_DEFAULT_EXECUTABLE=${pythonHost}`,
      `-DPYTHON3_EXECUTABLE=${pythonHost}`,
      `-DPYTHON_INCLUDE_DIR=${pyInclude}`,
      `-DPYTHON3_INCLUDE_DIR=${pyInclude}`,
      `-DPYTHON3_INCLUDE_PATH=${pyInclude}`,
      `-DPYTHON_LIBRARY=${pyLib}`,
      `-DPYTHON3_LIBRARY=${pyLib}`,
      `-DPYTHON3_LIBRARIES=${pyLib}`,
      `-DPYTHON3_NUMPY_INCLUDE_DIRS=${npInclude}`,
      '-DPYTHON3_NUMPY_VERSION=2.5.5',
      '-DHAVE_opencv_python3=ON',
      '-DOPENCV_PYTHON_SKIP_DETECTION=OFF',
      `-DPYTHON3_PACKAGES_PATH=${installDir}/site-packages`,
      `-DOPENCV_PYTHON3_INSTALL_PATH=${installDir}/site-packages`,
      '-DOPENCV_PYTHON3_EXTENSION_MODULE_SUFFIX=.cpython-314-aarch64-linux-musl.so',
      '-DPYTHON3_CVPY_SUFFIX=.cpython-314-aarch64-linux-musl.so',
      '-DPYTHON3_VERSION_STRING=3.14',
      '-DPYTHON3_VERSION_MAJOR=3',
      '-DPYTHON3_VERSION_MINOR=14',
      '-DCV_ENABLE_INTRINSICS=ON',
      '-DCPU_DISPATCH=',
    ]

    console.log('Configuring OpenCV with CMake...')
    execFileSync('cmake', cmakeArgs, { stdio: 'inherit' })

    console.log(`Compiling opencv_python3 across ${cpus().length} cores...`)
    execFileSync('cmake', ['--build', buildDir, '--target', 'opencv_python3', '-j', String(cpus().length)], { stdio: 'inherit' })
    execFileSync('cmake', ['--install', buildDir, '--component', 'python'], { stdio: 'inherit' })

    // 4. Stage usr/lib/python3.14/site-packages/cv2 + dist-info metadata.
    const siteDest = join(stageDir, 'usr/lib/python3.14/site-packages')
    mkdirSync(siteDest, { recursive: true })
    const builtCv2 = join(installDir, 'site-packages/cv2')
    if (!existsSync(builtCv2)) throw new Error(`Missing installed cv2 package at ${builtCv2}`)
    const stagedCv2 = join(siteDest, 'cv2')
    cpSync(builtCv2, stagedCv2, { recursive: true })

    // Ensure loader configs are relocatable (no build-host absolute paths baked in).
    writeFileSync(join(stagedCv2, 'config.py'), [
      'import os',
      'BINARIES_PATHS = [',
      "    os.path.join(LOADER_DIR, 'python-3.14')",
      '] + BINARIES_PATHS',
      '',
    ].join('\n'))
    writeFileSync(join(stagedCv2, 'config-3.14.py'), [
      'PYTHON_EXTENSIONS_PATHS = [',
      "    os.path.join(LOADER_DIR, 'python-3.14')",
      '] + PYTHON_EXTENSIONS_PATHS',
      '',
    ].join('\n'))

    const distInfo = join(siteDest, `opencv_python_headless-${OPENCV_VERSION}.dist-info`)
    mkdirSync(distInfo, { recursive: true })
    writeFileSync(join(distInfo, 'METADATA'), [
      'Metadata-Version: 2.1',
      'Name: opencv-python-headless',
      `Version: ${OPENCV_VERSION}`,
      'Summary: Headless OpenCV Python bindings for DSH Anywhere Alpine Linux VM.',
      'Requires-Dist: numpy',
      '',
    ].join('\n'))
    writeFileSync(join(distInfo, 'INSTALLER'), 'dsh-browser\n')
    writeFileSync(join(distInfo, 'RECORD'), '')

    const stagedOut = join(work, 'opencv.tar.gz')
    execFileSync('tar', ['-czf', stagedOut, '-C', stageDir, 'usr/lib/python3.14/site-packages/cv2', `usr/lib/python3.14/site-packages/opencv_python_headless-${OPENCV_VERSION}.dist-info`], {
      env: { ...process.env, COPYFILE_DISABLE: '1' },
    })
    renameSync(stagedOut, outPath)
    const finalBytes = readFileSync(outPath)
    console.log(`Built ${outPath} (${(finalBytes.byteLength / 1048576).toFixed(2)} MB, sha256 ${sha256(finalBytes).slice(0, 16)})`)
    return outPath
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

export async function ensureOpencvPrebuild(projectRoot: string): Promise<string> {
  const outPath = join(projectRoot, 'prebuilds/opencv.tar.gz')
  if (existsSync(outPath)) return outPath
  return await buildOpencvPrebuild(projectRoot)
}

if (fileURLToPath(import.meta.url) === process.argv[1]) {
  const projectRoot = resolve(import.meta.dirname, '..')
  await buildOpencvPrebuild(projectRoot)
}
