import { QdrantClient } from '@qdrant/js-client-rest'
import type { RoutingDecision, IntentObject } from '../types.js'

export type RoutingOutcome = 'success' | 'escalated' | 'cascade_triggered'

export interface RoutingRecord {
  id: string
  model: string
  provider: string
  tier: 'fast' | 'mid' | 'frontier'
  outcome: RoutingOutcome
  domain: string
  complexity: number
  riskLevel: string
  tenantId: string
  timestamp: number
  score?: number  // similarity score from ANN search
}

const COLLECTION = 'routing_decisions'
const VECTOR_SIZE = 384

export class RoutingStore {
  private client: QdrantClient

  constructor(qdrantUrl: string) {
    this.client = new QdrantClient({ url: qdrantUrl })
  }

  async initialize(): Promise<void> {
    const collections = await this.client.getCollections()
    const exists = collections.collections.some(c => c.name === COLLECTION)
    if (!exists) {
      await this.client.createCollection(COLLECTION, {
        vectors: { size: VECTOR_SIZE, distance: 'Cosine' },
      })
    }
  }

  async record(
    queryEmbedding: number[],
    decision: RoutingDecision,
    intent: IntentObject,
    tenantId: string,
    outcome: RoutingOutcome
  ): Promise<void> {
    await this.client.upsert(COLLECTION, {
      points: [{
        id: crypto.randomUUID(),
        vector: queryEmbedding,
        payload: {
          model: decision.model,
          provider: decision.provider,
          tier: decision.tier,
          outcome,
          domain: intent.domain,
          complexity: intent.complexity,
          riskLevel: intent.riskLevel,
          tenantId,
          timestamp: Date.now(),
        },
      }],
    })
  }

  async findSimilar(queryEmbedding: number[], k = 10): Promise<RoutingRecord[]> {
    const results = await this.client.search(COLLECTION, {
      vector: queryEmbedding,
      limit: k,
      with_payload: true,
    })
    return results.map(r => ({
      id: String(r.id),
      score: r.score,
      ...(r.payload as Omit<RoutingRecord, 'id' | 'score'>),
    }))
  }
}
