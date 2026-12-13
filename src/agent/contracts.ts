export type ProviderId = 'hosted' | 'opencode-go'
export type Model = {
  id: string
  name: string
  contextWindow: number
  maxOutputTokens: number
  maxInputTokens?: number
  efforts: string[]
  goBase?: string
  family?: 'chat' | 'responses' | 'messages'
  maxSubagents?: number
  lowBalance?: number
}
export type Message = { role: 'system' | 'user' | 'assistant'; content: string }
export type Turn = {
  taskId: string
  sessionId?: string
  projectId: string
  projectLabel: string
  operation: string
  subagent?: string
  messages: Message[]
  maxOutputTokens: number
  budgetCredits?: number
}
export type Result = { text: string; inputTokens: number; outputTokens: number; credits: number; balance?: number }
