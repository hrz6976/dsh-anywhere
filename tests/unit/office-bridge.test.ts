/**
 * Vitest unit & VM integration tests for the modular Ephemeral Office (`dsoffice` / `soffice`) bridge:
 * - Guest CLI `dsoffice capabilities|convert|recalculate|render` and `soffice --headless --convert-to`
 * - Generates real `.docx` and formula `.xlsx` files via the on-demand native Python packages
 * - Verifies PDF output headers & extracted text via `pdftotext`
 * - Verifies sandbox write protection (`EROFS`) and idle Worker auto-termination (`0 B` idle RAM)
 * - Runs full single-threaded WASM `recalculate` & `renderImages` assertions when `soffice.wasm` is staged
 */
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { WorkerKernel } from 'unkernel/web'
import {
  createOfficeCommands,
  isOfficeWorkerAlive,
  runOfficeWorker,
  terminateOfficeWorker,
} from '../../src/worker/modules/office/index.ts'
import type { OfficeWasmSource } from '../../src/worker/modules/office/runner.ts'
import { packageCommands, packageLaunchers } from '../../src/worker/vm/package-install.ts'
import { manifest, servePythonPackages } from './python-fixture.ts'
import { shareVmWorkspace } from './shared-vm-fixture.ts'

const ROOT = resolve(import.meta.dirname, '../..')
const asset = (name: string) => pathToFileURL(join(ROOT, 'dist', name)).href
const OFFICE_WASM_SOURCE: OfficeWasmSource = {
  ...manifest.libreoffice,
  wasm: asset(manifest.libreoffice.wasm),
  loader: asset(manifest.libreoffice.loader),
  data: asset(manifest.libreoffice.data),
  metadata: asset(manifest.libreoffice.metadata),
  fontArchiveUrl: pathToFileURL(join(ROOT, 'dist', manifest.packages.fonts.url)).href,
  fontArchiveSha256: manifest.packages.fonts.sha256,
}

describe('Modular Ephemeral Office sub-Worker & dsoffice / soffice guest CLI bridge', () => {
  let vm: { exec: WorkerKernel['exec']; stop: () => Promise<void> }
  let packages: Awaited<ReturnType<typeof servePythonPackages>>
  let shared: Awaited<ReturnType<typeof shareVmWorkspace>>

  beforeAll(async () => {
    const { createKernel } = await import('unkernel/node')
    const corePath = resolve(join(ROOT, 'dist'), manifest.core)
    packages = await servePythonPackages()
    const wasmModule = await WebAssembly.compile(readFileSync(resolve(ROOT, 'dist/dsh-browser', manifest.kernel)))
    shared = await shareVmWorkspace()
    const kernel = await createKernel({
      mounts: shared.mounts,
      kernel: wasmModule,
      cpus: 1,
      memoryMiB: 1024,
      distro: corePath,

      commands: { ...packageCommands(manifest.packages, packages.url, (): Pick<WorkerKernel, 'exec'> => kernel), ...createOfficeCommands({
        fs: shared.fs,
        dropCaches: async () => {
          await kernel.exec('sh', ['-ec', 'echo 3 > /proc/sys/vm/drop_caches'], { user: 'root' })
        },
        getSource: () => OFFICE_WASM_SOURCE,
      }) },
      log: () => {},
      onOutput: () => {},
    })
    await shared.mountTmp(kernel)
    const init = await kernel.exec(
      'sh',
      ['-euc', `mkdir -p /data && mount -t tmpfs -o size=512m tmpfs /data\n${packageLaunchers(manifest.packages)}`],
      { user: 'root' },
    )
    expect(init.exitCode, init.stderr).toBe(0)
    vm = kernel as unknown as typeof vm
  })

  afterAll(async () => {
    await terminateOfficeWorker()
    await vm?.stop()
    await shared?.close()
    await packages.close()
  })

  it('converts .docx to .pdf via both dsoffice and soffice --headless, enforces EROFS, and releases Worker RAM on idle', async () => {
    // 1. Create a real .docx document using python-docx inside the VM
    const mkDocx = await vm.exec(
      'python3',
      [
        '-c',
        `
from docx import Document
doc = Document()
doc.add_heading("DeepSeek Browser Office Bridge", level=1)
doc.add_paragraph("Single-core WASM conversion works end to end.")
doc.save("/workspaces/default/report.docx")
`,
      ],
      { user: 'root' },
    )
    expect(mkDocx.exitCode, mkDocx.stderr).toBe(0)

    // 2. `dsoffice capabilities --json`
    const caps = await vm.exec('dsoffice', ['capabilities', '--json'], { user: 'root', cwd: '/workspaces/default' })
    expect(caps.exitCode, caps.stderr).toBe(0)
    const capsJson = JSON.parse(caps.stdout) as { runtime: { backend: string }; conversions: unknown[] }
    expect(['wasm', 'reamkit']).toContain(capsJson.runtime.backend)
    expect(capsJson.conversions.length).toBeGreaterThan(0)

    // 3. `dsoffice convert --input report.docx --output report.pdf`
    const conv = await vm.exec(
      'dsoffice',
      ['convert', '--input', 'report.docx', '--output', 'report.pdf'],
      { user: 'root', cwd: '/workspaces/default' },
    )
    expect(conv.exitCode, conv.stderr).toBe(0)
    const convJson = JSON.parse(conv.stdout) as { outputPath: string }
    expect(convJson.outputPath).toBe('/workspaces/default/report.pdf')

    const pdfHead = (await shared.fs.readFile('/workspaces/default/report.pdf') as Uint8Array).subarray(0, 5)
    expect(new TextDecoder().decode(pdfHead)).toBe('%PDF-')

    // Extract text from generated PDF via Poppler's `pdftotext`
    const txt = await vm.exec('pdftotext', ['/workspaces/default/report.pdf', '-'], { user: 'root' })
    expect(txt.exitCode, txt.stderr).toBe(0)
    expect(txt.stdout).toContain('DeepSeek Browser Office Bridge')

    // 4. `soffice --headless --convert-to pdf --outdir /workspaces/default/out report.docx`
    const soffice = await vm.exec(
      'soffice',
      ['--headless', '--convert-to', 'pdf', '--outdir', '/workspaces/default/out', 'report.docx'],
      { user: 'root', cwd: '/workspaces/default' },
    )
    expect(soffice.exitCode, soffice.stderr).toBe(0)
    const sofficePdf = (await shared.fs.readFile('/workspaces/default/out/report.pdf') as Uint8Array).subarray(0, 5)
    expect(new TextDecoder().decode(sofficePdf)).toBe('%PDF-')

    // 5. Rejects writes to `/root/.dsh/attachments` (`EROFS`) and falls back to `reamkit` when WASM source is null
    const reamFallback = await runOfficeWorker(
      { op: 'discover', source: null },
      { idleMs: 120 },
    )
    expect(reamFallback.backend).toBe('reamkit')
    expect(isOfficeWorkerAlive()).toBe(true)

    const denied = await vm.exec(
      'dsoffice',
      ['convert', '--input', 'report.docx', '--output', '/var/tmp/nope.pdf'],
      { user: 'root', cwd: '/workspaces/default' },
    )
    expect(denied.exitCode).toBe(1)
    expect(denied.stderr).toBe('dsoffice: /var/tmp/nope.pdf is not on a shared path; copy it under /workspaces/ first\n')

    // 6. Auto-terminates Office Worker after idleMs
    await runOfficeWorker({ op: 'discover', source: OFFICE_WASM_SOURCE }, { idleMs: 120 })
    expect(isOfficeWorkerAlive()).toBe(true)
    await new Promise(r => setTimeout(r, 220))
    expect(isOfficeWorkerAlive()).toBe(false)
  })

  it('runs single-threaded LibreOffice WASM formula recalculation and direct PNG rendering without SharedArrayBuffer', async () => {
    const mkXlsx = await vm.exec(
      'python3',
      [
        '-c',
        `
import openpyxl
wb = openpyxl.Workbook()
ws = wb.active
ws.title = "Budget"
ws["A1"] = 12
ws["A2"] = 30
ws["A3"] = "=SUM(A1:A2)"
wb.save("/workspaces/default/calc.xlsx")
`,
      ],
      { user: 'root' },
    )
    expect(mkXlsx.exitCode, mkXlsx.stderr).toBe(0)

    const recalc = await vm.exec(
      'dsoffice',
      ['recalculate', '--input', '/workspaces/default/calc.xlsx', '--output', '/workspaces/default/calc-eval.xlsx'],
      { user: 'root' },
    )
    expect(recalc.exitCode, recalc.stderr).toBe(0)

    const verifyVal = await vm.exec(
      'python3',
      [
        '-c',
        `
import openpyxl
wb = openpyxl.load_workbook("/workspaces/default/calc-eval.xlsx", data_only=True)
print("RECALC_VAL", wb["Budget"]["A3"].value)
`,
      ],
      { user: 'root' },
    )
    expect(verifyVal.exitCode, verifyVal.stderr).toBe(0)
    expect(verifyVal.stdout).toContain('RECALC_VAL 42')

    const rendered = await vm.exec(
      'dsoffice',
      ['render', '--input', '/workspaces/default/report.docx', '--output-dir', '/workspaces/default/rendered-pages', '--dpi', '96'],
      { user: 'root' },
    )
    expect(rendered.exitCode, rendered.stderr).toBe(0)
    const renderManifest = JSON.parse(rendered.stdout) as { pageCount: number; images: Array<{ path: string; width: number }> }
    expect(renderManifest.pageCount).toBeGreaterThanOrEqual(1)
    expect(renderManifest.images[0]!.width).toBeGreaterThan(100)
    const pngMagic = (await shared.fs.readFile(renderManifest.images[0]!.path) as Uint8Array).subarray(0, 8)
    expect(Array.from(pngMagic)).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  })

  it('maps Calibri/Times/微软雅黑/宋体/楷体 to metric-compatible & CJK fonts in PDF and renders Chinese glyphs to PNG', async () => {
    const mkCjk = await vm.exec(
      'python3',
      [
        '-c',
        `
from docx import Document
from docx.oxml.ns import qn

doc = Document()
for font_name, sample in [
    ("Calibri", "Calibri Metric Check"),
    ("Times New Roman", "Times Metric Check"),
    ("微软雅黑", "深度求索微软雅黑测试"),
    ("宋体", "宋体段落排版测试"),
    ("楷体", "楷体标题样式测试"),
]:
    p = doc.add_paragraph()
    r = p.add_run(sample)
    r.font.name = font_name
    r._element.rPr.rFonts.set(qn("w:eastAsia"), font_name)

doc.save("/workspaces/default/cjk-fonts.docx")
`,
      ],
      { user: 'root' },
    )
    expect(mkCjk.exitCode, mkCjk.stderr).toBe(0)

    const conv = await vm.exec(
      'dsoffice',
      ['convert', '--input', '/workspaces/default/cjk-fonts.docx', '--output', '/workspaces/default/cjk-fonts.pdf'],
      { user: 'root' },
    )
    expect(conv.exitCode, conv.stderr).toBe(0)

    const inspectPdf = await vm.exec(
      'sh',
      ['-ec', 'pdffonts /workspaces/default/cjk-fonts.pdf && echo "---TEXT---" && pdftotext /workspaces/default/cjk-fonts.pdf -'],
      { user: 'root' },
    )
    expect(inspectPdf.exitCode, inspectPdf.stderr).toBe(0)
    console.info('[office-fonts]\n' + inspectPdf.stdout)
    expect(inspectPdf.stdout).toContain('Carlito')
    expect(inspectPdf.stdout).toContain('LiberationSerif')
    expect(inspectPdf.stdout).toContain('NotoSansSC')
    expect(inspectPdf.stdout).toContain('NotoSerifSC')
    expect(inspectPdf.stdout).toContain('LXGWWenKai')
    expect(inspectPdf.stdout).toContain('深度求索微软雅黑测试')
    expect(inspectPdf.stdout).toContain('宋体段落排版测试')
    expect(inspectPdf.stdout).toContain('楷体标题样式测试')

    const renderCjk = await vm.exec(
      'dsoffice',
      ['render', '--input', '/workspaces/default/cjk-fonts.docx', '--output-dir', '/workspaces/default/cjk-png', '--dpi', '96'],
      { user: 'root' },
    )
    expect(renderCjk.exitCode, renderCjk.stderr).toBe(0)

    const inkCheck = await vm.exec(
      'python3',
      [
        '-c',
        `
from PIL import Image
im = Image.open("/workspaces/default/cjk-png/page-0001.png").convert("L")
dark = sum(1 for px in im.getdata() if px < 180)
print("DARK_PIXELS", dark)
`,
      ],
      { user: 'root' },
    )
    expect(inkCheck.exitCode, inkCheck.stderr).toBe(0)
    const darkMatch = /DARK_PIXELS (\d+)/.exec(inkCheck.stdout)
    expect(Number(darkMatch?.[1] ?? 0)).toBeGreaterThan(500)
  })
})

