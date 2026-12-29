import { beforeAll, describe, expect, it } from '@effect/vitest'
import { KitmanDb } from '@kitman/application'
import { createId } from '@kitman/core'
import { JournalStepFailed, journalFailure } from '@kitman/core/run-journal'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  kitmanFeedback,
  members,
  organizations,
  runJournalDeferreds,
  runs,
  taskRelations,
  tasks,
  taskThreadEntries,
  users
} from '@kitman/db'
import { seedTeam } from '@kitman/db/test-tasks'
import { testBetterAuthSecret, testPostgresUrl } from '@kitman/db/test-postgres'
import { and, desc, eq } from 'drizzle-orm'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import { tmpdir } from 'node:os'
import type { ActorContext } from './auth/actor-context'
import { AppConfigLive } from './infra/config'
import { AppLayer } from './layer'
import { KitmanFeedbackService } from './services/kitman-feedback.service'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `kitman-feedback-fold-${process.pid}-${wallClockMillis()}-${createId()}`

const kitmanWorkspace = `${id}-kitman`

const kitmanTeam = `${id}-kitman-team`

const first = `${id}-first`

const second = `${id}-second`

const ada = `${id}-ada`

const runtimeOf = (kitmanVersion: string) =>
  ManagedRuntime.make(
    Layer.merge(AppLayer, AppConfigLive).pipe(
      Layer.provide(
        ConfigProvider.layer(
          ConfigProvider.fromUnknown({
            POSTGRES_URL: testPostgresUrl ?? 'postgres://unused',
            BETTER_AUTH_SECRET: testBetterAuthSecret,
            BETTER_AUTH_URL: 'http://localhost:3000',
            KITMAN_HOSTING: 'cloud',
            KITMAN_VERSION: kitmanVersion,
            KITMAN_CREDENTIAL_ENCRYPTION_KEY: `${id}-credential-key`,
            KITMAN_ASSET_LOCAL_DIR: `${tmpdir()}/${id}-assets`,
            NPM_CONFIG_REGISTRY: 'http://127.0.0.1:9',
            KITMAN_FEEDBACK_WORKSPACE_ID: kitmanWorkspace,
            KITMAN_FEEDBACK_TEAM_ID: kitmanTeam
          })
        )
      )
    )
  )

const current = runtimeOf('0.12.3')

const older = runtimeOf('0.12.2')

type Services = ManagedRuntime.ManagedRuntime.Services<typeof current>

const inApp = <A, E>(effect: Effect.Effect<A, E, Services>, runtime = current) =>
  Effect.promise(() => runtime.runPromise(effect))

const db = <A, E>(change: (db: KitmanDb['Service']) => Effect.Effect<A, E>) => inApp(Effect.flatMap(KitmanDb, change))

const agentOf = (workspaceId: string): ActorContext => ({
  actorType: 'agent',
  actorId: `${workspaceId}-agent`,
  agentId: `${workspaceId}-agent`,
  workspaceId,
  activeWorkspaceId: workspaceId
})

/** A Run of the Workspace failed at `failedAt` by the Step journalled as `step`, with a cataloged error class. */
const failedRun = (workspaceId: string, step: string, failedAt = wallClockMillis(), errorClass?: string) =>
  Effect.gen(function* () {
    const runId = createId()
    const at = toDate(failedAt)

    yield* db(d =>
      Effect.gen(function* () {
        yield* d.insert(runs).values({
          id: runId,
          workspaceId,
          loopId: 'build',
          resourceVersion: 1,
          claimable: false,
          status: 'failed',
          // SAFETY: evidence reads neither the Run's trigger nor its state.
          triggerJson: {} as never,
          // SAFETY: as above.
          stateJson: {} as never,
          createdAt: at,
          updatedAt: at,
          completedAt: at
        })
        yield* d.insert(runJournalDeferreds).values({
          runId,
          name: step,
          exitJson: journalFailure(
            errorClass === undefined ? JournalStepFailed.make({ step, reason: 'failed' }) : { _tag: errorClass }
          )
        })
      })
    )

    return runId
  })

const sendBug = (workspaceId: string, runIds: readonly string[], runtime = current) =>
  inApp(
    Effect.flatMap(KitmanFeedbackService, feedback => feedback.sendBug(agentOf(workspaceId), workspaceId, { runIds })),
    runtime
  )

const taskOf = (feedbackId: string) =>
  db(d =>
    d.select({ taskId: kitmanFeedback.taskId }).from(kitmanFeedback).where(eq(kitmanFeedback.id, feedbackId))
  ).pipe(Effect.map(([row]) => row?.taskId ?? undefined))

const notesOn = (taskId: string | undefined) =>
  db(d =>
    d
      .select({ content: taskThreadEntries.content, metadata: taskThreadEntries.metadataJson })
      .from(taskThreadEntries)
      .where(and(eq(taskThreadEntries.taskId, taskId ?? ''), eq(taskThreadEntries.actorId, 'kitman_feedback')))
      .orderBy(desc(taskThreadEntries.createdAt))
  )

const complete = (taskId: string | undefined) =>
  db(d =>
    d
      .update(tasks)
      .set({ stateCategory: 'completed' })
      .where(eq(tasks.id, taskId ?? ''))
  )

const publish = (taskId: string | undefined, resolution: string, fixReleaseTag: string) =>
  db(d =>
    d
      .update(kitmanFeedback)
      .set({ resolution, fixReleaseTag })
      .where(eq(kitmanFeedback.taskId, taskId ?? ''))
  )

const statusOf = (workspaceId: string, feedbackId: string) =>
  inApp(Effect.flatMap(KitmanFeedbackService, feedback => feedback.get(agentOf(workspaceId), workspaceId, feedbackId)))

const kitmanTasks = db(d => d.select({ id: tasks.id }).from(tasks).where(eq(tasks.workspaceId, kitmanWorkspace)))

const seeded = Effect.runSync(
  Effect.cached(
    db(d =>
      Effect.gen(function* () {
        const now = toDate(wallClockMillis())

        yield* d.insert(organizations).values(
          [kitmanWorkspace, first, second].map(workspace => ({
            id: workspace,
            name: workspace,
            slug: workspace,
            createdAt: now
          }))
        )
        yield* d.insert(users).values({ id: ada, name: ada, email: `${ada}@example.test` })
        yield* d.insert(members).values({
          id: `${ada}-member`,
          organizationId: first,
          userId: ada,
          role: 'owner',
          createdAt: now
        })
        yield* seedTeam(d, { workspaceId: kitmanWorkspace, teamId: kitmanTeam, key: 'KFF' })
      })
    )
  )
)

contract('Kitman Feedback bugs folding by fingerprint on real PostgreSQL', () => {
  beforeAll(() => Effect.runPromise(Effect.asVoid(seeded)))

  it.effect("folds two Workspaces' bugs with one fingerprint into one Bug Task, counting the Workspaces hit", () =>
    Effect.gen(function* () {
      yield* seeded

      const firstRun = yield* failedRun(first, 'verify/checks')
      const one = yield* sendBug(first, [firstRun])
      const two = yield* sendBug(second, [yield* failedRun(second, 'verify/checks')])
      const taskId = yield* taskOf(one.id)

      expect(taskId).toBeDefined()
      expect(yield* taskOf(two.id)).toBe(taskId)
      expect((yield* notesOn(taskId))[0]?.metadata).toMatchObject({ workspacesHit: 2 })

      // The first Workspace again, with a Run already on the Task: still two, and its evidence not repeated.
      const three = yield* sendBug(first, [firstRun])

      expect(yield* taskOf(three.id)).toBe(taskId)

      const notes = yield* notesOn(taskId)

      expect(notes).toHaveLength(2)
      expect(notes[0]?.metadata).toMatchObject({ workspacesHit: 2 })
      expect(notes[0]?.content).not.toContain(firstRun)
    })
  )

  it.effect('makes one Bug Task for bugs with one fingerprint sent concurrently', () =>
    Effect.gen(function* () {
      yield* seeded

      const sent = yield* Effect.forEach(
        [first, second, first, second, first, second],
        workspace => Effect.flatMap(failedRun(workspace, 'command/release'), runId => sendBug(workspace, [runId])),
        { concurrency: 'unbounded' }
      )

      const taskIds = yield* Effect.forEach(sent, receipt => taskOf(receipt.id))

      expect(new Set(taskIds).size).toBe(1)
      expect(taskIds[0]).toBeDefined()
    })
  )

  it.effect(
    "takes the fingerprint from a bug's earliest failure across its Runs, and files a bug with no Run unfolded",
    () =>
      Effect.gen(function* () {
        yield* seeded

        const earliest = yield* failedRun(first, 'ask/approve', wallClockMillis() - 60_000)
        const later = yield* failedRun(first, 'call/review')
        const both = yield* sendBug(first, [later, earliest])
        const askOnly = yield* sendBug(second, [yield* failedRun(second, 'ask/approve')])
        const callOnly = yield* sendBug(second, [yield* failedRun(second, 'call/review')])

        expect(yield* taskOf(askOnly.id)).toBe(yield* taskOf(both.id))
        expect(yield* taskOf(callOnly.id)).not.toBe(yield* taskOf(both.id))

        const before = (yield* kitmanTasks).length

        const personBug = () =>
          inApp(
            Effect.gen(function* () {
              const feedback = yield* KitmanFeedbackService
              const person: ActorContext = { actorType: 'human', actorId: ada, userId: ada }
              const preview = yield* feedback.preview(person, first, { kind: 'bug', text: 'Sync hangs' })

              return yield* feedback.send(person, first, { previewToken: preview.previewToken })
            })
          )

        const [a, b] = [yield* personBug(), yield* personBug()]

        expect(yield* taskOf(a.id)).not.toBe(yield* taskOf(b.id))
        expect(yield* kitmanTasks).toHaveLength(before + 2)
        expect(yield* notesOn(yield* taskOf(a.id))).toEqual([])
      })
  )

  it.effect(
    'opens a new related Bug Task when a resolved fingerprint recurs on a version with the fix, and folds an older one',
    () =>
      Effect.gen(function* () {
        yield* seeded

        const resolved = yield* taskOf((yield* sendBug(first, [yield* failedRun(first, 'wait_for/pipeline')])).id)

        yield* publish(resolved, 'Fixed the pipeline wait', '0.12.3')
        yield* complete(resolved)

        const old = yield* sendBug(second, [yield* failedRun(second, 'wait_for/pipeline')], older)

        expect(yield* taskOf(old.id)).toBe(resolved)
        expect(yield* statusOf(second, old.id)).toMatchObject({
          status: 'resolved',
          resolution: 'Fixed the pipeline wait',
          fixReleaseTag: '0.12.3'
        })

        const recurred = yield* taskOf((yield* sendBug(second, [yield* failedRun(second, 'wait_for/pipeline')])).id)

        expect(recurred).toBeDefined()
        expect(recurred).not.toBe(resolved)
        expect(
          yield* db(d =>
            d
              .select({ kind: taskRelations.kind, relatedTaskId: taskRelations.relatedTaskId })
              .from(taskRelations)
              .where(eq(taskRelations.taskId, recurred ?? ''))
          )
        ).toEqual([{ kind: 'related', relatedTaskId: resolved }])

        // The new Task is current: a later recurrence folds into it.
        const again = yield* sendBug(first, [yield* failedRun(first, 'wait_for/pipeline')])

        expect(yield* taskOf(again.id)).toBe(recurred)
      })
  )

  it.effect('folds a bug on the fix version into a Task that has a resolution but is not completed', () =>
    Effect.gen(function* () {
      yield* seeded

      const bug = (workspace: string) => failedRun(workspace, 'verify/checks', wallClockMillis(), 'BlockingCycle')
      const open = yield* taskOf((yield* sendBug(first, [yield* bug(first)])).id)

      yield* publish(open, 'Fixed the cycle', '0.12.3')

      const later = yield* sendBug(second, [yield* bug(second)])

      expect(yield* taskOf(later.id)).toBe(open)
    })
  )

  it.effect("opens a new Bug Task when the fingerprint's current Task was deleted", () =>
    Effect.gen(function* () {
      yield* seeded

      const bug = (workspace: string) => failedRun(workspace, 'verify/checks', wallClockMillis(), 'CannotFix')
      const deleted = yield* taskOf((yield* sendBug(first, [yield* bug(first)])).id)

      yield* db(d => d.delete(tasks).where(eq(tasks.id, deleted ?? '')))

      const next = yield* taskOf((yield* sendBug(second, [yield* bug(second)])).id)

      expect(next).toBeDefined()
      expect(next).not.toBe(deleted)

      const again = yield* sendBug(first, [yield* bug(first)])

      expect(yield* taskOf(again.id)).toBe(next)
    })
  )
})
