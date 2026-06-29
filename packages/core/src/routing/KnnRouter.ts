import type { IntentObject, RoutingDecision } from '../types.js'
import type { LLMProvider } from '../providers/BaseProvider.js'
import type { RoutingStore, RoutingOutcome } from './RoutingStore.js'
import { ModelRouter } from './ModelRouter.js'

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

const COST_PER_TOKEN: Record<string, number> = {
  'claude-haiku-4-5-20251001': 0.0000008,
  'claude-sonnet-4-6':         0.000003,
  'claude-opus-4-8':           0.000015,
  'gpt-4o-mini':               0.0000006,
  'gpt-4o':                    0.000005,
}

export class KnnRouter {
  private store: RoutingStore
  private fallback: ModelRouter
  private defaultProvider: 'anthropic' | 'copilot'
  private highRiskDomains: Set<string>
  private readonly K = 10
  private readonly MIN_NEIGHBORS = 3

  constructor(
    store: RoutingStore,
    providers: LLMProvider[],
    defaultProvider: 'anthropic' | 'copilot' = 'anthropic',
    highRiskDomains: string[] = ['medical', 'legal', 'financial_advice', 'safety_critical']
  ) {
    this.store = store
    this.defaultProvider = defaultProvider
    this.highRiskDomains = new Set(highRiskDomains)
    this.fallback = new ModelRouter(providers, defaultProvider, highRiskDomains)
  }

  async select(
    queryEmbedding: number[],
    intent: IntentObject,
    budgetUsd?: number
  ): Promise<{ decision: RoutingDecision; usedKnn: boolean }> {
    // Hard risk gate always applies — skip kNN for high-risk
    if (intent.riskLevel === 'high' || this.highRiskDomains.has(intent.domain)) {
      return { decision: this.fallback.select(intent, budgetUsd), usedKnn: false }
    }

    let neighbors: Awaited<ReturnType<RoutingStore['findSimilar']>> = []
    try {
      neighbors = await this.store.findSimilar(queryEmbedding, this.K)
    } catch {
      // Qdrant unavailable — fall back to rules
      return { decision: this.fallback.select(intent, budgetUsd), usedKnn: false }
    }

    if (neighbors.length < this.MIN_NEIGHBORS) {
      return { decision: this.fallback.select(intent, budgetUsd), usedKnn: false }
    }

    // Weighted vote over tier by recency × outcome quality
    const tierVotes: Record<string, number> = { fast: 0, mid: 0, frontier: 0 }
    const now = Date.now()

    for (const n of neighbors) {
      const ageMs = now - n.timestamp
      const recencyWeight = Math.exp(-ageMs / (7 * 24 * 3600 * 1000))  // half-life ~7 days
      const outcomeWeight: Record<RoutingOutcome, number> = {
        success:           1.0,
        cascade_triggered: 0.6,
        escalated:         0.3,
      }
      const weight = recencyWeight * (outcomeWeight[n.outcome] ?? 0.5) * (n.score ?? 1)
      tierVotes[n.tier] = (tierVotes[n.tier] ?? 0) + weight
    }

    const winningTier = (Object.entries(tierVotes)
      .sort(([, a], [, b]) => b - a)[0][0]) as 'fast' | 'mid' | 'frontier'

    const decision = this.buildDecision(winningTier, intent, budgetUsd)
    return { decision, usedKnn: true }
  }

  // Delegate provider lookup to fallback router
  getProvider(name: string) {
    return this.fallback.getProvider(name)
  }

  private buildDecision(
    tier: 'fast' | 'mid' | 'frontier',
    intent: IntentObject,
    budgetUsd?: number
  ): RoutingDecision {
    const provider = this.defaultProvider
    const tiers = MODEL_TIERS[provider]
    const model = tiers[tier]
    const estimatedCostUsd = (COST_PER_TOKEN[model] ?? 0.000003) * 1000

    // Fallback provider on budget exceeded
    if (budgetUsd !== undefined && estimatedCostUsd > budgetUsd) {
      const alt = provider === 'anthropic' ? 'copilot' : 'anthropic'
      const altModel = MODEL_TIERS[alt as keyof typeof MODEL_TIERS]?.[tier]
      if (altModel) {
        return {
          model: altModel,
          provider: alt as 'anthropic' | 'copilot',
          tier,
          confidence: 0.7,
          riskGated: false,
          cascadeMode: tier === 'mid',
          estimatedCostUsd,
        }
      }
    }

    return {
      model,
      provider,
      tier,
      confidence: this.confidenceFromVote(tier),
      riskGated: false,
      cascadeMode: tier === 'mid' && intent.complexity > 0.6,
      estimatedCostUsd,
    }
  }

  private confidenceFromVote(tier: string): number {
    // Higher tiers = more certainty needed to justify cost
    return tier === 'fast' ? 0.9 : tier === 'mid' ? 0.75 : 0.6
  }
}
