export type Domain = 'finance' | 'code' | 'legal' | 'medical' | 'general' | string

export type ContentType = 'text' | 'json' | 'code' | 'log' | 'markdown' | 'image' | 'mixed'

export type RiskLevel = 'low' | 'medium' | 'high'

export type KnowledgeType = 'factual' | 'episodic' | 'procedural' | 'resource'

export type EntryType = 'memory' | 'cache'

export type EntrySubtype = 'factual' | 'episodic' | 'procedural' | 'resource' | 'response' | 'reasoning_chain'

export interface IntentObject {
  domain: Domain
  complexity: number              // 0–1
  riskLevel: RiskLevel
  knowledgeTypes: KnowledgeType[]
  temporalSensitivity: boolean
  conversationDependent: boolean
  contentType: ContentType
}

export interface IndexEntry {
  id: string
  type: EntryType
  subtype: EntrySubtype
  embedding: number[]
  content: string
  domain: Domain
  createdAt: number
  lastAccessed: number
  accessCount: number
  ttl: number                     // seconds, -1 = no expiry
  importanceScore: number         // 0–1
  invalidatedAt?: number          // bi-temporal: when superseded
  conflictsWith?: string[]        // ids of entries this supersedes
  tenantId: string
  contentType?: ContentType
  hasErrors?: boolean             // true = preserve through domain eviction
}

export interface Message {
  role: 'user' | 'assistant' | 'system'
  content: string
}

export interface ModelTier {
  fast: string
  mid: string
  frontier: string
}

export interface ProviderConfig {
  type: 'anthropic' | 'copilot'
  apiKey: string
  authToken?: string   // OAuth Bearer token (takes precedence over apiKey)
  baseUrl?: string
}

export interface RoutingDecision {
  model: string
  provider: 'anthropic' | 'copilot'
  tier: 'fast' | 'mid' | 'frontier'
  confidence: number
  riskGated: boolean
  cascadeMode: boolean
  estimatedCostUsd: number
}

export interface RoutingLog {
  queryId: string
  tenantId: string
  domain: Domain
  complexity: number
  riskLevel: RiskLevel
  modelSelected: string
  provider: string
  cacheHit: boolean
  memoryHitsCount: number
  tokensUsed: number
  costUsd: number
  latencyMs: number
  cascaded: boolean
  escalated: boolean
  timestamp: number
}

export interface ChatOptions {
  query: string
  tenantId: string
  sessionId?: string
  history?: Message[]
  costBudgetUsd?: number
}

export type CacheHitType = 'full' | 'partial' | 'miss'

export interface CacheLookupResult {
  hit: CacheHitType
  entry?: IndexEntry
  score?: number
}

export interface ChatResult {
  response: string
  routing: RoutingDecision
  cacheHit: boolean
  partialCacheHit: boolean
  memoryHitsCount: number
  tokensUsed: number
  latencyMs: number
}

export interface SemanticOSConfig {
  qdrantUrl: string
  providers: ProviderConfig[]
  defaultProvider?: 'anthropic' | 'copilot'
  highRiskDomains?: string[]
  cacheThreshold?: number
  partialCacheThreshold?: number  // similarity floor for partial (hint) hits; default 0.72
  memoryThreshold?: number
  promotionThreshold?: number     // cache hits before promoting to memory
}
