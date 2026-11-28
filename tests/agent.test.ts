import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import test from 'node:test'
import { runAgentTurn, type ChatMessage } from '../src/cli/agent.js'

function responseWithEvents(events: string[]): Response {
  const encoder = new TextEncoder()
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      for (const event of events) controller.enqueue(encoder.encode(event))
      controller.close()
    },
  }))
}

test('agent parses streamed Groq text across CRLF event boundaries', async (context) => {
  const chunks = [
    'data: {"choices":[{"delta":{"content":"Hello "}}]}\r\n\r\n',
    'data: {"choices":[{"delta":{"content":"Phloem"}}]}\r\n\r\n',
    'data: [DONE]\r\n\r\n',
  ]
  context.mock.method(globalThis, 'fetch', async () => responseWithEvents(chunks))
  const messages: ChatMessage[] = [{ role: 'system', content: 'system' }, { role: 'user', content: 'test' }]
  const deltas: string[] = []

  const response = await runAgentTurn(messages, {
    apiKey: 'test-key',
    model: 'test-model',
    callbacks: { onTextDelta: (delta) => deltas.push(delta) },
  })

  assert.equal(response, 'Hello Phloem')
  assert.deepEqual(deltas, ['Hello ', 'Phloem'])
  assert.equal(messages.at(-1)?.role, 'assistant')
})

test('agent validates tool calls and appends tool results before continuing', async (context) => {
  const dataDirectory = mkdtempSync(join(tmpdir(), 'phloem-agent-'))
  const previousDataDirectory = process.env.PHLOEM_DATA_DIR
  process.env.PHLOEM_DATA_DIR = dataDirectory
  context.after(() => {
    if (previousDataDirectory === undefined) delete process.env.PHLOEM_DATA_DIR
    else process.env.PHLOEM_DATA_DIR = previousDataDirectory
    rmSync(dataDirectory, { recursive: true, force: true })
  })

  const responses = [
    responseWithEvents([
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call-1","type":"function","function":{"name":"plan_list","arguments":"{"}}]}}]}\r\n\r\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"}"}}]}}]}\r\n\r\n',
      'data: [DONE]\r\n\r\n',
    ]),
    responseWithEvents([
      'data: {"choices":[{"delta":{"content":"No plans yet."}}]}\r\n\r\n',
      'data: [DONE]\r\n\r\n',
    ]),
  ]
  context.mock.method(globalThis, 'fetch', async () => {
    const response = responses.shift()
    if (!response) throw new Error('Unexpected extra Groq request in test.')
    return response
  })
  const messages: ChatMessage[] = [{ role: 'system', content: 'system' }, { role: 'user', content: 'list plans' }]
  const toolResults: unknown[] = []

  const response = await runAgentTurn(messages, {
    apiKey: 'test-key',
    model: 'test-model',
    callbacks: { onToolResult: (_name, result) => toolResults.push(result) },
  })

  assert.equal(response, 'No plans yet.')
  assert.deepEqual(toolResults, [[]])
  assert.ok(messages.some((message) => message.role === 'tool' && message.content === '[]'))
  assert.equal(responses.length, 0)
})
