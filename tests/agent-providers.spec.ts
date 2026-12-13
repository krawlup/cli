import { describe, expect, it } from 'vitest'
import { goBase, goModels, goRequest, readGoStream } from '../src/agent/providers.js'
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
        'data: {"choices":[{"delta":{"reasoning_content":"private"}}]}\n\ndata: {"choices":[{"delta":{"content":"hello"}}]}\n\ndata: {"usage":{"prompt_tokens":27,"completion_tokens":10}}\n\ndata: [DONE]\n',
      ),
      () => {},
    )
    expect(result).toEqual({ text: 'hello', inputTokens: 27, outputTokens: 10, credits: 0 })
    await expect(readGoStream(new Response('data: {"delta":{"text":"partial"}}\n'), () => {})).rejects.toThrow()
  })
})
