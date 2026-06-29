import readline from 'readline'
import type { SemanticOS, Message } from '@semantic-os/core'
import type { SosConfig } from './config.js'

const BOLD  = (s: string) => `\x1b[1m${s}\x1b[0m`
const DIM   = (s: string) => `\x1b[2m${s}\x1b[0m`
const CYAN  = (s: string) => `\x1b[36m${s}\x1b[0m`
const GREEN = (s: string) => `\x1b[32m${s}\x1b[0m`
const GRAY  = (s: string) => `\x1b[90m${s}\x1b[0m`

export async function runRepl(client: SemanticOS, config: SosConfig): Promise<void> {
  const history: Message[] = []

  console.log(BOLD('\n  Semantic OS'))
  console.log(DIM('  Memory · Caching · Smart routing\n'))
  console.log(GRAY('  Type a prompt and press Enter. Ctrl+C or /exit to quit.'))
  console.log(GRAY('  Commands: /clear  /memory  /stats  /exit\n'))

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    terminal: true,
  })

  const prompt = () => rl.question(CYAN('you › '), onInput)

  const onInput = async (input: string) => {
    const trimmed = input.trim()
    if (!trimmed) { prompt(); return }

    // Built-in commands
    if (trimmed === '/exit' || trimmed === '/quit') { rl.close(); return }

    if (trimmed === '/clear') {
      history.length = 0
      console.log(GRAY('  Session cleared.\n'))
      prompt(); return
    }

    if (trimmed === '/memory') {
      printStats(client, config)
      prompt(); return
    }

    if (trimmed === '/stats') {
      printStats(client, config)
      prompt(); return
    }

    try {
      process.stdout.write(GRAY('  thinking…'))
      const result = await client.chat({
        query: trimmed,
        tenantId: config.tenantId,
        history,
      })
      process.stdout.write('\r' + ' '.repeat(14) + '\r')  // clear "thinking…"

      // Show routing metadata on the same line as the separator
      const meta = buildMeta(result)
      console.log(GRAY(`  ─── ${meta}`))
      console.log(`\n${GREEN('sos')} › ${result.response}\n`)

      history.push({ role: 'user', content: trimmed })
      history.push({ role: 'assistant', content: result.response })
    } catch (err: any) {
      process.stdout.write('\r' + ' '.repeat(14) + '\r')
      console.error(GRAY(`  error: ${err.message}\n`))
    }

    prompt()
  }

  rl.on('close', () => {
    console.log(GRAY('\n  Bye.\n'))
    process.exit(0)
  })

  prompt()
}

function buildMeta(result: Awaited<ReturnType<SemanticOS['chat']>>): string {
  const parts: string[] = []
  if (result.cacheHit) {
    parts.push('cache hit · 0 tokens')
  } else {
    parts.push(`${result.routing.model} · ${result.tokensUsed} tokens · $${result.routing.estimatedCostUsd.toFixed(5)}`)
  }
  if (result.memoryHitsCount > 0) parts.push(`${result.memoryHitsCount} memories`)
  parts.push(`${result.latencyMs}ms`)
  return parts.join(' · ')
}

function printStats(client: SemanticOS, config: SosConfig): void {
  const logs = client.getLogs()
  const tenant = logs.filter(l => l.tenantId === config.tenantId)
  const hits = tenant.filter(l => l.cacheHit).length
  const total = tenant.length
  const cost = tenant.reduce((s, l) => s + l.costUsd, 0)
  console.log(GRAY(`
  Stats for ${config.tenantId}
  ─────────────────────────
  Requests   : ${total}
  Cache hits : ${hits} (${total ? Math.round(hits / total * 100) : 0}%)
  Total cost : $${cost.toFixed(4)}
  Buckets    : ${JSON.stringify(client.getCacheBucketStats(), null, 0)}
`))
}
