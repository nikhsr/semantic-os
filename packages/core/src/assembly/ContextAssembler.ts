import type { IndexEntry, Message, IntentObject, CacheLookupResult } from '../types.js'

// Rough token estimate: 1 token ≈ 4 chars
function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4)
}

const RESPONSE_RESERVE = 1500
const SYSTEM_PROMPT_TOKENS = 200

export class ContextAssembler {
  build(
    query: string,
    intent: IntentObject,
    memoryHits: IndexEntry[],
    cacheLookup: CacheLookupResult,
    history: Message[],
    contextWindow: number
  ): { prompt: string; fullCacheHit: boolean } {
    const { hit, entry: cacheEntry } = cacheLookup

    // Full cache hit on a response entry — return directly, no LLM call
    if (hit === 'full' && cacheEntry && cacheEntry.subtype === 'response' && !intent.temporalSensitivity) {
      return { prompt: cacheEntry.content, fullCacheHit: true }
    }

    const budget = contextWindow - RESPONSE_RESERVE - SYSTEM_PROMPT_TOKENS
    const sections: string[] = []

    // Memory block
    if (memoryHits.length > 0) {
      const memoryBlock = this.buildMemoryBlock(memoryHits)
      sections.push(memoryBlock)
    }

    // CCR partial hit or reasoning_chain — inject as hint, LLM still runs
    if (cacheEntry && (hit === 'partial' || cacheEntry.subtype === 'reasoning_chain')) {
      sections.push(`[Previous reasoning on a similar question]\n${cacheEntry.content}\n[Use this reasoning as context for the query below]`)
    }

    // Conversation history (trimmed)
    const relevantHistory = intent.conversationDependent ? history : history.slice(-2)

    let historyText = ''
    if (relevantHistory.length > 0) {
      historyText = relevantHistory.map(m => `${m.role}: ${m.content}`).join('\n')
    }

    // Build prompt respecting token budget
    let tokensUsed = estimateTokens(query)

    const fullMemory = sections.join('\n\n')
    const fullHistory = historyText

    let finalMemory = fullMemory
    let finalHistory = fullHistory

    // Trim if over budget
    if (estimateTokens(fullMemory) + estimateTokens(fullHistory) + tokensUsed > budget) {
      // First trim history
      const historyLines = historyText.split('\n')
      while (
        estimateTokens(finalMemory) + estimateTokens(finalHistory) + tokensUsed > budget &&
        historyLines.length > 0
      ) {
        historyLines.shift()
        finalHistory = historyLines.join('\n')
      }
    }

    if (estimateTokens(finalMemory) + estimateTokens(finalHistory) + tokensUsed > budget) {
      // Trim low-importance memory hits
      const importantMemory = memoryHits
        .filter(m => m.importanceScore > 0.5)
        .map(m => `- ${m.content}`)
        .join('\n')
      finalMemory = importantMemory ? `[Memory]\n${importantMemory}` : ''
    }

    const parts: string[] = []
    if (finalMemory) parts.push(finalMemory)
    if (finalHistory) parts.push(`[Conversation]\n${finalHistory}`)
    parts.push(query)

    return { prompt: parts.join('\n\n'), fullCacheHit: false }
  }

  private buildMemoryBlock(hits: IndexEntry[]): string {
    const sorted = [...hits].sort((a, b) => b.importanceScore - a.importanceScore)
    const lines = sorted.map(h => `- (${h.subtype}) ${h.content}`)
    return `[Context from memory]\n${lines.join('\n')}`
  }
}
