import http from 'http'
import https from 'https'
import type { SemanticOS } from '@semantic-os/core'

const ANTHROPIC_HOST = 'api.anthropic.com'

export async function startProxy(
  client: SemanticOS | null,
  tenantId: string
): Promise<{ port: number; close: () => void }> {
  const server = http.createServer((req, res) => {
    if (req.method === 'POST' && req.url?.startsWith('/v1/messages')) {
      handleMessages(req, res, client, tenantId).catch((err) => {
        if (!res.headersSent) {
          res.writeHead(500, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: err.message }))
        }
      })
    } else {
      passthrough(req, res)
    }
  })

  const port = await new Promise<number>((resolve, reject) => {
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      resolve((server.address() as any).port)
    })
  })

  return { port, close: () => server.close() }
}

async function handleMessages(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  client: SemanticOS | null,
  tenantId: string
): Promise<void> {
  const rawBody = await readBody(req)
  const body = JSON.parse(rawBody)
  const isStreaming = body.stream === true

  const query = extractQuery(body)

  // No client (no stored credentials) — pure passthrough
  if (!client || !query) {
    return passthrough(req, res, rawBody)
  }

  // Check cache + recall memory
  const { cacheHit, memoryContext, suggestedModel } = await client.proxyLookup(query, tenantId)

  if (cacheHit) {
    // Serve from cache — no LLM call needed
    console.error(`[sos] cache hit for: ${query.slice(0, 60)}`)
    if (isStreaming) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
      sendSSEResponse(res, cacheHit, body.model ?? suggestedModel)
    } else {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(makeJsonResponse(cacheHit, body.model ?? suggestedModel)))
    }
    return
  }

  // Cache miss — forward to real Anthropic API with memory injected + model routed
  const enrichedBody = {
    ...body,
    model: suggestedModel,   // apply routing decision
    system: body.system
      ? `${body.system}${memoryContext}`
      : memoryContext || undefined,
  }

  console.error(`[sos] routing to ${suggestedModel}${memoryContext ? ' (+memory)' : ''}`)

  // Forward and capture response for writing back
  const responseText = await forwardToAnthropic(req, res, enrichedBody, rawBody)

  if (responseText) {
    client.proxyWrite(query, responseText, tenantId)
  }
}

function forwardToAnthropic(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  enrichedBody: any,
  rawBody: string
): Promise<string> {
  return new Promise((resolve) => {
    const outBody = JSON.stringify(enrichedBody)
    const options: https.RequestOptions = {
      hostname: ANTHROPIC_HOST,
      port: 443,
      path: req.url,
      method: 'POST',
      headers: {
        ...filterHeaders(req.headers),
        'content-length': Buffer.byteLength(outBody).toString(),
      },
    }

    const proxyReq = https.request(options, (proxyRes) => {
      res.writeHead(proxyRes.statusCode ?? 200, proxyRes.headers)

      let captured = ''
      const isSSE = (proxyRes.headers['content-type'] ?? '').includes('text/event-stream')

      proxyRes.on('data', (chunk: Buffer) => {
        res.write(chunk)
        if (isSSE) {
          captured += chunk.toString()
        }
      })

      proxyRes.on('end', () => {
        res.end()
        resolve(extractTextFromSSE(captured) || extractTextFromJSON(captured))
      })
    })

    proxyReq.on('error', (err) => {
      if (!res.headersSent) {
        res.writeHead(502)
        res.end(JSON.stringify({ error: err.message }))
      }
      resolve('')
    })

    proxyReq.write(outBody)
    proxyReq.end()
  })
}

function passthrough(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  bufferedBody?: string
): void {
  const options: https.RequestOptions = {
    hostname: ANTHROPIC_HOST,
    port: 443,
    path: req.url,
    method: req.method,
    headers: filterHeaders(req.headers),
  }

  const proxyReq = https.request(options, (proxyRes) => {
    res.writeHead(proxyRes.statusCode ?? 200, proxyRes.headers)
    proxyRes.pipe(res)
  })

  proxyReq.on('error', () => { if (!res.headersSent) { res.writeHead(502); res.end() } })

  if (bufferedBody) {
    proxyReq.end(bufferedBody)
  } else {
    req.pipe(proxyReq)
  }
}

// ---------- helpers ----------

function extractQuery(body: any): string {
  const messages: any[] = body.messages ?? []
  const last = [...messages].reverse().find(m => m.role === 'user')
  if (!last) return ''
  if (typeof last.content === 'string') return last.content
  if (Array.isArray(last.content)) {
    return last.content.find((b: any) => b.type === 'text')?.text ?? ''
  }
  return ''
}

function filterHeaders(headers: http.IncomingHttpHeaders): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(headers)) {
    if (['host', 'connection', 'transfer-encoding'].includes(k)) continue
    if (Array.isArray(v)) out[k] = v[0]
    else if (v) out[k] = v
  }
  out['host'] = ANTHROPIC_HOST
  return out
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = ''
    req.on('data', c => { data += c })
    req.on('end', () => resolve(data))
    req.on('error', reject)
  })
}

function makeJsonResponse(text: string, model: string): object {
  return {
    id: 'msg_sos_cache',
    type: 'message',
    role: 'assistant',
    model,
    content: [{ type: 'text', text }],
    stop_reason: 'end_turn',
    stop_sequence: null,
    usage: { input_tokens: 0, output_tokens: text.split(/\s+/).length },
  }
}

function sendSSEResponse(res: http.ServerResponse, text: string, model: string): void {
  const wordCount = text.split(/\s+/).length
  const send = (event: string, data: object) => {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
  }

  send('message_start', {
    type: 'message_start',
    message: { id: 'msg_sos_cache', type: 'message', role: 'assistant',
      content: [], model, stop_reason: null, stop_sequence: null,
      usage: { input_tokens: 0, output_tokens: 0 } },
  })
  send('content_block_start', { type: 'content_block_start', index: 0,
    content_block: { type: 'text', text: '' } })
  send('ping', { type: 'ping' })
  send('content_block_delta', { type: 'content_block_delta', index: 0,
    delta: { type: 'text_delta', text } })
  send('content_block_stop', { type: 'content_block_stop', index: 0 })
  send('message_delta', { type: 'message_delta',
    delta: { stop_reason: 'end_turn', stop_sequence: null },
    usage: { output_tokens: wordCount } })
  send('message_stop', { type: 'message_stop' })
  res.end()
}

function extractTextFromSSE(raw: string): string {
  const texts: string[] = []
  for (const line of raw.split('\n')) {
    if (!line.startsWith('data: ')) continue
    try {
      const d = JSON.parse(line.slice(6))
      if (d.type === 'content_block_delta' && d.delta?.type === 'text_delta') {
        texts.push(d.delta.text)
      }
    } catch { /* skip */ }
  }
  return texts.join('')
}

function extractTextFromJSON(raw: string): string {
  try {
    const d = JSON.parse(raw)
    return d.content?.find((b: any) => b.type === 'text')?.text ?? ''
  } catch {
    return ''
  }
}
