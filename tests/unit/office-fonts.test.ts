import { strToU8, zipSync } from 'fflate'
import { expect, it } from 'vitest'
import { selectOfficeFonts } from '../../src/worker/modules/office/document-fonts.ts'
import { manifest } from './python-fixture.ts'

function cjk(extension: string, bytes: Uint8Array) {
  const select = selectOfficeFonts(extension, bytes)
  return manifest.fonts.faces.filter(face => face.asset && select(face)).map(face => face.name)
}

it('skips unused CJK theme declarations and selects named families including bold faces', () => {
  const doc = (xml: string) => zipSync({
    'word/theme/theme1.xml': strToU8('<a:font typeface="宋体"/>'),
    'word/document.xml': strToU8(xml),
  })
  expect(cjk('docx', doc('<w:t>Hello</w:t>'))).toEqual([])
  expect(cjk('docx', doc('<w:t>你好</w:t>'))).toEqual(['NotoSansSC-Regular.otf'])
  expect(cjk('docx', doc('<w:rFonts w:eastAsia="宋体"/><w:b/><w:t>你好</w:t>')))
    .toEqual(['NotoSerifSC-Regular.otf', 'NotoSerifSC-Bold.otf'])
  expect(cjk('docx', doc('<w:rFonts w:eastAsia="KaiTi"/><w:t>&#20320;</w:t>')))
    .toEqual(['LXGWWenKai-Regular.ttf'])
})

it('keeps CJK coverage for opaque formats and CID PDFs, skips it for simple PDFs', () => {
  expect(cjk('doc', new Uint8Array())).toHaveLength(5)
  expect(cjk('xlsx', Uint8Array.of(1, 2))).toHaveLength(5)
  expect(cjk('pdf', strToU8('%PDF-1.4\n<< /Subtype /Type1 /BaseFont /Helvetica >>'))).toEqual([])
  expect(cjk('pdf', strToU8('%PDF-1.6\n<< /Subtype /Type0 /Encoding /Identity-H >>'))).toHaveLength(5)
})
