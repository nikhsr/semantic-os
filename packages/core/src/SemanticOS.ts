import type { ChatOptions, ChatResult, SemanticOSConfig, RoutingLog } from './types.js'
import { UnifiedSemanticIndex } from './index/UnifiedSemanticIndex.js'
import { IntentDecomposer } from './intent/IntentDecomposer.js'
import { MemoryRecall } from './memory/MemoryRecall.js'
import { MemoryWriter } from './memory/MemoryWriter.js'
import { CacheManager } from './cache/CacheManager.js'
import { AdaptiveCacheManager } from './cache/AdaptiveCacheManager.js'
import { ContextAssembler } from './assembly/ContextAssembler.js'
import { ModelRouter } from './routing/ModelRouter.js'
import { KnnRouter } from './routing/KnnRouter.js'
import { RoutingStore } from './routing/RoutingStore.js'
import { AnthropicProvider } from './providers/AnthropicProvider.js'
import { CopilotProvider } from './providers/CopilotProvider.js'
import type { LLMProvider } from './providers/BaseProvider.js'

const CONTEXT_WINDOWS: Record<string, number> = {
  'claude-haiku-4-5-20251001': 200000,
  'claude-sonnet-4-6':         200000,
  'claude-opus-4-8':           200000,
  'gpt-4o-mini':               128000,
  'gpt-4o':                    128000,
}

export class SemanticOS {
  readonly index: UnifiedSemanticIndex
  private intentDecomposer: IntentDecomposer
  private memoryRecall: MemoryRecall
  private memoryWriter: MemoryWriter
  private cacheManager: AdaptiveCacheManager
  private contextAssembler: ContextAssembler
  private knnRouter: KnnRouter
  private routingStore: RoutingStore
  private providers: Map<string, LLMProvider>
  private logs: RoutingLog[] = []

  constructor(config: SemanticOSConfig) {
    this.index = new UnifiedSemanticIndex(
      config.qdrantUrl,
      config.memoryThreshold,
      config.cacheThreshold
    )
    this.routingStore = new RoutingStore(config.qdrantUrl)

    const providerList: LLMProvider[] = []
    const defaultProvider = config.defaultProvider ?? 'anthropic'

    for (const p of config.providers) {
      if (p.type === 'anthropic') providerList.push(new AnthropicProvider(p.apiKey, p.authToken))
      if (p.type === 'copilot') providerList.push(new CopilotProvider(p.apiKey, p.baseUrl))
    }

    if (providerList.length === 0) throw new Error('At least one provider is required')

    this.providers = new Map(providerList.map(p => [p.name, p]))

    const primaryProvider = providerList.find(p => p.name === defaultProvider) ?? providerList[0]
    const fastModel = defaultProvider === 'anthropic'
      ? 'claude-haiku-4-5-20251001'
      : 'gpt-4o-mini'

    this.knnRouter = new KnnRouter(
      this.routingStore,
      providerList,
      defaultProvider,
      config.highRiskDomains
    )

    this.intentDecomposer = new IntentDecomposer(primaryProvider, fastModel, config.highRiskDomains)
    this.memoryWriter = new MemoryWriter(this.index, primaryProvider, fastModel)
    this.memoryRecall = new MemoryRecall(this.index)
    this.cacheManager = new AdaptiveCacheManager(this.index, this.memoryWriter, primaryProvider, fastModel)
    this.contextAssembler = new ContextAssembler()
  }

  async initialize(): Promise<void> {
    await this.index.initialize()
    await this.routingStore.initialize()
  }

  async chat(opts: ChatOptions): Promise<ChatResult> {
    const start = Date.now()
    const { query, tenantId, history = [], costBudgetUsd } = opts

    // 1. Decompose intent + embed query (parallel)
    const [intent, { embed }] = await Promise.all([
      this.intentDecomposer.decompose(query, history),
      import('./embed.js'),
    ])
    const queryEmbedding = await embed(query)

    // 2. Memory recall + cache lookup (parallel)
    const [memoryHits, cacheHit] = await Promise.all([
      this.memoryRecall.recall(query, intent, tenantId),
      this.cacheManager.lookup(query, intent, tenantId),
    ])

    // 3. Route via kNN (falls back to rules if not enough history)
    const { decision: routing, usedKnn } = await this.knnRouter.select(
      queryEmbedding, intent, costBudgetUsd
    )

    // 4. Assemble context
    const contextWindow = CONTEXT_WINDOWS[routing.model] ?? 128000
    const { prompt, fullCacheHit } = this.contextAssembler.build(
      query, intent, memoryHits, cacheHit, history, contextWindow
    )

    // 5. Full cache hit — return without LLM call
    if (fullCacheHit && cacheHit.entry) {
      setImmediate(() => {
        this.routingStore.record(queryEmbedding, routing, intent, tenantId, 'success')
          .catch(() => {})
      })
      const latencyMs = Date.now() - start
      const log = this.buildLog(opts, intent, routing, true, memoryHits.length, 0, latencyMs, false, usedKnn)
      this.logs.push(log)
      return { response: cacheHit.entry.content, routing, cacheHit: true, partialCacheHit: false, memoryHitsCount: memoryHits.length, tokensUsed: 0, latencyMs }
    }

    // 6. LLM call
    const provider = this.knnRouter.getProvider(routing.provider)
    if (!provider) throw new Error(`Provider ${routing.provider} not configured`)

    const llmResponse = await provider.chat(
      [{ role: 'user', content: prompt }],
      routing.model,
      { maxTokens: 2048 }
    )

    const tokensUsed = llmResponse.inputTokens + llmResponse.outputTokens

    // 7. Determine outcome for kNN training signal
    const outcome = routing.cascadeMode ? 'cascade_triggered' : 'success'

    // 8. Non-blocking: persist memory, cache, and routing record
    setImmediate(() => {
      Promise.all([
        this.memoryWriter.write(llmResponse.content, intent, tenantId),
        this.cacheManager.store(query, llmResponse.content, intent, tenantId),
        this.routingStore.record(queryEmbedding, routing, intent, tenantId, outcome),
      ]).catch(err => console.error('[SemanticOS] post-call write error:', err))
    })

    const latencyMs = Date.now() - start
    const log = this.buildLog(opts, intent, routing, false, memoryHits.length, tokensUsed, latencyMs, false, usedKnn)
    this.logs.push(log)

    return { response: llmResponse.content, routing, cacheHit: false, partialCacheHit: cacheHit.hit === 'partial', memoryHitsCount: memoryHits.length, tokensUsed, latencyMs }
  }

  // Proxy mode: check cache + recall memory without making an LLM call
  async proxyLookup(query: string, tenantId: string): Promise<{
    cacheHit: string | null
    memoryContext: string
    suggestedModel: string
  }> {
    const { embed } = await import('./embed.js')
    const queryEmbedding = await embed(query)
    const intent = await this.intentDecomposer.decompose(query, [])

    const [memoryHits, cacheEntry, { decision: routing }] = await Promise.all([
      this.memoryRecall.recall(query, intent, tenantId),
      this.cacheManager.lookup(query, intent, tenantId),
      this.knnRouter.select(queryEmbedding, intent),
    ])

    const memoryContext = memoryHits.length > 0
      ? `\n\n[Relevant context from memory]\n${memoryHits.map(m => m.content).join('\n---\n')}`
      : ''

    return {
      cacheHit: cacheEntry?.entry?.content ?? null,
      memoryContext,
      suggestedModel: routing.model,
    }
  }

  // Proxy mode: write query+response to cache and memory (non-blocking)
  proxyWrite(query: string, response: string, tenantId: string): void {
    setImmediate(async () => {
      try {
        const intent = await this.intentDecomposer.decompose(query, [])
        await Promise.all([
          this.cacheManager.store(query, response, intent, tenantId),
          this.memoryWriter.write(response, intent, tenantId),
        ])
      } catch { /* best-effort */ }
    })
  }

  getLogs(): RoutingLog[] {
    return [...this.logs]
  }

  getCacheBucketStats() {
    return this.cacheManager.getBucketStats()
  }

  private buildLog(
    opts: ChatOptions,
    intent: Awaited<ReturnType<IntentDecomposer['decompose']>>,
    routing: ReturnType<ModelRouter['select']>,
    cacheHit: boolean,
    memoryHitsCount: number,
    tokensUsed: number,
    latencyMs: number,
    escalated: boolean,
    usedKnn: boolean
  ): RoutingLog {
    return {
      queryId: crypto.randomUUID(),
      tenantId: opts.tenantId,
      domain: intent.domain,
      complexity: intent.complexity,
      riskLevel: intent.riskLevel,
      modelSelected: routing.model,
      provider: routing.provider,
      cacheHit,
      memoryHitsCount,
      tokensUsed,
      costUsd: tokensUsed * (routing.estimatedCostUsd / 1000),
      latencyMs,
      cascaded: routing.cascadeMode,
      escalated,
      timestamp: Date.now(),
    }
  }
}
