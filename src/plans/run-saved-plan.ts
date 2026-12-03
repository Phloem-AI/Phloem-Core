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
}

export interface RunSavedPlanResult {
  planPath: string
  runRecordPath: string
  result: PlanRunResult
}

/** Load and replay a persisted plan, then store its validated run record. */
export async function runSavedPlan(options: RunSavedPlanOptions): Promise<RunSavedPlanResult> {
  const { plan, path } = await loadPlan(options.planPathOrName)
  const { planPathOrName: _planPathOrName, ...runOptions } = options
  const persistArtifacts = isArtifactPersistenceEnabled()
  // Headless agent runs may replay plans for verification, but must not retain
  // run records or evidence. The deterministic CLI `run` command is unaffected.
  const result = await runPlan({
    ...runOptions,
    ...(persistArtifacts ? {} : { captureEvidence: false }),
    plan,
  })
  if (!persistArtifacts) return { planPath: path, runRecordPath: '', result }
  const runRecordPath = await saveRunRecord(result.record, result.secrets)
  return { planPath: path, runRecordPath, result }
}
