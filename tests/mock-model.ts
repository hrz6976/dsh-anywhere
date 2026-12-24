import type { Page } from '@playwright/test'

interface ToolResult { id: string; error: boolean; text: string }

// ── scripted Anthropic Messages SSE mock ─────────────────────────────────────
type MockBlock =
  | { type: 'text'; text: string }
  | { type: 'tool_use'; id: string; name: string; input: Record<string, unknown> }

function sse(blocks: MockBlock[], n: number, model: string): string {
  const ev = (type: string, data: Record<string, unknown>) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`
  let body = ev('message_start', { message: { id: `m${String(n)}`, type: 'message', role: 'assistant', model, content: [], stop_reason: null, usage: { input_tokens: 5, output_tokens: 0 } } })
  blocks.forEach((b, index) => {
    const start = b.type === 'text' ? { type: 'text', text: '' } : { type: 'tool_use', id: b.id, name: b.name, input: {} }
    body += ev('content_block_start', { index, content_block: start })
    body += ev('content_block_delta', { index, delta: b.type === 'text' ? { type: 'text_delta', text: b.text } : { type: 'input_json_delta', partial_json: JSON.stringify(b.input) } })
    body += ev('content_block_stop', { index })
  })
  body += ev('message_delta', { delta: { stop_reason: blocks.some(b => b.type === 'tool_use') ? 'tool_use' : 'end_turn' }, usage: { output_tokens: 4 } })
  return body + ev('message_stop', {})
}

export async function mockModel(page: Page, script: MockBlock[][], tools?: string[][]): Promise<ToolResult[]> {
  const toolResults: ToolResult[] = []
  let n = 0
  await page.route('https://api.deepseek.com/**', async (route) => {
    const url = route.request().url()
    if (url.endsWith('/models')) return route.fulfill({ json: {
      object: 'list',
      data: ['deepseek-flash', 'deepseek-v4-pro'].map(id => ({
        id, name: id, object: 'model', owned_by: 'deepseek',
        input_modalities: id === 'deepseek-flash' ? ['text', 'image'] : ['text'],
        output_modalities: ['text'], api_capabilities: { anthropic_messages: {} },
      })),
    } })
    if (!url.includes('/messages')) return route.fulfill({ json: {} })
    const req = JSON.parse(route.request().postData() ?? '{}') as {
      model: string
      tools?: { name: string }[]
      messages?: Array<{ content?: Array<{ type: string; tool_use_id?: string; is_error?: boolean; content?: Array<{ text: string }> }> }>
    }
    if (!req.tools?.length) return route.fulfill({ headers: { 'content-type': 'text/event-stream' }, body: sse([{ type: 'text', text: 'Title' }], 0, req.model) })
    tools?.push(req.tools.map(tool => tool.name))
    for (const part of req.messages?.at(-1)?.content ?? []) {
      if (part.type === 'tool_result') {
        toolResults.push({ id: part.tool_use_id ?? '', error: part.is_error === true, text: part.content?.map(c => c.text).join('') ?? '' })
      }
    }
    const step = script[Math.min(n, script.length - 1)]!
    n += 1
    return route.fulfill({ headers: { 'content-type': 'text/event-stream' }, body: sse(step, n, req.model) })
  })
  return toolResults
}
