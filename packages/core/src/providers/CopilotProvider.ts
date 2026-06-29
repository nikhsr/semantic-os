import OpenAI from 'openai'
import type { LLMProvider, LLMResponse, CallOptions } from './BaseProvider.js'
import type { Message } from '../types.js'

// GitHub Copilot exposes an OpenAI-compatible API
// Auth: Authorization: Bearer <GITHUB_TOKEN> (needs copilot-chat scope)
export class CopilotProvider implements LLMProvider {
  name = 'copilot' as const
  private client: OpenAI

  constructor(apiKey: string, baseUrl = 'https://api.githubcopilot.com') {
    this.client = new OpenAI({
      apiKey,
      baseURL: baseUrl,
    })
  }

  async chat(messages: Message[], model: string, opts: CallOptions = {}): Promise<LLMResponse> {
    const systemPrompt = opts.systemPrompt ?? 'You are a helpful assistant.'
    const allMessages: OpenAI.Chat.ChatCompletionMessageParam[] = [
      { role: 'system', content: systemPrompt },
      ...messages
        .filter(m => m.role !== 'system')
        .map(m => ({ role: m.role as 'user' | 'assistant', content: m.content })),
    ]

    const response = await this.client.chat.completions.create({
      model,
      max_tokens: opts.maxTokens ?? 2048,
      messages: allMessages,
    })

    return {
      content: response.choices[0].message.content ?? '',
      inputTokens: response.usage?.prompt_tokens ?? 0,
      outputTokens: response.usage?.completion_tokens ?? 0,
      model,
    }
  }
}
