import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import test from 'node:test'
import { runCli } from '../src/cli.js'
import { disableArtifactPersistence } from '../src/artifacts/persistence.js'
import { savePlan, saveRunRecord } from '../src/artifacts/store.js'

function responseWithFinishSignal(response: string): Response {
  const encoder = new TextEncoder()
  const events = [
    `data: ${JSON.stringify({ choices: [{ delta: { content: response } }] })}\n\n`,
    `data: ${JSON.stringify({
      choices: [{
        delta: {
          tool_calls: [{
            index: 0,
            id: 'finish-call',
            type: 'function',
            function: { name: 'phloem_finish', arguments: JSON.stringify({ response }) },
          }],
        },
      }],
    })}\n\n`,
    'data: [DONE]\n\n',
  ]
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      for (const event of events) controller.enqueue(encoder.encode(event))
      controller.close()
    },
  }))
}

test('headless agent runs write a report, use the provided PAT, and persist no artifacts', async (context) => {
  const sandbox = mkdtempSync(join(tmpdir(), 'phloem-headless-'))
  const previousCwd = process.cwd()
  const previousDataDirectory = process.env.PHLOEM_DATA_DIR
  const previousToken = process.env.PHLOEM_AUTH_TOKEN
  process.chdir(sandbox)
  delete process.env.PHLOEM_DATA_DIR
  delete process.env.PHLOEM_AUTH_TOKEN
  context.after(() => {
    process.chdir(previousCwd)
    if (previousDataDirectory === undefined) delete process.env.PHLOEM_DATA_DIR
    else process.env.PHLOEM_DATA_DIR = previousDataDirectory
    if (previousToken === undefined) delete process.env.PHLOEM_AUTH_TOKEN
    else process.env.PHLOEM_AUTH_TOKEN = previousToken
    rmSync(sandbox, { recursive: true, force: true })
  })

  const authorizations: string[] = []
  context.mock.method(globalThis, 'fetch', async (_input: Parameters<typeof fetch>[0], init: Parameters<typeof fetch>[1]) => {
    authorizations.push(new Headers(init?.headers).get('authorization') ?? '')
    return responseWithFinishSignal('All checks passed.')
  })

  const flagExit = await runCli([
    '--headless',
    '--auth-token',
    'flag-pat-token',
    '--report',
    'reports/test-report.md',
    'Test https://example.test',
  ])

  assert.equal(flagExit, 0)
  assert.equal(authorizations[0], 'Bearer flag-pat-token')
  assert.match(readFileSync(join(sandbox, 'reports', 'test-report.md'), 'utf8'), /All checks passed\./)
  assert.equal(existsSync(join(sandbox, 'plans')), false)
  assert.equal(existsSync(join(sandbox, 'runs')), false)
  assert.equal(existsSync(join(sandbox, 'evidence')), false)

  process.env.PHLOEM_AUTH_TOKEN = 'env-pat-token'
  const envExit = await runCli(['--print', 'Test https://example.test'])

  assert.equal(envExit, 0)
  assert.equal(authorizations[1], 'Bearer env-pat-token')
  assert.match(readFileSync(join(sandbox, 'test-report.md'), 'utf8'), /All checks passed\./)
  assert.equal(existsSync(join(sandbox, 'plans')), false)
  assert.equal(existsSync(join(sandbox, 'runs')), false)
  assert.equal(existsSync(join(sandbox, 'evidence')), false)
})

test('artifact persistence can be disabled for headless runs', async (context) => {
  const sandbox = mkdtempSync(join(tmpdir(), 'phloem-headless-store-'))
  const previousDataDirectory = process.env.PHLOEM_DATA_DIR
  process.env.PHLOEM_DATA_DIR = sandbox
  context.after(() => {
    if (previousDataDirectory === undefined) delete process.env.PHLOEM_DATA_DIR
    else process.env.PHLOEM_DATA_DIR = previousDataDirectory
    rmSync(sandbox, { recursive: true, force: true })
  })

  const restore = disableArtifactPersistence()
  try {
    await assert.rejects(
      () => savePlan({
        schemaVersion: '2',
        name: 'headless-plan',
        source: 'headless test',
        startUrl: 'http://127.0.0.1:4545/',
        origins: ['http://127.0.0.1:4545'],
        flows: [{
          id: 'main',
          preconditions: [],
          steps: [{
            op: { type: 'navigate', url: 'http://127.0.0.1:4545/' },
            purpose: 'open home',
            expect: [],
          }],
        }],
        globalAssertions: [],
      }),
      /disabled in headless mode/,
    )
    await assert.rejects(
      () => saveRunRecord({
        schemaVersion: '2',
        runId: 'headless-run',
        startedAt: '2026-01-01T00:00:00.000Z',
        endedAt: '2026-01-01T00:00:01.000Z',
        url: 'http://127.0.0.1:4545/',
        verdict: 'passed',
        steps: [],
        facts: [],
        evidencePaths: [],
      }),
      /disabled in headless mode/,
    )
    assert.equal(existsSync(join(sandbox, 'plans')), false)
    assert.equal(existsSync(join(sandbox, 'runs')), false)
  } finally {
    restore()
  }
})
