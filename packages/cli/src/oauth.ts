import http from 'http'
import crypto from 'crypto'
import { exec } from 'child_process'

const CLIENT_ID = '9d1c250a-e61b-44d9-88ed-5944d1962f5e'
const AUTHORIZE_URL = 'https://claude.ai/oauth/authorize'
const TOKEN_URL = 'https://claude.ai/v1/oauth/token'
const REDIRECT_URI = 'https://platform.claude.com/oauth/code/callback'
const SCOPE = 'org:create_api_key user:profile user:inference user:sessions:claude_code user:mcp_servers'

export interface OAuthTokens {
  accessToken: string
  refreshToken?: string
  expiresAt?: number   // ms since epoch
}

export async function startOAuthFlow(): Promise<OAuthTokens> {
  const port = await findFreePort()

  const codeVerifier = base64url(crypto.randomBytes(32))
  const codeChallenge = base64url(crypto.createHash('sha256').update(codeVerifier).digest())

  // Encode port in state so platform.claude.com/oauth/code/callback can bridge back to us
  const statePayload = { port, nonce: base64url(crypto.randomBytes(8)) }
  const state = base64url(Buffer.from(JSON.stringify(statePayload)))

  const authUrl = new URL(AUTHORIZE_URL)
  authUrl.searchParams.set('response_type', 'code')
  authUrl.searchParams.set('client_id', CLIENT_ID)
  authUrl.searchParams.set('redirect_uri', REDIRECT_URI)
  authUrl.searchParams.set('scope', SCOPE)
  authUrl.searchParams.set('state', state)
  authUrl.searchParams.set('code_challenge', codeChallenge)
  authUrl.searchParams.set('code_challenge_method', 'S256')

  console.log('\n  Opening browser for Claude authorization...')
  console.log(`  If the browser does not open, visit:\n  ${authUrl.toString()}\n`)
  openBrowser(authUrl.toString())

  const code = await waitForCallback(port, state).catch(async (err) => {
    if (!err.message.includes('timeout')) throw err
    // Callback page may not bridge back — ask user to paste the code
    return promptForCode()
  })

  process.stdout.write('  Exchanging code for token...')
  const tokens = await exchangeCode(code, codeVerifier)
  process.stdout.write(' done\n\n')

  return tokens
}

export async function refreshAccessToken(refreshToken: string): Promise<OAuthTokens> {
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      grant_type: 'refresh_token',
      client_id: CLIENT_ID,
      refresh_token: refreshToken,
    }),
  })

  if (!res.ok) {
    const text = await res.text()
    throw new Error(`Token refresh failed (${res.status}): ${text}`)
  }

  return parseTokenResponse(await res.json())
}

async function exchangeCode(code: string, codeVerifier: string): Promise<OAuthTokens> {
  const payload = {
    grant_type: 'authorization_code',
    client_id: CLIENT_ID,
    code,
    code_verifier: codeVerifier,
    redirect_uri: REDIRECT_URI,
  }

  // Try JSON first, fall back to form-encoded
  for (const contentType of ['application/json', 'application/x-www-form-urlencoded'] as const) {
    const body = contentType === 'application/json'
      ? JSON.stringify(payload)
      : new URLSearchParams(payload as any).toString()

    const res = await fetch(TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': contentType },
      body,
    })

    const text = await res.text()
    if (res.ok) return parseTokenResponse(JSON.parse(text))

    // If it's a format error, try the other content type
    let parsed: any = {}
    try { parsed = JSON.parse(text) } catch {}
    const isFormatError = parsed?.error?.message?.toLowerCase().includes('format') ||
      parsed?.error?.message?.toLowerCase().includes('content')

    if (!isFormatError) {
      // A real error (bad code, expired, etc.) — no point retrying with different content-type
      throw new Error(`Token exchange failed (${res.status}): ${text}`)
    }

    process.stderr.write(`  [debug] ${contentType} → ${res.status}: ${text.slice(0, 120)}\n`)
  }

  throw new Error('Token exchange failed with both JSON and form-encoded content types')
}

function parseTokenResponse(json: any): OAuthTokens {
  if (!json.access_token) throw new Error(`No access_token in response: ${JSON.stringify(json)}`)
  return {
    accessToken: json.access_token,
    refreshToken: json.refresh_token,
    expiresAt: json.expires_in ? Date.now() + json.expires_in * 1000 : undefined,
  }
}

function waitForCallback(port: number, expectedState: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      server.close()
      reject(new Error('OAuth timeout — no callback received'))
    }, 90_000)

    const server = http.createServer((req, res) => {
      // CORS headers so platform.claude.com JS can POST/GET to us
      res.setHeader('Access-Control-Allow-Origin', 'https://platform.claude.com')
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type')

      if (req.method === 'OPTIONS') {
        res.writeHead(204); res.end(); return
      }

      const url = new URL(req.url!, `http://127.0.0.1:${port}`)
      if (url.pathname !== '/callback') {
        res.writeHead(404); res.end(); return
      }

      // Handle both GET (browser redirect) and POST (JS fetch from callback page)
      if (req.method === 'POST') {
        let body = ''
        req.on('data', chunk => { body += chunk })
        req.on('end', () => {
          try {
            const params = new URLSearchParams(body)
            const code = params.get('code')
            const state = params.get('state')
            const error = params.get('error')

            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ ok: true }))

            clearTimeout(timeout)
            server.close()

            if (error) return reject(new Error(`OAuth error: ${error}`))
            if (state !== expectedState) return reject(new Error('OAuth state mismatch'))
            if (!code) return reject(new Error('No auth code in POST body'))
            resolve(code)
          } catch (err: any) {
            res.writeHead(400); res.end()
            reject(err)
          }
        })
        return
      }

      // GET — browser navigated here from platform.claude.com callback page
      const rawCode = url.searchParams.get('code')
      const code = rawCode ? extractCode(rawCode) : null
      const state = url.searchParams.get('state')
      const error = url.searchParams.get('error')

      res.writeHead(200, { 'Content-Type': 'text/html' })
      res.end(`<!DOCTYPE html><html><body style="font-family:sans-serif;text-align:center;padding:60px">
        <h2>${error ? '✗ Authorization failed' : '✓ Authorization successful'}</h2>
        <p>${error ? `Error: ${error}` : 'You can close this tab and return to the terminal.'}</p>
      </body></html>`)

      clearTimeout(timeout)
      server.close()

      if (error) return reject(new Error(`OAuth error: ${error}`))
      // Only reject if state is present AND wrong — platform page may not forward it
      if (state && state !== expectedState) return reject(new Error('OAuth state mismatch'))
      if (!code) return reject(new Error('No auth code in callback'))
      resolve(code)
    })

    server.listen(port, '127.0.0.1')
    server.on('error', (err) => { clearTimeout(timeout); reject(err) })
  })
}

async function promptForCode(): Promise<string> {
  const readline = await import('readline')
  return new Promise((resolve, reject) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
    process.stdout.write('\n  No automatic callback received.\n')
    process.stdout.write('  After authorizing in the browser, copy the URL from the address bar\n')
    process.stdout.write('  and paste it here (or just the "code=..." value):\n  > ')
    rl.question('', (answer) => {
      rl.close()
      const raw = answer.trim()
      if (!raw) { reject(new Error('No code entered')); return }
      resolve(extractCode(raw))
    })
  })
}

function extractCode(raw: string): string {
  // Strip fragment — everything from # onwards is state, not code
  const withoutFragment = raw.split('#')[0]

  // If user pasted a full URL, extract the `code` query param
  try {
    const url = new URL(withoutFragment)
    const code = url.searchParams.get('code')
    if (code) return code
  } catch {
    // Not a URL — treat the whole string as the code
  }

  return withoutFragment
}

function openBrowser(url: string): void {
  const cmd = process.platform === 'win32'
    ? `start "" "${url}"`
    : process.platform === 'darwin'
    ? `open "${url}"`
    : `xdg-open "${url}"`
  exec(cmd, () => {})
}

async function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = http.createServer()
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address()
      srv.close(() => resolve((addr as any).port))
    })
    srv.on('error', reject)
  })
}

function base64url(buf: Buffer): string {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '')
}
