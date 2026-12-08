import assert from 'node:assert/strict'
import test from 'node:test'
import { getChatEndpoint, PHLOEM_API_BASE_URL } from '../src/cli/backend.js'

test('default backend endpoint targets the hosted chat route', () => {
  assert.equal(PHLOEM_API_BASE_URL, 'https://server-nine-zeta-55.vercel.app')
  assert.equal(getChatEndpoint(), 'https://server-nine-zeta-55.vercel.app/chat')
})

test('backend endpoint follows the configured HTTPS production base', () => {
  assert.equal(getChatEndpoint('https://api.phloem.example'), 'https://api.phloem.example/chat')
})

test('backend endpoint rejects insecure non-loopback URLs and URL credentials', () => {
  assert.throws(() => getChatEndpoint('http://api.phloem.example'), /must use HTTPS/)
  assert.throws(() => getChatEndpoint('https://user:password@api.phloem.example'), /must not contain credentials/)
})
