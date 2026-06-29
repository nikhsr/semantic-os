import { Hono } from 'hono'
import type { SemanticOS } from '@semantic-os/core'

export function chatRoutes(os: SemanticOS) {
  const app = new Hono()

  app.post('/', async (c) => {
    const body = await c.req.json()
    const { query, tenantId, sessionId, history, costBudgetUsd } = body

    if (!query || !tenantId) {
      return c.json({ error: 'query and tenantId are required' }, 400)
    }

    try {
      const result = await os.chat({ query, tenantId, sessionId, history, costBudgetUsd })
      return c.json(result)
    } catch (err) {
      console.error('[chat] error:', err)
      return c.json({ error: 'Internal error' }, 500)
    }
  })

  return app
}
