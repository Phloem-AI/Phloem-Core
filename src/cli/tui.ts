import {
  Container,
  Editor,
  ProcessTerminal,
  ScrollView,
  Text,
  TuiAltScreen,
  VStack,
  matchesKey,
  type Markdown,
  type EditorTheme,
} from '@earendil-works/pi-tui'
import { SYSTEM_PROMPT, getConfiguredModel, runAgentTurn, type ChatMessage } from './agent.js'
import { createMarkdownComponent } from './markdown.js'
import { closeCliSessions, invokeCliTool, reapCliSessions, setMfaInputProvider } from './tools.js'

const DISCLAIMER =
  'Phloem sends your prompts and page observations to its hosted AI service for inference. Do not test pages containing confidential data. Browser actions are restricted to Phloem’s allowlist.'
const MAX_QUEUED_PROMPTS = 3

const editorTheme: EditorTheme = {
  borderColor: (value) => `\u001b[38;5;39m${value}\u001b[0m`,
  selectList: {
    selectedPrefix: (value) => `\u001b[38;5;39m${value}\u001b[0m`,
    selectedText: (value) => `\u001b[1m${value}\u001b[0m`,
    description: (value) => `\u001b[2m${value}\u001b[0m`,
    scrollInfo: (value) => `\u001b[2m${value}\u001b[0m`,
    noMatch: (value) => `\u001b[2m${value}\u001b[0m`,
  },
}

export async function runInteractiveTui(
  apiUrl: string,
  getAuthToken: () => Promise<string>,
  model = getConfiguredModel(),
): Promise<void> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error('Phloem’s interactive TUI requires a terminal. Use --print for non-interactive runs.')
  }

  const terminal = new ProcessTerminal()
  const tui = new TuiAltScreen(terminal, true, undefined, { mouse: true })
  const transcript = new Container()
  const transcriptView = new ScrollView(transcript, {
    follow: 'end',
    primary: true,
    overscroll: 'chain',
    scrollbar: 'auto',
  })
  const status = new Text('Ready')
  const footer = new Text('\u001b[2mEnter send · Ctrl+C cancel/exit · /help commands\u001b[0m')
  const editor = new Editor(tui, editorTheme, { paddingX: 1, autocompleteMaxVisible: 8 })
  const root = new VStack([
    { component: transcriptView, basis: 0, grow: 1, shrink: 1, minSize: 1 },
    { component: status, basis: 'auto', grow: 0, shrink: 0, minSize: 1 },
    { component: editor, basis: 'auto', grow: 0, shrink: 0, minSize: 3 },
    { component: footer, basis: 'auto', grow: 0, shrink: 0, minSize: 1 },
  ])
  tui.setLayoutRoot(root)
  tui.setFocus(editor)

  const messages: ChatMessage[] = [{ role: 'system', content: SYSTEM_PROMPT }]
  const queue: string[] = []
  let running = false
  let closing = false
  let activeController: AbortController | undefined
  let pendingMfaSubmit: ((value: string) => void) | undefined
  let pendingMfaCancel: (() => void) | undefined
  const knownMfaCodes = new Set<string>()
  const unregisterMfaProvider = setMfaInputProvider((prompt) => new Promise<string>((resolve, reject) => {
    if (closing) { reject(new Error('Interactive session is closing.')); return }
    addText('\u001b[1;38;5;220mMFA required\u001b[0m  ' + prompt + '\n\u001b[2mEnter the one-time code below and press Enter. The code is not added to chat history.\u001b[0m\n')
    setStatus('Waiting for MFA code')
    editor.setText('')
    const onAbort = (): void => { cleanup(); reject(new Error('MFA input was cancelled.')) }
    const cleanup = (): void => {
      pendingMfaSubmit = undefined
      pendingMfaCancel = undefined
      activeController?.signal.removeEventListener('abort', onAbort)
      if (!closing) setStatus('Resuming')
    }
    pendingMfaSubmit = (value) => { cleanup(); resolve(value) }
    pendingMfaCancel = onAbort
    activeController?.signal.addEventListener('abort', onAbort, { once: true })
  }))
  let reaper: NodeJS.Timeout | undefined
  let resolveClosed: () => void = () => undefined
  const closed = new Promise<void>((resolve) => {
    resolveClosed = resolve
  })

  const addText = (text: string): Text => {
    const component = new Text(text, 1, 0)
    transcript.addChild(component)
    tui.requestRender()
    return component
  }
  const setStatus = (value: string): void => {
    status.setText(value)
    tui.requestRender()
  }
  let onSigterm = (): void => undefined
  const close = async (): Promise<void> => {
    if (closing) return
    closing = true
    pendingMfaCancel?.()
    unregisterMfaProvider()
    activeController?.abort()
    if (reaper) clearInterval(reaper)
    try {
      await closeCliSessions()
    } catch (error) {
      process.stderr.write(`Phloem session cleanup failed: ${errorMessage(error)}\n`)
    }
    process.removeListener('SIGTERM', onSigterm)
    try {
      tui.stop()
    } catch (error) {
      process.stderr.write(`Phloem terminal cleanup failed: ${errorMessage(error)}\n`)
    } finally {
      resolveClosed()
    }
  }
  onSigterm = (): void => {
    void close()
  }

  addText(`\u001b[1;38;5;39mPhloem\u001b[0m  ${DISCLAIMER}\n`)
  addText('\u001b[2mDescribe a website and what you want to test. Use /help for commands.\u001b[0m\n')

  const handlePrompt = async (prompt: string): Promise<void> => {
    const trimmed = prompt.trim()
    if (!trimmed) return
    if (trimmed === '/help') {
      addText('\u001b[1mCommands\u001b[0m\n/help  Show this help\n/plans  List saved plans\n/clear  Clear the current conversation\n/quit  Exit Phloem\n')
      return
    }
    if (trimmed === '/quit' || trimmed === '/exit') {
      await close()
      return
    }
    if (trimmed === '/clear') {
      messages.splice(1)
      transcript.clear()
      addText(`\u001b[1;38;5;39mPhloem\u001b[0m  ${DISCLAIMER}\n`)
      return
    }
    if (trimmed === '/plans') {
      try {
        const plans = await invokeCliTool('plan_list', {})
        addText(`\u001b[1mSaved plans\u001b[0m\n${JSON.stringify(plans, null, 2)}\n`)
      } catch (error) {
        addText(`\u001b[31mCould not list plans: ${errorMessage(error)}\u001b[0m\n`)
      }
      return
    }

    messages.push({ role: 'user', content: trimmed })
    addText(`\u001b[1;38;5;220mYou\u001b[0m  ${trimmed}\n`)
    addText('\u001b[1;38;5;39mPhloem\u001b[0m\n')
    const responseText: Markdown = createMarkdownComponent('')
    transcript.addChild(responseText)
    let responseContent = ''
    activeController = new AbortController()
    setStatus('Thinking')
    try {
      const finalText = await runAgentTurn(messages, {
        apiUrl,
        getAuthToken,
        model,
        signal: activeController.signal,
        callbacks: {
          onTextDelta: (delta) => {
            responseContent += delta
            responseText.setText(responseContent)
            tui.requestRender()
          },
          onTextReset: () => {
            responseContent = ''
            responseText.setText('')
            tui.requestRender()
          },
          onToolCall: (name, argumentsText) => {
            addText(`\u001b[38;5;214mTool call\u001b[0m  ${name}\n${formatToolArguments(name, argumentsText)}\n`)
            setStatus(`Running ${name}…`)
          },
          onToolResult: (name, result, isError) => {
            const output = formatToolResult(result)
            addText(`${isError ? '\u001b[31m' : '\u001b[2m'}${name} result${isError ? ' · error' : ''}\u001b[0m\n${output}\n`)
          },
          onRateLimitWait: (waitMs) => {
            const seconds = (waitMs / 1000).toFixed(1)
            addText(`\u001b[33mHosted AI rate limit reached; retrying in ${seconds}s\u001b[0m\n`)
            setStatus(`Rate limited · retrying in ${seconds}s…`)
          },
        },
      })
      transcript.removeChild(responseText)
      transcript.addChild(responseText)
      responseContent = finalText
      responseText.setText(finalText)
      transcriptView.scrollToEnd()
      setStatus('Ready')
    } catch (error) {
      if (activeController.signal.aborted) {
        addText('\u001b[33mResponse cancelled. The browser session remains available.\u001b[0m\n')
        setStatus('Cancelled')
      } else {
        addText(`\u001b[31mRequest failed: ${errorMessage(error)}\u001b[0m\n`)
        setStatus('Error')
      }
    } finally {
      activeController = undefined
      tui.requestRender()
    }
  }

  const drainQueue = async (): Promise<void> => {
    if (running || closing) return
    running = true
    try {
      while (queue.length && !closing) await handlePrompt(queue.shift()!)
    } finally {
      running = false
      if (!closing) setStatus('Ready')
    }
  }

  editor.onSubmit = (value) => {
    if (pendingMfaSubmit) {
      const code = value.trim()
      editor.setText('')
      if (!code) {
        addText('\u001b[33mEnter a non-empty MFA code.\u001b[0m\n')
        return
      }
      knownMfaCodes.add(code)
      addText('\u001b[2mMFA code received; resuming the agent.\u001b[0m\n')
      pendingMfaSubmit(code)
      return
    }
    const rawPrompt = value.trim()
    if (!rawPrompt) return
    const prompt = [...knownMfaCodes].reduce((text, code) => text.split(code).join('[redacted]'), rawPrompt)
    editor.addToHistory(prompt)
    editor.setText('')
    if (queue.length >= MAX_QUEUED_PROMPTS) {
      addText(`\u001b[33mThe prompt queue is full (${MAX_QUEUED_PROMPTS}). Wait for Phloem to finish.\u001b[0m\n`)
      return
    }
    queue.push(prompt)
    void drainQueue()
  }

  tui.addInputListener((data) => {
    if (!matchesKey(data, 'ctrl+c')) return undefined
    if (pendingMfaCancel) {
      pendingMfaCancel()
      activeController?.abort()
      return { consume: true }
    }
    if (activeController) {
      activeController.abort()
      return { consume: true }
    }
    void close()
    return { consume: true }
  })
  process.once('SIGTERM', onSigterm)

  reaper = setInterval(() => {
    void reapCliSessions().catch((error: unknown) => {
      process.stderr.write(`Phloem session cleanup failed: ${errorMessage(error)}\n`)
    })
  }, 5 * 60 * 1000)
  reaper.unref()

  tui.start()
  await closed
}

function formatToolArguments(name: string, value: string): string {
  try {
    const parsed: unknown = JSON.parse(value)
    if (name === 'browser_act' && isRecord(parsed) && isRecord(parsed.op) && parsed.op.type === 'fill') {
      parsed.op.value = '[redacted]'
    }
    if (name === 'session_start' && isRecord(parsed) && Array.isArray(parsed.sensitiveValues)) {
      parsed.sensitiveValues = parsed.sensitiveValues.map(() => '[redacted]')
    }
    return JSON.stringify(parsed, null, 2).slice(0, 4_000)
  } catch {
    return value.slice(0, 4_000)
  }
}

function formatToolResult(value: unknown): string {
  return JSON.stringify(value, null, 2).slice(0, 6_000)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'An unexpected error occurred.'
}
