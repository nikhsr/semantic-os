import type { IntentObject, RoutingDecision } from '../types.js'
import type { LLMProvider } from '../providers/BaseProvider.js'

// Cost estimates per 1M tokens (input + output blended)
const COST_PER_TOKEN: Record<string, number> = {
  'claude-haiku-4-5-20251001': 0.0000008,
  'claude-sonnet-4-6':         0.000003,
  'claude-opus-4-8':           0.000015,
  'gpt-4o-mini':               0.0000006,
  'gpt-4o':                    0.000005,
}

const MODEL_TIERS = {
  anthropic: {
    fast:     'claude-haiku-4-5-20251001',
    mid:      'claude-sonnet-4-6',
    frontier: 'claude-opus-4-8',
  },
  copilot: {
    fast:     'gpt-4o-mini',
    mid:      'gpt-4o',
    frontier: 'gpt-4o',
  },
}

export class ModelRouter {
  private providers: Map<string, LLMProvider>
  private defaultProvider: 'anthropic' | 'copilot'
  private highRiskDomains: Set<string>

  constructor(
    providers: LLMProvider[],
    defaultProvider: 'anthropic' | 'copilot' = 'anthropic',
    highRiskDomains: string[] = ['medical', 'legal', 'financial_advice', 'safety_critical']
  ) {
    this.providers = new Map(providers.map(p => [p.name, p]))
    this.defaultProvider = defaultProvider
    this.highRiskDomains = new Set(highRiskDomains)
  }

  select(intent: IntentObject, budgetUsd?: number): RoutingDecision {
    const provider = this.defaultProvider
    const tiers = MODEL_TIERS[provider]
    let tier: 'fast' | 'mid' | 'frontier'
    let riskGated = false
    let cascadeMode = false

    // Hard risk gate: always frontier for high-risk domains
    if (intent.riskLevel === 'high' || this.highRiskDomains.has(intent.domain)) {
      tier = 'frontier'
      riskGated = true
    } else if (intent.complexity < 0.35) {
      tier = 'fast'
    } else if (intent.complexity < 0.70) {
      tier = 'mid'
    } else if (intent.complexity < 0.85) {
      tier = 'mid'
      cascadeMode = true   // try mid, escalate if uncertain
    } else {
      tier = 'frontier'
    }

    const model = tiers[tier]
    const estimatedCostUsd = (COST_PER_TOKEN[model] ?? 0.000003) * 1000  // rough 1K token estimate

    // Fallback to copilot if budget exceeded and not risk-gated
    if (budgetUsd !== undefined && estimatedCostUsd > budgetUsd && !riskGated) {
      const fallbackProvider = provider === 'anthropic' ? 'copilot' : 'anthropic'
      const fallbackTiers = MODEL_TIERS[fallbackProvider as keyof typeof MODEL_TIERS]
      if (fallbackTiers) {
        return {
          model: fallbackTiers[tier],
          provider: fallbackProvider as 'anthropic' | 'copilot',
          tier,
          confidence: 0.7,
          riskGated,
          cascadeMode,
          estimatedCostUsd,
        }
      }
    }

    return {
      model,
      provider,
      tier,
      confidence: this.confidenceScore(intent),
      riskGated,
      cascadeMode,
      estimatedCostUsd,
    }
  }

  getProvider(name: string): LLMProvider | undefined {
    return this.providers.get(name)
  }

  private confidenceScore(intent: IntentObject): number {
    // Simple heuristic: low complexity + low risk = high confidence in routing decision
    return 1 - (intent.complexity * 0.5 + (intent.riskLevel === 'high' ? 0.3 : intent.riskLevel === 'medium' ? 0.15 : 0))
  }
}
