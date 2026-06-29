import type { IndexEntry, IntentObject, Domain } from '../types.js'
import type { UnifiedSemanticIndex } from '../index/UnifiedSemanticIndex.js'
import type { LLMProvider } from '../providers/BaseProvider.js'
import { embed } from '../embed.js'

const PROMOTION_THRESHOLD = 5

const CONFLICT_SYSTEM = `You are a knowledge conflict detector. Given two pieces of information, classify their relationship.
Return ONLY one of: "same", "update", "conflict", "unrelated"
- same: they say the same thing
- update: the second supersedes or refines the first
- conflict: they directly contradict each other
- unrelated: they are about different things`

export class MemoryWriter {
  private index: UnifiedSemanticIndex
  private provider: LLMProvider
  private fastModel: string

  constructor(index: UnifiedSemanticIndex, provider: LLMProvider, fastModel: string) {
    this.index = index
    this.provider = provider
    this.fastModel = fastModel
  }

  async write(
    content: string,
    intent: IntentObject,
    tenantId: string,
    opts: { subtype?: IndexEntry['subtype']; importanceScore?: number } = {}
  ): Promise<string> {
    const embedding = await embed(content)
    const subtype = opts.subtype ?? this.inferSubtype(intent)

    // Check for near-duplicates (conflict detection)
    const neighbors = await this.index.searchMemory(embedding, {
      domain: intent.domain,
      tenantId,
      limit: 3,
    })

    for (const neighbor of neighbors) {
      const relationship = await this.detectConflict(content, neighbor.content)
      if (relationship === 'same') return neighbor.id  // already known, skip
      if (relationship === 'update' || relationship === 'conflict') {
        await this.index.markInvalidated(neighbor.id)
        // Evict stale cache entries in this domain
        await this.index.evictByDomain(intent.domain, tenantId)
      }
    }

    const importanceScore = opts.importanceScore ?? this.estimateImportance(intent)

    return this.index.insert({
      type: 'memory',
      subtype,
      embedding,
      content,
      domain: intent.domain,
      createdAt: Date.now(),
      lastAccessed: Date.now(),
      accessCount: 0,
      ttl: this.ttlForSubtype(subtype),
      importanceScore,
      tenantId,
    })
  }

  // Promote a cache entry to long-term memory after it hits PROMOTION_THRESHOLD
  async promote(cacheEntry: IndexEntry): Promise<void> {
    const importanceScore =
      0.4 * recencyScore(cacheEntry.lastAccessed) +
      0.3 * Math.min(cacheEntry.accessCount / 20, 1) +   // normalize frequency
      0.2 * 0.5 +                                          // domain criticality placeholder
      0.1 * 0                                              // no explicit user signal

    await this.index.insert({
      type: 'memory',
      subtype: 'factual',
      embedding: cacheEntry.embedding,
      content: cacheEntry.content,
      domain: cacheEntry.domain,
      createdAt: Date.now(),
      lastAccessed: Date.now(),
      accessCount: cacheEntry.accessCount,
      ttl: 30 * 24 * 3600,  // 30 days
      importanceScore,
      tenantId: cacheEntry.tenantId,
    })
  }

  private async detectConflict(
    newContent: string,
    existingContent: string
  ): Promise<'same' | 'update' | 'conflict' | 'unrelated'> {
    try {
      const response = await this.provider.chat(
        [{
          role: 'user',
          content: `Existing: "${existingContent}"\nNew: "${newContent}"\nRelationship:`,
        }],
        this.fastModel,
        { systemPrompt: CONFLICT_SYSTEM, maxTokens: 10 }
      )
      const result = response.content.trim().toLowerCase()
      if (['same', 'update', 'conflict', 'unrelated'].includes(result)) {
        return result as 'same' | 'update' | 'conflict' | 'unrelated'
      }
    } catch {
      // On error, treat as unrelated — safe default
    }
    return 'unrelated'
  }

  private inferSubtype(intent: IntentObject): IndexEntry['subtype'] {
    if (intent.knowledgeTypes.includes('procedural')) return 'procedural'
    if (intent.knowledgeTypes.includes('episodic')) return 'episodic'
    if (intent.knowledgeTypes.includes('resource')) return 'resource'
    return 'factual'
  }

  private estimateImportance(intent: IntentObject): number {
    const riskWeight = intent.riskLevel === 'high' ? 0.8 : intent.riskLevel === 'medium' ? 0.5 : 0.3
    return 0.5 * intent.complexity + 0.5 * riskWeight
  }

  private ttlForSubtype(subtype: IndexEntry['subtype']): number {
    const ttls: Record<IndexEntry['subtype'], number> = {
      factual:         30 * 24 * 3600,
      episodic:         7 * 24 * 3600,
      procedural:      90 * 24 * 3600,
      resource:        14 * 24 * 3600,
      response:         1 * 24 * 3600,
      reasoning_chain:  7 * 24 * 3600,
    }
    return ttls[subtype]
  }
}

function recencyScore(lastAccessed: number): number {
  const hoursSince = (Date.now() - lastAccessed) / (1000 * 3600)
  return Math.exp(-0.01 * hoursSince)  // exponential decay
}
