import fs from 'fs'
import path from 'path'
import os from 'os'

const CONFIG_DIR = path.join(os.homedir(), '.config', 'semantic-os')
const CONFIG_FILE = path.join(CONFIG_DIR, 'config.json')

export interface SosConfig {
  // OAuth (preferred — from `sos auth login` web flow)
  authToken?: string
  refreshToken?: string
  tokenExpiresAt?: number   // ms epoch

  // Fallback: raw API key (for CI/headless use)
  anthropicApiKey?: string
  githubToken?: string

  defaultProvider: 'anthropic' | 'copilot'
  qdrantUrl: string
  tenantId: string
}

const DEFAULTS: SosConfig = {
  defaultProvider: 'anthropic',
  qdrantUrl: 'http://localhost:6333',
  tenantId: os.userInfo().username,
}

export function loadConfig(): SosConfig {
  let stored: Partial<SosConfig> = {}
  try {
    stored = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'))
  } catch {
    // no config yet
  }

  return {
    ...DEFAULTS,
    ...stored,
    // Env vars override stored config
    anthropicApiKey: process.env.ANTHROPIC_API_KEY ?? stored.anthropicApiKey,
    authToken: process.env.ANTHROPIC_AUTH_TOKEN ?? stored.authToken,
    githubToken: process.env.GITHUB_TOKEN ?? stored.githubToken,
  }
}

export function saveConfig(updates: Partial<SosConfig>): void {
  fs.mkdirSync(CONFIG_DIR, { recursive: true })
  const current = loadConfig()
  const next = { ...current, ...updates }
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(next, null, 2))
}

export function configPath(): string {
  return CONFIG_FILE
}

export function hasAuth(config: SosConfig): boolean {
  return !!(config.authToken || config.anthropicApiKey || config.githubToken)
}

export function isTokenExpired(config: SosConfig): boolean {
  if (!config.tokenExpiresAt) return false
  // Refresh 5 minutes before expiry
  return Date.now() > config.tokenExpiresAt - 5 * 60 * 1000
}
