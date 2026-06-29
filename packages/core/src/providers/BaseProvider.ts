import type { Message } from '../types.js'

export interface LLMResponse {
  content: string
  inputTokens: number
  outputTokens: number
  model: string
}

export interface CallOptions {
  maxTokens?: number
  temperature?: number
  systemPrompt?: string
}

export interface LLMProvider {
  name: 'anthropic' | 'copilot'
  chat(messages: Message[], model: string, opts?: CallOptions): Promise<LLMResponse>
}
