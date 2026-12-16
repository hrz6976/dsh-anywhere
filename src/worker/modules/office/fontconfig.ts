export function normalizeFontKey(value: string): string {
  return value.normalize('NFKC').toLowerCase().replace(/[\s_\-'"()]/g, '')
}

const FONT_SUBSTITUTION_PAIRS: ReadonlyArray<readonly [readonly string[], string]> = [
  [['Calibri', 'Calibri Light', 'Aptos', 'Aptos Narrow', 'Aptos Display', 'Carlito'], 'Carlito'],
  [['Cambria', 'Cambria Math', 'Caladea'], 'Caladea'],
  [['Arial Narrow', 'Liberation Sans Narrow'], 'Liberation Sans Narrow'],
  [['Arial', 'Helvetica', 'Helvetica Neue', 'Segoe UI', 'Tahoma', 'Verdana', 'Liberation Sans'], 'Liberation Sans'],
  [['Times New Roman', 'Times', 'Georgia', 'Liberation Serif'], 'Liberation Serif'],
  [['Courier New', 'Courier', 'Consolas', 'Menlo', 'Monaco', 'Liberation Mono'], 'Liberation Mono'],
  [['Symbol', 'Wingdings', 'Wingdings 2', 'Wingdings 3', 'Webdings', 'OpenSymbol'], 'OpenSymbol'],
  [
    [
      '微软雅黑', 'Microsoft YaHei', 'Microsoft YaHei UI', 'Microsoft JhengHei', 'Microsoft JhengHei UI',
      '等线', 'DengXian', '等线 Light', 'DengXian Light',
      '黑体', 'SimHei', 'PingFang SC', '苹方-简', 'Heiti SC', 'STHeiti', '华文细黑', '华文黑体',
      'Source Han Sans SC', 'Noto Sans CJK SC', '思源黑体', 'Noto Sans SC',
    ],
    'Noto Sans SC',
  ],
  [
    [
      '宋体', 'SimSun', 'NSimSun', '新宋体', 'Songti SC', 'STSong', '华文宋体',
      '仿宋', 'FangSong', '仿宋_GB2312', 'FangSong_GB2312', 'STFangsong', '华文仿宋',
      'Source Han Serif SC', 'Noto Serif CJK SC', '思源宋体', 'Noto Serif SC',
    ],
    'Noto Serif SC',
  ],
  [
    ['楷体', 'KaiTi', '楷体_GB2312', 'KaiTi_GB2312', 'Kaiti SC', 'STKaiti', '华文楷体', '霞鹜文楷', 'LXGW WenKai'],
    'LXGW WenKai',
  ],
]

export const NORMALIZED_SUBSTITUTIONS: ReadonlyMap<string, string> = new Map(
  FONT_SUBSTITUTION_PAIRS.flatMap(([aliases, target]) => aliases.map(a => [normalizeFontKey(a), target] as const)),
)

function escapeXml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;')
}

export function profileXml(): string {
  const nodes: string[] = []
  const seen = new Set<string>()
  for (const [aliases, target] of FONT_SUBSTITUTION_PAIRS) {
    for (const alias of aliases) {
      const key = alias.toLowerCase()
      if (key === target.toLowerCase() || seen.has(key)) continue
      seen.add(key)
      nodes.push(
        `<node oor:name="${escapeXml(key)}" oor:op="replace">`
        + `<prop oor:name="ReplaceFont" oor:op="fuse"><value>${escapeXml(target)}</value></prop>`
        + `<prop oor:name="Always" oor:op="fuse"><value>true</value></prop>`
        + `<prop oor:name="OnScreenOnly" oor:op="fuse"><value>false</value></prop>`
        + `</node>`,
      )
    }
  }
  return `<?xml version="1.0" encoding="UTF-8"?><oor:items xmlns:oor="http://openoffice.org/2001/registry"><item oor:path="/org.openoffice.Office.Calc/Input"><prop oor:name="WarnActiveSheet" oor:op="fuse"><value>false</value></prop></item><item oor:path="/org.openoffice.VCL/FontSubstitutions/en">${nodes.join('')}</item></oor:items>\n`
}

export function fontsConfXml(fontDir = '/dsh-fonts', cacheDir = '/dsh/font-cache'): string {
  const rules: string[] = []
  for (const [aliases, target] of FONT_SUBSTITUTION_PAIRS) {
    for (const alias of aliases) {
      if (alias.toLowerCase() === target.toLowerCase()) continue
      rules.push(`<alias><family>${escapeXml(alias)}</family><accept><family>${escapeXml(target)}</family></accept></alias>`)
    }
  }
  rules.push(
    '<alias><family>sans-serif</family><accept><family>Liberation Sans</family><family>Carlito</family><family>DejaVu Sans</family><family>Noto Sans SC</family><family>OpenSymbol</family></accept></alias>',
    '<alias><family>serif</family><accept><family>Liberation Serif</family><family>Caladea</family><family>DejaVu Serif</family><family>Noto Serif SC</family><family>OpenSymbol</family></accept></alias>',
    '<alias><family>monospace</family><accept><family>Liberation Mono</family><family>DejaVu Sans Mono</family><family>Noto Sans SC</family><family>OpenSymbol</family></accept></alias>',
  )
  return `<?xml version="1.0"?><!DOCTYPE fontconfig SYSTEM "fonts.dtd"><fontconfig><dir>${fontDir}</dir><cachedir>${cacheDir}</cachedir>${rules.join('')}</fontconfig>`
}
