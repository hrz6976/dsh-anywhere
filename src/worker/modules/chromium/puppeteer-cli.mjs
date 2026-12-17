import { writeFileSync } from 'node:fs'

// yargs still handles Puppeteer's argument parsing, validation and help.
// Linux has installed the only supported browser before this CLI runs.
export function managedBrowser(command, args) {
  const browser = 'chrome-headless-shell'
  const buildId = process.env.CHROMIUM_VERSION
  const platform = 'linux_arm'
  const path = '/usr/bin/chromium-headless-shell'
  if (args.browser && (!['chrome', 'chromium', browser].includes(args.browser.name)
    || !['pinned', 'latest', buildId].includes(args.browser.buildId)))
    throw Error('Only the packaged ' + browser + '@' + buildId + ' is available')
  if (args.platform && args.platform !== platform) throw Error('Only ' + platform + ' is available')
  if (command === 'launch') {
    if (args.detached) throw Error('Detached launch is unavailable')
    writeFileSync(new URL('launch.json', import.meta.url), JSON.stringify(args['--'] ?? []))
  } else if (command === 'install') {
    const fields = { browser, buildId, platform, path }
    console.log(args.format.replace(/{{(browser|buildId|platform|path)}}/g, (_, name) => fields[name]))
  } else if (command === 'list') {
    console.log(browser + '@' + buildId + ' (' + platform + ') ' + path)
  } else {
    throw Error('The packaged Chromium cannot be cleared or bisected')
  }
}
