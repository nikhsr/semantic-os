import type { IndexEntry, IntentObject } from '../types.js'
import type { UnifiedSemanticIndex } from '../index/UnifiedSemanticIndex.js'
import { embed } from '../embed.js'

export class MemoryRecall {
  private index: UnifiedSemanticIndex

  constructor(index: UnifiedSemanticIndex) {
    this.index = index
  }

  async recall(
    query: string,
    intent: IntentObject,
    tenantId: string,
    limit = 5
  ): Promise<IndexEntry[]> {
    const embedding = await embed(query)
    return this.index.searchMemory(embedding, {
      domain: intent.domain,
      knowledgeTypes: intent.knowledgeTypes,
      tenantId,
      limit,
    })
  }
}
