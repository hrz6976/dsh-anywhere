/**
 * Vitest unit & VM integration tests for the modular Ephemeral Office (`dsoffice` / `soffice`) bridge:
 * - Guest CLI `dsoffice capabilities|convert|recalculate|render` and `soffice --headless --convert-to`
 * - Generates real `.docx` and formula `.xlsx` files via Python in the lazy `python-extra.<hash>.erofs` layer
 * - Verifies PDF output headers & extracted text via `pdftotext`
 * - Verifies sandbox write protection (`EROFS`) and idle Worker auto-termination (`0 B` idle RAM)
 * - Runs full single-threaded WASM `recalculate` & `renderImages` assertions when `soffice.wasm` is staged
 */
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { WorkerKernel } from 'unkernel/web'
import type { DistroManifest } from '../../src/shared/protocol.ts'
import {
  createOfficeCommands,
  isOfficeWorkerAlive,
  runOfficeWorker,
  terminateOfficeWorker,
} from '../../src/worker/modules/office/index.ts'
import { MOUNT_PYTHON_LAYER_SNIPPET } from '../../src/worker/modules/python/index.ts'
import { GuestFsClient } from '../../src/worker/vm/fs-client.ts'

const ROOT = resolve(import.meta.dirname, '../..')
const manifest = JSON.parse(readFileSync(join(ROOT, 'dist/vm/distro-manifest.json'), 'utf8')) as DistroManifest
const LO_DIST_DIR = manifest.libreoffice?.base
  ? join(ROOT, 'dist/distros', manifest.libreoffice.base)
  : ''
const LO_CACHE_DIR = join(ROOT, 'node_modules/.cache/dsh-vm/libreoffice-wasm')
const HAS_LO_WASM = (LO_DIST_DIR !== '' && existsSync(join(LO_DIST_DIR, 'prebuilds.json')))
  || existsSync(join(LO_CACHE_DIR, 'prebuilds.json'))
const OFFICE_WASM_URL = existsSync(join(LO_CACHE_DIR, 'prebuilds.json'))
  ? pathToFileURL(`${LO_CACHE_DIR}/`).href
  : LO_DIST_DIR !== '' && existsSync(join(LO_DIST_DIR, 'prebuilds.json'))
    ? pathToFileURL(`${LO_DIST_DIR.replace(/\/+$/, '')}/`).href
    : ''

describe('Modular Ephemeral Office sub-Worker & dsoffice / soffice guest CLI bridge', () => {
  let vm: { exec: WorkerKernel['exec']; stop: () => Promise<void> }
  let fsClient: GuestFsClient | null = null

  beforeAll(async () => {
    const { createKernel, openDisk } = await import('unkernel/node')
    const corePath = resolve(join(ROOT, 'dist/dsh-browser'), manifest.core)
    const pyPath = join(ROOT, 'dist/distros', manifest.pythonExtra)
    const wasmModule = await WebAssembly.compile(readFileSync(join(ROOT, 'dist/vm/unkernel.wasm')))
    const pyDisk = await openDisk(pyPath, { readOnly: true })
    const kernel = await createKernel({
      kernel: wasmModule,
      cpus: 1,
      memoryMiB: 512,
      distro: corePath,
      disks: [pyDisk],
      commands: createOfficeCommands({
        getFsClient: async () => {
          if (fsClient !== null) return fsClient
          fsClient = await GuestFsClient.spawn(kernel as unknown as WorkerKernel)
          return fsClient
        },
        getWasmBaseUrl: () => OFFICE_WASM_URL,
      }),
      log: () => {},
      onOutput: () => {},
    })
    const init = await kernel.exec(
      'sh',
      ['-euc', `${MOUNT_PYTHON_LAYER_SNIPPET}\nmkdir -p /workspaces/default /dsh/home/attachments /tmp/dsh-guest`],
      { user: 'root' },
    )
    expect(init.exitCode, init.stderr).toBe(0)
    vm = kernel as unknown as typeof vm
  })

  afterAll(async () => {
    await terminateOfficeWorker()
    if (fsClient !== null) await fsClient.close()
    await vm.stop()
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

    const pdfHead = await fsClient!.read('/workspaces/default/report.pdf', { offset: 0, length: 5 })
    expect(new TextDecoder().decode(pdfHead.bytes)).toBe('%PDF-')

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
    const sofficePdf = await fsClient!.read('/workspaces/default/out/report.pdf', { offset: 0, length: 5 })
    expect(new TextDecoder().decode(sofficePdf.bytes)).toBe('%PDF-')

    // 5. Rejects writes to `/dsh/home/attachments` (`EROFS`) and falls back to `reamkit` when WASM URL is empty
    const reamFallback = await runOfficeWorker(
      { op: 'discover', wasmBaseUrl: '' },
      { idleMs: 120 },
    )
    expect(reamFallback.backend).toBe('reamkit')
    expect(isOfficeWorkerAlive()).toBe(true)

    const denied = await vm.exec(
      'dsoffice',
      ['convert', '--input', 'report.docx', '--output', '/dsh/home/attachments/nope.pdf'],
      { user: 'root', cwd: '/workspaces/default' },
    )
    expect(denied.exitCode).toBe(1)
    expect(denied.stderr).toContain('EROFS')

    // 6. Auto-terminates Office Worker after idleMs
    await runOfficeWorker({ op: 'discover', wasmBaseUrl: OFFICE_WASM_URL }, { idleMs: 120 })
    expect(isOfficeWorkerAlive()).toBe(true)
    await new Promise(r => setTimeout(r, 220))
    expect(isOfficeWorkerAlive()).toBe(false)
  })

  it.runIf(HAS_LO_WASM)('runs single-threaded LibreOffice WASM formula recalculation and direct PNG rendering without SharedArrayBuffer', async () => {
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
    const pngMagic = await fsClient!.read(renderManifest.images[0]!.path, { offset: 0, length: 8 })
    expect(Array.from(pngMagic.bytes)).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  })

  it.runIf(HAS_LO_WASM)('maps Calibri/Times/微软雅黑/宋体/楷体 to metric-compatible & CJK fonts in PDF and renders Chinese glyphs to PNG', async () => {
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

