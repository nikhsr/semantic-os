import { SemanticOS } from '@semantic-os/core'
import type { SosConfig } from './config.js'
import { saveConfig, isTokenExpired } from './config.js'
import { refreshAccessToken } from './oauth.js'

let instance: SemanticOS | null = null

export async function getClient(config: SosConfig): Promise<SemanticOS> {
  if (instance) return instance

  // Auto-refresh OAuth token if expiring soon
  let effectiveConfig = config
  if (config.authToken && config.refreshToken && isTokenExpired(config)) {
    try {
      const fresh = await refreshAccessToken(config.refreshToken)
      saveConfig({
        authToken: fresh.accessToken,
        refreshToken: fresh.refreshToken ?? config.refreshToken,
        tokenExpiresAt: fresh.expiresAt,
      })
      effectiveConfig = { ...config, authToken: fresh.accessToken }
    } catch {
      // Refresh failed — fall through with existing token, may get 401
    }
  }

  const providers: { type: 'anthropic' | 'copilot'; apiKey: string; authToken?: string }[] = []

  if (effectiveConfig.authToken) {
    providers.push({ type: 'anthropic', apiKey: '', authToken: effectiveConfig.authToken })
  } else if (effectiveConfig.anthropicApiKey) {
    providers.push({ type: 'anthropic', apiKey: effectiveConfig.anthropicApiKey })
  }

  if (effectiveConfig.githubToken) {
    providers.push({ type: 'copilot', apiKey: effectiveConfig.githubToken })
  }

  if (providers.length === 0) {
    throw new Error('No credentials configured. Run: sos auth login')
  }

  const os = new SemanticOS({
    qdrantUrl: effectiveConfig.qdrantUrl,
    providers,
    defaultProvider: effectiveConfig.defaultProvider,
  })

  await os.initialize()
  instance = os
  return os
}
