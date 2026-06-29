import Anthropic from '@anthropic-ai/sdk'
import type { LLMProvider, LLMResponse, CallOptions } from './BaseProvider.js'
import type { Message } from '../types.js'

export class AnthropicProvider implements LLMProvider {
  name = 'anthropic' as const
  private client: Anthropic

  constructor(apiKey: string, authToken?: string) {
    if (authToken) {
      // OAuth Bearer token — takes precedence over API key
      this.client = new Anthropic({ apiKey: 'oauth', defaultHeaders: { 'Authorization': `Bearer ${authToken}` } })
    } else {
      this.client = new Anthropic({ apiKey })
    }
  }

  async chat(messages: Message[], model: string, opts: CallOptions = {}): Promise<LLMResponse> {
    const systemPrompt = opts.systemPrompt ?? 'You are a helpful assistant.'
    const response = await this.client.messages.create({
      model,
      max_tokens: opts.maxTokens ?? 2048,
      system: systemPrompt,
      messages: messages
        .filter(m => m.role !== 'system')
        .map(m => ({ role: m.role as 'user' | 'assistant', content: m.content })),
    })

    const content = response.content[0]
    return {
      content: content.type === 'text' ? content.text : '',
      inputTokens: response.usage.input_tokens,
      outputTokens: response.usage.output_tokens,
      model,
    }
  }
}
