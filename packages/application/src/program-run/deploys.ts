import type {
  Deploy,
  DeployedByRelease,
  DeployStatus,
  DeployTargetRunning,
  MissionDeliveryCeiling,
  UnusableSshAgent
} from '@kitman/core'
import { currentDate } from '@kitman/core/time'
import { repoBindings, runs } from '@kitman/db'
import { readableRun } from '@kitman/db/team-reader'
import { and, desc, eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import { recordedDeployEnd } from '../deploy-act-outcomes'
import { recordDeployIn, runningOn } from '../deploy-records'
import { unusableDeploySshAgents } from '../deploy-ssh-agents'
import { ApplicationError } from '../errors'
import { childInputDefaults } from '../input-defaults'
import { deployGrantNeededIn, settleRecordedDeployIn } from '../mission-delivery-grant'
import { latestDeployOf, scriptTagOf } from '../released-deploys'
import { isReleaseRunRow, releaseMentionsRevision, revisionDeployedBy } from '../release-runs'
import { intakeIn } from '../program-events'
import type { Transaction } from '../program-journal'
import { readerOf } from './missions'
import { type ProgramLease, type StoreContext, requireGranted, requireRunLease } from './shared'

export interface DeploysStore {
  /**
   * Checks the lease and `publish_release`, and records the Deploy of `tag` to `target` on the Run's repository once per
   * Run and Step, with `deploy.finished`.
   */
  readonly recordDeploy: (
    lease: ProgramLease,
    request: {
      readonly step: string
      readonly target: string
      readonly tag: string
      readonly revision?: string | undefined
      readonly status: DeployStatus
      readonly detail?: string | undefined
    }
  ) => Effect.Effect<Deploy, Error>
  /**
   * Checks the lease, and reads what `target` runs on the Run's repository, nothing before its first Deploy, the
   * repository's ordered list of Deploy Targets, whether a Deploy the Run calls promotes by its Input Default, the
   * Runners whose SSH agent a deploy to `target` needs and cannot use, and the live delivery grant of the Run's Mission
   * where nothing else allows the deploy.
   */
  readonly deployTarget: (
    lease: ProgramLease,
    target: string,
    options?: { readonly revision?: string }
  ) => Effect.Effect<
    {
      readonly target: string
      readonly running?: DeployTargetRunning
      readonly deployedBy?: DeployedByRelease
      readonly order: readonly string[]
      readonly promotes?: true
      readonly unusableSshAgents?: readonly UnusableSshAgent[]
      readonly missionDeliveryGrant?: {
        readonly ceiling: MissionDeliveryCeiling
        readonly deployTargets: readonly string[]
      }
    },
    Error
  >
}

const runRepository = (tx: Transaction, run: typeof runs.$inferSelect) =>
  Effect.gen(function* () {
    const [binding] =
      run.repoBindingId === null
        ? []
        : yield* tx
            .select()
            .from(repoBindings)
            .where(and(eq(repoBindings.id, run.repoBindingId), eq(repoBindings.workspaceId, run.workspaceId)))
            .limit(1)

    if (binding === undefined) return yield* new ApplicationError('step_refused', 'The Run has no repository')

    return binding
  })

export const deploysStore = ({ db, noticed, redactorFor }: StoreContext): DeploysStore => ({
  recordDeploy: (lease, request) =>
    db
      .transaction(tx =>
        Effect.gen(function* () {
          const run = yield* requireGranted(tx, lease, 'publish_release')
          const binding = yield* runRepository(tx, run)
          const redact = yield* redactorFor(run.id)
          const ofRun = { runId: run.id, repoBindingId: binding.id, target: request.target }
          const latest = yield* latestDeployOf(tx, ofRun)
          const tag = redact(request.tag.trim())
          const detail = request.detail === undefined ? undefined : redact(request.detail)

          const { deploy, finished } = yield* recordDeployIn(tx, {
            workspaceId: run.workspaceId,
            teamId: run.teamId ?? binding.teamId,
            repoBindingId: binding.id,
            target: request.target,
            tag,
            scriptTag: scriptTagOf(latest),
            revision: request.revision === undefined ? undefined : redact(request.revision.trim()),
            status: request.status,
            detail,
            runId: run.id,
            sourceKey: `run:${run.id}:${request.step}`,
            deployedAt: yield* currentDate
          })

          if (finished !== undefined) {
            yield* settleRecordedDeployIn(tx, {
              ...ofRun,
              ...recordedDeployEnd({ status: request.status, tag, detail }, latest?.result)
            })
            yield* intakeIn(tx, finished)
          }

          return deploy
        })
      )
      .pipe(noticed),
  deployTarget: (lease, target, options) =>
    db.transaction(tx =>
      Effect.gen(function* () {
        const { run } = yield* requireRunLease(tx, lease)
        const binding = yield* runRepository(tx, run)
        const running = yield* runningOn(tx, binding.id, target)

        let deployedBy: DeployedByRelease | undefined

        if (options?.revision !== undefined) {
          const reader = yield* readerOf(tx, run)

          if (reader.member) {
            const [childRelease] = yield* tx
              .select()
              .from(runs)
              .where(
                and(
                  eq(runs.workspaceId, run.workspaceId),
                  eq(runs.parentRunId, run.id),
                  eq(runs.repoBindingId, binding.id),
                  isReleaseRunRow,
                  readableRun({ person: reader.person })
                )
              )
              .orderBy(desc(runs.createdAt), desc(runs.id))
              .limit(1)

            const childMatches = childRelease !== undefined && releaseMentionsRevision(childRelease, options.revision)

            deployedBy = yield* revisionDeployedBy(
              tx,
              {
                workspaceId: run.workspaceId,
                repoBindingId: binding.id,
                revisions: [options.revision],
                targets: [target],
                excludeRunId: childMatches ? childRelease.id : run.id,
                ...(childMatches ? { after: childRelease.createdAt } : undefined)
              },
              { person: reader.person }
            )
          }
        }

        const deployDefaults = yield* childInputDefaults(tx, run, 'deploy')
        const unusableSshAgents = yield* unusableDeploySshAgents(tx, run, binding, target)
        const grant = yield* deployGrantNeededIn(tx, { run, repoBindingId: binding.id, target })

        return {
          target,
          ...(running === undefined ? undefined : { running }),
          ...(deployedBy === undefined ? undefined : { deployedBy }),
          order: binding.deployTargetsJson,
          ...(deployDefaults.promote === true ? { promotes: true as const } : undefined),
          ...(unusableSshAgents.length === 0 ? undefined : { unusableSshAgents }),
          ...(grant === undefined
            ? undefined
            : { missionDeliveryGrant: { ceiling: grant.ceiling, deployTargets: grant.deployTargetsJson } })
        }
      })
    )
})
