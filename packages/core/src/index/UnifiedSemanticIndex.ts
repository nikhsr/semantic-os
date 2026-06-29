import { QdrantClient } from '@qdrant/js-client-rest'
import type { IndexEntry, EntryType, KnowledgeType, Domain } from '../types.js'

const COLLECTION = 'semantic_os'
const VECTOR_SIZE = 384  // all-MiniLM-L6-v2

export class UnifiedSemanticIndex {
  private client: QdrantClient
  private memoryThreshold: number
  private cacheThreshold: number

  constructor(qdrantUrl: string, memoryThreshold = 0.65, cacheThreshold = 0.88) {
    this.client = new QdrantClient({ url: qdrantUrl })
    this.memoryThreshold = memoryThreshold
    this.cacheThreshold = cacheThreshold
  }

  async initialize(): Promise<void> {
    const collections = await this.client.getCollections()
    const exists = collections.collections.some(c => c.name === COLLECTION)
    if (!exists) {
      await this.client.createCollection(COLLECTION, {
        vectors: { size: VECTOR_SIZE, distance: 'Cosine' },
      })
      await this.client.createPayloadIndex(COLLECTION, {
        field_name: 'tenantId',
        field_schema: 'keyword',
      })
      await this.client.createPayloadIndex(COLLECTION, {
        field_name: 'type',
        field_schema: 'keyword',
      })
      await this.client.createPayloadIndex(COLLECTION, {
        field_name: 'domain',
        field_schema: 'keyword',
      })
    }
  }

  async insert(entry: Omit<IndexEntry, 'id'>): Promise<string> {
    const id = crypto.randomUUID()
    await this.client.upsert(COLLECTION, {
      points: [{
        id,
        vector: entry.embedding,
        payload: { ...entry, id },
      }],
    })
    return id
  }

  async searchMemory(
    embedding: number[],
    opts: { domain?: Domain; knowledgeTypes?: KnowledgeType[]; tenantId: string; limit?: number }
  ): Promise<IndexEntry[]> {
    const must: object[] = [
      { key: 'type', match: { value: 'memory' } },
      { key: 'tenantId', match: { value: opts.tenantId } },
      { key: 'invalidatedAt', is_null: true },
    ]
    if (opts.domain) must.push({ key: 'domain', match: { value: opts.domain } })

    const results = await this.client.search(COLLECTION, {
      vector: embedding,
      limit: opts.limit ?? 5,
      score_threshold: this.memoryThreshold,
      filter: { must },
      with_payload: true,
    })

    return results.map(r => r.payload as unknown as IndexEntry)
  }

  async searchCache(
    embedding: number[],
    opts: { domain?: Domain; tenantId: string; threshold?: number }
  ): Promise<{ entry: IndexEntry; score: number } | null> {
    const threshold = opts.threshold ?? this.cacheThreshold
    const must: object[] = [
      { key: 'type', match: { value: 'cache' } },
      { key: 'tenantId', match: { value: opts.tenantId } },
      { key: 'invalidatedAt', is_null: true },
    ]
    if (opts.domain) must.push({ key: 'domain', match: { value: opts.domain } })

    const results = await this.client.search(COLLECTION, {
      vector: embedding,
      limit: 1,
      score_threshold: threshold,
      filter: { must },
      with_payload: true,
    })

    if (results.length === 0) return null
    return { entry: results[0].payload as unknown as IndexEntry, score: results[0].score }
  }

  async markInvalidated(id: string): Promise<void> {
    await this.client.setPayload(COLLECTION, {
      payload: { invalidatedAt: Date.now() },
      filter: { must: [{ key: 'id', match: { value: id } }] },
    })
  }

  async incrementAccess(id: string, currentCount: number): Promise<void> {
    await this.client.setPayload(COLLECTION, {
      payload: { accessCount: currentCount + 1, lastAccessed: Date.now() },
      filter: { must: [{ key: 'id', match: { value: id } }] },
    })
  }

  // Evict all cache entries in a domain for a tenant (called after memory update)
  async evictByDomain(domain: Domain, tenantId: string): Promise<number> {
    const now = Date.now()
    const toEvict = await this.client.scroll(COLLECTION, {
      filter: {
        must: [
          { key: 'type', match: { value: 'cache' } },
          { key: 'domain', match: { value: domain } },
          { key: 'tenantId', match: { value: tenantId } },
          { key: 'invalidatedAt', is_null: true },
        ],
        // Preserve entries that captured errors — they're valuable for debugging
        must_not: [
          { key: 'hasErrors', match: { value: true } },
        ],
      },
      with_payload: false,
      limit: 100,
    })

    if (toEvict.points.length === 0) return 0

    const ids = toEvict.points.map(p => p.id as string)
    for (const id of ids) {
      await this.client.setPayload(COLLECTION, {
        payload: { invalidatedAt: now },
        filter: { must: [{ key: 'id', match: { value: id } }] },
      })
    }
    return ids.length
  }

  async getById(id: string): Promise<IndexEntry | null> {
    const results = await this.client.retrieve(COLLECTION, {
      ids: [id],
      with_payload: true,
      with_vector: false,
    })
    if (results.length === 0) return null
    return results[0].payload as unknown as IndexEntry
  }
}
