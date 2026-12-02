export const PHLOEM_API_BASE_URL = 'https://server-nine-zeta-55.vercel.app'

export function getChatEndpoint(baseUrl = PHLOEM_API_BASE_URL): string {
  let base: URL
  try {
    base = new URL(baseUrl)
  } catch (error) {
    throw new Error('Phloem API base URL must be a valid absolute URL.', { cause: error })
  }

  const isLoopback = new Set(['localhost', '127.0.0.1', '[::1]']).has(base.hostname)
  if (base.protocol !== 'https:' && !(base.protocol === 'http:' && isLoopback)) {
    throw new Error('Phloem API base URL must use HTTPS except for a loopback development server.')
  }
  if (base.username || base.password || base.search || base.hash) {
    throw new Error('Phloem API base URL must not contain credentials, a query, or a fragment.')
  }

  return new URL('/chat', base).toString()
}
