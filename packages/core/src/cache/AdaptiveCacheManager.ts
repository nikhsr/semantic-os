import type { IndexEntry, IntentObject, CacheLookupResult } from '../types.js'
import type { UnifiedSemanticIndex } from '../index/UnifiedSemanticIndex.js'
import type { MemoryWriter } from '../memory/MemoryWriter.js'
import type { LLMProvider } from '../providers/BaseProvider.js'
import { embed } from '../embed.js'
import { CacheManager, PARTIAL_THRESHOLD } from './CacheManager.js'

const EPSILON = 0.05             // 5% of hits trigger a background verification
const WRONG_RATE_THRESHOLD = 0.05 // raise threshold when wrong > 5%
const CORRECT_RATE_FLOOR = 0.01   // lower threshold when wrong < 1% and N > 50
const DIVERGENCE_THRESHOLD = 0.75 // embedding cosine sim below this = divergent answer
const MAX_THRESHOLD = 0.97
const BUCKET_SIZE = 0.02

export interface BucketStats {
  hits: number
  explorations: number
  wrongAnswers: number
  threshold: number   // current admission threshold for this bucket
}

export class AdaptiveCacheManager extends CacheManager {
  private buckets: Map<number, BucketStats> = new Map()
  private provider: LLMProvider
  private model: string

  constructor(
    index: UnifiedSemanticIndex,
    memoryWriter: MemoryWriter,
    provider: LLMProvider,
    model: string
  ) {
    super(index, memoryWriter)
    this.provider = provider
    this.model = model
  }

  // Override lookup to add per-bucket threshold + epsilon-greedy exploration + CCR partial tier
  async lookup(
    query: string,
    intent: IntentObject,
    tenantId: string
  ): Promise<CacheLookupResult> {
    const embedding = await embed(query)

    // Single search at partial floor — score determines tier
    const result = await this['index'].searchCache(embedding, {
      domain: intent.domain,
      tenantId,
      threshold: PARTIAL_THRESHOLD,
    })
    if (!result) return { hit: 'miss' }

    const { entry, score } = result

    if (score >= this.baseThreshold()) {
      // Hot range — apply adaptive bucket-level admission
      const bucketKey = this.bucketKey(score)
      const stats = this.getOrInitBucket(bucketKey, score)

      if (score < stats.threshold) {
        // Bucket says this score tier is too noisy — demote to partial hint
        return { hit: 'partial', entry, score }
      }

      stats.hits++
      await this['index'].incrementAccess(entry.id, entry.accessCount)

      if (Math.random() < EPSILON) {
        this.exploreAsync(query, entry, stats, intent, tenantId)
      }

      return { hit: 'full', entry, score }
    }

    // Partial range (PARTIAL_THRESHOLD ≤ score < 0.88) — inject as reasoning hint
    return { hit: 'partial', entry, score }
  }

  getBucketStats(): Record<string, BucketStats> {
    const out: Record<string, BucketStats> = {}
    for (const [k, v] of this.buckets) out[String(k)] = { ...v }
    return out
  }

  private async exploreAsync(
    query: string,
    cachedEntry: IndexEntry,
    stats: BucketStats,
    intent: IntentObject,
    tenantId: string
  ): Promise<void> {
    stats.explorations++
    try {
      const freshResponse = await this.provider.chat(
        [{ role: 'user', content: query }],
        this.model
      )
      const freshEmb = await embed(freshResponse.content)
      const divergence = cosineSimilarity(freshEmb, cachedEntry.embedding)

      if (divergence < DIVERGENCE_THRESHOLD) {
        stats.wrongAnswers++
      }

      this.adjustThreshold(stats)

      // If cache was wrong, update the cache entry with the fresh response
      if (divergence < DIVERGENCE_THRESHOLD) {
        await this.store(query, freshResponse.content, intent, tenantId)
        await this['index'].markInvalidated(cachedEntry.id)
      }
    } catch {
      // Exploration is best-effort — never block
    }
  }

  private adjustThreshold(stats: BucketStats): void {
    if (stats.explorations === 0) return
    const wrongRate = stats.wrongAnswers / stats.explorations

    if (wrongRate > WRONG_RATE_THRESHOLD) {
      // Too many wrong answers — tighten threshold
      stats.threshold = Math.min(stats.threshold + 0.01, MAX_THRESHOLD)
    } else if (wrongRate < CORRECT_RATE_FLOOR && stats.hits > 50) {
      // Very accurate — can relax slightly (but never below bucket floor)
      const floor = this.bucketKey(stats.threshold) * BUCKET_SIZE + 0.88
      stats.threshold = Math.max(stats.threshold - 0.005, floor)
    }
  }

  private getOrInitBucket(bucketKey: number, similarity: number): BucketStats {
    if (!this.buckets.has(bucketKey)) {
      this.buckets.set(bucketKey, {
        hits: 0,
        explorations: 0,
        wrongAnswers: 0,
        threshold: similarity,
      })
    }
    return this.buckets.get(bucketKey)!
  }

  // Discretize similarity [0.88, 1.0] into buckets of size BUCKET_SIZE
  private bucketKey(similarity: number): number {
    return Math.floor((similarity - 0.88) / BUCKET_SIZE)
  }

  // The absolute floor — all buckets must at least hit this
  private baseThreshold(): number {
    return 0.88
  }
}

function cosineSimilarity(a: number[], b: number[]): number {
  if (a.length !== b.length) return 0
  let dot = 0, magA = 0, magB = 0
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i]
    magA += a[i] * a[i]
    magB += b[i] * b[i]
  }
  const mag = Math.sqrt(magA) * Math.sqrt(magB)
  return mag === 0 ? 0 : dot / mag
}
