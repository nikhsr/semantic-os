import { serve } from '@hono/node-server'
import { Hono } from 'hono'
import { SemanticOS } from '@semantic-os/core'
import { chatRoutes } from './routes/chat.js'
import { memoryRoutes } from './routes/memory.js'

async function main() {
  const providers = []

  if (process.env.ANTHROPIC_API_KEY) {
    providers.push({ type: 'anthropic' as const, apiKey: process.env.ANTHROPIC_API_KEY })
  }
  if (process.env.GITHUB_TOKEN) {
    providers.push({ type: 'copilot' as const, apiKey: process.env.GITHUB_TOKEN })
  }

  if (providers.length === 0) {
    throw new Error('Set ANTHROPIC_API_KEY and/or GITHUB_TOKEN')
  }

  const os = new SemanticOS({
    qdrantUrl: process.env.QDRANT_URL ?? 'http://localhost:6333',
    providers,
    defaultProvider: process.env.DEFAULT_PROVIDER as 'anthropic' | 'copilot' ?? 'anthropic',
  })

  await os.initialize()
  console.log('[SemanticOS] Qdrant initialized')

  const app = new Hono()
  app.route('/chat', chatRoutes(os))
  app.route('/memory', memoryRoutes(os))
  app.get('/health', (c) => c.json({ ok: true }))

  const port = Number(process.env.PORT ?? 3000)
  serve({ fetch: app.fetch, port })
  console.log(`[SemanticOS] Server running on http://localhost:${port}`)
}

main().catch(err => {
  console.error(err)
  process.exit(1)
})
