import type { AsyncEntry } from '@napi-rs/keyring'
import { createInterface } from 'node:readline'

const KEYRING_SERVICE = 'phloem-ai'
const AUTH_TOKEN_ACCOUNT = 'hosted-auth-token'
const LEGACY_SESSION_ACCOUNT = 'supabase-session'
const TOKEN_PROMPT = 'Sign up at https://phloem-ai.netlify.app and paste your auth token here: '

export async function getOrPromptForAuthToken(forcePrompt = false): Promise<string> {
  if (!forcePrompt) {
    const storedToken = await readCredential(AUTH_TOKEN_ACCOUNT)
    if (storedToken) return storedToken
  }

  const token = (await promptForAuthToken(TOKEN_PROMPT)).trim()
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

async function promptForAuthToken(prompt: string): Promise<string> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error('Auth token entry requires an interactive terminal. Run `phloem-ai login` from a terminal.')
  }

  const readline = createInterface({
    input: process.stdin,
    output: process.stdout,
    terminal: true,
  })

  return new Promise<string>((resolve, reject) => {
    let settled = false
    const finish = (error?: Error, value?: string): void => {
      if (settled) return
      settled = true
      process.stdin.removeListener('error', onError)
      readline.removeListener('SIGINT', onSigint)
      readline.close()
      if (error) reject(error)
      else resolve(value ?? '')
    }
    const onError = (error: Error): void => finish(error)
    const onSigint = (): void => finish(new Error('Authentication cancelled.'))
    process.stdin.once('error', onError)
    readline.once('SIGINT', onSigint)
    readline.question(prompt, (value) => finish(undefined, value))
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
