import { Hono } from 'hono'
import type { SemanticOS } from '@semantic-os/core'

export function memoryRoutes(os: SemanticOS) {
  const app = new Hono()

  app.get('/', async (c) => {
    const tenantId = c.req.query('tenantId')
    if (!tenantId) return c.json({ error: 'tenantId required' }, 400)

    // Return routing logs as a proxy for memory activity until
    // a dedicated list-memory endpoint is added to the index
    const logs = os.getLogs().filter(l => l.tenantId === tenantId)
    return c.json({ logs })
  })

  app.delete('/:id', async (c) => {
    const id = c.req.param('id')
    try {
      await os.index.markInvalidated(id)
      return c.json({ ok: true, id })
    } catch (err) {
      return c.json({ error: 'Not found or already invalidated' }, 404)
    }
  })

  app.get('/stats', async (c) => {
    const tenantId = c.req.query('tenantId')
    if (!tenantId) return c.json({ error: 'tenantId required' }, 400)

    const logs = os.getLogs().filter(l => l.tenantId === tenantId)
    const totalCost = logs.reduce((sum, l) => sum + l.costUsd, 0)
    const cacheHits = logs.filter(l => l.cacheHit).length
    const avgLatency = logs.length
      ? logs.reduce((sum, l) => sum + l.latencyMs, 0) / logs.length
      : 0

    return c.json({
      totalRequests: logs.length,
      cacheHitRate: logs.length ? cacheHits / logs.length : 0,
      totalCostUsd: totalCost,
      avgLatencyMs: avgLatency,
      modelBreakdown: modelBreakdown(logs),
      cacheBuckets: os.getCacheBucketStats(),
      knnUsageRate: logs.length
        ? logs.filter(l => (l as any).usedKnn).length / logs.length
        : 0,
    })
  })

  return app
}

function modelBreakdown(logs: ReturnType<SemanticOS['getLogs']>) {
  const counts: Record<string, number> = {}
  for (const log of logs) {
    counts[log.modelSelected] = (counts[log.modelSelected] ?? 0) + 1
  }
  return counts
}
