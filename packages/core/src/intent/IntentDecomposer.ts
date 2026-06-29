import type { IntentObject, Message, Domain } from '../types.js'
import type { LLMProvider } from '../providers/BaseProvider.js'
import { detectContentType } from '../content/ContentTypeDetector.js'

const HIGH_RISK_DOMAINS_DEFAULT = ['medical', 'legal', 'financial_advice', 'safety_critical']

const SYSTEM_PROMPT = `You are an intent classifier. Given a user query and recent conversation history, return a JSON object with these fields:
- domain: string (one of: finance, code, legal, medical, general, or a specific domain)
- complexity: number from 0 to 1 (0=simple lookup, 1=complex multi-step reasoning)
- riskLevel: "low" | "medium" | "high"
- knowledgeTypes: array of zero or more: "factual", "episodic", "procedural", "resource"
- temporalSensitivity: boolean (true if recency of information matters)
- conversationDependent: boolean (true if the query only makes sense in context of this conversation)

Return ONLY valid JSON, no explanation.`

export class IntentDecomposer {
  private provider: LLMProvider
  private fastModel: string
  private highRiskDomains: string[]

  constructor(provider: LLMProvider, fastModel: string, highRiskDomains = HIGH_RISK_DOMAINS_DEFAULT) {
    this.provider = provider
    this.fastModel = fastModel
    this.highRiskDomains = highRiskDomains
  }

  async decompose(query: string, history: Message[] = []): Promise<IntentObject> {
    const contentType = detectContentType(query)
    const recentHistory = history.slice(-3)
    const historyText = recentHistory
      .map(m => `${m.role}: ${m.content}`)
      .join('\n')

    const prompt = historyText
      ? `Recent conversation:\n${historyText}\n\nCurrent query: ${query}`
      : `Query: ${query}`

    try {
      const response = await this.provider.chat(
        [{ role: 'user', content: prompt }],
        this.fastModel,
        { systemPrompt: SYSTEM_PROMPT, maxTokens: 256 }
      )

      const raw = JSON.parse(response.content) as Partial<IntentObject>
      return this.validate(raw, query, contentType)
    } catch {
      // Fallback: safe defaults
      return this.fallback(query, contentType)
    }
  }

  private validate(raw: Partial<IntentObject>, query: string, contentType: IntentObject['contentType']): IntentObject {
    const domain = (raw.domain ?? 'general') as Domain
    return {
      domain,
      complexity: clamp(raw.complexity ?? 0.5, 0, 1),
      riskLevel: this.highRiskDomains.includes(domain)
        ? 'high'
        : (raw.riskLevel ?? 'low'),
      knowledgeTypes: raw.knowledgeTypes ?? ['factual'],
      temporalSensitivity: raw.temporalSensitivity ?? false,
      conversationDependent: raw.conversationDependent ?? false,
      contentType,
    }
  }

  private fallback(query: string, contentType: IntentObject['contentType']): IntentObject {
    const lower = query.toLowerCase()
    const isHighRisk = this.highRiskDomains.some(d => lower.includes(d))
    return {
      domain: 'general',
      complexity: 0.5,
      riskLevel: isHighRisk ? 'high' : 'low',
      knowledgeTypes: ['factual'],
      temporalSensitivity: false,
      conversationDependent: false,
      contentType,
    }
  }
}

function clamp(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, val))
}
