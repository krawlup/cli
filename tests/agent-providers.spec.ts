import { describe, expect, it } from 'vitest'
import { forgeUrl, goBase, goModels, goRequest, readGoStream } from '../src/agent/providers.js'
const sample = { id: 'test', limit: { context: 128000, output: 4000 }, type: 'chat' }
const tools = { supported: true }
const reasoning = { supported: true, effort: ['low', 'medium'] }
const turn = {
  taskId: 'task',
  projectId: 'workspace',
  projectLabel: 'project',
  operation: 'ask',
  messages: [{ role: 'user' as const, content: 'hello' }],
  maxOutputTokens: 8000,
}
describe('Forge routes', () => {
  it('uses root-mounted routes on the agent origin and preserves custom overrides', () => {
    expect(forgeUrl('https://api.krawlup.com/', 'config')).toBe('https://agents.krawlup.com/agent/v1/config')
    expect(forgeUrl('https://krawlup.com/', 'config')).toBe('https://agents.krawlup.com/agent/v1/config')
    expect(forgeUrl('https://agents.krawlup.com', 'config')).toBe('https://agents.krawlup.com/agent/v1/config')
    expect(forgeUrl('http://localhost:3030/', 'config')).toBe('http://localhost:3030/api/agent/v1/config')
  })
})

describe('OpenCode Go', () => {
  it('reads model-specific efforts, rejects unsupported choices and limits output', () => {
    const list = goModels(
      [
        { ...sample, api: { responses: {} }, capabilities: { tools, reasoning } },
        { ...sample, id: 'bad', capabilities: { tools: { supported: false } } },
        { id: 'unknown' },
      ],
      {},
    )
    expect(list).toHaveLength(1)
    expect(list[0].contextWindow).toBe(128000)
    expect(goRequest(list[0], 'medium', turn)).toMatchObject({
      path: '/responses',
      body: { max_output_tokens: 4000, reasoning: { effort: 'medium' } },
    })
    expect(() => goRequest(list[0], 'high', turn)).toThrow()
  })
  it('uses metadata only from the Go catalog', () => {
    const model = {
      ...sample,
      capabilities: { tools, reasoning },
      api: { messages: { base_url: 'https://opencode.ai/inference/go/anthropic/v1' } },
    }
    const [m] = goModels([sample], { go: { models: { test: model } } })
    expect(m.goBase).toBe(model.api.messages.base_url)
    for (const value of [
      'https://other.example',
      'https://opencode.ai/inference/go/../custom/v1',
      'https://opencode.ai/inference/go/v1?url=evil',
    ])
      expect(goBase(value)).toBe('https://opencode.ai/inference/go/v1')
    expect(goRequest(m, 'low', turn).path).toBe('/messages')
    expect(goModels([sample], {})[0].efforts).toEqual([])
  })
  it('ignores private reasoning and counts usage from streaming events', async () => {
    const result = await readGoStream(
      new Response(
        'data: {"choices":[{"delta":{"reasoning_content":"private"}}]}\n\ndata: {"choices":[{"delta":{"content":"hello"},"finish_reason":"stop"}]}\n\ndata: {"usage":{"prompt_tokens":27,"completion_tokens":10}}\n\ndata: [DONE]\n',
      ),
      () => {},
    )
    expect(result).toEqual({ text: 'hello', inputTokens: 27, outputTokens: 10, credits: 0 })
    await expect(readGoStream(new Response('data: {"delta":{"text":"partial"}}\n'), () => {})).rejects.toThrow()
  })
  it('rejects output capped by either chat completions or Messages even if text was received', async () => {
    for (const terminal of [
      'data: {"choices":[{"finish_reason":"length"}]}\n\ndata: [DONE]\n',
      'data: {"type":"message_delta","delta":{"stop_reason":"max_tokens"}}\n\ndata: {"type":"message_stop"}\n',
    ]) {
      const body = new Response('data: {"delta":{"text":"partial"}}\n\n' + terminal)
      await expect(readGoStream(body, () => {})).rejects.toThrow('output limit')
    }
  })
})

const sse = (...events: unknown[]) => events.map(e => 'data: ' + JSON.stringify(e) + '\r\n\r\n').join('')
const chatText = {choices:[{delta:{content:'{"tool":"diff"}'}}]}

it.each([
  {choices:[{finish_reason:'content_filter'}]},
  {choices:[{finish_reason:'tool_calls'}]},
  {type:'message_delta',delta:{stop_reason:'refusal'}},
  {type:'response.completed',response:{status:'incomplete'}},
])('never returns a tool from an interrupted or filtered response %j', async event => {
  await expect(readGoStream(new Response(sse(chatText,event)+'data: [DONE]\n\n'), () => {})).rejects.toThrow()
})

it.each([
  [{choices:[{delta:{content:'café'}}]},{choices:[{finish_reason:'stop'}]}],
  [{type:'content_block_delta',delta:{type:'text_delta',text:'café'}},{type:'message_stop'}],
  [{type:'response.output_text.delta',delta:'café'},{type:'response.completed',response:{status:'completed'}}],
])('handles UTF-8 and CRLF split at every byte', async (delta, stop) => {
  const bytes = new TextEncoder().encode(sse(delta,stop))
  const response = new Response(new ReadableStream({
    start(c) { for (const b of bytes) c.enqueue(Uint8Array.of(b)); c.close() },
  }))
  const chunks: string[] = []
  expect((await readGoStream(response, chunk => chunks.push(chunk))).text).toBe('café')
  expect(chunks).toEqual(['café'])
  expect(response.body!.locked).toBe(false)
})

it('cancels a malformed stream and keeps the invalid payload out of diagnostics', async () => {
  let cancelled = false
  const res = new Response(new ReadableStream({
    start(c) { c.enqueue(new TextEncoder().encode('data: secret-private-text\n\n')) },
    cancel() { cancelled = true },
  }))
  await expect(readGoStream(res, () => {})).rejects.toThrow('invalid event')
  expect(cancelled).toBe(true)
  expect(res.body!.locked).toBe(false)
})

it.each(['responses','messages','chat'] as const)('requires a successful %s completion before returning tool text', async family => {
  const delta = family === 'responses' ? {type:'response.output_text.delta',delta:'tool'} :
    family === 'messages' ? {type:'content_block_delta',delta:{type:'text_delta',text:'tool'}} : chatText
  await expect(readGoStream(new Response(sse(delta)+'data: [DONE]\n\n'), () => {}, family)).rejects.toThrow()
})

it('captures trailing chat usage and releases a stream without waiting for the connection to close', async () => {
  let cancelled = false
  const payload = sse(chatText,{choices:[{finish_reason:'stop'}]}, {choices:[],usage:{prompt_tokens:12,completion_tokens:4}})+'data: [DONE]\n\n'
  const response = new Response(new ReadableStream({
    start(c) { c.enqueue(new TextEncoder().encode(payload)) },
    cancel() { cancelled = true },
  }))
  expect(await readGoStream(response, () => {}, 'chat')).toMatchObject({inputTokens:12,outputTokens:4})
  expect(cancelled).toBe(true)
})
