/**
 * `pdftotext` as a just-bash custom command, on pdf.js (loaded from jsDelivr on first use).
 *
 *   pdftotext [-f N] [-l N] [-nopgbrk] [-layout] [-q] <file.pdf> [<out.txt> | -]
 *
 * Follows poppler's CLI where it matters: output defaults to `<file>.txt`, `-` writes to stdout and
 * pages are separated by form feeds unless `-nopgbrk`. Text comes out in reading order; `-layout` is
 * accepted but does not reproduce column positions.
 */
import { defineCommand } from 'just-bash/browser'

declare const __PDFJS_VERSION__: string
const PDFJS = `https://cdn.jsdelivr.net/npm/pdfjs-dist@${__PDFJS_VERSION__}/`

interface TextItem { str?: string; hasEOL?: boolean }
interface PdfjsModule {
  GlobalWorkerOptions: { workerSrc: string }
  getDocument(options: object): {
    promise: Promise<{ numPages: number; getPage(n: number): Promise<{ getTextContent(): Promise<{ items: TextItem[] }> }> }>
    destroy(): Promise<void>
  }
}

let pdfjsPromise: Promise<PdfjsModule> | undefined

/** Load pdf.js with its worker running in this thread (no cross-origin Worker needed). */
function loadPdfjs(): Promise<PdfjsModule> {
  pdfjsPromise ??= (async () => {
    const workerSrc = `${PDFJS}legacy/build/pdf.worker.min.mjs`
    const scope = globalThis as { pdfjsWorker?: unknown }
    if (scope.pdfjsWorker === undefined) {
      // In a Worker, pdf.js's worker module auto-attaches to `self` and posts a "ready" frame to the
      // page, which the harness tunnel rejects. Neutralize that one check and load it in-thread.
      const source = await (await fetch(workerSrc)).text()
      const patched = source.replace('"function"==typeof self.postMessage&&"onmessage"in self', 'false')
      if (patched === source) throw new Error('pdf.js worker auto-start check not found; update pdftotext.ts')
      const url = URL.createObjectURL(new Blob([patched], { type: 'text/javascript' }))
      try { scope.pdfjsWorker = await import(/* @vite-ignore */ url) } finally { URL.revokeObjectURL(url) }
    }
    const pdfjs = await import(/* @vite-ignore */ `${PDFJS}legacy/build/pdf.min.mjs`) as PdfjsModule
    pdfjs.GlobalWorkerOptions.workerSrc = workerSrc
    return pdfjs
  })()
  pdfjsPromise.catch(() => { pdfjsPromise = undefined })
  return pdfjsPromise
}

const USAGE = 'Usage: pdftotext [-f <first>] [-l <last>] [-nopgbrk] [-layout] [-q] <PDF-file> [<text-file> | -]\n'

export const pdftotextCommand = defineCommand('pdftotext', async (args, ctx) => {
  let first = 1
  let last = Number.POSITIVE_INFINITY
  let pageBreaks = true
  const files: string[] = []
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!
    if (arg === '-f') first = Number(args[++i])
    else if (arg === '-l') last = Number(args[++i])
    else if (arg === '-nopgbrk') pageBreaks = false
    else if (arg === '-layout' || arg === '-raw' || arg === '-q' || arg === '-nodiag') continue
    else if (arg === '-enc' || arg === '-eol' || arg === '-opw' || arg === '-upw') i += 1
    else if (arg === '-h' || arg === '-help' || arg === '--help') return { stdout: USAGE, stderr: '', exitCode: 0 }
    else if (arg === '-v') return { stdout: `pdftotext (pdf.js ${__PDFJS_VERSION__})\n`, stderr: '', exitCode: 0 }
    else files.push(arg)
  }
  const input = files[0]
  if (input === undefined || Number.isNaN(first) || Number.isNaN(last)) return { stdout: '', stderr: USAGE, exitCode: 99 }
  const inputPath = ctx.fs.resolvePath(ctx.cwd, input)
  const output = files[1] ?? inputPath.replace(/\.pdf$/i, '') + '.txt'

  let data: Uint8Array
  try { data = await ctx.fs.readFileBuffer(inputPath) } catch {
    return { stdout: '', stderr: `I/O Error: Couldn't open file '${input}': No such file or directory.\n`, exitCode: 1 }
  }
  try {
    const pdfjs = await loadPdfjs()
    const task = pdfjs.getDocument({
      data: data.slice(),
      isEvalSupported: false,
      disableFontFace: true,
      useSystemFonts: false,
      cMapUrl: `${PDFJS}cmaps/`,
      cMapPacked: true,
      standardFontDataUrl: `${PDFJS}standard_fonts/`,
    })
    const doc = await task.promise
    const pages: string[] = []
    for (let n = Math.max(1, first); n <= Math.min(doc.numPages, last); n += 1) {
      const content = await (await doc.getPage(n)).getTextContent()
      let text = ''
      for (const item of content.items) {
        if (typeof item.str === 'string') text += item.str
        if (item.hasEOL === true) text += '\n'
      }
      pages.push(text.endsWith('\n') ? text : `${text}\n`)
    }
    await task.destroy()
    const text = pages.join(pageBreaks ? '\f' : '') + (pageBreaks && pages.length > 0 ? '\f' : '')
    if (output === '-') return { stdout: text, stderr: '', exitCode: 0 }
    await ctx.fs.writeFile(ctx.fs.resolvePath(ctx.cwd, output), text)
    return { stdout: '', stderr: '', exitCode: 0 }
  } catch (error) {
    return { stdout: '', stderr: `Syntax Error: ${error instanceof Error ? error.message : String(error)}\n`, exitCode: 1 }
  }
})
