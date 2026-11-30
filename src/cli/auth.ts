import { AsyncEntry } from '@napi-rs/keyring'
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { createInterface } from 'node:readline/promises'
import { StringDecoder } from 'node:string_decoder'

const KEYRING_SERVICE = 'phloem-ai'
const KEYRING_ACCOUNT = 'supabase-session'
const AUTH_REQUIRED_MESSAGE = 'You are not signed in. Run `phloem-ai login` before starting an agent session.'

export type SupabaseConfig = {
  url: string
  publishableKey: string
}

type AuthStorage = {
  getItem(key: string): Promise<string | null>
  setItem(key: string, value: string): Promise<void>
  removeItem(key: string): Promise<void>
}

export function getSupabaseConfig(): SupabaseConfig {
  const url = process.env.PHLOEM_SUPABASE_URL?.trim() || process.env.SUPABASE_URL?.trim()
  const publishableKey =
    process.env.PHLOEM_SUPABASE_PUBLISHABLE_KEY?.trim() || process.env.SUPABASE_ANON_KEY?.trim()
  if (!url || !publishableKey) {
    throw new Error(
      'Supabase auth is not configured. Set PHLOEM_SUPABASE_URL and PHLOEM_SUPABASE_PUBLISHABLE_KEY (a Supabase publishable or anon key).',
    )
  }
  const parsedUrl = parseServiceUrl(url, 'Supabase URL')
  return { url: parsedUrl.toString().replace(/\/$/, ''), publishableKey }
}

export function getHostedApiUrl(): string {
  const value = process.env.PHLOEM_API_URL?.trim()
  if (!value) {
    throw new Error('The hosted Phloem API is not configured. Set PHLOEM_API_URL to its OpenAI-compatible chat-completions URL.')
  }
  return parseServiceUrl(value, 'Hosted API URL').toString()
}

export function createSupabaseClient(
  config: SupabaseConfig = getSupabaseConfig(),
  storage: AuthStorage = createKeyringStorage(),
): SupabaseClient {
  return createClient(config.url, config.publishableKey, {
    auth: {
      storage,
      persistSession: true,
      autoRefreshToken: false,
      detectSessionInUrl: false,
    },
  })
}

export async function getAccessToken(client: SupabaseClient): Promise<string> {
  const { data, error } = await client.auth.getSession()
  if (error) throw new Error(`Could not read the saved Supabase session: ${error.message}`, { cause: error })
  if (!data.session) throw new Error(AUTH_REQUIRED_MESSAGE)

  if ((data.session.expires_at ?? 0) * 1000 > Date.now() + 60_000) {
    return data.session.access_token
  }

  const { data: refreshed, error: refreshError } = await client.auth.refreshSession({
    refresh_token: data.session.refresh_token,
  })
  if (refreshError) {
    throw new Error(`Your Supabase session expired. Run \`phloem-ai login\` again: ${refreshError.message}`, {
      cause: refreshError,
    })
  }
  if (!refreshed.session) throw new Error(AUTH_REQUIRED_MESSAGE)
  return refreshed.session.access_token
}

export async function clearStoredSession(): Promise<void> {
  await createKeyringStorage().removeItem('supabase-session')
}

export async function promptForLine(prompt: string): Promise<string> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error('Authentication prompts require an interactive terminal.')
  }
  const readline = createInterface({ input: process.stdin, output: process.stdout })
  try {
    return (await readline.question(prompt)).trim()
  } finally {
    readline.close()
  }
}

export async function promptForSecret(prompt: string): Promise<string> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error('Authentication prompts require an interactive terminal.')
  }

  const input = process.stdin
  const decoder = new StringDecoder('utf8')
  const wasRaw = input.isRaw

  return new Promise<string>((resolve, reject) => {
    let value = ''
    let settled = false
    const cleanup = (): void => {
      input.removeListener('data', onData)
      input.removeListener('error', onError)
      input.setRawMode(wasRaw ?? false)
      input.pause()
      process.stdout.write('\n')
    }
    const finish = (error?: Error): void => {
      if (settled) return
      settled = true
      cleanup()
      if (error) reject(error)
      else resolve(value)
    }
    const onError = (error: Error): void => finish(error)
    const onData = (chunk: Buffer | string): void => {
      const characters = decoder.write(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
      for (const character of characters) {
        if (character === '\u0003') {
          finish(new Error('Authentication cancelled.'))
          return
        }
        if (character === '\r' || character === '\n') {
          finish()
          return
        }
        if (character === '\u007f' || character === '\b') {
          const codepoints = Array.from(value)
          codepoints.pop()
          value = codepoints.join('')
          continue
        }
        if (character >= ' ') value += character
      }
    }

    process.stdout.write(prompt)
    try {
      input.setRawMode(true)
      input.resume()
      input.on('data', onData)
      input.once('error', onError)
    } catch (error) {
      finish(error instanceof Error ? error : new Error('Could not read the password from the terminal.'))
    }
  })
}

function createKeyringStorage(): AuthStorage {
  const entryOptions = process.platform === 'linux' ? { linux: { store: 'secret-service' as const } } : undefined
  const entry = (): AsyncEntry => {
    try {
      return new AsyncEntry(KEYRING_SERVICE, KEYRING_ACCOUNT, entryOptions)
    } catch (error) {
      throw keyringError(error)
    }
  }

  return {
    async getItem() {
      try {
        return await entry().getPassword()
      } catch (error) {
        throw keyringError(error)
      }
    },
    async setItem(_key, value) {
      try {
        await entry().setPassword(value)
      } catch (error) {
        throw keyringError(error)
      }
    },
    async removeItem() {
      try {
        await entry().deletePassword()
      } catch (error) {
        throw keyringError(error)
      }
    },
  }
}

function keyringError(error: unknown): Error {
  const detail = error instanceof Error ? ` ${error.message}` : ''
  const platformHelp = process.platform === 'linux'
    ? ' Ensure a Secret Service provider (such as GNOME Keyring or KWallet) is installed and unlocked; Phloem will not fall back to non-persistent kernel storage.'
    : ' Check that your operating-system credential manager is available.'
  return new Error(`Phloem could not access the OS credential manager.${platformHelp}${detail}`, { cause: error })
}

function parseServiceUrl(value: string, label: string): URL {
  let url: URL
  try {
    url = new URL(value)
  } catch (error) {
    throw new Error(`${label} must be a valid absolute URL.`, { cause: error })
  }
  const localHosts = new Set(['localhost', '127.0.0.1', '[::1]'])
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && localHosts.has(url.hostname))) {
    throw new Error(`${label} must use HTTPS (HTTP is allowed only for localhost).`)
  }
  if (url.username || url.password || url.hash) {
    throw new Error(`${label} must not contain credentials or a URL fragment.`)
  }
  return url
}
