// Edge.js cannot spawn the CLI daemon or open its Unix socket. Run the
// official CLI parser and browser tools together in a single fresh session.
const { tools } = require('./playwright-core/lib/coreBundle')

exports.run = async (args, output, parseCliCommand) => {
  const commandName = args._[0]
  if (args.session || !['run-code', 'eval', 'screenshot', 'snapshot'].includes(commandName))
    throw Error('Use playwright-cli run-code for multi-step actions in a single headless session')
  const { raw, json } = args
  delete args.raw
  delete args.json
  const { toolName, toolParams } = parseCliCommand(args)
  const cwd = process.cwd()
  const config = await tools.resolveCLIConfigForCLI(process.env.TMPDIR, 'default', { browser: 'chromium' })
  const client = { cwd, clientName: 'playwright-cli' }
  const { browser } = await tools.createBrowserWithInfo(config, client, {})
  try {
    const context = await browser.newContext(config.browser.contextOptions)
    const backend = new tools.BrowserBackend(config, context, tools.browserTools, {})
    await backend.initialize(client)
    toolParams._meta = { cwd, commandName, raw: raw || json, json: !!json }
    const result = await backend.callTool(toolName, toolParams, new AbortController().signal)
    output.toolResult(result.content[0].text)
    if (result.isError) process.exitCode = 1
  } finally {
    await browser.close()
  }
}

tools.cliProgram().catch(error => {
  console.error(error.message)
  process.exit(1)
})
