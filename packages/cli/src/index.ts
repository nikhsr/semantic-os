#!/usr/bin/env node
import readline from 'readline'
import { Command } from 'commander'
import { loadConfig, saveConfig, hasAuth, configPath } from './config.js'
import { getClient } from './client.js'
import { runRepl } from './repl.js'
import { runMcp } from './mcp.js'
import { startOAuthFlow } from './oauth.js'
import { startProxy } from './proxy.js'

const program = new Command()

program
  .name('sos')
  .description('Semantic OS — memory, caching, and smart routing for Claude')
  .version('0.1.0')

// ── sos auth ────────────────────────────────────────────────────────────────
const auth = program.command('auth').description('Manage authentication')

auth
  .command('login')
  .description('Save credentials — reads from environment or prompts for API key')
  .action(async () => {
    console.log('\n  Semantic OS — Auth\n')

    // 1. Prefer credentials already in the environment (Claude Code / headroom-style)
    const envToken = process.env.ANTHROPIC_AUTH_TOKEN
    const envKey   = process.env.ANTHROPIC_API_KEY

    if (envToken) {
      saveConfig({ authToken: envToken, anthropicApiKey: undefined })
      console.log(`  ✓ Using ANTHROPIC_AUTH_TOKEN from environment`)
      console.log(`  ✓ Saved to ${configPath()}\n`)
      return
    }

    if (envKey) {
      saveConfig({ anthropicApiKey: envKey, authToken: undefined })
      console.log(`  ✓ Using ANTHROPIC_API_KEY from environment`)
      console.log(`  ✓ Saved to ${configPath()}\n`)
      return
    }

    // 2. Nothing in environment — prompt for API key
    console.log('  No credentials found in environment.')
    console.log('  Tip: if you use Claude Code, run `sos wrap` instead — no auth setup needed.\n')

    const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
    const ask = (q: string) => new Promise<string>(res => rl.question(q, res))
    const key = await ask('  Anthropic API key (sk-ant-...): ')
    rl.close()

    if (!key.trim().startsWith('sk-')) {
      console.error('  Invalid key format. Expected sk-ant-...')
      process.exit(1)
    }

    saveConfig({ anthropicApiKey: key.trim(), authToken: undefined })
    console.log(`\n  ✓ Saved to ${configPath()}\n`)
  })

auth
  .command('status')
  .description('Show current auth status')
  .action(() => {
    const config = loadConfig()
    const oauthExpiry = config.tokenExpiresAt
      ? new Date(config.tokenExpiresAt).toLocaleString()
      : null
    console.log('\n  Auth status')
    if (config.authToken) {
      console.log(`  Claude OAuth : ✓ active${oauthExpiry ? ` (expires ${oauthExpiry})` : ''}`)
    } else {
      console.log(`  Claude OAuth : ✗ not set`)
    }
    console.log(`  API key      : ${config.anthropicApiKey ? '✓ configured' : '✗ not set'}`)
    console.log(`  Copilot      : ${config.githubToken ? '✓ configured' : '✗ not set'}`)
    console.log(`  Config       : ${configPath()}`)
    console.log(`  Tenant       : ${config.tenantId}`)
    console.log(`  Qdrant       : ${config.qdrantUrl}\n`)
  })

auth
  .command('logout')
  .description('Remove stored credentials')
  .action(() => {
    saveConfig({
      anthropicApiKey: undefined,
      githubToken: undefined,
      authToken: undefined,
      refreshToken: undefined,
      tokenExpiresAt: undefined,
    })
    console.log('  ✓ Credentials removed.\n')
  })

// ── sos chat [prompt] ────────────────────────────────────────────────────────
program
  .command('chat [prompt]')
  .description('Chat — interactive REPL if no prompt given, single shot otherwise')
  .action(async (prompt?: string) => {
    const config = loadConfig()
    if (!hasAuth(config)) {
      console.error('\n  No API key. Run: sos auth login\n')
      process.exit(1)
    }

    let client
    try {
      client = await getClient(config)
    } catch (err: any) {
      console.error(`\n  Failed to connect: ${err.message}`)
      console.error('  Is Qdrant running? Start it with: sos qdrant\n')
      process.exit(1)
    }

    if (prompt) {
      // Single-shot mode
      try {
        const result = await client.chat({ query: prompt, tenantId: config.tenantId })
        console.log(result.response)
        if (process.env.SOS_VERBOSE) {
          console.error(`\n[${result.cacheHit ? 'cache' : result.routing.model}] ${result.tokensUsed} tokens · ${result.latencyMs}ms`)
        }
      } catch (err: any) {
        console.error(`Error: ${err.message}`)
        process.exit(1)
      }
    } else {
      await runRepl(client, config)
    }
  })

// ── sos stats ─────────────────────────────────────────────────────────────
program
  .command('stats')
  .description('Show routing and cache stats')
  .action(async () => {
    const config = loadConfig()
    if (!hasAuth(config)) { console.error('\n  Run: sos auth login\n'); process.exit(1) }
    const client = await getClient(config)
    const logs = client.getLogs().filter(l => l.tenantId === config.tenantId)
    const hits = logs.filter(l => l.cacheHit).length
    const total = logs.length
    const cost = logs.reduce((s, l) => s + l.costUsd, 0)
    console.log('\n  Semantic OS — Stats')
    console.log(`  Tenant      : ${config.tenantId}`)
    console.log(`  Requests    : ${total}`)
    console.log(`  Cache hits  : ${hits} (${total ? Math.round(hits / total * 100) : 0}%)`)
    console.log(`  Total cost  : $${cost.toFixed(4)}`)
    const buckets = client.getCacheBucketStats()
    if (Object.keys(buckets).length) {
      console.log(`  Buckets     : ${JSON.stringify(buckets)}`)
    }
    console.log()
  })

// ── sos mcp ──────────────────────────────────────────────────────────────
program
  .command('mcp')
  .description('Run as an MCP server (for Claude Code integration via stdio)')
  .action(async () => {
    const config = loadConfig()
    if (!hasAuth(config)) {
      process.stderr.write('No API key configured. Run: sos auth login\n')
      process.exit(1)
    }
    let client
    try {
      client = await getClient(config)
    } catch (err: any) {
      process.stderr.write(`Failed to connect to Qdrant: ${err.message}\n`)
      process.exit(1)
    }
    // MCP uses stdio — don't write to stdout after this point
    await runMcp(client, config)
  })

// ── sos qdrant ────────────────────────────────────────────────────────────
program
  .command('qdrant')
  .description('Start Qdrant locally (downloads binary if needed)')
  .action(async () => {
    const { execSync, spawn } = await import('child_process')
    const fs = await import('fs')
    const os = await import('os')
    const path = await import('path')

    const bin = path.join(os.tmpdir(), 'qdrant')
    const storageDir = path.join(os.homedir(), '.config', 'semantic-os', 'qdrant-storage')
    fs.mkdirSync(storageDir, { recursive: true })

    if (!fs.existsSync(bin)) {
      const arch = process.arch === 'arm64' ? 'aarch64' : 'x86_64'
      const url = `https://github.com/qdrant/qdrant/releases/latest/download/qdrant-${arch}-apple-darwin.tar.gz`
      console.log('  Downloading Qdrant...')
      execSync(`curl -fsSL "${url}" | tar -xz -C "${os.tmpdir()}" qdrant`, { stdio: 'inherit' })
      fs.chmodSync(bin, 0o755)
    }

    // Check if Qdrant is already running on 6333
    try {
      const res = await fetch('http://localhost:6333/healthz', { signal: AbortSignal.timeout(1000) })
      if (res.ok) {
        console.log('  Qdrant is already running on http://localhost:6333')
        return
      }
    } catch { /* not running — start it */ }

    console.log(`  Starting Qdrant on http://localhost:6333`)
    console.log(`  Storage: ${storageDir}\n`)

    const proc = spawn(bin, [], { cwd: storageDir, stdio: 'inherit' })

    proc.on('error', (err: any) => {
      if (err.code === 'EADDRINUSE') {
        console.error('  Port 6333 is in use. Run: lsof -ti:6333 | xargs kill')
      } else {
        console.error('  Qdrant failed to start:', err.message)
      }
      process.exit(1)
    })

    proc.on('exit', (code: number | null) => process.exit(code ?? 0))
    process.on('SIGINT', () => proc.kill())
    process.on('SIGTERM', () => proc.kill())
  })

// ── sos wrap ──────────────────────────────────────────────────────────────
program
  .command('wrap')
  .description('Launch claude with Semantic OS as the API proxy (cache + memory + routing)')
  .option('--no-route', 'Disable model routing — keep the model claude requests')
  .allowUnknownOption()
  .action(async (opts, cmd) => {
    const config = loadConfig()

    // In wrap mode, Claude Code's own auth headers pass through the proxy to Anthropic.
    // Our client is only needed for the cache/memory layer — skip it gracefully if no creds.
    let client: Awaited<ReturnType<typeof getClient>> | null = null
    if (hasAuth(config)) {
      try { client = await getClient(config) } catch { /* cache/memory unavailable */ }
    }

    const { port, close } = await startProxy(client, config.tenantId)

    console.error(`  [sos] Proxy running on http://127.0.0.1:${port}`)
    console.error(`  [sos] Starting claude with Semantic OS layer...\n`)

    const { spawn, execFileSync } = await import('child_process')
    const claudeArgs = cmd.args.filter((a: string) => a !== 'wrap')

    // Resolve claude binary — check common locations
    let claudeBin = 'claude'
    try {
      claudeBin = execFileSync('which', ['claude'], { encoding: 'utf8' }).trim()
    } catch {
      const candidates = [
        `${process.env.HOME}/.local/bin/claude`,
        '/usr/local/bin/claude',
        '/opt/homebrew/bin/claude',
      ]
      for (const c of candidates) {
        try { execFileSync('test', ['-x', c]); claudeBin = c; break } catch {}
      }
    }

    console.error(`  [sos] Using claude at: ${claudeBin}`)

    const proc = spawn(claudeBin, claudeArgs, {
      stdio: 'inherit',
      env: {
        ...process.env,
        ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`,
        ...(config.authToken ? { ANTHROPIC_AUTH_TOKEN: config.authToken } : {}),
        ...(config.anthropicApiKey ? { ANTHROPIC_API_KEY: config.anthropicApiKey } : {}),
      },
    })

    proc.on('error', (err: Error) => {
      console.error(`\n  [sos] Failed to launch claude: ${err.message}`)
      console.error(`  [sos] Tried: ${claudeBin}`)
      console.error(`  [sos] Make sure claude is installed: https://claude.ai/code`)
      close()
      process.exit(1)
    })

    proc.on('exit', (code: number | null) => {
      close()
      if (client) {
        const logs = client.getLogs()
        const hits = logs.filter(l => l.cacheHit).length
        if (logs.length > 0) {
          console.error(`\n  [sos] Session stats: ${logs.length} requests · ${hits} cache hits · $${logs.reduce((s, l) => s + l.costUsd, 0).toFixed(4)} saved`)
        }
      }
      process.exit(code ?? 0)
    })

    process.on('SIGINT', () => proc.kill('SIGINT'))
    process.on('SIGTERM', () => proc.kill('SIGTERM'))
  })

// ── default: no subcommand → REPL ────────────────────────────────────────
program.action(async () => {
  const config = loadConfig()
  if (!hasAuth(config)) {
    console.error('\n  No API key. Run: sos auth login\n')
    process.exit(1)
  }
  let client
  try {
    client = await getClient(config)
  } catch (err: any) {
    console.error(`\n  Could not connect to Qdrant: ${err.message}`)
    console.error('  Start it with: sos qdrant\n')
    process.exit(1)
  }
  await runRepl(client, config)
})

program.parseAsync(process.argv)
