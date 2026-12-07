import {
  loadPlan,
  saveRunRecord,
} from '../artifacts/store.js'
import { isArtifactPersistenceEnabled } from '../artifacts/persistence.js'
import {
  runPlan,
  type PlanRunOptions,
  type PlanRunResult,
} from './runner.js'

export interface RunSavedPlanOptions extends Omit<PlanRunOptions, 'plan'> {
  planPathOrName: string
  persistRunRecord?: boolean
}

export interface RunSavedPlanResult {
  planPath: string
  runRecordPath?: string
  result: PlanRunResult
}

/** Load and replay a persisted test, optionally retaining run and evidence artifacts. */
export async function runSavedPlan(options: RunSavedPlanOptions): Promise<RunSavedPlanResult> {
  const { plan, path } = await loadPlan(options.planPathOrName)
  const { planPathOrName: _planPathOrName, persistRunRecord = false, ...runOptions } = options
  const persistenceEnabled = isArtifactPersistenceEnabled()
  const result = await runPlan({
    ...runOptions,
    captureEvidence: persistenceEnabled && (runOptions.captureEvidence ?? false),
    plan,
  })
  if (!persistenceEnabled || !persistRunRecord) return { planPath: path, result }
  const runRecordPath = await saveRunRecord(result.record, result.secrets)
  return { planPath: path, runRecordPath, result }
}
