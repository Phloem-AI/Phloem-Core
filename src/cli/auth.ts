import type { AsyncEntry } from '@napi-rs/keyring'
import { StringDecoder } from 'node:string_decoder'

const KEYRING_SERVICE = 'phloem-ai'
const AUTH_TOKEN_ACCOUNT = 'hosted-auth-token'
const LEGACY_SESSION_ACCOUNT = 'supabase-session'
const TOKEN_PROMPT = 'Sign up at https://phloem-ai.netlify.app and paste your auth token here: '

export async function getOrPromptForAuthToken(forcePrompt = false): Promise<string> {
  if (!forcePrompt) {
    const storedToken = await readCredential(AUTH_TOKEN_ACCOUNT)
    if (storedToken) return storedToken
  }

  const token = (await promptForSecret(TOKEN_PROMPT)).trim()
  if (!token) throw new Error('An auth token is required to start Phloem.')
  if (/\s/.test(token)) throw new Error('The auth token must not contain whitespace.')

  await writeCredential(AUTH_TOKEN_ACCOUNT, token)
  if (!forcePrompt) process.stdout.write('Auth token saved in the OS credential manager.\n')
  return token
}

export async function clearStoredAuthToken(): Promise<void> {
  await deleteCredential(AUTH_TOKEN_ACCOUNT)
  await deleteCredential(LEGACY_SESSION_ACCOUNT)
}

async function promptForSecret(prompt: string): Promise<string> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error('Auth token entry requires an interactive terminal. Run `phloem-ai login` from a terminal.')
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
      for (const character of decoder.write(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))) {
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
      finish(error instanceof Error ? error : new Error('Could not read the auth token from the terminal.'))
    }
  })
}

async function readCredential(account: string): Promise<string | null> {
  try {
    return await (await credentialEntry(account)).getPassword()
  } catch (error) {
    throw keyringError(error)
  }
}

async function writeCredential(account: string, value: string): Promise<void> {
  try {
    await (await credentialEntry(account)).setPassword(value)
  } catch (error) {
    throw keyringError(error)
  }
}

async function deleteCredential(account: string): Promise<void> {
  try {
    await (await credentialEntry(account)).deletePassword()
  } catch (error) {
    throw keyringError(error)
  }
}

async function credentialEntry(account: string): Promise<AsyncEntry> {
  const options = process.platform === 'linux' ? { linux: { store: 'secret-service' as const } } : undefined
  const { AsyncEntry } = await import('@napi-rs/keyring')
  return new AsyncEntry(KEYRING_SERVICE, account, options)
}

function keyringError(error: unknown): Error {
  const detail = error instanceof Error ? ` ${error.message}` : ''
  const platformHelp = process.platform === 'linux'
    ? ' Ensure a Secret Service provider (such as GNOME Keyring or KWallet) is installed and unlocked; Phloem will not fall back to non-persistent kernel storage.'
    : process.platform === 'win32'
      ? ' Ensure the Microsoft Visual C++ Redistributable is installed and Windows Credential Manager is available.'
    : ' Check that your operating-system credential manager is available.'
  return new Error(`Phloem could not access the OS credential manager.${platformHelp}${detail}`, { cause: error })
}
