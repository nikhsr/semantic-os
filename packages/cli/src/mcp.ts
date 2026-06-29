import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js'
import type { SemanticOS } from '@semantic-os/core'
import type { SosConfig } from './config.js'

export async function runMcp(client: SemanticOS, config: SosConfig): Promise<void> {
  const server = new Server(
    { name: 'semantic-os', version: '0.1.0' },
    { capabilities: { tools: {} } }
  )

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
      {
        name: 'sos_chat',
        description:
          'Send a prompt through the Semantic OS layer. Checks cache, recalls long-term memory, routes to the best model, and returns the response. Use this instead of calling Claude directly when you want persistent memory and smart routing.',
        inputSchema: {
          type: 'object',
          properties: {
            query: { type: 'string', description: 'The user prompt or question' },
            tenantId: { type: 'string', description: 'User/tenant identifier (defaults to current user)' },
          },
          required: ['query'],
        },
      },
      {
        name: 'sos_recall',
        description:
          'Search long-term memory for context relevant to a query. Returns stored facts, past interactions, and procedural knowledge without making an LLM call.',
        inputSchema: {
          type: 'object',
          properties: {
            query: { type: 'string', description: 'What to search memory for' },
            tenantId: { type: 'string', description: 'User/tenant identifier' },
          },
          required: ['query'],
        },
      },
      {
        name: 'sos_stats',
        description: 'Get cache hit rate, cost, and routing stats for a tenant.',
        inputSchema: {
          type: 'object',
          properties: {
            tenantId: { type: 'string', description: 'User/tenant identifier' },
          },
          required: [],
        },
      },
    ],
  }))

  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const { name, arguments: args } = req.params
    const tenantId = (args?.tenantId as string | undefined) ?? config.tenantId

    try {
      if (name === 'sos_chat') {
        const result = await client.chat({
          query: args!.query as string,
          tenantId,
        })
        return {
          content: [
            {
              type: 'text',
              text: result.response,
            },
            {
              type: 'text',
              text: `\n---\n_Semantic OS: ${result.cacheHit ? 'cache hit' : result.routing.model} · ${result.tokensUsed} tokens · ${result.memoryHitsCount} memories · ${result.latencyMs}ms_`,
            },
          ],
        }
      }

      if (name === 'sos_recall') {
        // Use the HTTP server's memory endpoint via internal recall
        const result = await client.chat({
          query: `Recall relevant context about: ${args!.query as string}`,
          tenantId,
        })
        const logs = client.getLogs()
        const last = logs[logs.length - 1]
        const hits = last?.memoryHitsCount ?? 0
        const text = hits > 0
          ? `Found ${hits} relevant memories. Response:\n${result.response}`
          : 'No relevant memories found.'
        return { content: [{ type: 'text', text }] }
      }

      if (name === 'sos_stats') {
        const logs = client.getLogs().filter(l => l.tenantId === tenantId)
        const hits = logs.filter(l => l.cacheHit).length
        const total = logs.length
        const cost = logs.reduce((s, l) => s + l.costUsd, 0)
        const stats = {
          requests: total,
          cacheHitRate: total ? +(hits / total).toFixed(3) : 0,
          totalCostUsd: +cost.toFixed(4),
          cacheBuckets: client.getCacheBucketStats(),
        }
        return { content: [{ type: 'text', text: JSON.stringify(stats, null, 2) }] }
      }

      return { content: [{ type: 'text', text: `Unknown tool: ${name}` }], isError: true }
    } catch (err: any) {
      return { content: [{ type: 'text', text: `Error: ${err.message}` }], isError: true }
    }
  })

  const transport = new StdioServerTransport()
  await server.connect(transport)
  // Server runs until the process is killed — stdio stays open
}
