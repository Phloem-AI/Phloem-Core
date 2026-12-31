import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer, type Server } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import test from 'node:test'
import { loadPlanByName } from '../src/artifacts/store.js'
import {
  compactHistory,
  MAX_CONTEXT_CHARACTERS,
  MAX_TOOL_RESULT_CHARACTERS,
  parseRateLimitWaitMs,
  runAgentTurn,
  serializeToolResult,
  SYSTEM_PROMPT,
  type ChatMessage,
} from '../src/cli/agent.js'
import { buildAutoPlanName, closeCliSessions, getCliActiveSessions, invokeCliTool } from '../src/cli/tools.js'

function responseWithEvents(events: string[]): Response {
  const encoder = new TextEncoder()
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      for (const event of events) controller.enqueue(encoder.encode(event))
      controller.close()
    },
  }))
}

function finishSignalEvent(response: string, id = 'finish-call'): string {
  return `data: ${JSON.stringify({
    choices: [{
      delta: {
        tool_calls: [{
          index: 0,
          id,
          type: 'function',
          function: { name: 'phloem_finish', arguments: JSON.stringify({ response }) },
        }],
      },
    }],
  })}\n\n`
}

function responseWithFinishSignal(events: string[], response: string, id?: string): Response {
  const doneIndex = events.findIndex((event) => event.includes('data: [DONE]'))
  if (doneIndex < 0) throw new Error('A finished response must include a [DONE] event.')
  return responseWithEvents([
    ...events.slice(0, doneIndex),
    finishSignalEvent(response, id),
    ...events.slice(doneIndex),
  ])
}

function directToolCallEvent(name: string, argumentsText: string, id = 'direct-call'): string {
  return `data: ${JSON.stringify({
    choices: [{
      delta: {
        tool_calls: [{
          index: 0,
          id,
          type: 'function',
          function: { name, arguments: argumentsText },
        }],
      },
    }],
  })}\n\n`
}

const testRequestOptions = {
  apiUrl: 'https://api.phloem.test/v1/chat/completions',
  getAuthToken: async () => 'user-pat-token',
}

test('system prompt requests exhaustive app-flow coverage unless the user scopes the request', () => {
  assert.match(SYSTEM_PROMPT, /test every user-facing flow the app exposes as exhaustively as practical/i)
  assert.match(SYSTEM_PROMPT, /When the user names a specific flow, keep testing scoped to that flow/i)
  assert.match(SYSTEM_PROMPT, /custom upload control that opens the browser\/OS file chooser/i)
  assert.match(SYSTEM_PROMPT, /Only edit or delete saved plans when the user's own request explicitly asks for it/i)
})

test('agent parses streamed backend text across CRLF event boundaries', async (context) => {
  const chunks = [
    'data: {"choices":[{"delta":{"content":"Hello "}}]}\r\n\r\n',
    'data: {"choices":[{"delta":{"content":"Phloem"}}]}\r\n\r\n',
    'data: [DONE]\r\n\r\n',
  ]
  context.mock.method(globalThis, 'fetch', async () => responseWithFinishSignal(chunks, 'Hello Phloem'))
  const messages: ChatMessage[] = [{ role: 'system', content: 'system' }, { role: 'user', content: 'test' }]
  const deltas: string[] = []

  const response = await runAgentTurn(messages, {
    ...testRequestOptions,
    model: 'test-model',
    callbacks: { onTextDelta: (delta) => deltas.push(delta) },
  })

  assert.equal(response, 'Hello Phloem')
  assert.deepEqual(deltas, ['Hello ', 'Phloem'])
  assert.equal(messages.at(-1)?.role, 'assistant')
})

test('agent only completes after the explicit finish signal', async (context) => {
  let calls = 0
  let resets = 0
  context.mock.method(globalThis, 'fetch', async () => {
    calls += 1
    if (calls === 1) {
      return responseWithEvents([
        'data: {"choices":[{"delta":{"content":"An early answer."}}]}\n\n',
        'data: [DONE]\n\n',
      ])
    }
    return responseWithFinishSignal([
      'data: {"choices":[{"delta":{"content":"Draft response."}}]}\n\n',
      'data: [DONE]\n\n',
    ], 'Final findings report.')
  })
  const messages: ChatMessage[] = [{ role: 'system', content: 'system' }, { role: 'user', content: 'test' }]

  const response = await runAgentTurn(messages, {
    ...testRequestOptions,
    model: 'test-model',
    callbacks: { onTextReset: () => { resets += 1 } },
  })

  assert.equal(response, 'Final findings report.')
  assert.equal(calls, 2)
  assert.equal(resets, 1)
  assert.equal(messages.at(-1)?.role, 'assistant')
  assert.equal(messages.some((message) => message.role === 'user' && message.content.includes('phloem_finish')), true)
})

test('agent surfaces repeated text-only responses instead of retrying forever', async (context) => {
  const repeatedResponse = 'Please provide the website URL and testing objective.'
  let calls = 0
  let resets = 0
  context.mock.method(globalThis, 'fetch', async () => {
    calls += 1
    return responseWithEvents([
      `data: ${JSON.stringify({ choices: [{ delta: { content: repeatedResponse } }] })}\n\n`,
      'data: [DONE]\n\n',
    ])
  })
  const messages: ChatMessage[] = [{ role: 'system', content: SYSTEM_PROMPT }, { role: 'user', content: 'Hi' }]

  const response = await runAgentTurn(messages, {
    ...testRequestOptions,
    model: 'test-model',
    callbacks: { onTextReset: () => { resets += 1 } },
  })

  assert.equal(calls, 2)
  assert.equal(resets, 1)
  assert.equal(response, `${repeatedResponse}\n\n[Phloem warning: the model did not signal completion; this response may be incomplete.]`)
  assert.equal(messages.at(-1)?.role, 'assistant')
  assert.equal(messages.at(-1)?.content, response)
})

test('agent dispatches direct tool calls and requires failure recovery before finishing', async (context) => {
  const invalidPlanSaveArguments = JSON.stringify({
    input: JSON.stringify({
      name: 'invalid-plan',
      sessionId: 'cad2f572-8b2f-4325-b4f8-5d6b780ed875',
      flows: [{
        id: 'login-flow',
        steps: [{
          op: 'fill',
          target: { role: 'textbox', name: 'Password' },
          value: 'do-not-display-this',
          purpose: 'Enter password',
        }],
      }],
    }),
  })
  const responses = [
    responseWithEvents([
      directToolCallEvent('plan_save', invalidPlanSaveArguments, 'save-call'),
      'data: [DONE]\n\n',
    ]),
    responseWithFinishSignal([
      'data: [DONE]\n\n',
    ], 'Plan saving failed.', 'premature-finish'),
    responseWithFinishSignal([
      'data: [DONE]\n\n',
    ], 'Plan saving failed validation; no plan was saved.', 'final-finish'),
  ]
  context.mock.method(globalThis, 'fetch', async () => {
    const response = responses.shift()
    if (!response) throw new Error('Unexpected extra Groq request in test.')
    return response
  })
  const messages: ChatMessage[] = [{ role: 'system', content: 'system' }, { role: 'user', content: 'save a plan' }]
  const toolResults: Array<{ name: string; result: unknown; isError: boolean }> = []
  const displayedArguments: string[] = []

  const response = await runAgentTurn(messages, {
    ...testRequestOptions,
    model: 'test-model',
    callbacks: {
      onToolCall: (_name, argumentsText) => displayedArguments.push(argumentsText),
      onToolResult: (name, result, isError) => toolResults.push({ name, result, isError }),
    },
  })

  assert.equal(response, 'Plan saving failed validation; no plan was saved.')
  assert.equal(responses.length, 0)
  assert.deepEqual(toolResults.map(({ name, isError }) => [name, isError]), [
    ['plan_save', true],
    ['phloem_finish', true],
  ])
  assert.equal(JSON.stringify(toolResults[0]?.result).includes('unknown Phloem tool call'), false)
  assert.match(JSON.stringify(toolResults[1]?.result), /previous plan_save call failed/)
  assert.equal(displayedArguments[0]?.includes('do-not-display-this'), false)
  assert.match(displayedArguments[0] ?? '', /redacted/)
  const actionMessage = messages.find(
    (message): message is Extract<ChatMessage, { role: 'assistant' }> =>
      message.role === 'assistant' && message.tool_calls?.some((call) => call.id === 'save-call') === true,
  )
  const savedCall = actionMessage?.role === 'assistant'
    ? actionMessage.tool_calls?.find((call) => call.id === 'save-call')
    : undefined
  assert.equal(savedCall?.function.name, 'phloem')
  assert.equal(JSON.parse(savedCall?.function.arguments ?? '{}').tool, 'plan_save')
})

test('agent reports a timed-out tool to the model and allows it to retry', async (context) => {
  const previousTimeout = process.env.PHLOEM_TOOL_TIMEOUT_MS
  process.env.PHLOEM_TOOL_TIMEOUT_MS = '10'
  context.after(() => {
    if (previousTimeout === undefined) delete process.env.PHLOEM_TOOL_TIMEOUT_MS
    else process.env.PHLOEM_TOOL_TIMEOUT_MS = previousTimeout
  })

  const planSaveArguments = JSON.stringify({
    input: JSON.stringify({
      name: 'retry-plan',
      flows: [{
        id: 'main-flow',
        preconditions: [],
        steps: [{
          op: { type: 'navigate', url: 'https://example.test/' },
          purpose: 'Open the page',
          expect: [{ type: 'titleIncludes', text: 'Example' }],
        }],
      }],
    }),
  })
  const responses = [
    responseWithEvents([directToolCallEvent('plan_save', planSaveArguments, 'first-save'), 'data: [DONE]\n\n']),
    responseWithEvents([directToolCallEvent('plan_save', planSaveArguments, 'retry-save'), 'data: [DONE]\n\n']),
    responseWithFinishSignal(['data: [DONE]\n\n'], 'The plan was saved.'),
  ]
  let requests = 0
  context.mock.method(globalThis, 'fetch', async () => {
    requests += 1
    const response = responses.shift()
    if (!response) throw new Error('Unexpected extra hosted AI request in test.')
    return response
  })
  let toolInvocations = 0
  const toolResults: Array<{ result: unknown; isError: boolean }> = []
  const messages: ChatMessage[] = [{ role: 'system', content: 'system' }, { role: 'user', content: 'Save a plan.' }]

  const response = await runAgentTurn(messages, {
    ...testRequestOptions,
    model: 'test-model',
    invokeTool: async () => {
      toolInvocations += 1
      if (toolInvocations === 1) return new Promise<never>(() => {})
      return { savedPlans: [{ alreadySaved: true }] }
    },
    callbacks: { onToolResult: (_name, result, isError) => toolResults.push({ result, isError }) },
  })

  assert.equal(response, 'The plan was saved.')
  assert.equal(requests, 3)
  assert.equal(toolInvocations, 2)
  assert.deepEqual(toolResults.map(({ isError }) => isError), [true, false])
  assert.match(JSON.stringify(toolResults[0]?.result), /execution timeout/)
  assert.ok(messages.some((message) => message.role === 'tool' && message.tool_call_id === 'first-save'))
})

test('first hosted-backend request uses the user auth token', async (context) => {
  let requestBody = ''
  let requestUrl = ''
  let authorization = ''
  context.mock.method(globalThis, 'fetch', async (input: Parameters<typeof fetch>[0], init: Parameters<typeof fetch>[1]) => {
    requestUrl = String(input)
    requestBody = String(init?.body ?? '')
    authorization = new Headers(init?.headers).get('authorization') ?? ''
    return responseWithFinishSignal(['data: {"choices":[{"delta":{"content":"Ready."}}]}\n\n', 'data: [DONE]\n\n'], 'Ready.')
  })
  const messages: ChatMessage[] = [
    { role: 'system', content: SYSTEM_PROMPT },
    { role: 'user', content: 'Test this website.' },
  ]

  await runAgentTurn(messages, { ...testRequestOptions, model: 'phloem-internal' })

  assert.equal(requestUrl, testRequestOptions.apiUrl)
  assert.equal(authorization, 'Bearer user-pat-token')
  const body = JSON.parse(requestBody) as {
    messages: Array<{ role: string; content: string }>
    tools: Array<{ function: { name: string; description: string } }>
    max_completion_tokens?: number
    stream_options?: { include_usage?: boolean }
  }
  assert.equal(body.tools.length, 2)
  assert.equal(body.tools[0]?.function.name, 'phloem')
  assert.equal(body.tools[1]?.function.name, 'phloem_finish')
  assert.match(body.messages[0]?.content ?? '', /session is not needed to clarify or decline/)
  assert.match(body.tools[0]?.function.description ?? '', /Call this function only/)
  assert.match(body.tools[0]?.function.description ?? '', /plan_save.*assertion-bearing tests/)
  assert.match(body.tools[0]?.function.description ?? '', /plan_update.*targeted changes/)
  assert.match(body.tools[0]?.function.description ?? '', /plan_delete.*permanently delete/i)
  assert.match(body.tools[0]?.function.description ?? '', /session_end.*Save a verified test/)
  assert.match(body.tools[1]?.function.description ?? '', /clarifications or refusals without a session/)
  assert.equal(body.max_completion_tokens, undefined)
  assert.equal(body.stream_options?.include_usage, true)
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

  const routedArguments = JSON.stringify({ tool: 'plan_list', input: {} })
  const responses = [
    responseWithEvents([
      `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{
        index: 0,
        id: 'call-1',
        type: 'function',
        function: { name: 'phloem', arguments: routedArguments.slice(0, 12) },
      }] } }] })}\r\n\r\n`,
      `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{
        index: 0,
        function: { arguments: routedArguments.slice(12) },
      }] } }] })}\r\n\r\n`,
      'data: [DONE]\r\n\r\n',
    ]),
    responseWithFinishSignal([
      'data: {"choices":[{"delta":{"content":"No plans yet."}}]}\r\n\r\n',
      'data: [DONE]\r\n\r\n',
    ], 'No plans yet.'),
  ]
  context.mock.method(globalThis, 'fetch', async () => {
    const response = responses.shift()
    if (!response) throw new Error('Unexpected extra Groq request in test.')
    return response
  })
  const messages: ChatMessage[] = [{ role: 'system', content: 'system' }, { role: 'user', content: 'list plans' }]
  const toolResults: unknown[] = []

  const response = await runAgentTurn(messages, {
    ...testRequestOptions,
    model: 'test-model',
    callbacks: { onToolResult: (_name, result) => toolResults.push(result) },
  })

  assert.equal(response, 'No plans yet.')
  assert.deepEqual(toolResults, [[]])
  assert.ok(messages.some((message) => message.role === 'tool' && message.content === '[]'))
  assert.equal(responses.length, 0)
})

test('plan tools apply targeted edits and delete only the named saved plan', async (context) => {
  const dataDirectory = mkdtempSync(join(tmpdir(), 'phloem-plan-tools-'))
  const previousDataDirectory = process.env.PHLOEM_DATA_DIR
  process.env.PHLOEM_DATA_DIR = dataDirectory
  context.after(() => {
    if (previousDataDirectory === undefined) delete process.env.PHLOEM_DATA_DIR
    else process.env.PHLOEM_DATA_DIR = previousDataDirectory
    rmSync(dataDirectory, { recursive: true, force: true })
  })

  await invokeCliTool('plan_save', {
    name: 'editable-plan',
    source: 'Initial plan',
    flows: [{
      id: 'main-flow',
      steps: [
        {
          op: { type: 'navigate', url: 'https://example.test/' },
          purpose: 'Open the page',
          expect: [{ type: 'titleIncludes', text: 'Example' }],
        },
        {
          op: { type: 'click', target: { role: 'button', name: 'Continue' } },
          purpose: 'Continue',
          expect: [],
        },
      ],
    }],
  })

  const updateResult = await invokeCliTool('plan_update', {
    planName: 'editable-plan',
    operations: [
      {
        action: 'updateStep',
        flowId: 'main-flow',
        stepNumber: 1,
        changes: { purpose: 'Open the example page' },
      },
      { action: 'setMetadata', changes: { source: 'Updated by request' } },
    ],
  }) as { updated: boolean; name: string; operationsApplied: number }
  assert.deepEqual(updateResult, {
    updated: true,
    name: 'editable-plan',
    path: 'phloem/editable-plan.json',
    operationsApplied: 2,
    flowIds: ['main-flow'],
  })

  const updatedPlan = await loadPlanByName('editable-plan')
  assert.equal(updatedPlan.plan.source, 'Updated by request')
  assert.equal(updatedPlan.plan.flows[0]?.steps[0]?.purpose, 'Open the example page')
  assert.equal(updatedPlan.plan.flows[0]?.steps[1]?.purpose, 'Continue')

  const deleteResult = await invokeCliTool('plan_delete', { planName: 'editable-plan' })
  assert.deepEqual(deleteResult, {
    deleted: true,
    name: 'editable-plan',
    path: 'phloem/editable-plan.json',
  })
  await assert.rejects(() => loadPlanByName('editable-plan'), /No saved plan named/)
})

test('agent redacts sensitive browser fill values before display callbacks', async (context) => {
  const toolArguments = {
    sessionId: '00000000-0000-4000-8000-000000000001',
    op: {
      type: 'fill',
      target: { role: 'textbox', name: 'Password' },
      value: 'do-not-display-this',
    },
  }
  const toolCallChunk = `data: ${JSON.stringify({
    choices: [{
      delta: {
        tool_calls: [{
          index: 0,
          id: 'call-1',
          type: 'function',
          function: {
            name: 'phloem',
            arguments: JSON.stringify({ tool: 'browser_act', input: toolArguments }),
          },
        }],
      },
    }],
  })}\r\n\r\n`
  const responses = [
    responseWithEvents([toolCallChunk, 'data: [DONE]\r\n\r\n']),
    responseWithFinishSignal(
      ['data: {"choices":[{"delta":{"content":"Done."}}]}\n\n', 'data: [DONE]\n\n'],
      'Done.',
      'rejected-finish',
    ),
    responseWithFinishSignal(
      ['data: {"choices":[{"delta":{"content":"Done."}}]}\n\n', 'data: [DONE]\n\n'],
      'Done.',
      'actual-finish',
    ),
  ]
  context.mock.method(globalThis, 'fetch', async () => {
    const response = responses.shift()
    if (!response) throw new Error('Unexpected extra Groq request in test.')
    return response
  })
  const messages: ChatMessage[] = [{ role: 'system', content: 'system' }, { role: 'user', content: 'fill password' }]
  const displayedArguments: string[] = []

  await runAgentTurn(messages, {
    ...testRequestOptions,
    model: 'test-model',
    callbacks: {
      onToolCall: (name, args) => {
        if (name === 'browser_act') displayedArguments.push(args)
      },
    },
  })

  assert.equal(displayedArguments.length, 1)
  assert.equal(displayedArguments[0]?.includes('do-not-display-this'), false)
  assert.equal(JSON.parse(displayedArguments[0]!).op.value, '[redacted]')
  assert.equal(responses.length, 0)
})

test('agent reports streamed token usage', async (context) => {
  context.mock.method(globalThis, 'fetch', async () => responseWithFinishSignal([
    'data: {"choices":[{"delta":{"content":"Hi"}}]}\n\n',
    'data: {"choices":[],"usage":{"prompt_tokens":12,"completion_tokens":3,"total_tokens":15}}\n\n',
    'data: [DONE]\n\n',
  ], 'Hi'))
  const messages: ChatMessage[] = [{ role: 'system', content: 'system' }, { role: 'user', content: 'test' }]
  let usage: unknown

  const response = await runAgentTurn(messages, {
    ...testRequestOptions,
    model: 'test-model',
    callbacks: { onUsage: (value) => { usage = value } },
  })

  assert.equal(response, 'Hi')
  assert.deepEqual(usage, { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 })
})

test('rate-limit waits are parsed from backend error text and headers', () => {
  const errorBody = JSON.stringify({
    error: {
      message:
        'Rate limit reached for model `phloem-internal` on output tokens per minute (OTPM): Limit 1000, Used 243, Requested 900. Please try again in 8.58s.',
    },
  })
  assert.equal(parseRateLimitWaitMs(errorBody), 8_580)
  assert.equal(parseRateLimitWaitMs('Please try again in 1m30s.'), 90_000)
  assert.equal(parseRateLimitWaitMs('Please try again in 500ms.'), 500)
  assert.equal(parseRateLimitWaitMs('no hint'), undefined)
  assert.equal(parseRateLimitWaitMs('no hint', '7'), 7_000)
})

test('agent waits for the stated delay and retries a 429 once', async (context) => {
  let calls = 0
  let waitStartedAt = 0
  let retryStartedAt = 0
  context.mock.method(globalThis, 'fetch', async () => {
    calls += 1
    if (calls === 1) {
      return new Response(JSON.stringify({
        error: { message: 'Rate limit reached. Please try again in 0.01s.' },
      }), { status: 429, headers: { 'content-type': 'application/json' } })
    }
    return responseWithFinishSignal([
      'data: {"choices":[{"delta":{"content":"Recovered"}}]}\n\n',
      'data: [DONE]\n\n',
    ], 'Recovered')
  })
  const messages: ChatMessage[] = [{ role: 'system', content: 'system' }, { role: 'user', content: 'test' }]
  const waits: Array<{ waitMs: number; attempt: number }> = []

  const response = await runAgentTurn(messages, {
    ...testRequestOptions,
    model: 'phloem-internal',
    callbacks: {
      onRateLimitWait: (waitMs, attempt) => {
        waits.push({ waitMs, attempt })
        waitStartedAt = Date.now()
      },
    },
  })

  assert.equal(response, 'Recovered')
  assert.equal(calls, 2)
  retryStartedAt = Date.now()
  assert.equal(waits.length, 1)
  assert.equal(waits[0]?.attempt, 1)
  assert.ok((waits[0]?.waitMs ?? 0) >= 250 && (waits[0]?.waitMs ?? 0) < 1_000)
  assert.ok(retryStartedAt - waitStartedAt >= (waits[0]?.waitMs ?? 0) - 25)
})

test('agent exits after the single rate-limit retry also fails', async (context) => {
  let calls = 0
  context.mock.method(globalThis, 'fetch', async () => {
    calls += 1
    return new Response(JSON.stringify({
      error: { message: 'Rate limit reached. Please try again in 0s.' },
    }), { status: 429, headers: { 'content-type': 'application/json' } })
  })
  const messages: ChatMessage[] = [{ role: 'system', content: 'system' }, { role: 'user', content: 'test' }]
  let waits = 0

  await assert.rejects(
    runAgentTurn(messages, {
      ...testRequestOptions,
      model: 'phloem-internal',
      callbacks: { onRateLimitWait: () => { waits += 1 } },
    }),
    /HTTP 429/,
  )
  assert.equal(calls, 2)
  assert.equal(waits, 1)
})

test('agent does not retry non-rate-limit HTTP errors', async (context) => {
  let calls = 0
  context.mock.method(globalThis, 'fetch', async () => {
    calls += 1
    return new Response('Request too large.', { status: 413 })
  })

  await assert.rejects(
    runAgentTurn(
      [{ role: 'system', content: 'system' }, { role: 'user', content: 'test' }],
      { ...testRequestOptions, model: 'phloem-internal' },
    ),
    /HTTP 413/,
  )
  assert.equal(calls, 1)
})

test('agent tells users how to replace a rejected auth token', async (context) => {
  context.mock.method(globalThis, 'fetch', async () => new Response('Unauthorized', { status: 401 }))

  await assert.rejects(
    runAgentTurn(
      [{ role: 'system', content: 'system' }, { role: 'user', content: 'test' }],
      { ...testRequestOptions, model: 'test-model' },
    ),
    /phloem-ai login.*current token/i,
  )
})

test('agent cancellation interrupts the rate-limit wait without retrying', async (context) => {
  const controller = new AbortController()
  let calls = 0
  context.mock.method(globalThis, 'fetch', async () => {
    calls += 1
    return new Response(JSON.stringify({
      error: { message: 'Rate limit reached. Please try again in 10s.' },
    }), { status: 429, headers: { 'content-type': 'application/json' } })
  })

  await assert.rejects(
    runAgentTurn(
      [{ role: 'system', content: 'system' }, { role: 'user', content: 'test' }],
      {
      ...testRequestOptions,
        model: 'phloem-internal',
        signal: controller.signal,
        callbacks: { onRateLimitWait: () => controller.abort() },
      },
    ),
    /abort/i,
  )
  assert.equal(calls, 1)
})

test('uncapped history retains every tool result and preserves tool-call pairing', () => {
  const messages: ChatMessage[] = [
    { role: 'system', content: 'system' },
    { role: 'user', content: 'test' },
  ]
  for (let index = 0; index < 10; index += 1) {
    const id = `call-${index}`
    messages.push({
      role: 'assistant',
      content: 'thinking '.repeat(50),
      tool_calls: [{
        id,
        type: 'function',
        function: { name: 'phloem', arguments: JSON.stringify({ tool: 'observe', input: { sessionId: 'x'.repeat(100) } }) },
      }],
    })
    messages.push({
      role: 'tool',
      tool_call_id: id,
      content: JSON.stringify({
        url: `https://example.test/${index}`,
        title: `Page ${index}`,
        interactive: Array.from({ length: 40 }, (_, item) => `button "B${item}"`),
        snapshot: 'x'.repeat(1_200),
      }),
    })
  }

  compactHistory(messages)

  assert.equal(MAX_CONTEXT_CHARACTERS, Number.POSITIVE_INFINITY)
  assert.equal(messages.some((message) => message.role === 'tool' && message.content.includes('"evicted":true')), false)
  const oldestResult = messages.find((message) => message.role === 'tool' && message.tool_call_id === 'call-0')
  assert.ok(oldestResult?.role === 'tool' && oldestResult.content.includes('Page 0'))
  const latestResult = messages.find((message) => message.role === 'tool' && message.tool_call_id === 'call-9')
  assert.ok(latestResult?.role === 'tool' && latestResult.content.includes('Page 9'))
  const toolIds = new Set(messages.flatMap((message) => (message.role === 'tool' ? [message.tool_call_id] : [])))
  for (const message of messages) {
    if (message.role !== 'assistant' || !message.tool_calls) continue
    for (const call of message.tool_calls) assert.ok(toolIds.has(call.id), `missing tool result for ${call.id}`)
  }
})

test('uncapped history keeps every recent tool result', () => {
  const messages: ChatMessage[] = [
    { role: 'system', content: 'system' },
    { role: 'user', content: 'Check the page and report what changed.' },
  ]
  for (let index = 0; index < 3; index += 1) {
    const id = `recent-${index}`
    messages.push({
      role: 'assistant',
      content: null,
      tool_calls: [{
        id,
        type: 'function',
        function: { name: 'phloem', arguments: JSON.stringify({ tool: 'observe', input: { sessionId: 'session' } }) },
      }],
    })
    messages.push({
      role: 'tool',
      tool_call_id: id,
      content: JSON.stringify({ url: 'https://example.test', snapshot: `observation-${index} ${'page content '.repeat(20)}` }),
    })
  }

  compactHistory(messages)

  assert.equal(messages.some((message) => message.role === 'tool' && message.content.includes('"evicted":true')), false)
  for (let index = 0; index < 3; index += 1) {
    const result = messages.find((message) => message.role === 'tool' && message.tool_call_id === `recent-${index}`)
    assert.ok(result?.role === 'tool' && result.content.includes(`observation-${index}`))
  }
})

test('tool results keep their full payload when no result cap is set', () => {
  const serialized = serializeToolResult({
    url: 'https://example.test',
    text: 'x'.repeat(5_000),
    items: Array.from({ length: 100 }, (_, index) => index),
  })

  assert.equal(MAX_TOOL_RESULT_CHARACTERS, Number.POSITIVE_INFINITY)
  const parsed = JSON.parse(serialized) as { text: string; items: number[] }
  assert.equal(parsed.text.length, 5_000)
  assert.equal(parsed.items.length, 100)
})

test('agent permits more than 24 tool calls in one response', async (context) => {
  const toolCalls = Array.from({ length: 25 }, (_, index) => ({
    index,
    id: `call-${index}`,
    type: 'function',
    function: { name: 'phloem', arguments: JSON.stringify({ tool: 'plan_list', input: {} }) },
  }))
  const chunk = `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: toolCalls } }] })}\r\n\r\n`
  const responses = [
    responseWithEvents([chunk, 'data: [DONE]\r\n\r\n']),
    responseWithFinishSignal(['data: {"choices":[{"delta":{"content":"All calls completed."}}]}\n\n', 'data: [DONE]\n\n'], 'All calls completed.'),
  ]
  context.mock.method(globalThis, 'fetch', async () => {
    const response = responses.shift()
    if (!response) throw new Error('Unexpected extra Groq request in test.')
    return response
  })
  const messages: ChatMessage[] = [{ role: 'system', content: 'system' }, { role: 'user', content: 'list plans repeatedly' }]

  const response = await runAgentTurn(messages, { ...testRequestOptions, model: 'test-model' })

  assert.equal(response, 'All calls completed.')
  assert.equal(responses.length, 0)
})

test('agent permits more than 24 tool rounds in one turn', async (context) => {
  let calls = 0
  context.mock.method(globalThis, 'fetch', async () => {
    calls += 1
    if (calls <= 25) {
      return responseWithEvents([
        `data: ${JSON.stringify({
          choices: [{
            delta: {
              tool_calls: [{
                index: 0,
                id: `call-${calls}`,
                type: 'function',
                function: { name: 'phloem', arguments: JSON.stringify({ tool: 'plan_list', input: {} }) },
              }],
            },
          }],
        })}\n\n`,
        'data: [DONE]\n\n',
      ])
    }
    return responseWithFinishSignal([
      'data: {"choices":[{"delta":{"content":"Completed after 25 tool rounds."}}]}\n\n',
      'data: [DONE]\n\n',
    ], 'Completed after 25 tool rounds.')
  })
  const messages: ChatMessage[] = [{ role: 'system', content: 'system' }, { role: 'user', content: 'keep checking plans' }]

  const response = await runAgentTurn(messages, { ...testRequestOptions, model: 'test-model' })

  assert.equal(response, 'Completed after 25 tool rounds.')
  assert.equal(calls, 26)
})

test('automatic plan names use the website hostname', () => {
  assert.equal(buildAutoPlanName('Shop.Example.com'), 'shop-example-com-plan')
  assert.equal(buildAutoPlanName('Shop.Example.com', 2), 'shop-example-com-plan-2')
  assert.equal(buildAutoPlanName('localhost'), 'localhost-plan')
  assert.equal(buildAutoPlanName('!!!'), 'phloem-plan')
})

test('session_start reuses active sessions and session_end is idempotent', async (context) => {
  await closeCliSessions()
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/html' })
    response.end('<!doctype html><html><body><h1>Session fixture</h1></body></html>')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Could not bind session fixture.')
  const url = `http://127.0.0.1:${address.port}/`
  context.after(async () => {
    await closeCliSessions()
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
  })

  const first = await invokeCliTool('session_start', {
    url,
    initialWaitMs: 0,
  }) as { sessionId: string; activeSessions: Array<{ id: string }> }

  const second = await invokeCliTool('session_start', {
    url,
    initialWaitMs: 0,
  }) as { sessionId: string; activeSessions: Array<{ id: string }> }

  assert.equal(second.sessionId, first.sessionId)
  assert.equal(second.activeSessions.length, 1)
  assert.equal(getCliActiveSessions().length, 1)

  const endedFirst = await invokeCliTool('session_end', { sessionId: first.sessionId }) as {
    sessionId: string
    activeSessions: Array<unknown>
  }
  const endedSecond = await invokeCliTool('session_end', { sessionId: first.sessionId }) as {
    sessionId: string
  }

  assert.equal(endedFirst.sessionId, first.sessionId)
  assert.equal(endedFirst.activeSessions.length, 0)
  assert.equal(endedSecond.sessionId, first.sessionId)
  assert.equal(getCliActiveSessions().length, 0)
})
