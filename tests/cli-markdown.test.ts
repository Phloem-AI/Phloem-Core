import assert from 'node:assert/strict'
import test from 'node:test'
import { renderMarkdown } from '../src/cli/markdown.js'

test('CLI markdown renderer formats headings, emphasis, and inline code', () => {
  const rendered = renderMarkdown('# Findings\n\nA **verified** result with `evidence`.', 80)

  assert.match(rendered, /Findings/)
  assert.match(rendered, /\u001b\[1mverified\u001b\[0m/)
  assert.match(rendered, /\u001b\[33mevidence\u001b\[0m/)
  assert.doesNotMatch(rendered, /[#*`]/)
})
