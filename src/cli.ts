import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { runSavedPlan } from './plans/run-saved-plan.js'
import { listPlans } from './artifacts/store.js'
import { disableArtifactPersistence } from './artifacts/persistence.js'
import { SYSTEM_PROMPT, getConfiguredModel, runAgentTurn, type ChatMessage } from './cli/agent.js'
import { clearStoredAuthToken, getOrPromptForAuthToken } from './cli/auth.js'
import { getChatEndpoint } from './cli/backend.js'
import { runInteractiveTui } from './cli/tui.js'
import { renderMarkdown } from './cli/markdown.js'
import { closeCliSessions } from './cli/tools.js'
import { redactText } from './security/redaction.js'

const DEFAULT_REPORT_PATH = 'test-report.md'

const HELP = `Phloem-AI

Usage:
  phloem-ai                         Start the interactive Phloem TUI
  phloem-ai explore                 Start the interactive Phloem TUI
  phloem-ai list                    List saved plan names
  phloem-ai run <plan-name|path>    Replay a saved test plan

Agent options:
  login                    Paste or replace your Phloem auth token
  logout                   Remove the saved Phloem auth token
  --model <id>             Hosted model
  --print, -p <prompt>      Run one agent request without the TUI
  --headless               Run without the TUI, save no plans/runs/evidence,
                           and write a Markdown test report
  --auth-token <token>     Phloem PAT for this run (or set PHLOEM_AUTH_TOKEN)
  --report <path>          Headless report path (default: test-report.md)
  --json                   Emit JSONL events for a non-interactive run

Plan replay options:
  --headed                 Show the Chromium window
  --headless               Run without a visible window (default)
  --storage-state <path>   Load Playwright storage state from the working directory
  --max-steps <number>     Limit total replay steps (default: 150)
  --shared-flows           Reuse one browser context across flows
  --save-run               Save the run record (off by default)
  --save-evidence          Save screenshots, traces, HAR, and fact dumps
  --no-evidence            Skip evidence capture (the default)
  --json                   Print a machine-readable JSON result
  -h, --help               Show this help

Pass --model to select a hosted model. Tests are saved under phloem/ in the
current working directory; set PHLOEM_DATA_DIR to use another absolute data
directory. Run records and evidence are opt-in for deterministic replay.
Non-interactive agent runs (--print, --json, --headless) do not persist plans,
run records, or evidence; they write a test report instead.
`

const AGENT_COMMAND_FLAGS = new Set([
  'explore',
  '--model',
  '--print',
  '-p',
  '--json',
  '--headless',
  '--auth-token',
  '--token',
  '--pat',
  '--report',
])

type ParsedRunOptions = {
  planPathOrName: string
  headless: boolean
  storageStatePath?: string
  maxSteps: number
  isolatedFlows: boolean
  captureEvidence: boolean
  persistRunRecord: boolean
  json: boolean
}

export async function runCli(args = process.argv.slice(2)): Promise<number> {
  if (args[0] === '--help' || args[0] === '-h' || args[0] === 'help') {
    process.stdout.write(HELP)
    return 0
  }
  if (args[0] === '--version' || args[0] === '-v') {
    process.stdout.write('0.1.8\n')
    return 0
  }
  if (args[0] === 'list') {
    if (args.slice(1).includes('--help') || args.slice(1).includes('-h')) {
      process.stdout.write('Usage: phloem-ai list [--json]\n')
      return 0
    }
    const unknown = args.slice(1).find((arg) => arg !== '--json')
    if (unknown) {
      process.stderr.write(`Unknown list option "${unknown}". Use --json or no options.\n`)
      return 2
    }
    try {
      const plans = await listPlans()
      if (args.includes('--json')) {
        process.stdout.write(JSON.stringify(plans.map(({ name }) => name), null, 2) + '\n')
      } else if (plans.length === 0) {
        process.stdout.write('No saved plans found in the Phloem data directory.\n')
      } else {
        for (const { name } of plans) process.stdout.write(`${name}\n`)
      }
      return 0
    } catch (error) {
      const message = error instanceof Error ? error.message : 'An unexpected error occurred.'
      process.stderr.write(`Could not list saved plans: ${message}\n`)
      return 2
    }
  }
  if (args.includes('--help') || args.includes('-h')) {
    process.stdout.write(HELP)
    return 0
  }
  if (args[0] === 'run') {
    return runPlanCommand(args.slice(1))
  }
  if (args[0] === 'login' || args[0] === 'logout') {
    return runAuthCommand(args[0], args.slice(1))
  }
  if (args[0] !== undefined && !AGENT_COMMAND_FLAGS.has(args[0])) {
    process.stderr.write(`Unknown command "${args[0]}".\n\n${HELP}`)
    return 2
  }

  return runAgentCommand(args[0] === 'explore' ? args.slice(1) : args)
}

async function runPlanCommand(args: string[]): Promise<number> {
  if (args.includes('--help') || args.includes('-h')) {
    process.stdout.write(HELP)
    return 0
  }
  const parsed = parseRunOptions(args)
  if ('error' in parsed) {
    process.stderr.write(`${parsed.error}\n\n${HELP}`)
    return 2
  }
  try {
    const { planPathOrName, json, ...options } = parsed
    const { planPath, runRecordPath, result } = await runSavedPlan({ planPathOrName, ...options })
    const flowResults = result.flows.map((flow) => ({
      flowId: flow.flowId,
      verdict: flow.verdict,
      steps: flow.steps.filter((step) => step.operation !== undefined).length,
      ...(flow.detail ? { detail: flow.detail } : {}),
    }))
    const output = {
      runId: result.runId,
      verdict: result.verdict,
      planPath,
      runRecordPath,
      flows: flowResults,
      evidencePaths: result.record.evidencePaths,
    }

    if (json) {
      process.stdout.write(JSON.stringify(output, null, 2) + '\n')
    } else {
      process.stdout.write(`Plan: ${planPath}\n`)
      process.stdout.write(`Verdict: ${result.verdict}\n`)
      for (const flow of flowResults) {
        process.stdout.write(`  ${flow.flowId}: ${flow.verdict} (${flow.steps} steps)${flow.detail ? ` — ${flow.detail}` : ''}\n`)
      }
      if (runRecordPath) process.stdout.write(`Run record: ${runRecordPath}\n`)
      if (result.record.evidencePaths.length > 0) {
        process.stdout.write(`Evidence: ${result.record.evidencePaths.join(', ')}\n`)
      }
    }

    return result.verdict === 'passed' ? 0 : 1
  } catch (error) {
    const message = error instanceof Error ? error.message : 'An unexpected error occurred.'
    process.stderr.write(`Phloem plan run failed: ${message}\n`)
    return 2
  }
}

type ParsedAgentOptions = {
  model: string
  print: boolean
  json: boolean
  headless: boolean
  authToken?: string
  reportPath: string
  prompt: string[]
}

async function runAgentCommand(args: string[]): Promise<number> {
  const parsed = parseAgentOptions(args)
  if ('error' in parsed) {
    process.stderr.write(`${parsed.error}\n\n${HELP}`)
    return 2
  }
  let apiUrl: string
  let authToken: string
  try {
    authToken = await resolveAuthToken(parsed.authToken)
    apiUrl = getChatEndpoint()
  } catch (error) {
    const message = error instanceof Error ? error.message : 'An unexpected authentication error occurred.'
    process.stderr.write(`Phloem authentication/configuration failed: ${message}\n`)
    return 2
  }

  if (!parsed.print) {
    try {
      await runInteractiveTui(apiUrl, async () => authToken, parsed.model)
      return 0
    } catch (error) {
      const message = error instanceof Error ? error.message : 'An unexpected startup error occurred.'
      process.stderr.write(`Phloem TUI failed: ${message}\n`)
      return 2
    }
  }

  const headless = parsed.headless || parsed.print
  const prompt = parsed.prompt.join(' ').trim() || (process.stdin.isTTY ? '' : await readStdin())
  if (!prompt) {
    process.stderr.write('--print/--headless requires a prompt or piped standard input.\n')
    return 2
  }

  const systemPrompt = headless
    ? `${SYSTEM_PROMPT}\nThis is a headless CI run: do not save plans, run records, or evidence. Phloem writes the final response to the test report automatically.`
    : SYSTEM_PROMPT
  const messages: ChatMessage[] = [
    { role: 'system', content: systemPrompt },
    { role: 'user', content: prompt },
  ]
  const restorePersistence = headless ? disableArtifactPersistence() : undefined
  try {
    const response = await runAgentTurn(messages, {
      apiUrl,
      getAuthToken: async () => authToken,
      model: parsed.model,
      callbacks: {
        onTextDelta: (delta) => {
          if (parsed.json) {
            process.stdout.write(JSON.stringify({ type: 'text_delta', text: delta }) + '\n')
          }
        },
        onTextReset: () => {
          if (parsed.json) process.stdout.write(JSON.stringify({ type: 'text_reset' }) + '\n')
        },
        onToolCall: (name, argumentsText) => {
          if (parsed.json) process.stdout.write(JSON.stringify({ type: 'tool_call', name, arguments: argumentsText }) + '\n')
        },
        onToolResult: (name, result, isError) => {
          if (parsed.json) process.stdout.write(JSON.stringify({ type: 'tool_result', name, result, isError }) + '\n')
        },
        onRateLimitWait: (waitMs) => {
          if (parsed.json) {
            process.stdout.write(JSON.stringify({ type: 'rate_limit', waitMs }) + '\n')
          } else {
            process.stderr.write(`Hosted AI rate limit reached; retrying in ${(waitMs / 1000).toFixed(1)}s.\n`)
          }
        },
      },
    })
    if (headless) {
      const reportPath = await writeHeadlessReport(parsed.reportPath, response, {
        authToken,
      })
      if (parsed.json) {
        process.stdout.write(JSON.stringify({ type: 'done', response }) + '\n')
        process.stderr.write(`Test report written to ${reportPath}\n`)
      } else {
        process.stdout.write(`Test report written to ${reportPath}\n`)
      }
    } else if (parsed.json) {
      process.stdout.write(JSON.stringify({ type: 'done', response }) + '\n')
    } else {
      process.stdout.write(`${renderMarkdown(response)}\n`)
    }
    return 0
  } catch (error) {
    const message = error instanceof Error ? error.message : 'An unexpected model error occurred.'
    if (headless) {
      await writeHeadlessReport(parsed.reportPath, `**Run failed:** ${message}`, {
        authToken,
      }).catch(() => undefined)
    }
    process.stderr.write(`Phloem agent failed: ${message}\n`)
    return 2
  } finally {
    await closeCliSessions().catch((error: unknown) => {
      process.stderr.write(`Phloem session cleanup failed: ${error instanceof Error ? error.message : 'unknown error'}\n`)
    })
    restorePersistence?.()
  }
}

async function resolveAuthToken(flagToken: string | undefined): Promise<string> {
  const provided = (flagToken ?? process.env.PHLOEM_AUTH_TOKEN ?? '').trim()
  if (provided) {
    if (/\s/.test(provided)) throw new Error('The auth token must not contain whitespace.')
    return provided
  }
  return getOrPromptForAuthToken()
}

async function writeHeadlessReport(
  reportPath: string,
  response: string,
  options: { authToken: string },
): Promise<string> {
  const absolutePath = resolve(reportPath)
  const content = [
    '# Phloem test report',
    '',
    `- Generated: ${new Date().toISOString()}`,
    response.trim(),
    '',
  ].join('\n')
  await mkdir(dirname(absolutePath), { recursive: true })
  await writeFile(absolutePath, redactText(content, [options.authToken]), 'utf8')
  return absolutePath
}

async function runAuthCommand(command: 'login' | 'logout', args: string[]): Promise<number> {
  if (command === 'logout') {
    if (args.length > 0) {
      process.stderr.write('Usage: phloem-ai logout\n')
      return 2
    }
    try {
      await clearStoredAuthToken()
      process.stdout.write('The locally saved Phloem auth token was removed.\n')
      return 0
    } catch (error) {
      const message = error instanceof Error ? error.message : 'An unexpected credential-storage error occurred.'
      process.stderr.write(`Phloem logout failed: ${message}\n`)
      return 2
    }
  }
  if (args.length > 0) {
    process.stderr.write('Usage: phloem-ai login\n')
    return 2
  }

  try {
    await getOrPromptForAuthToken(true)
    process.stdout.write('Phloem auth token updated.\n')
    return 0
  } catch (error) {
    const message = error instanceof Error ? error.message : 'An unexpected authentication error occurred.'
    process.stderr.write(`Phloem ${command} failed: ${message}\n`)
    return 2
  }
}

function parseAgentOptions(args: string[]): ParsedAgentOptions | { error: string } {
  let model = getConfiguredModel()
  let print = false
  let json = false
  let headless = false
  let authToken: string | undefined
  let reportPath = DEFAULT_REPORT_PATH
  const prompt: string[] = []

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!
    if (arg === '--print' || arg === '-p') {
      print = true
      continue
    }
    if (arg === '--json') {
      json = true
      print = true
      continue
    }
    if (arg === '--headless') {
      headless = true
      print = true
      continue
    }
    if (arg === '--auth-token' || arg === '--token' || arg === '--pat') {
      const value = args[index + 1]
      if (!value || value.startsWith('-')) return { error: `${arg} requires a token.` }
      authToken = value
      index += 1
      continue
    }
    if (arg === '--report') {
      const value = args[index + 1]
      if (!value || value.startsWith('-')) return { error: '--report requires a file path.' }
      reportPath = value
      index += 1
      continue
    }
    if (arg === '--model') {
      const value = args[index + 1]
      if (!value || value.startsWith('-')) return { error: '--model requires a model ID.' }
      model = value
      index += 1
      continue
    }
    if (arg.startsWith('-')) return { error: `Unknown option "${arg}".` }
    prompt.push(arg)
  }

  if (prompt.length > 0 && !print) return { error: 'Prompts on the command line require --print or --headless.' }
  return {
    model,
    print,
    json,
    headless,
    ...(authToken ? { authToken } : {}),
    reportPath,
    prompt,
  }
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  }
  return Buffer.concat(chunks).toString('utf8').trim()
}

function parseRunOptions(args: string[]): ParsedRunOptions | { error: string } {
  let planPathOrName: string | undefined
  let headless = true
  let storageStatePath: string | undefined
  let maxSteps = 150
  let isolatedFlows = true
  let captureEvidence = false
  let persistRunRecord = false
  let json = false

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!
    if (arg === '--headed') {
      headless = false
      continue
    }
    if (arg === '--headless') {
      headless = true
      continue
    }
    if (arg === '--shared-flows') {
      isolatedFlows = false
      continue
    }
    if (arg === '--no-evidence') {
      captureEvidence = false
      continue
    }
    if (arg === '--save-evidence') {
      captureEvidence = true
      continue
    }
    if (arg === '--save-run') {
      persistRunRecord = true
      continue
    }
    if (arg === '--json') {
      json = true
      continue
    }
    if (arg === '--plan' || arg === '--storage-state' || arg === '--max-steps') {
      const value = args[index + 1]
      if (!value || value.startsWith('--')) return { error: `${arg} requires a value.` }
      index += 1
      if (arg === '--plan') {
        if (planPathOrName) return { error: 'Provide the plan name or path only once.' }
        planPathOrName = value
      } else if (arg === '--storage-state') {
        storageStatePath = value
      } else {
        const parsed = Number(value)
        if (!Number.isInteger(parsed) || parsed < 1 || parsed > 500) return { error: '--max-steps must be an integer from 1 to 500.' }
        maxSteps = parsed
      }
      continue
    }
    if (arg.startsWith('-')) return { error: `Unknown option "${arg}".` }
    if (planPathOrName) return { error: 'Provide exactly one plan name or path.' }
    planPathOrName = arg
  }

  if (!planPathOrName) return { error: 'Provide a saved plan name or path.' }
  return {
    planPathOrName,
    headless,
    ...(storageStatePath ? { storageStatePath } : {}),
    maxSteps,
    isolatedFlows,
    captureEvidence,
    persistRunRecord,
    json,
  }
}
