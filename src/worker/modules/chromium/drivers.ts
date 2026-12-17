import { buildSync } from 'esbuild'
import { copyFileSync, cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { chromiumCommands } from './index.ts'

function patch(file: string, from: string, to: string, count = 1) {
  const source = readFileSync(file, 'utf8')
  if (source.split(from).length !== count + 1) throw Error('Unexpected upstream code in ' + file + ': ' + from)
  writeFileSync(file, source.replaceAll(from, () => to))
}

export function buildDrivers(tmp: string, stage: string) {
  // Playwright Python passes its CLI path first. Use the staged CLI from the same release.
  const driver = join(stage, 'py/playwright/driver')
  mkdirSync(driver, { recursive: true })
  writeFileSync(join(driver, 'node'), '#!/bin/sh\nshift\nexec python3 /run/dsh-tools/chromium/launch.py playwright "$@"\n', { mode: 0o755 })
  for (const command of chromiumCommands) {
    const launcher = '#!/bin/sh\nexec python3 /run/dsh-tools/chromium/launch.py "${0##*/}" "$@"\n'
    writeFileSync(join(stage, 'usr/bin', command), launcher, { mode: 0o755 })
  }

  const modules = join(tmp, 'node_modules')
  const drivers = join(stage, 'drivers')
  mkdirSync(drivers, { recursive: true })
  for (const file of ['launch.py', 'bridge.py']) copyFileSync(join(import.meta.dirname, file), join(stage, file))
  for (const file of ['edge.cjs', 'playwright-cli.cjs']) copyFileSync(join(import.meta.dirname, file), join(drivers, file))
  buildSync({
    entryPoints: [join(import.meta.dirname, 'puppeteer.mjs')], outfile: join(drivers, 'puppeteer.cjs'),
    nodePaths: [modules], external: ['./edge.cjs'], platform: 'node', target: 'node22', format: 'cjs', bundle: true, minify: true,
  })

  const core = join(drivers, 'playwright-core')
  for (const file of ['package.json', 'browsers.json', 'index.js', 'index.mjs', 'cli.js', 'LICENSE',
    'lib/bootstrap.js', 'lib/coreBundle.js', 'lib/utilsBundle.js', 'lib/utilsBundle.js.LICENSE',
    'lib/tools/cli-client/help.json']) {
    cpSync(join(modules, 'playwright-core', file), join(core, file))
  }
  const helpFile = join(core, 'lib/tools/cli-client/help.json')
  const help = JSON.parse(readFileSync(helpFile, 'utf8'))
  help.global = [
    'Each invocation has a fresh headless Chromium. Use run-code for multi-step actions.',
    ...['run-code', 'eval', 'screenshot', 'snapshot'].map(name => help.commands[name].help.split('\n')[0]),
    'playwright-cli run-code \'async page => { await page.goto("https://example.com"); await page.screenshot({path:"page.png"}); return page.title() }\'',
    'Use node --import playwright script.mjs or python3 script.py for longer scripts.',
  ].join('\n')
  writeFileSync(helpFile, JSON.stringify(help))
  // Both language bindings use Playwright's own CDP connection and driver.
  const bundle = join(core, 'lib/coreBundle.js')
  // Edge.js can keep executing after process.exit(). Stop the parser at
  // --version and --help, preserving Commander's nonzero status on errors.
  patch(join(core, 'cli.js'), 'program.parse(process.argv);', `program.exitOverride();
try {
  program.parse(process.argv);
} catch (error) {
  if (error.exitCode === undefined) throw error;
  process.exitCode = error.exitCode;
}`)
  const cliExit = '(0, import_bootstrap4.processExit)(0);'
  patch(bundle, cliExit, 'return ' + cliExit, 2)
  const launch = 'async launch(progress2, options, protocolLogger) {'
  patch(bundle, launch, launch + `
        if (this._name !== 'chromium' || options.headless === false)
          throw Error('Only headless Chromium is available');
        return this.connectOverCDP(progress2, { ...options, transport: require('../../edge.cjs').connect() });`)
  patch(bundle, 'const transport = new PipeTransport(process.stdout, process.stdin);',
    "const transport = require('../../edge.cjs').driver;")
  patch(bundle, 'validateArgs(args, command, output);', `validateArgs(args, command, output);
  return require('../../playwright-cli.cjs').run(args, output, parseCliCommand);`)

  const cli = join(modules, '@puppeteer/browsers/lib/CLI.js')
  copyFileSync(join(import.meta.dirname, 'puppeteer-cli.mjs'), join(cli, '../managed.mjs'))
  patch(cli, 'default: detectBrowserPlatform(),', 'default: BrowserPlatform.LINUX_ARM,')
  for (const [command, firstLine] of [
    ['install', 'if (this.#pinnedBrowsers && !args.browser) {'],
    ['launch', "const extraArgs = args['--']?.filter(arg => {"],
    ['clear', 'const cacheDir = args.path ?? this.#cachePath;\n            const rl ='],
    ['list', 'const cacheDir = args.path ?? this.#cachePath;\n            const cache ='],
    ['bisect', "const isScript = args.path.endsWith('.mjs') ||"],
  ] as const) {
    const start = '}, async (args) => {\n            '
    patch(cli, start + firstLine, start + `return (await import('./managed.mjs')).managedBrowser('${command}', args);\n            ` + firstLine)
  }
  buildSync({
    entryPoints: [join(modules, 'puppeteer/lib/puppeteer/node/cli.js')], outfile: join(stage, 'cli.mjs'),
    platform: 'node', target: 'node22', format: 'esm', bundle: true, minify: true,
    banner: { js: 'import {createRequire} from "node:module";const require=createRequire(import.meta.url);' },
  })
}
