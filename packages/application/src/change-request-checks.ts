import { noForgeChecks, type RepoBindingProvider } from '@kitman/core'
import * as RuntimeType from '@kitman/core/runtime-type'
import type { JsonValue } from '@kitman/core/runtime-type'
import { type changeRequests, runs, runVerifications } from '@kitman/db'
import { and, desc, eq, inArray, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import type { HeadCheck } from './approval-decision'
import type { Transaction } from './program-journal'
import { rootRunOf } from './program-run/shared'
import { latestReportedPipeline } from './reported-pipeline'

const forgeNames: Partial<Record<RepoBindingProvider, string>> = { github: 'GitHub', gitlab: 'GitLab' }

const passedStates = ['success', 'successful', 'passed', 'neutral']

const failedStates = ['failed', 'failure', 'timed_out', 'action_required', 'startup_failure']

const canceledStates = ['canceled', 'cancelled', 'stale']

const forgeStatus = (state: string): HeadCheck['status'] => {
  if (passedStates.includes(state)) return 'passed'

  if (failedStates.includes(state)) return 'failed'

  if (canceledStates.includes(state)) return 'canceled'

  return state === 'skipped' ? 'skipped' : 'running'
}

const forgeChecks = (changeRequest: typeof changeRequests.$inferSelect, head: string): readonly HeadCheck[] => {
  const { checkState, checkHeadCommitSha } = changeRequest.providerMetadataJson

  return checkState === undefined || checkState === noForgeChecks || checkHeadCommitSha?.toLowerCase() !== head
    ? []
    : [
        {
          name: 'Pipeline',
          status: forgeStatus(checkState),
          reportedBy: forgeNames[changeRequest.provider] ?? changeRequest.host
        }
      ]
}

const verifiedCheck = (check: JsonValue): readonly HeadCheck[] => {
  if (!RuntimeType.isJsonObject(check) || !RuntimeType.isString(check.name)) return []

  return [
    {
      name: check.name,
      status: check.status === 'passed' ? 'passed' : check.preExisting === true ? 'failed_before' : 'failed',
      reportedBy: 'Kitman'
    }
  ]
}

/** What the Runs of the Run's lineage verified at the head, newest first, those of its own Team only. */
const verifiedChecksIn = (
  tx: Transaction,
  run: typeof runs.$inferSelect,
  changeRequest: typeof changeRequests.$inferSelect,
  head: string
) =>
  Effect.gen(function* () {
    const root = yield* rootRunOf(tx, run)

    const lineage = sql`(with recursive lineage(id) as (select ${root}::text union all select ${runs.id} from ${runs} join lineage on ${runs.parentRunId} = lineage.id) select id from lineage)`

    const verified = yield* tx
      .select({ result: runVerifications.resultJson })
      .from(runVerifications)
      .where(
        and(
          inArray(runVerifications.runId, lineage),
          eq(runVerifications.status, 'completed'),
          eq(runVerifications.repoBindingId, changeRequest.repoBindingId),
          sql`${runVerifications.teamId} is not distinct from ${run.teamId}`,
          sql`lower(${runVerifications.resultJson}->>'revision') = ${head}`
        )
      )
      .orderBy(desc(runVerifications.completedAt), desc(runVerifications.id))

    return verified.flatMap(({ result }) =>
      RuntimeType.isJsonObject(result) && Array.isArray(result.checks) ? result.checks.flatMap(verifiedCheck) : []
    )
  })

/** The checks known at the ChangeRequest's head, the latest of each name: Kitman's own, a reported pipeline's, its forge's. */
export const checksAtHeadIn = (
  tx: Transaction,
  run: typeof runs.$inferSelect,
  changeRequest: typeof changeRequests.$inferSelect,
  head: string
) =>
  Effect.gen(function* () {
    const reported = yield* latestReportedPipeline(tx, {
      workspaceId: changeRequest.workspaceId,
      changeRequestId: changeRequest.id,
      head
    })

    const reportedStatus = { success: 'passed', failed: 'failed', canceled: 'canceled', skipped: 'skipped' } as const

    const reportedJobs =
      reported === undefined
        ? []
        : reported.jobs.length > 0
          ? reported.jobs
          : [{ name: 'Reported pipeline', status: reported.status }]

    const known: readonly HeadCheck[] = [
      ...(yield* verifiedChecksIn(tx, run, changeRequest, head)),
      ...reportedJobs.map(job => ({
        name: job.name,
        status: reportedStatus[job.status],
        reportedBy: 'A reported pipeline'
      })),
      ...forgeChecks(changeRequest, head)
    ]

    return known.filter((check, index) => known.findIndex(other => other.name === check.name) === index)
  })
