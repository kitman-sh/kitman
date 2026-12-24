import type { StepFailedCheck } from '@kitman/core'
import { runFiles, runs, runVerifications, verificationEvidence } from '@kitman/db'
import { and, desc, eq, inArray, isNull, or, sql, type SQL } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import type { KitmanDbValue } from './db'
import { ApplicationNotFoundError } from './errors'
import { failedTestsField, verificationChecksBatch } from './program-run.store'
import { runFileNotKept, type UnkeptFile } from './run-file-not-kept'

const failedChecksListed = 50

/**
 * The Runs of `runId`'s lineage that work on `branch` of `repoBindingId`, such as the Build a rebuild fixes. It takes in
 * the Runs that run continues, or that continue the same one, on their ChangeRequest's branch.
 */
const lineageOnBranch = (runId: string, repoBindingId: string, branch: string) => sql`(
  WITH RECURSIVE above(id, parent_run_id, continues_run_id) AS (
    SELECT own.id, own.parent_run_id, own.continues_run_id FROM ${runs} own WHERE own.id = ${runId}
    UNION
    SELECT earlier.id, earlier.parent_run_id, earlier.continues_run_id
    FROM ${runs} earlier JOIN above ON earlier.id IN (above.parent_run_id, above.continues_run_id)
  ), lineage(id) AS (
    SELECT above.id FROM above
    UNION
    SELECT below.id FROM ${runs} below JOIN lineage
      ON below.parent_run_id = lineage.id OR (below.branch = ${branch} AND below.continues_run_id = lineage.id)
  )
  SELECT lineage.id FROM lineage JOIN ${runs} onBranch ON onBranch.id = lineage.id
  WHERE onBranch.repo_binding_id = ${repoBindingId} AND onBranch.branch = ${branch}
)`

const hasCheck = (marked: SQL) =>
  sql`EXISTS (SELECT 1 FROM jsonb_array_elements(${runVerifications.checksJson}) AS ran(entry) WHERE ran.entry->>'name' = ${verificationEvidence.name} AND ${verificationEvidence.command} IN (ran.entry->>'command', ran.entry->>'fullCommand') AND COALESCE(ran.entry->>'workingDirectory', '') = ${verificationEvidence.workingDirectory} AND ran.entry @> ${marked})`

/** Whether the joined evidence is of a check `runVerifications` ran, as `verificationChecks` matches them. */
const ofItsChecks = and(
  eq(verificationEvidence.repoBindingId, runVerifications.repoBindingId),
  eq(verificationEvidence.treeFingerprint, runVerifications.treeFingerprint),
  or(eq(verificationEvidence.readsTarget, false), eq(verificationEvidence.verificationId, runVerifications.id)),
  hasCheck(sql`'{}'::jsonb`),
  sql`${verificationEvidence.readsTarget} = ${hasCheck(sql`'{"readsTarget": true}'::jsonb`)}`
)

/** The failed checks of `runId`, and of its lineage on its branch, newest verify first. */
const failedChecks = (db: KitmanDbValue, runId: string) =>
  Effect.gen(function* () {
    const [run] = yield* db.select().from(runs).where(eq(runs.id, runId)).limit(1)

    if (run === undefined || run.repoBindingId === null) return []

    const newest = db
      .selectDistinctOn([verificationEvidence.id], {
        verificationId: runVerifications.id,
        completedAt: runVerifications.completedAt
      })
      .from(runVerifications)
      .innerJoin(verificationEvidence, and(ofItsChecks, eq(verificationEvidence.status, 'failed')))
      .where(
        and(
          eq(runVerifications.workspaceId, run.workspaceId),
          run.teamId === null ? isNull(runVerifications.teamId) : eq(runVerifications.teamId, run.teamId),
          eq(runVerifications.repoBindingId, run.repoBindingId),
          eq(runVerifications.status, 'completed'),
          or(
            eq(runVerifications.runId, run.id),
            run.branch === null
              ? undefined
              : inArray(runVerifications.runId, lineageOnBranch(run.id, run.repoBindingId, run.branch))
          )
        )
      )
      .orderBy(verificationEvidence.id, desc(runVerifications.completedAt), desc(runVerifications.id))
      .as('newest')

    const listed = yield* db
      .select({ verificationId: newest.verificationId })
      .from(newest)
      .orderBy(desc(newest.completedAt))
      .limit(failedChecksListed)

    if (listed.length === 0) return []

    const verifications = yield* db
      .select()
      .from(runVerifications)
      .where(
        inArray(
          runVerifications.id,
          listed.map(row => row.verificationId)
        )
      )
      .orderBy(desc(runVerifications.completedAt), desc(runVerifications.id))

    const checksByVerification = yield* verificationChecksBatch(
      db,
      verifications.map(verification => ({
        ...verification,
        headTree: verification.treeFingerprint ?? '',
        baselineTree: verification.baselineTreeFingerprint ?? undefined
      })),
      { includeOutputTail: false, includeTests: 'failedOnly' }
    )

    const found = verifications.flatMap(verification =>
      (checksByVerification.get(verification.id) ?? []).flatMap(({ head, preExisting, baseline }) =>
        head?.status === 'failed' ? [{ evidence: head, step: verification.step, preExisting, baseline }] : []
      )
    )

    const read = new Set<string>()

    return found.filter(({ evidence }) => !read.has(evidence.id) && read.add(evidence.id))
  })

type FailedCheck = Effect.Success<ReturnType<typeof failedChecks>>[number]

const toStepFailedCheck = ({ evidence, step, preExisting, baseline }: FailedCheck): StepFailedCheck => ({
  evidenceId: evidence.id,
  step,
  name: evidence.name,
  command: evidence.command,
  preExisting,
  ...(baseline === undefined ? undefined : { baseline }),
  tree: evidence.treeFingerprint,
  revision: evidence.revision,
  ...failedTestsField(evidence)
})

export const stepFailedChecks = (db: KitmanDbValue, runId: string) =>
  Effect.map(failedChecks(db, runId), found => found.map(toStepFailedCheck))

const logNamesOf = (check: string) => [`${check}.log`, `rerun-${check}.log`, `baseline-${check}.log`]

/** The log of the run a check's evidence shows: its first log among `fileIds`, which put that run's files first. */
export const shownLog = <File extends { readonly id: string; readonly name: string }>(
  evidence: { readonly name: string; readonly fileIds: readonly string[] },
  files: readonly File[]
) => {
  const logNames = logNamesOf(evidence.name)

  return evidence.fileIds
    .map(id => files.find(file => file.id === id && logNames.includes(file.name)))
    .find(file => file !== undefined)
}

type LogFile = UnkeptFile & { readonly id: string; readonly name: string }

/** Why a check's evidence has no log to read, from the verification's log files whatever their status, newest first. */
export const missingLog = (
  evidence: { readonly name: string; readonly fileIds: readonly string[] },
  files: readonly LogFile[]
) => {
  const unkept =
    shownLog(evidence, files) ??
    logNamesOf(evidence.name)
      .map(name => files.find(file => file.name === name && file.status !== 'available'))
      .find(file => file !== undefined)

  return (unkept === undefined ? undefined : runFileNotKept(unkept, 'its log')) ?? 'Kitman holds no log of it.'
}

/**
 * One of those checks with the end of its output, and the Run File that holds all of it, if it is still kept. Evidence
 * is reused by tree, so another Run of the Team may have run the check and keep its log.
 */
export const stepFailedCheck = (
  db: KitmanDbValue,
  attempt: { readonly workspaceId: string; readonly teamId: string | null; readonly runId: string },
  evidenceId: string
) =>
  Effect.gen(function* () {
    const found = (yield* failedChecks(db, attempt.runId)).find(entry => entry.evidence.id === evidenceId)

    if (found === undefined) return yield* new ApplicationNotFoundError('Check not found')
    const { evidence } = found

    const files =
      evidence.verificationId === null
        ? []
        : yield* db
            .select({
              id: runFiles.id,
              runId: runFiles.runId,
              name: runFiles.name,
              byteSize: runFiles.byteSize,
              status: runFiles.status,
              reason: runFiles.reason,
              removedBy: runFiles.removedBy,
              refusedLimit: runFiles.refusedLimit,
              refusedActual: runFiles.refusedActual
            })
            .from(runFiles)
            .where(
              and(
                eq(runFiles.workspaceId, attempt.workspaceId),
                attempt.teamId === null ? isNull(runFiles.teamId) : eq(runFiles.teamId, attempt.teamId),
                eq(runFiles.verificationId, evidence.verificationId),
                or(
                  evidence.fileIds.length === 0 ? undefined : inArray(runFiles.id, evidence.fileIds),
                  inArray(runFiles.name, logNamesOf(evidence.name))
                )
              )
            )
            .orderBy(desc(runFiles.createdAt), desc(runFiles.id))

    const [tailRow] = yield* db
      .select({ outputTail: verificationEvidence.outputTail })
      .from(verificationEvidence)
      .where(eq(verificationEvidence.id, evidence.id))
      .limit(1)

    const log = shownLog(
      evidence,
      files.filter(file => file.status === 'available')
    )

    const kept: {
      readonly log?: { readonly id: string; readonly runId: string; readonly byteSize: number }
      readonly logMissing?: string
    } =
      log === undefined
        ? { logMissing: missingLog(evidence, files) }
        : { log: { id: log.id, runId: log.runId, byteSize: log.byteSize } }

    return { check: toStepFailedCheck(found), outputTail: tailRow?.outputTail ?? '', ...kept }
  })

export type StepFailedCheckOutput = Effect.Success<ReturnType<typeof stepFailedCheck>>
