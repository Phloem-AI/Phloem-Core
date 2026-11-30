import { runSavedPlan } from './plans/run-saved-plan.js'
import { listPlans } from './artifacts/store.js'
import { SYSTEM_PROMPT, getConfiguredModel, runAgentTurn, type ChatMessage } from './cli/agent.js'
import { clearStoredAuthToken, getOrPromptForAuthToken } from './cli/auth.js'
import { runInteractiveTui } from './cli/tui.js'
import { closeCliSessions } from './cli/tools.js'

const HELP = `Phloem-AI

Usage:
  phloem-ai                         Start the interactive Phloem TUI
  phloem-ai explore                 Start the interactive Phloem TUI
  phloem-ai list                    List saved plan names
  phloem-ai run <plan-name|path>    Replay a saved test plan

Agent options:
  login                    Paste or replace your Phloem auth token
  logout                   Remove the saved Phloem auth token
  --model <id>             Hosted model (default: qwen/qwen3.8-27b)
  --print, -p <prompt>      Run one agent request and print the response
  --json                   Emit JSONL events for a non-interactive run

Plan replay options:
  --headed                 Show the Chromium window
  --headless               Run without a visible window (default)
  --storage-state <path>   Load Playwright storage state from the working directory
  --max-steps <number>     Limit total replay steps (default: 150)
  --shared-flows           Reuse one browser context across flows
  --no-evidence            Skip screenshots, traces, HAR, and fact dumps
  --json                   Print a machine-readable JSON result
  -h, --help               Show this help

Pass --model to select a hosted model. Plans, run records, and evidence use the
Phloem data directory; set PHLOEM_DATA_DIR to select a directory (it must be an
absolute path).
`

type ParsedRunOptions = {
  planPathOrName: string
  headless: boolean
  storageStatePath?: string
  maxSteps: number
  isolatedFlows: boolean
  captureEvidence: boolean
  json: boolean
}

export async function runCli(args = process.argv.slice(2)): Promise<number> {
  if (args[0] === '--help' || args[0] === '-h' || args[0] === 'help') {
    process.stdout.write(HELP)
    return 0
  }
  if (args[0] === '--version' || args[0] === '-v') {
    process.stdout.write('0.1.5\n')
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
  if (args[0] !== undefined && args[0] !== 'explore' && args[0] !== '--model' && args[0] !== '--print' && args[0] !== '-p' && args[0] !== '--json') {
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
      process.stdout.write(`Run record: ${runRecordPath}\n`)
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
    authToken = await getOrPromptForAuthToken()
    apiUrl = getHostedApiUrl()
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

  const prompt = parsed.prompt.join(' ').trim() || (process.stdin.isTTY ? '' : await readStdin())
  if (!prompt) {
    process.stderr.write('--print requires a prompt or piped standard input.\n')
    return 2
  }

  const messages: ChatMessage[] = [
    { role: 'system', content: SYSTEM_PROMPT },
    { role: 'user', content: prompt },
  ]
  try {
    const response = await runAgentTurn(messages, {
      apiUrl,
      getAccessToken: async () => authToken,
      model: parsed.model,
      callbacks: {
        onTextDelta: (delta) => {
          if (parsed.json) {
            process.stdout.write(JSON.stringify({ type: 'text_delta', text: delta }) + '\n')
          } else {
            process.stdout.write(delta)
          }
        },
        onToolCall: (name, argumentsText) => {
          if (parsed.json) process.stdout.write(JSON.stringify({ type: 'tool_call', name, arguments: argumentsText }) + '\n')
        },
        onToolResult: (name, result, isError) => {
          if (parsed.json) process.stdout.write(JSON.stringify({ type: 'tool_result', name, result, isError }) + '\n')
        },
        onUsage: (usage) => {
          if (parsed.json) process.stdout.write(JSON.stringify({ type: 'usage', ...usage }) + '\n')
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
    if (parsed.json) {
      process.stdout.write(JSON.stringify({ type: 'done', model: parsed.model, response }) + '\n')
    } else {
      process.stdout.write('\n')
    }
    return 0
  } catch (error) {
    const message = error instanceof Error ? error.message : 'An unexpected model error occurred.'
    process.stderr.write(`Phloem agent failed: ${message}\n`)
    return 2
  } finally {
    await closeCliSessions().catch((error: unknown) => {
      process.stderr.write(`Phloem session cleanup failed: ${error instanceof Error ? error.message : 'unknown error'}\n`)
    })
  }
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

function getHostedApiUrl(): string {
  const value = process.env.PHLOEM_API_URL?.trim()
  if (!value) {
    throw new Error('The hosted Phloem API URL is not included in this CLI build yet.')
  }

  let url: URL
  try {
    url = new URL(value)
  } catch (error) {
    throw new Error('The hosted Phloem API URL in this build is invalid.', { cause: error })
  }
  const localHosts = new Set(['localhost', '127.0.0.1', '[::1]'])
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && localHosts.has(url.hostname))) {
    throw new Error('The hosted Phloem API URL must use HTTPS.')
  }
  if (url.username || url.password || url.hash) {
    throw new Error('The hosted Phloem API URL must not contain credentials or a fragment.')
  }
  return url.toString()
}

function parseAgentOptions(args: string[]): ParsedAgentOptions | { error: string } {
  let model = getConfiguredModel()
  let print = false
  let json = false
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

  if (prompt.length > 0 && !print) return { error: 'Prompts on the command line require --print.' }
  return { model, print, json, prompt }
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
  let captureEvidence = true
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
    json,
  }
}
