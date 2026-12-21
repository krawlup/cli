export const supersededTool = 'New instructions received. The pending action did not run.'

export type ProviderId = 'hosted' | 'opencode-go'
export type Model = {
  id: string
  name: string
  contextWindow: number
  maxOutputTokens: number
  streamTurns?: boolean
  maxInputTokens?: number
  efforts: string[]
  goBase?: string
  family?: 'chat' | 'responses' | 'messages'
  maxSubagents?: number
  lowBalance?: number
  minimumFixCredits?: number
  dailyRemaining?: number | null
  taskLimit?: number | null
}
export type Message = { role: 'system' | 'user' | 'assistant'; content: string }
export type LookupTool = 'list' | 'read' | 'search' | 'diff'
export type Turn = {
  taskId: string
  sessionId?: string
  projectId: string
  projectLabel: string
  operation: string
  routineFollowup?: true
  recovery?: true
  firstLookup?: true
  lookupOrder?: LookupTool
  subagent?: string
  messages: Message[]
  maxOutputTokens: number
  budgetCredits?: number
}
export type ForgeTiming = { workerMs?: number; queueMs: number; providerMs: number; firstOutputMs: number; cacheReadTokens: number; effort: string; effortSource?: 'configured' | 'recovery' | 'router' | 'rules' | 'provider'; lookupOrder?: LookupTool }
export type Result = { timing?: ForgeTiming; text: string; inputTokens: number; outputTokens: number; credits: number; balance?: number }
