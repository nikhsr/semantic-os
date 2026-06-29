import type { IndexEntry, IntentObject, CacheLookupResult } from '../types.js'
import type { UnifiedSemanticIndex } from '../index/UnifiedSemanticIndex.js'
import type { MemoryWriter } from '../memory/MemoryWriter.js'
import { embed } from '../embed.js'
import { detectHasErrors } from '../content/ContentTypeDetector.js'

const PROMOTION_THRESHOLD = 5
const HOT_THRESHOLD = 0.88
export const PARTIAL_THRESHOLD = 0.72

export class CacheManager {
  private index: UnifiedSemanticIndex
  private memoryWriter: MemoryWriter

  constructor(index: UnifiedSemanticIndex, memoryWriter: MemoryWriter) {
    this.index = index
    this.memoryWriter = memoryWriter
  }

  async lookup(
    query: string,
    intent: IntentObject,
    tenantId: string
  ): Promise<CacheLookupResult> {
    const embedding = await embed(query)

    // Single search at partial floor — score determines tier
    const result = await this.index.searchCache(embedding, {
      domain: intent.domain,
      tenantId,
      threshold: PARTIAL_THRESHOLD,
    })
    if (!result) return { hit: 'miss' }

    const { entry, score } = result

    if (score >= HOT_THRESHOLD) {
      // Full hit — track access and maybe promote
      await this.index.incrementAccess(entry.id, entry.accessCount)
      const updatedCount = entry.accessCount + 1
      if (updatedCount >= PROMOTION_THRESHOLD && entry.subtype === 'response') {
        await this.memoryWriter.promote({ ...entry, accessCount: updatedCount })
      }
      return { hit: 'full', entry, score }
    }

    // Partial hit — useful as reasoning hint but not authoritative
    return { hit: 'partial', entry, score }
  }

  async store(
    query: string,
    response: string,
    intent: IntentObject,
    tenantId: string
  ): Promise<void> {
    const embedding = await embed(query)
    await this.index.insert({
      type: 'cache',
      subtype: 'response',
      embedding,
      content: response,
      domain: intent.domain,
      createdAt: Date.now(),
      lastAccessed: Date.now(),
      accessCount: 0,
      ttl: 24 * 3600,  // 24h default TTL for cache entries
      importanceScore: 0.5,
      tenantId,
      contentType: intent.contentType,
      hasErrors: detectHasErrors(response),
    })
  }
}
