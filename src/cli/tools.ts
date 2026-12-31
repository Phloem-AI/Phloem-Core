import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { evaluateAssertions } from '../assert/engine.js'
import { BrowserSession, BrowserOperationError } from '../browser/session.js'
import {
  AssertionSchema,
  LocatorSchema,
  BrowserOperationSchema,
  BugReportSchema,
  FlowSchema,
  StepSchema,
  type Assertion,
  type BrowserOperation,
  type Flow,
  type TestPlan,
} from '../contracts.js'
import {
  buildPlanFromRunRecord,
  deletePlanByName,
  ensureEvidenceDirectory,
  evidenceAbsolutePath,
  evidenceRelativePath,
  listPlans,
  loadPlanByName,
  loadRunRecord,
  savePlan,
  updatePlanByName,
} from '../artifacts/store.js'
import { isArtifactPersistenceEnabled } from '../artifacts/persistence.js'
import { runSavedPlan } from '../plans/run-saved-plan.js'
import { createNavigationPolicy, parseWebsiteUrl } from '../policy/url-policy.js'
import { extractSensitiveValues } from '../security/redaction.js'
import { resolveWorkspacePath } from '../security/workspace.js'

const MAX_SESSIONS = 4
const HEALTH_SWEEP_MAX = 50
const DEFAULT_OBSERVATION_WAIT_MS = 15_000
const MAX_OBSERVATION_WAIT_MS = 60_000

type ManagedSession = {
  id: string
  browser: BrowserSession
  startedAt: string
  lastUsedAt: number
  startUrl: URL
  origins: string[]
  history: Array<{
    op: BrowserOperation
    purpose: string
    expect: Assertion[]
    succeeded: boolean
  }>
  sensitiveValues: string[]
  bugs: Array<z.infer<typeof BugReportSchema> & { bugId: string }>
}

class SessionManager {
  private readonly sessions = new Map<string, ManagedSession>()
  private readonly endedSessions = new Map<string, unknown>()

  async start(options: {
    url: string
    origins?: string[]
    viewport?: { width: number; height: number } | null
    deviceName?: string | null
    storageStatePath?: string
    sensitiveValues?: string[]
  }): Promise<ManagedSession> {
    const requestedUrl = parseWebsiteUrl(options.url)
    const existing = [...this.sessions.values()].find((session) =>
      session.startUrl.href === requestedUrl.href
      && arraysEqual(session.origins, options.origins?.length
        ? [...new Set([requestedUrl.origin, ...options.origins.map((origin) => parseWebsiteUrl(origin).origin)])]
        : [requestedUrl.origin])
      && options.storageStatePath === undefined
      && options.viewport === undefined
      && options.deviceName === undefined,
    )
    if (existing) {
      existing.lastUsedAt = Date.now()
      return existing
    }
    if (this.sessions.size >= MAX_SESSIONS) {
      const active = this.list()
        .map((session) => `${session.id} (${session.url})`)
        .join(', ')
      throw new Error(`Phloem supports at most ${MAX_SESSIONS} concurrent browser sessions. End one before opening another. Active sessions: ${active}`)
    }

    const startUrl = parseWebsiteUrl(options.url)
    const browser = await BrowserSession.open({
      startUrl,
      navigationPolicy: createNavigationPolicy(startUrl, '', options.origins),
      ...(options.viewport !== undefined ? { viewport: options.viewport } : {}),
      ...(options.deviceName !== undefined ? { deviceName: options.deviceName } : {}),
      ...(options.storageStatePath ? { storageStatePath: await resolveWorkspacePath(options.storageStatePath) } : {}),
      ...(options.sensitiveValues ? { sensitiveValues: options.sensitiveValues } : {}),
    })
    const managed: ManagedSession = {
      id: randomUUID(),
      browser,
      startedAt: new Date().toISOString(),
      lastUsedAt: Date.now(),
      startUrl,
      origins: options.origins?.length
        ? [...new Set([startUrl.origin, ...options.origins.map((origin) => parseWebsiteUrl(origin).origin)])]
        : [startUrl.origin],
      history: [],
      sensitiveValues: options.sensitiveValues ?? [],
      bugs: [],
    }
    this.sessions.set(managed.id, managed)
    return managed
  }

  async get(id: string): Promise<ManagedSession> {
    const managed = this.sessions.get(id)
    if (!managed) throw new Error(`No active browser session exists for sessionId "${id}".`)
    managed.lastUsedAt = Date.now()
    return managed
  }

  async takeForEnd(id: string): Promise<ManagedSession> {
    const managed = await this.get(id)
    this.sessions.delete(id)
    return managed
  }

  async end(id: string): Promise<void> {
    const managed = await this.takeForEnd(id)
    await managed.browser.close()
  }

  async closeAll(): Promise<void> {
    const active = [...this.sessions.keys()]
    const failures: string[] = []
    for (const id of active) {
      try {
        const result = await endSession(id, false)
        if (isRecord(result) && typeof result.closeError === 'string') failures.push(`${id}: ${result.closeError}`)
      } catch (error) {
        failures.push(`${id}: ${errorMessage(error)}`)
        const managed = this.sessions.get(id)
        if (managed) {
          this.sessions.delete(id)
          try {
            await managed.browser.close()
          } catch (closeError) {
            failures.push(`${id}: ${errorMessage(closeError)}`)
          }
        }
      }
    }
    if (failures.length > 0) {
      throw new Error(`Failed to finish ${failures.length} browser session operation(s): ${failures.join('; ')}`)
    }
  }

  async reapExpired(): Promise<void> {
    // Active sessions intentionally remain alive until session_end or CLI shutdown.
  }

  list(): Array<{ id: string; url: string; startedAt: string }> {
    return [...this.sessions.values()].map((session) => ({
      id: session.id,
      url: session.startUrl.href,
      startedAt: session.startedAt,
    }))
  }

  getEnded(id: string): unknown | undefined {
    return this.endedSessions.get(id)
  }

  rememberEnded(id: string, result: unknown): void {
    if (this.endedSessions.size >= 100) {
      const oldest = this.endedSessions.keys().next().value
      if (typeof oldest === 'string') this.endedSessions.delete(oldest)
    }
    this.endedSessions.set(id, result)
  }
}

const sessions = new SessionManager()

type MfaInputProvider = (prompt: string) => Promise<string>
let mfaInputProvider: MfaInputProvider | undefined

/** Register a local MFA prompt handler. Without one, MFA flows are skipped (for example in CI). */
export function setMfaInputProvider(provider?: MfaInputProvider): () => void {
  const previous = mfaInputProvider
  mfaInputProvider = provider
  return () => {
    if (mfaInputProvider === provider) mfaInputProvider = previous
  }
}

export interface CliTool {
  name: string
  description: string
  parameters: Record<string, unknown>
  invoke(input: unknown): Promise<unknown>
}

function defineTool<T extends z.ZodType>(
  name: string,
  description: string,
  schema: T,
  handler: (input: z.infer<T>) => Promise<unknown>,
): CliTool {
  return {
    name,
    description,
    parameters: z.toJSONSchema(schema) as Record<string, unknown>,
    async invoke(input) {
      return handler(schema.parse(input))
    },
  }
}

const sessionStartSchema = z.object({
  url: z.string().min(1).max(2048),
  initialWaitMs: z.number().int().min(0).max(MAX_OBSERVATION_WAIT_MS).default(DEFAULT_OBSERVATION_WAIT_MS),
  viewport: z.object({ width: z.number().int().min(320).max(7680), height: z.number().int().min(240).max(4320) }).nullable().optional(),
  deviceName: z.string().min(1).max(100).nullable().optional(),
  origins: z.array(z.string().min(1).max(2048)).max(20).optional(),
  storageStatePath: z.string().min(1).max(1000).optional(),
  sensitiveValues: z.array(z.string().min(3).max(1000)).max(50).optional(),
}).strict()

const PlanUpdateOperationSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('setMetadata'),
    changes: z.object({
      source: z.string().trim().min(1).max(500).optional(),
      startUrl: z.string().url().nullable().optional(),
      origins: z.array(z.string().url()).max(20).optional(),
    }).strict().refine((changes) => Object.keys(changes).length > 0, 'Provide at least one metadata change.'),
  }).strict(),
  z.object({
    action: z.literal('setGlobalAssertions'),
    assertions: z.array(AssertionSchema).max(50),
  }).strict(),
  z.object({ action: z.literal('addFlow'), flow: FlowSchema }).strict(),
  z.object({ action: z.literal('removeFlow'), flowId: z.string().min(1).max(64) }).strict(),
  z.object({
    action: z.literal('updateFlow'),
    flowId: z.string().min(1).max(64),
    changes: z.object({
      id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/).optional(),
      preconditions: z.array(AssertionSchema).max(20).optional(),
      maxSteps: z.number().int().min(1).max(150).nullable().optional(),
    }).strict().refine((changes) => Object.keys(changes).length > 0, 'Provide at least one flow change.'),
  }).strict(),
  z.object({
    action: z.literal('addStep'),
    flowId: z.string().min(1).max(64),
    stepNumber: z.number().int().min(1).max(151).describe('One-based position to insert the step; use the current step count plus one to append.'),
    step: StepSchema,
  }).strict(),
  z.object({
    action: z.literal('removeStep'),
    flowId: z.string().min(1).max(64),
    stepNumber: z.number().int().min(1).max(150).describe('One-based position of the step to remove.'),
  }).strict(),
  z.object({
    action: z.literal('updateStep'),
    flowId: z.string().min(1).max(64),
    stepNumber: z.number().int().min(1).max(150).describe('One-based position of the step to update.'),
    changes: z.object({
      op: BrowserOperationSchema.optional(),
      purpose: z.string().trim().min(1).max(300).optional(),
      expect: z.array(AssertionSchema).max(20).optional(),
    }).strict().refine((changes) => Object.keys(changes).length > 0, 'Provide at least one step change.'),
  }).strict(),
])

const tools: CliTool[] = [
  defineTool(
    'session_start',
    'Open or reuse a matching browser session. Args: url; optional initialWaitMs, origins, viewport, deviceName, storageStatePath, sensitiveValues.',
    sessionStartSchema,
    async (args) => {
      const managed = await sessions.start({
        url: args.url,
        ...(args.viewport !== undefined ? { viewport: args.viewport } : {}),
        ...(args.deviceName !== undefined ? { deviceName: args.deviceName } : {}),
        ...(args.origins !== undefined ? { origins: args.origins } : {}),
        ...(args.storageStatePath !== undefined ? { storageStatePath: args.storageStatePath } : {}),
        ...(args.sensitiveValues !== undefined ? { sensitiveValues: args.sensitiveValues } : {}),
      })
      try {
        return {
          sessionId: managed.id,
          startedAt: managed.startedAt,
          activeSessions: sessions.list(),
          observation: JSON.parse(await managed.browser.observe(args.initialWaitMs)) as unknown,
        }
      } catch (error) {
        await sessions.end(managed.id).catch(() => undefined)
        throw error
      }
    },
  ),
  defineTool(
    'observe',
    'Observe the current page. Args: sessionId; optional waitMs (0-60000).',
    z.object({
      sessionId: z.string().uuid(),
      waitMs: z.number().int().min(0).max(MAX_OBSERVATION_WAIT_MS).default(DEFAULT_OBSERVATION_WAIT_MS),
    }).strict(),
    async ({ sessionId, waitMs }) => {
      const managed = await sessions.get(sessionId)
      return JSON.parse(await managed.browser.observe(waitMs)) as unknown
    },
  ),
  defineTool(
    'browser_act',
    'Run one allowlisted browser op. Args: sessionId, op. Ops: navigate{url}; goBack; click/check/uncheck{target:{role,name,exact?}}; fill{target,value}; select{target,value}; press{key}; scroll{direction,amount}; uploadFiles{files,label? | trigger:{role,name,exact?}} (provide exactly one; trigger clicks a custom upload control and handles its browser file chooser); waitForVisible{target,timeoutMs}.',
    z.object({ sessionId: z.string().uuid(), op: BrowserOperationSchema }).strict(),
    async ({ sessionId, op }) => {
      const managed = await sessions.get(sessionId)
      const purpose = describeOperation(op, 'executed')
      try {
        const detail = await managed.browser.execute(op)
        managed.history.push({ op, purpose, expect: [], succeeded: true })
        const observation = await managed.browser
          .observe(0)
          .then((value) => JSON.parse(value) as unknown)
          .catch(() => undefined)
        return { ok: true, detail, ...(observation === undefined ? {} : { observation }) }
      } catch (error) {
        managed.history.push({ op, purpose, expect: [], succeeded: false })
        return {
          ok: false,
          reason: errorMessage(error),
          policyBlocked: error instanceof BrowserOperationError && /origin policy|Navigation target|subdomains/i.test(error.message),
          suggestion: 'Observe the current page and allowed origins, then choose a supported browser operation.',
        }
      }
    },
  ),
  defineTool(
    'mfa_checkpoint',
    'Pause for a one-time MFA code in interactive mode, enter it locally into the observed code field, and optionally submit it. In headless/CI mode this skips the protected flow. Never include the code in tool arguments.',
    z.object({
      sessionId: z.string().uuid(),
      prompt: z.string().trim().min(1).max(300),
      target: LocatorSchema,
      submitTarget: LocatorSchema.optional(),
    }).strict(),
    async ({ sessionId, prompt, target, submitTarget }) => {
      const provideInput = mfaInputProvider
      if (!provideInput) return { status: 'skipped', reason: 'MFA requires local user input; skip this protected flow and continue other exploration.' }
      const managed = await sessions.get(sessionId)
      const code = (await provideInput(prompt)).trim()
      if (!code || code.length > 1000) throw new Error('Enter an MFA code containing 1 to 1000 characters.')
      managed.sensitiveValues.push(code)
      managed.browser.addSensitiveValue(code)
      await managed.browser.execute({ type: 'fill', target, value: code })
      if (submitTarget) await managed.browser.execute({ type: 'click', target: submitTarget })
      return { status: 'submitted', detail: 'The locally entered MFA code was submitted. Its value was not returned to the model.' }
    },
  ),
  defineTool(
    'download_list',
    'List downloads. Args: sessionId.',
    z.object({ sessionId: z.string().uuid() }).strict(),
    async ({ sessionId }) => ({ downloads: (await sessions.get(sessionId)).browser.listDownloads() }),
  ),
  defineTool(
    'download_read',
    'Read a download chunk. Args: sessionId, downloadId; optional offset, maxBytes. Binary is base64.',
    z.object({
      sessionId: z.string().uuid(),
      downloadId: z.string().uuid(),
      offset: z.number().int().min(0).default(0),
      maxBytes: z.number().int().min(1).max(64 * 1024).default(64 * 1024),
    }).strict(),
    async ({ sessionId, downloadId, offset, maxBytes }) =>
      (await sessions.get(sessionId)).browser.readDownload(downloadId, offset, maxBytes),
  ),
  defineTool(
    'assert',
    'Evaluate assertions. Args: sessionId, assertions. Types: urlMatches, titleIncludes, elementVisible/Hidden, textVisible, elementState, httpStatus, consoleErrorCount, pageErrorCount.',
    z.object({ sessionId: z.string().uuid(), assertions: z.array(AssertionSchema).min(1).max(50) }).strict(),
    async ({ sessionId, assertions }) => {
      const managed = await sessions.get(sessionId)
      const results = await evaluateAssertions(assertions, {
        page: managed.browser.assertionPage,
        facts: managed.browser.facts,
      })
      if (managed.history.length) managed.history[managed.history.length - 1]!.expect.push(...assertions)
      return { results, passed: results.every((result) => result.pass) }
    },
  ),
  defineTool(
    'plan_save',
    'Save assertion-bearing tests in phloem/. Args: name; exactly one of sessionId, flows, fromRunRecord. Every flow needs a descriptive id and at least one step expectation or global assertion. Multiple flows are saved as separate files. Retrying an identical save reuses the existing file without overwriting it.',
    z.object({
      name: z.string().trim().min(1).max(120),
      sessionId: z.string().uuid().optional(),
      flows: z.array(FlowSchema).min(1).max(50).optional(),
      fromRunRecord: z.string().min(1).max(1000).optional(),
      source: z.string().trim().min(1).max(500).default('Captured from Phloem session'),
      startUrl: z.string().url().optional(),
      origins: z.array(z.string().url()).max(20).optional(),
      globalAssertions: z.array(AssertionSchema).max(50).optional(),
    }).strict().refine(
      (value) => [value.sessionId, value.flows, value.fromRunRecord].filter((item) => item !== undefined && item !== null).length === 1,
      'Provide exactly one of sessionId, flows, or fromRunRecord.',
    ),
    async ({ name, sessionId, flows, fromRunRecord, source, startUrl, origins, globalAssertions }) => {
      if (fromRunRecord) {
        const { record, path } = await loadRunRecord(fromRunRecord)
        const rebuilt = buildPlanFromRunRecord(record, name, source)
        const recording = globalAssertions ? { ...rebuilt, globalAssertions } : rebuilt
        const savedPlans = await saveFlowPlans(recording)
        return {
          ...(savedPlans.length === 1 ? { path: savedPlans[0]!.path } : { paths: savedPlans.map((item) => item.path) }),
          savedPlans: savedPlans.map(({ path: savedPath, plan: savedPlan, alreadySaved }) => ({
            path: savedPath,
            name: savedPlan.name,
            alreadySaved,
          })),
          sourceRunRecord: path,
          summary: {
            source: recording.source,
            flows: savedPlans.length,
            steps: recording.flows.reduce((sum, flow) => sum + flow.steps.length, 0),
            origins: recording.origins,
            startUrl: recording.startUrl,
            schemaVersion: recording.schemaVersion,
          },
        }
      }
      if (flows) {
        const recording = {
          schemaVersion: '2' as const,
          name,
          source,
          ...(startUrl ? { startUrl } : {}),
          origins: origins ?? [],
          flows,
          globalAssertions: globalAssertions ?? [],
        }
        const savedPlans = await saveFlowPlans(recording)
        return {
          ...(savedPlans.length === 1 ? { path: savedPlans[0]!.path } : { paths: savedPlans.map((item) => item.path) }),
          savedPlans: savedPlans.map(({ path: savedPath, plan: savedPlan, alreadySaved }) => ({
            path: savedPath,
            name: savedPlan.name,
            alreadySaved,
          })),
          summary: {
            source,
            flows: savedPlans.length,
            steps: flows.reduce((sum, flow) => sum + flow.steps.length, 0),
            origins: recording.origins,
            startUrl: recording.startUrl,
            schemaVersion: recording.schemaVersion,
          },
        }
      }
      const managed = await sessions.get(sessionId!)
      if (!managed.history.length) throw new Error('This session has no recorded browser actions to save.')
      const recording = {
        schemaVersion: '2' as const,
        name,
        source,
        startUrl: managed.startUrl.href,
        origins: managed.origins,
        flows: [{
          id: flowIdFromName(name),
          preconditions: [],
          steps: managed.history.filter((entry) => entry.succeeded).map(({ succeeded: _succeeded, ...entry }) => entry),
        }],
        globalAssertions: globalAssertions ?? [],
      }
      const savedPlans = await saveFlowPlans(recording)
      return {
        path: savedPlans[0]!.path,
        savedPlans: savedPlans.map(({ path: savedPath, plan: savedPlan, alreadySaved }) => ({
          path: savedPath,
          name: savedPlan.name,
          alreadySaved,
        })),
        summary: {
          name,
          source,
          flows: 1,
          steps: recording.flows[0]!.steps.length,
          origins: managed.origins,
          startUrl: managed.startUrl.href,
          schemaVersion: '2',
        },
      }
    },
  ),
  defineTool(
    'plan_update',
    'Edit an existing saved test in phloem/. Args: planName (exact saved name), operations. Use targeted operations to change metadata, global assertions, flows, or individual steps; untouched plan content is preserved. Only edit a plan when the user explicitly asks.',
    z.object({
      planName: z.string().trim().min(1).max(120),
      operations: z.array(PlanUpdateOperationSchema).min(1).max(50),
    }).strict(),
    async ({ planName, operations }) => {
      const existing = await loadPlanByName(planName)
      const updatedPlan = applyPlanUpdates(existing.plan, operations)
      const saved = await updatePlanByName(planName, updatedPlan)
      return {
        updated: true,
        name: saved.plan.name,
        path: saved.path,
        operationsApplied: operations.length,
        flowIds: saved.plan.flows.map((flow) => flow.id),
      }
    },
  ),
  defineTool(
    'plan_delete',
    'Delete an existing saved test in phloem/. Args: planName (exact saved name). Only delete a plan when the user explicitly asks.',
    z.object({ planName: z.string().trim().min(1).max(120) }).strict(),
    async ({ planName }) => ({
      deleted: true,
      ...await deletePlanByName(planName),
    }),
  ),
  defineTool(
    'plan_list',
    'List saved tests in phloem/ with app URL and flow IDs so the relevant test can be selected.',
    z.object({}).strict(),
    async () => listPlans(),
  ),
  defineTool(
    'plan_run',
    'Replay a saved plan without model decisions. Returns each step outcome and failure detail. Args: planName or planPath; optional maxSteps, isolatedFlows, captureEvidence, persistRunRecord. Evidence and run records are off by default.',
    z.object({
      planPath: z.string().min(1).max(1000).optional(),
      planName: z.string().min(1).max(120).optional(),
      storageStatePath: z.string().min(1).max(1000).optional(),
      maxSteps: z.number().int().min(1).max(500).default(150),
      isolatedFlows: z.boolean().default(true),
      captureEvidence: z.boolean().default(false),
      persistRunRecord: z.boolean().default(false),
      sensitiveValues: z.array(z.string().min(3).max(1000)).max(50).optional(),
    }).strict().refine((value) => Boolean(value.planPath || value.planName), 'Provide planPath or planName.'),
    async ({ planPath, planName, storageStatePath, maxSteps, isolatedFlows, captureEvidence, persistRunRecord, sensitiveValues }) => {
      const { planPath: path, result, runRecordPath } = await runSavedPlan({
        planPathOrName: planPath ?? planName!,
        ...(storageStatePath ? { storageStatePath } : {}),
        maxSteps,
        isolatedFlows,
        captureEvidence,
        persistRunRecord,
        ...(sensitiveValues ? { sensitiveValues } : {}),
      })
      const flows = result.flows.map((flow) => ({
        flowId: flow.flowId,
        verdict: flow.verdict,
        preconditions: flow.preconditions,
        globalPageAssertions: flow.globalPageAssertions,
        steps: flow.steps.filter((step) => step.operation !== undefined).map((step, index) => ({
          stepNumber: index + 1,
          purpose: step.purpose,
          operationOk: step.operationOk,
          operationDetail: step.operationDetail,
          expected: step.expect ?? [],
          assertions: step.assertions,
          failed: !step.operationOk || step.assertions.some((assertion) => !assertion.pass),
        })),
        ...(flow.detail ? { detail: flow.detail } : {}),
      }))
      return {
        runId: result.runId,
        verdict: result.verdict,
        planPath: path,
        flows,
        ...(runRecordPath ? { runRecordPath } : {}),
        evidencePaths: result.record.evidencePaths,
      }
    },
  ),
  defineTool(
    'session_end',
    'End a session and replay queued bug reports. Do not save a plan automatically; call plan_save first. Video evidence is off unless explicitly requested. Args: sessionId, optional captureEvidence.',
    z.object({ sessionId: z.string().uuid(), captureEvidence: z.boolean().default(false) }).strict(),
    async ({ sessionId, captureEvidence }) => endSession(sessionId, captureEvidence),
  ),
  defineTool(
    'bug_report',
    'Queue a bug reproduction; session_end replays it. Args: sessionId, title, steps:[{op,purpose,expect?,expectedFailure?}].',
    z.object({ sessionId: z.string().uuid(), ...BugReportSchema.shape }).strict(),
    async ({ sessionId, title, steps }) => {
      const managed = await sessions.get(sessionId)
      if (managed.bugs.length >= 10) throw new Error('A session can queue at most 10 bug reports.')
      const bugId = randomUUID()
      managed.bugs.push({ bugId, title, steps })
      return { bugId, title, reproductionSteps: steps.length, status: 'queued-for-session-end-recording' }
    },
  ),
  defineTool(
    'health_sweep',
    'Check page health. Args: sessionId or url; optional includeA11y, maxPages (1-50).',
    z.object({
      sessionId: z.string().uuid().optional(),
      url: z.string().max(2048).optional(),
      includeA11y: z.boolean().default(false),
      maxPages: z.number().int().min(1).max(HEALTH_SWEEP_MAX).default(20),
    }).strict(),
    async ({ sessionId, url, includeA11y, maxPages }) => {
      const targetUrl = url?.trim() || undefined
      if (!sessionId && !targetUrl) throw new Error('Provide either sessionId or url.')
      if (sessionId && targetUrl) throw new Error('Provide sessionId or url, not both.')
      const throwaway = !sessionId
      const managed = sessionId
        ? await sessions.get(sessionId)
        : await sessions.start({ url: requireProvidedUrl(targetUrl) })
      try {
        return await buildHealthReport(managed, maxPages, includeA11y)
      } finally {
        if (throwaway) await sessions.end(managed.id)
      }
    },
  ),
]

export function getCliTools(): Array<Pick<CliTool, 'name' | 'description' | 'parameters'>> {
  return tools.map(({ name, description, parameters }) => ({ name, description, parameters }))
}

async function saveFlowPlans(
  recording: Omit<TestPlan, 'flows'> & { flows: Flow[] },
): Promise<Array<{ path: string; plan: TestPlan; alreadySaved: boolean }>> {
  const plans = recording.flows.map((flow): TestPlan => {
    if (!flow.steps.some((step) => step.expect.length > 0) && recording.globalAssertions.length === 0) {
      throw new Error(`Flow "${flow.id}" needs at least one step expectation or global assertion before it can be saved as a test.`)
    }
    return {
      ...recording,
      name: recording.flows.length === 1 ? recording.name : flow.id,
      flows: [flow],
    }
  })
  const saved: Array<{ path: string; plan: TestPlan; alreadySaved: boolean }> = []
  for (const plan of plans) saved.push(await savePlan(plan))
  return saved
}

function applyPlanUpdates(plan: TestPlan, operations: z.infer<typeof PlanUpdateOperationSchema>[]): TestPlan {
  const updatedPlan = structuredClone(plan)
  for (const operation of operations) {
    if (operation.action === 'setMetadata') {
      const { changes } = operation
      if (changes.source !== undefined) updatedPlan.source = changes.source
      if ('startUrl' in changes) {
        if (changes.startUrl === null) delete updatedPlan.startUrl
        else if (changes.startUrl !== undefined) updatedPlan.startUrl = changes.startUrl
      }
      if (changes.origins !== undefined) updatedPlan.origins = changes.origins
      continue
    }
    if (operation.action === 'setGlobalAssertions') {
      updatedPlan.globalAssertions = operation.assertions
      continue
    }
    if (operation.action === 'addFlow') {
      updatedPlan.flows.push(operation.flow)
      continue
    }
    const flowIndex = updatedPlan.flows.findIndex((flow) => flow.id === operation.flowId)
    if (flowIndex < 0) throw new Error(`Plan "${plan.name}" has no flow named "${operation.flowId}".`)
    const flow = updatedPlan.flows[flowIndex]!
    if (operation.action === 'removeFlow') {
      updatedPlan.flows.splice(flowIndex, 1)
      continue
    }
    if (operation.action === 'updateFlow') {
      if (operation.changes.id !== undefined) flow.id = operation.changes.id
      if (operation.changes.preconditions !== undefined) flow.preconditions = operation.changes.preconditions
      if ('maxSteps' in operation.changes) {
        if (operation.changes.maxSteps === null) delete flow.maxSteps
        else if (operation.changes.maxSteps !== undefined) flow.maxSteps = operation.changes.maxSteps
      }
      continue
    }
    if (operation.action === 'addStep') {
      if (operation.stepNumber > flow.steps.length + 1) {
        throw new Error(`Step number ${operation.stepNumber} is out of range for flow "${flow.id}".`)
      }
      flow.steps.splice(operation.stepNumber - 1, 0, operation.step)
      continue
    }
    if (operation.stepNumber > flow.steps.length) {
      throw new Error(`Step number ${operation.stepNumber} is out of range for flow "${flow.id}".`)
    }
    const stepIndex = operation.stepNumber - 1
    if (operation.action === 'removeStep') {
      flow.steps.splice(stepIndex, 1)
      continue
    }
    const step = flow.steps[stepIndex]!
    if (operation.changes.op !== undefined) step.op = operation.changes.op
    if (operation.changes.purpose !== undefined) step.purpose = operation.changes.purpose
    if (operation.changes.expect !== undefined) step.expect = operation.changes.expect
  }
  return updatedPlan
}

function flowIdFromName(value: string): string {
  const normalized = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
    .replace(/-+$/g, '')
  return normalized || 'captured-flow'
}

export async function invokeCliTool(name: string, input: unknown): Promise<unknown> {
  const tool = tools.find((candidate) => candidate.name === name)
  if (!tool) throw new Error(`Unknown Phloem tool "${name}".`)
  return tool.invoke(input)
}

export async function closeCliSessions(): Promise<void> {
  await sessions.closeAll()
}

export async function reapCliSessions(): Promise<void> {
  await sessions.reapExpired()
}

export function getCliActiveSessions(): Array<{ id: string; url: string; startedAt: string }> {
  return sessions.list()
}

async function endSession(sessionId: string, captureEvidence: boolean): Promise<unknown> {
  const alreadyEnded = sessions.getEnded(sessionId)
  if (alreadyEnded !== undefined) return alreadyEnded
  const managed = await sessions.takeForEnd(sessionId)
  const persistArtifacts = isArtifactPersistenceEnabled()
  const bugVideos: Array<{
    bugId: string
    title: string
    reproduced?: boolean
    firstFailedStep?: number
    stepResults?: Array<{ index: number; actionOk: boolean; assertionsPassed: boolean; expectedFailure: boolean; error?: string }>
    evidencePath?: string
    error?: string
  }> = []
  let evidenceDirectoryError: string | undefined
  if (persistArtifacts && captureEvidence && managed.bugs.length > 0) {
    try {
      await ensureEvidenceDirectory(`bug-reproductions/${managed.id}`)
    } catch (error) {
      evidenceDirectoryError = errorMessage(error).slice(0, 500)
    }
  }
  for (const bug of managed.bugs) {
    if (!persistArtifacts) {
      bugVideos.push({
        bugId: bug.bugId,
        title: bug.title,
        error: 'Bug reproduction evidence is disabled in headless mode.',
      })
      continue
    }
    if (evidenceDirectoryError) {
      bugVideos.push({
        bugId: bug.bugId,
        title: bug.title,
        error: `Could not prepare bug reproduction evidence: ${evidenceDirectoryError}`,
      })
      continue
    }
    if (captureEvidence && bug.steps.some((step) => step.op.type === 'fill')) {
      bugVideos.push({
        bugId: bug.bugId,
        title: bug.title,
        error: 'Video skipped because replay steps fill inputs and rendered values cannot be redacted from video.',
      })
      continue
    }
    const filename = `bug-${bug.bugId}.webm`
    const videoPath = captureEvidence
      ? evidenceAbsolutePath(`bug-reproductions/${managed.id}`, filename)
      : undefined
    try {
      const replay = await BrowserSession.open({
        startUrl: managed.startUrl,
        navigationPolicy: createNavigationPolicy(managed.startUrl, '', managed.origins),
        sensitiveValues: managed.sensitiveValues,
        ...(videoPath ? { evidence: { videoPath } } : {}),
      })
      const stepResults: Array<{
        index: number
        actionOk: boolean
        assertionsPassed: boolean
        expectedFailure: boolean
        error?: string
      }> = []
      let reproduced = true
      let firstFailedStep: number | undefined
      try {
        for (let index = 0; index < bug.steps.length; index += 1) {
          const step = bug.steps[index]!
          if (index === 0 && step.op.type === 'navigate' && new URL(step.op.url, managed.startUrl).href === managed.startUrl.href) continue
          let actionOk = true
          let assertionsPassed = true
          let actionError: string | undefined
          try {
            await replay.execute(step.op)
            const results = await evaluateAssertions(step.expect, { page: replay.assertionPage, facts: replay.facts })
            assertionsPassed = results.every((result) => result.pass)
          } catch (error) {
            actionOk = false
            assertionsPassed = false
            actionError = errorMessage(error).slice(0, 500)
          }
          const stepSatisfied = step.expectedFailure ? !actionOk : actionOk && assertionsPassed
          stepResults.push({
            index,
            actionOk,
            assertionsPassed,
            expectedFailure: step.expectedFailure,
            ...(actionError ? { error: actionError } : {}),
          })
          if (!stepSatisfied) {
            reproduced = false
            firstFailedStep = index
            break
          }
        }
      } finally {
        await replay.close()
      }
      bugVideos.push({
        bugId: bug.bugId,
        title: bug.title,
        reproduced,
        ...(firstFailedStep !== undefined ? { firstFailedStep } : {}),
        stepResults,
        ...(videoPath ? { evidencePath: evidenceRelativePath(`bug-reproductions/${managed.id}`, filename) } : {}),
      })
    } catch (error) {
      bugVideos.push({ bugId: bug.bugId, title: bug.title, error: errorMessage(error).slice(0, 500) })
    }
  }
  let closeError: string | undefined
  try {
    await managed.browser.close()
  } catch (error) {
    closeError = errorMessage(error).slice(0, 500)
  }
  const result = {
    sessionId,
    startedAt: managed.startedAt,
    endedAt: new Date().toISOString(),
    url: managed.browser.facts.redact(safeUrl(managed.browser.currentUrl)),
    facts: managed.browser.facts.digest(managed.browser.facts.all(), { exemplars: 2 }),
    ...(closeError ? { closeError } : {}),
    bugVideos,
    persistedArtifacts: bugVideos.some((bug) => bug.evidencePath),
    note: bugVideos.length === 0
      ? 'Downloaded files were cleaned up with the browser session.'
      : persistArtifacts && !captureEvidence
        ? 'Queued bug reproductions were replayed without saving video evidence.'
      : bugVideos.every((bug) => bug.evidencePath)
        ? 'Every queued bug replay produced a WebM video.'
        : 'Some queued bug replay videos could not be produced; inspect each bugVideos result for details.',
    activeSessions: sessions.list(),
  }
  sessions.rememberEnded(sessionId, result)
  return result
}

export function buildAutoPlanName(hostname: string, attempt = 1): string {
  const normalizedHost = hostname.trim().toLowerCase().replace(/^www\./, '')
  const words = normalizedHost
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 98)
  const base = words ? `${words}-plan` : 'phloem-plan'
  return attempt > 1 ? `${base}-${attempt}` : base
}

async function buildHealthReport(managed: ManagedSession, maxPages: number, includeA11y: boolean): Promise<unknown> {
  const facts = managed.browser.facts.all()
  const page = managed.browser.assertionPage
  const resources = await collectSameOriginResources(page, managed.startUrl.origin, maxPages)
  const resourceChecks = await Promise.all(resources.map(async (url) => {
    try {
      const response = await page.request.get(url, { timeout: 5_000, maxRedirects: 0 })
      return { url: managed.browser.facts.redact(safeUrl(url)), status: response.status() }
    } catch (error) {
      return { url: managed.browser.facts.redact(safeUrl(url)), error: managed.browser.facts.redact(errorMessage(error)) }
    }
  }))
  const httpFacts = facts.filter((fact) => fact.kind === 'http')
  const startDocument = httpFacts.find(
    (fact) => fact.kind === 'http' && fact.url === safeUrl(managed.startUrl.href) && fact.method === 'GET',
  )
  const rollup = {
    consoleWarnings: facts.filter((fact) => fact.kind === 'console' && fact.level === 'warning').length,
    consoleErrors: facts.filter((fact) => fact.kind === 'console' && fact.level === 'error').length,
    pageErrors: facts.filter((fact) => fact.kind === 'pageerror').length,
    failedRequests: facts.filter((fact) => fact.kind === 'requestfailed').length,
    httpStatuses: httpFacts.map((fact) => fact.kind === 'http'
      ? { method: fact.method, url: fact.url, status: fact.status }
      : undefined).filter((fact) => fact !== undefined).slice(-20),
    droppedFacts: managed.browser.facts.droppedCounts(),
    ttfbMs: startDocument?.kind === 'http' ? startDocument.ttfbMs : undefined,
    contentLengthBytes: httpFacts.reduce((sum, fact) => sum + (fact.kind === 'http' ? fact.bytes ?? 0 : 0), 0),
    responsesWithoutContentLength: httpFacts.filter((fact) => fact.kind === 'http' && fact.bytes === undefined).length,
    totalRecordedResponses: httpFacts.length,
  }
  return {
    sessionId: managed.id,
    url: managed.browser.facts.redact(safeUrl(page.url())),
    rollup,
    sameOriginResourceChecks: resourceChecks.slice(0, 10),
    accessibility: includeA11y ? await runAccessibilityScan(page) : { status: 'not_requested' as const },
    persisted: false,
  }
}

async function collectSameOriginResources(
  page: import('playwright').Page,
  origin: string,
  maximum: number,
): Promise<string[]> {
  const selectors = ['a[href]', 'img[src]', 'script[src]', 'link[href]']
  const collected = new Set<string>()
  for (const selector of selectors) {
    const locator = page.locator(selector)
    const count = await locator.count()
    for (let index = 0; index < count && collected.size < maximum; index += 1) {
      const element = locator.nth(index)
      const raw = await element.getAttribute(selector.includes('a[') || selector.includes('link[') ? 'href' : 'src')
      if (!raw) continue
      try {
        const candidate = new URL(raw, page.url())
        if (candidate.origin === origin && candidate.protocol.startsWith('http')) collected.add(candidate.href)
      } catch {
        continue
      }
    }
    if (collected.size >= maximum) break
  }
  return [...collected]
}

async function runAccessibilityScan(page: import('playwright').Page): Promise<unknown> {
  try {
    const axe = await import('axe-core')
    await page.addScriptTag({ content: axe.default.source })
    return await page.evaluate(async () => {
      const axeApi = (window as Window & {
        axe?: { run: () => Promise<{ violations: Array<{ id: string; impact: string | null; description: string; nodes: unknown[] }> }> }
      }).axe
      if (!axeApi) throw new Error('axe-core did not initialize in the page.')
      const result = await axeApi.run()
      return {
        status: 'completed',
        violations: result.violations.slice(0, 10).map(({ id, impact, description, nodes }) => ({
          id,
          impact,
          description: description.slice(0, 300),
          nodeCount: nodes.length,
        })),
      }
    })
  } catch (error) {
    return { status: 'skipped', reason: `Accessibility scan failed: ${errorMessage(error)}` }
  }
}

function describeOperation(operation: BrowserOperation, verb: string): string {
  switch (operation.type) {
    case 'navigate':
      return `${verb}: navigate to ${operation.url}`.slice(0, 300)
    case 'goBack':
      return `${verb}: go back to the previous page in browser history`.slice(0, 300)
    case 'uploadFiles':
      return `${verb}: upload ${operation.files.length} file${operation.files.length === 1 ? '' : 's'} to the file input labeled "${operation.label}"`.slice(0, 300)
    case 'click':
    case 'check':
    case 'uncheck':
    case 'waitForVisible':
      return `${verb}: ${operation.type} the ${operation.target.role} named "${operation.target.name}"`.slice(0, 300)
    case 'fill':
      return `${verb}: fill the ${operation.target.role} named "${operation.target.name}" with [value omitted]`.slice(0, 300)
    case 'select':
      return `${verb}: select an option in the ${operation.target.role} named "${operation.target.name}"`.slice(0, 300)
    case 'press':
      return `${verb}: press ${operation.key}`.slice(0, 300)
    case 'scroll':
      return `${verb}: scroll ${operation.direction} ${operation.amount} pixels`.slice(0, 300)
  }
}

function safeUrl(value: string): string {
  try {
    const parsed = new URL(value)
    return `${parsed.origin}${parsed.pathname}`.slice(0, 2048)
  } catch {
    return 'about:blank'
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'An unexpected error occurred.'
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function requireProvidedUrl(value: string | undefined): string {
  if (!value) throw new Error('Provide either sessionId or url.')
  return value
}

function arraysEqual(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index])
}

export function sensitiveValuesFromPrompts(prompts: readonly string[]): string[] {
  return [...new Set(prompts.flatMap((prompt) => extractSensitiveValues(prompt)))].slice(0, 50)
}
