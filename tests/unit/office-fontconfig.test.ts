import { expect, it } from 'vitest'
import { fontsConfXml } from '../../src/worker/modules/office/fontconfig.ts'
import { readTarGzArchive } from '../../src/worker/vm/tar-gz.ts'

it('keeps guest font substitutions in sync with Office', async () => {
  const archive = new URL('../../prebuilds/poppler-utils.tar.gz', import.meta.url)
  const path = 'etc/fonts/local.conf'
  const files = await readTarGzArchive(archive.href, undefined, name => name === path)
  expect(new TextDecoder().decode(files?.get(path))).toBe(
    fontsConfXml('/usr/share/fonts/dsh', '/usr/lib/fontconfig/cache') + '\n',
  )
})
