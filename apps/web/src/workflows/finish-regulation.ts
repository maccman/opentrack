import { getWorkflowMetadata, sleep } from 'workflow'

import type { RegulationResult } from '@/privacy/regulation-service'

/**
 * BigQuery refuses to delete rows written in the last 30 minutes, and its
 * streaming buffer can take up to 90 minutes to drain.
 */
const RETRY_DELAY = '30m'
const MAX_ATTEMPTS = 6

/**
 * Repeats a deletion that the regulations endpoint could not finish, until it
 * finishes or the attempts run out. Deletion is idempotent, so every attempt
 * covers all destinations again.
 *
 * The subject ids live only in the workflow run. Logs carry the run id instead.
 */
export async function finishRegulationWorkflow(subjectIds: string[]): Promise<void> {
  'use workflow'

  let lastResult: RegulationResult | undefined
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    await sleep(RETRY_DELAY)
    try {
      lastResult = await deleteUsersStep(subjectIds)
    } catch {
      // The step already used its own retries; the next attempt starts afresh.
      continue
    }
    if (lastResult.status === 'FINISHED') {
      return
    }
  }

  await logUnfinishedStep(lastResult)
  throw new Error(`Privacy regulation did not finish after ${MAX_ATTEMPTS} retries`)
}

async function deleteUsersStep(subjectIds: string[]): Promise<RegulationResult> {
  'use step'

  const { privacyRegulationService } = await import('@/integrations')
  return await privacyRegulationService.deleteUsers(subjectIds)
}

// eslint-disable-next-line @typescript-eslint/require-await -- steps must be async
async function logUnfinishedStep(lastResult: RegulationResult | undefined): Promise<void> {
  'use step'

  console.error('Privacy regulation did not finish; giving up', {
    workflowRunId: getWorkflowMetadata().workflowRunId,
    attempts: MAX_ATTEMPTS,
    destinations: lastResult?.destinations,
  })
}
