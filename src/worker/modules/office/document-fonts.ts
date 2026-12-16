import { Unzip, UnzipInflate } from 'fflate'
import type { RuntimeFonts } from '../../../shared/protocol.ts'
import { NORMALIZED_SUBSTITUTIONS, normalizeFontKey } from './fontconfig.ts'

type Face = RuntimeFonts['faces'][number]
const base = (face: Face) => !face.asset
const all = () => true

// PDFium scans its font directory during initialization. CID fonts and
// compressed or encrypted dictionaries can hide the required fallback face.
function pdfNeedsCjk(bytes: Uint8Array) {
  const decoder = new TextDecoder('latin1')
  for (let pos = 0; pos < bytes.length; pos += 65536) {
    const chunk = decoder.decode(bytes.subarray(Math.max(0, pos - 32), pos + 65536))
    if (/\/(?:Type0|CIDFont|Identity-|UniGB|UniCNS|UniJIS|UniKS|ObjStm|Encrypt|SimSun|SimHei|KaiTi|MicrosoftYaHei)/i.test(chunk)) return true
  }
  return false
}

// LOK calls the resolver synchronously. Inspect text and styles before entering
// Wasm, skipping embedded media and unused font tables in document templates.
export function selectOfficeFonts(extension: string, bytes: Uint8Array): (face: Face) => boolean {
  if (extension === 'pdf') return pdfNeedsCjk(bytes) ? all : base
  if (!['docx', 'pptx', 'xlsx', 'odt', 'odp', 'ods'].includes(extension)) return all

  let sawXml = false
  let cjk = false
  let bold = false
  let scanned = 0
  const families = new Set<string>()
  const zip = new Unzip(file => {
    if (!/\.xml$/i.test(file.name) || /(?:^|\/)(?:theme|fontTable\.xml|docProps)(?:\/|$)/i.test(file.name)) return
    const decoder = new TextDecoder()
    let tail = ''
    file.ondata = (err, chunk, final) => {
      if (err) throw err
      scanned += chunk.length
      if (scanned > 32 * 1024 * 1024 || chunk.includes(0)) throw Error('Uncertain document font coverage')
      sawXml = true
      const text = tail + decoder.decode(chunk, { stream: !final })
      tail = text.slice(-128)
      cjk ||= /[\u2e80-\u9fff\uac00-\ud7af\uf900-\ufaff\uff00-\uffef\u{20000}-\u{2fa1f}]|&#(?:x[0-9a-f]{4,}|\d{5,});/iu.test(text)
      bold ||= /<(?:w:)?b[\s/>]|\b(?:b|font-weight)=["'](?:1|true|bold|[7-9]00)["']/i.test(text)
      for (const match of text.matchAll(/(?:eastAsia|ascii|hAnsi|typeface|font-name|font-family|(?:<name\s+val))=["']([^"']{1,80})["']/gi)) {
        const family = NORMALIZED_SUBSTITUTIONS.get(normalizeFontKey(match[1]))
        if (family === 'Noto Sans SC' || family === 'Noto Serif SC' || family === 'LXGW WenKai') families.add(family)
      }
    }
    file.start()
  })
  zip.register(UnzipInflate)
  try {
    for (let pos = 0; pos < bytes.length; pos += 4096) zip.push(bytes.subarray(pos, pos + 4096), pos + 4096 >= bytes.length)
  } catch {
    return all
  }
  if (!sawXml) return all
  if (!cjk) return base
  if (!families.size) families.add('Noto Sans SC')
  return face => base(face) || (families.has(face.family) && (bold || !face.name.includes('-Bold')))
}
