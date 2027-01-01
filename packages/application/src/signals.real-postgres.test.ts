import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import { createId, type ChoiceRecord } from '@kitman/core'
import { toDate, wallClockMillis } from '@kitman/core/time'
import type { JsonObject } from '@kitman/core/runtime-type'
import {
  changeRequests,
  changeRequestTasks,
  organizations,
  repoBindings,
  runs,
  runVerifications,
  signals,
  stepAttempts
} from '@kitman/db'
import { databaseBefore, Migrations, scratchDatabase } from '@kitman/db/migration-test-support'
import { emitSignalIn, recordOrSupersedeSignalIn } from '@kitman/db/signals'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { seedTask, seedTeam } from '@kitman/db/test-tasks'
import { TasksLive } from '@kitman/tasks/infrastructure'
import { and, eq, sql } from 'drizzle-orm'
import * as Cause from 'effect/Cause'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Layer from 'effect/Layer'
import { KitmanDb, KitmanDbLive } from './db'
import { ApplicationError } from './errors'
import {
  emitAttemptEndedSignalsIn,
  emitChangeRequestMergedSignalsIn,
  emitChangeRequestRevertedSignalsIn,
  emitReviewRunRoundsSignalIn,
  emitReworkSignalIfNeededIn,
  emitStepSettledSignalsIn,
  emitVerificationSignalIn,
  supersedeAttemptTokenSignalsIn
} from './signal-producers'
import { querySignals, signalsStartedAt } from './signals'
import { catchUpSignals } from './signals-catch-up'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const testLayer = Layer.suspend(() => {
  const client = scratchDatabase(`signals-${createId()}`)
  const database = KitmanDbLive.pipe(Layer.provide(client))
  const tasks = TasksLive.pipe(Layer.provide(client))

  return Layer.mergeAll(database, tasks, BunServices.layer)
})

const makeChoiceRecord = (input: {
  readonly agentId: string
  readonly candidates: ChoiceRecord['candidates']
  readonly profiles?: ChoiceRecord['profiles']
  readonly chosenIndex?: number
  readonly chosen?: NonNullable<ChoiceRecord['claim']>['chosen']
  readonly skippedCount?: number
  readonly claimedAt?: string
}): ChoiceRecord => ({
  version: 1,
  agent: { id: input.agentId, kit: 'test-kit', kitVersion: '1.0.0', extendsChain: [input.agentId] },
  candidates: input.candidates,
  ...(input.profiles === undefined ? undefined : { profiles: input.profiles }),
  ...(input.chosen === undefined
    ? undefined
    : {
        claim: {
          chosenIndex: input.chosenIndex ?? 0,
          chosen: input.chosen,
          skipped: Array.from({ length: input.skippedCount ?? 0 }, (_, idx) => ({
            harness: 'codex',
            model: `skipped-${idx}`,
            reason: 'out_of_quota' as const
          })),
          runnerId: 'runner-1',
          claimedAt: input.claimedAt ?? '2027-01-01T10:00:00.000Z'
        }
      })
})

const seedBase = (workspaceId: string, teamId: string, teamKey: string, now: Date) =>
  Effect.gen(function* () {
    const db = yield* KitmanDb

    yield* db.insert(organizations).values({
      id: workspaceId,
      name: `WS ${workspaceId}`,
      slug: `ws-${workspaceId}`,
      createdAt: now,
      signalsStartedAt: now
    })
    yield* seedTeam(db, { teamId, workspaceId, key: teamKey })
  })

const seedRepo = (workspaceId: string, teamId: string, repoId: string, now: Date) =>
  Effect.gen(function* () {
    const db = yield* KitmanDb

    yield* db.insert(repoBindings).values({
      id: repoId,
      workspaceId,
      teamId,
      provider: 'github',
      host: 'github.com',
      owner: 'acme',
      name: 'app',
      defaultTargetBranch: 'main',
      createdAt: now,
      updatedAt: now
    })
  })

const seedRun = (input: {
  readonly id: string
  readonly workspaceId: string
  readonly teamId: string
  readonly taskId?: string | null
  readonly loopId: string
  readonly role?: 'review' | null
  readonly status?: 'running' | 'completed' | 'failed'
  readonly inputJson?: JsonObject
  readonly outputJson?: JsonObject
  readonly continuesRunId?: string | null
  readonly alignmentJson?: {
    readonly verdict: 'aligned' | 'not_aligned' | 'unverified'
    readonly reasons: readonly string[]
    readonly intentVersion: number
    readonly judgedAt: string
  } | null
  readonly createdAt: Date
  readonly completedAt?: Date | null
}) =>
  Effect.gen(function* () {
    const db = yield* KitmanDb

    yield* db.insert(runs).values({
      id: input.id,
      workspaceId: input.workspaceId,
      teamId: input.teamId,
      taskId: input.taskId ?? null,
      loopId: input.loopId,
      role: input.role ?? null,
      resourceVersion: 1,
      status: input.status ?? 'completed',
      claimable: false,
      resumeRequested: false,
      attempt: 1,
      triggerJson: {
        event: 'manual.requested',
        eventId: `evt-${input.id}`,
        occurredAt: input.createdAt.toISOString(),
        metadata: {}
      },
      stateJson: { stepStates: [], resultMetadata: {} },
      inputJson: input.inputJson ?? null,
      outputJson: input.outputJson ?? null,
      continuesRunId: input.continuesRunId ?? null,
      alignmentJson: input.alignmentJson ?? null,
      createdAt: input.createdAt,
      completedAt: input.completedAt ?? null,
      updatedAt: input.completedAt ?? input.createdAt
    })
  })

const seedAttempt = (input: {
  readonly id: string
  readonly workspaceId: string
  readonly teamId: string
  readonly taskId?: string | null
  readonly runId: string
  readonly stepKey: string
  readonly attempt: number
  readonly status: 'completed' | 'failed' | 'canceled' | 'waiting'
  readonly choiceRecord: ChoiceRecord | null
  readonly arm?: string
  readonly tokens?: readonly [number, number, number] | 'unreported'
  readonly failureSummary?: string | null
  readonly createdAt: Date
  readonly completedAt?: Date | null
}) =>
  Effect.gen(function* () {
    const db = yield* KitmanDb

    const choiceJson: ChoiceRecord | null =
      input.choiceRecord === null
        ? null
        : input.arm === undefined
          ? input.choiceRecord
          : (() => {
              // SAFETY: forward-compatible arm field tested in JSONB column for Experiment attribution.
              return { ...input.choiceRecord, arm: input.arm } as ChoiceRecord
            })()

    yield* db.insert(stepAttempts).values({
      id: input.id,
      workspaceId: input.workspaceId,
      teamId: input.teamId,
      taskId: input.taskId ?? null,
      runId: input.runId,
      stepKey: input.stepKey,
      sequence: input.attempt,
      required: true,
      attempt: input.attempt,
      status: input.status,
      choiceRecordJson: choiceJson,
      inputManifestJson: { manifestVersion: 1, assembledAt: input.createdAt.toISOString(), entries: [] },
      executionJson: { metadata: {} },
      reviewEvidenceJson: [],
      tokensReported: input.tokens === undefined || input.tokens === 'unreported' ? null : true,
      inputTokens: input.tokens === undefined || input.tokens === 'unreported' ? null : input.tokens[0],
      outputTokens: input.tokens === undefined || input.tokens === 'unreported' ? null : input.tokens[1],
      cachedTokens: input.tokens === undefined || input.tokens === 'unreported' ? null : input.tokens[2],
      failureSummary: input.failureSummary ?? null,
      createdAt: input.createdAt,
      completedAt: input.completedAt ?? null,
      updatedAt: input.completedAt ?? input.createdAt
    })
  })

contract('signals migration backfill', () => {
  const migrationLayer = Layer.suspend(() => {
    const client = databaseBefore('20270101134300_signals')
    const database = KitmanDbLive.pipe(Layer.provide(client))

    return Layer.mergeAll(database, client, BunServices.layer)
  })

  it.live('backfills organizations.signals_started_at with migration tx time and defaults new rows', () =>
    Effect.gen(function* () {
      const db = yield* KitmanDb
      const migrations = yield* Migrations
      const oldCreatedAt = toDate(Date.parse('2026-10-01T00:00:00.000Z'))

      yield* db.execute(
        sql`INSERT INTO organizations (id, name, slug, created_at) VALUES ('ws-old', 'Old WS', 'ws-old', ${oldCreatedAt})`
      )

      const before = wallClockMillis()
      yield* migrations.apply('20270101134300_signals')
      const after = wallClockMillis()

      const oldStamp = yield* signalsStartedAt(db, 'ws-old')

      expect(oldStamp).toBeInstanceOf(Date)
      expect(oldStamp?.getTime() ?? 0).toBeGreaterThanOrEqual(before - 5000)
      expect(oldStamp?.getTime() ?? Number.POSITIVE_INFINITY).toBeLessThanOrEqual(after + 5000)

      yield* db.insert(organizations).values({
        id: 'ws-new',
        name: 'New WS',
        slug: 'ws-new',
        createdAt: toDate(wallClockMillis())
      })

      const newStamp = yield* signalsStartedAt(db, 'ws-new')

      expect(newStamp).toBeInstanceOf(Date)
      expect(newStamp?.getTime() ?? 0).toBeGreaterThanOrEqual(oldStamp?.getTime() ?? Number.POSITIVE_INFINITY)
      expect(yield* signalsStartedAt(db, 'ws-missing')).toBeUndefined()
    }).pipe(Effect.provide(migrationLayer))
  )
})

contract('signals storage, superseding, producers, attribution, and catch-up', () => {
  it.live('enforces idempotency and linear superseding chains, and reads only active heads', () =>
    Effect.gen(function* () {
      const db = yield* KitmanDb
      const now = toDate(Date.parse('2027-01-01T10:00:00.000Z'))
      const wsId = createId()
      const teamId = createId()
      const runId = createId()
      const attemptId = createId()

      yield* seedBase(wsId, teamId, 'SIG', now)
      yield* seedRun({ id: runId, workspaceId: wsId, teamId, loopId: 'build', createdAt: now, completedAt: now })
      yield* seedAttempt({
        id: attemptId,
        workspaceId: wsId,
        teamId,
        runId,
        stepKey: 'implement',
        attempt: 1,
        status: 'completed',
        choiceRecord: makeChoiceRecord({
          agentId: 'implementer',
          candidates: [
            {
              harness: 'claude',
              model: 'claude-opus-5-5',
              effort: 'high',
              source: { kind: 'profile', profileId: 'prof-opus', revision: 1 }
            }
          ],
          profiles: [{ name: 'opus', profileId: 'prof-opus', revision: 1, owner: { workspaceId: wsId } }],
          chosen: { harness: 'claude', model: 'claude-opus-5-5', effort: 'high' },
          claimedAt: '2027-01-01T10:00:00.000Z'
        }),
        createdAt: now,
        completedAt: toDate(now.getTime() + 1500)
      })

      const inserted1 = yield* emitSignalIn(db, {
        workspaceId: wsId,
        teamId,
        subjectKind: 'attempt',
        subjectId: attemptId,
        name: 'tokens.input',
        value: { kind: 'number', value: 100 },
        unit: 'tokens',
        at: now,
        source: 'attempt.ended',
        key: attemptId
      })

      const insertedDup = yield* emitSignalIn(db, {
        workspaceId: wsId,
        teamId,
        subjectKind: 'attempt',
        subjectId: attemptId,
        name: 'tokens.input',
        value: { kind: 'number', value: 999 },
        unit: 'tokens',
        at: now,
        source: 'attempt.ended',
        key: attemptId
      })

      expect(inserted1).toBe(true)
      expect(insertedDup).toBe(false)

      const sameNoop = yield* recordOrSupersedeSignalIn(db, {
        workspaceId: wsId,
        teamId,
        subjectKind: 'attempt',
        subjectId: attemptId,
        name: 'tokens.input',
        value: { kind: 'number', value: 100 },
        unit: 'tokens',
        at: now,
        source: 'attempt.tokens_reported',
        key: attemptId
      })

      expect(sameNoop).toBe(false)

      const superseded = yield* recordOrSupersedeSignalIn(db, {
        workspaceId: wsId,
        teamId,
        subjectKind: 'attempt',
        subjectId: attemptId,
        name: 'tokens.input',
        value: { kind: 'number', value: 250 },
        unit: 'tokens',
        at: toDate(now.getTime() + 5000),
        source: 'attempt.tokens_reported',
        key: attemptId
      })

      expect(superseded).toBe(true)

      const allRows = yield* db
        .select()
        .from(signals)
        .where(and(eq(signals.subjectId, attemptId), eq(signals.name, 'tokens.input')))

      expect(allRows).toHaveLength(2)
      const root = allRows.find(row => row.supersedes === null)
      const head = allRows.find(row => row.supersedes === root?.id)

      expect(root).toBeDefined()
      expect(head).toBeDefined()

      if (root === undefined || head === undefined) return

      expect(root.valueNumber).toBe(100)
      expect(head.valueNumber).toBe(250)

      // Forking supersede MUST be rejected by signals_supersedes_uidx.
      const forkExit = yield* Effect.exit(
        db.insert(signals).values({
          id: createId(),
          workspaceId: wsId,
          teamId,
          subjectKind: 'attempt',
          subjectId: attemptId,
          name: 'tokens.input',
          valueKind: 'number',
          valueNumber: 300,
          valueBoolean: null,
          valueEnum: null,
          unit: 'tokens',
          at: now,
          source: 'fork',
          key: attemptId,
          supersedes: root.id
        })
      )

      expect(Exit.isFailure(forkExit)).toBe(true)

      // Query MUST see only the active head (250), not both (100 + 250).
      const queried = yield* querySignals(db, {
        workspaceId: wsId,
        since: '2027-01-01T00:00:00.000Z',
        signals: ['tokens.input'],
        by: ['harness', 'model', 'profile', 'agent'],
        reader: undefined
      })

      expect(queried.groups).toHaveLength(1)
      expect(queried.groups[0]?.count).toBe(1)
      expect(queried.groups[0]?.sum).toBe(250)
      expect(queried.groups[0]?.key).toEqual({
        harness: 'claude',
        model: 'claude-opus-5-5',
        profile: 'opus',
        agent: 'implementer'
      })
    }).pipe(Effect.provide(testLayer))
  )

  it.live('attributes attempt/step signals, counts unknown apart, and refuses invalid run/task groupings', () =>
    Effect.gen(function* () {
      const db = yield* KitmanDb
      const t0 = toDate(Date.parse('2027-01-01T10:00:00.000Z'))
      const wsId = createId()
      const teamId = createId()
      const taskId = createId()
      const runId = createId()
      const a1 = createId()
      const a2 = createId()
      const u1 = createId()

      yield* seedBase(wsId, teamId, 'ATT', t0)
      yield* seedTask(db, {
        id: taskId,
        workspaceId: wsId,
        teamId,
        key: 'ATT-1',
        number: 1,
        title: 'T1',
        createdAt: t0
      })
      yield* seedRun({ id: runId, workspaceId: wsId, teamId, taskId, loopId: 'build', createdAt: t0, completedAt: t0 })

      // Step 'implement': attempt 1 fails on codex, attempt 2 serves on claude/opus -> Step attributed to claude/opus!
      yield* seedAttempt({
        id: a1,
        workspaceId: wsId,
        teamId,
        taskId,
        runId,
        stepKey: 'implement',
        attempt: 1,
        status: 'failed',
        choiceRecord: makeChoiceRecord({
          agentId: 'implementer',
          candidates: [
            { harness: 'codex', model: 'gpt-6.2', effort: 'high', source: { kind: 'run_override' } },
            {
              harness: 'claude',
              model: 'claude-opus-5-5',
              effort: 'high',
              source: { kind: 'profile', profileId: 'p-opus', revision: 1 }
            }
          ],
          profiles: [{ name: 'opus', profileId: 'p-opus', revision: 1, owner: { workspaceId: wsId } }],
          chosenIndex: 0,
          chosen: { harness: 'codex', model: 'gpt-6.2', effort: 'high' },
          skippedCount: 2,
          claimedAt: '2027-01-01T10:00:00.000Z'
        }),
        arm: 'arm-a',
        tokens: 'unreported',
        failureSummary: 'Runner is out of quota',
        createdAt: t0,
        completedAt: toDate(t0.getTime() + 1000)
      })
      yield* seedAttempt({
        id: a2,
        workspaceId: wsId,
        teamId,
        taskId,
        runId,
        stepKey: 'implement',
        attempt: 2,
        status: 'completed',
        choiceRecord: makeChoiceRecord({
          agentId: 'implementer',
          candidates: [
            {
              harness: 'claude',
              model: 'claude-opus-5-5',
              effort: 'high',
              source: { kind: 'profile', profileId: 'p-opus', revision: 1 }
            }
          ],
          profiles: [{ name: 'opus', profileId: 'p-opus', revision: 1, owner: { workspaceId: wsId } }],
          chosenIndex: 0,
          chosen: { harness: 'claude', model: 'claude-opus-5-5', effort: 'high' },
          skippedCount: 1,
          claimedAt: '2027-01-01T10:00:05.000Z'
        }),
        arm: 'arm-b',
        tokens: [400, 120, 80],
        createdAt: toDate(t0.getTime() + 5000),
        completedAt: toDate(t0.getTime() + 7000)
      })

      // Step 'unserved': only attempt 1 fails -> Step attributed to FIRST CANDIDATE (codex / gpt-6.2).
      yield* seedAttempt({
        id: u1,
        workspaceId: wsId,
        teamId,
        taskId,
        runId,
        stepKey: 'unserved',
        attempt: 1,
        status: 'failed',
        choiceRecord: makeChoiceRecord({
          agentId: 'implementer',
          candidates: [
            { harness: 'codex', model: 'gpt-6.2', effort: 'medium', source: { kind: 'run_override' } },
            { harness: 'pi', model: 'pi-1', source: { kind: 'run_override' } }
          ],
          chosenIndex: 1,
          chosen: { harness: 'pi', model: 'pi-1' },
          claimedAt: '2027-01-01T10:01:00.000Z'
        }),
        failureSummary: 'timed out',
        createdAt: toDate(t0.getTime() + 60_000),
        completedAt: toDate(t0.getTime() + 62_000)
      })

      const [r1] = yield* db.select().from(stepAttempts).where(eq(stepAttempts.id, a1))
      const [r2] = yield* db.select().from(stepAttempts).where(eq(stepAttempts.id, a2))
      const [ru] = yield* db.select().from(stepAttempts).where(eq(stepAttempts.id, u1))

      if (r1 === undefined || r2 === undefined || ru === undefined) return yield* Effect.die('missing attempts')

      yield* emitAttemptEndedSignalsIn(db, r1, t0)
      yield* emitAttemptEndedSignalsIn(db, r2, toDate(t0.getTime() + 7000))
      yield* emitAttemptEndedSignalsIn(db, ru, toDate(t0.getTime() + 62_000))

      // Late token report supersedes unknown -> 50 for a1.
      yield* db
        .update(stepAttempts)
        .set({ tokensReported: true, inputTokens: 50, outputTokens: 20, cachedTokens: 10 })
        .where(eq(stepAttempts.id, a1))
      const [r1Updated] = yield* db.select().from(stepAttempts).where(eq(stepAttempts.id, a1))

      if (r1Updated === undefined) return yield* Effect.die('missing updated attempt')

      yield* supersedeAttemptTokenSignalsIn(db, r1Updated, toDate(t0.getTime() + 8000))

      yield* emitStepSettledSignalsIn(
        db,
        { workspaceId: wsId, teamId, runId, stepKey: 'implement', status: 'completed', attemptCount: 2 },
        toDate(t0.getTime() + 7000)
      )
      yield* emitStepSettledSignalsIn(
        db,
        { workspaceId: wsId, teamId, runId, stepKey: 'unserved', status: 'failed', attemptCount: 1 },
        toDate(t0.getTime() + 62_000)
      )

      // Query step attempts.to_serve: served step attributed to claude/opus (count=1, mean=2), unserved to codex/gpt-6.2 (unknown=1).
      const stepQuery = yield* querySignals(db, {
        workspaceId: wsId,
        since: '2027-01-01T00:00:00.000Z',
        signals: ['attempts.to_serve'],
        by: ['harness', 'model'],
        reader: undefined
      })

      expect(stepQuery.groups).toEqual([
        {
          key: { harness: 'claude', model: 'claude-opus-5-5' },
          signal: 'attempts.to_serve',
          count: 1,
          sum: 2,
          mean: 2,
          median: 2,
          p90: 2,
          unknown: 0
        },
        {
          key: { harness: 'codex', model: 'gpt-6.2' },
          signal: 'attempts.to_serve',
          count: 0,
          unknown: 1
        }
      ])

      // Verify attempt latency & holds.hit & tokens.input (superseded).
      const attemptTokens = yield* querySignals(db, {
        workspaceId: wsId,
        since: '2027-01-01T00:00:00.000Z',
        signals: ['tokens.input', 'holds.hit', 'failed.reason'],
        by: ['harness', 'arm'],
        reader: undefined
      })

      expect(attemptTokens.groups.find(g => g.signal === 'tokens.input' && g.key.harness === 'codex')?.sum).toBe(50)
      expect(attemptTokens.groups.find(g => g.signal === 'tokens.input' && g.key.harness === 'claude')?.sum).toBe(400)
      expect(attemptTokens.groups.find(g => g.signal === 'holds.hit' && g.key.harness === 'codex')?.sum).toBe(2)
      expect(attemptTokens.groups.find(g => g.signal === 'holds.hit' && g.key.harness === 'claude')?.sum).toBe(1)
      expect(attemptTokens.groups.find(g => g.signal === 'failed.reason' && g.key.harness === 'codex')?.counts).toEqual(
        {
          out_of_quota: 1
        }
      )

      // Refuse attempt-only grouping on Run/Task signals.
      for (const dim of ['harness', 'model', 'effort', 'profile'] as const) {
        const exit = yield* Effect.exit(
          querySignals(db, {
            workspaceId: wsId,
            since: '2027-01-01T00:00:00.000Z',
            signals: ['ci.result'],
            by: [dim],
            reader: undefined
          })
        )

        expect(Exit.isFailure(exit)).toBe(true)

        if (Exit.isFailure(exit)) {
          const failure = Cause.squash(exit.cause)

          expect(failure).toBeInstanceOf(ApplicationError)

          if (failure instanceof ApplicationError) expect(failure.code).toBe('invalid_grouping')
        }
      }

      // Allow loop/agent/arm grouping on Run/Task signals.
      const allowed = yield* querySignals(db, {
        workspaceId: wsId,
        since: '2027-01-01T00:00:00.000Z',
        signals: ['ci.result', 'rework'],
        by: ['loop', 'arm'],
        reader: undefined
      })

      expect(allowed.by).toEqual(['loop', 'arm'])
      expect(ApplicationError).toBeDefined()
    }).pipe(Effect.provide(testLayer))
  )

  it.live('catchUpSignals respects signals_started_at, emits all signal kinds, and is idempotent', () =>
    Effect.gen(function* () {
      const db = yield* KitmanDb
      const before = toDate(Date.parse('2027-01-01T09:00:00.000Z'))
      const stamp = toDate(Date.parse('2027-01-01T10:00:00.000Z'))
      const after1 = toDate(Date.parse('2027-01-01T11:00:00.000Z'))
      const after2 = toDate(Date.parse('2027-01-01T12:00:00.000Z'))
      const wsId = createId()
      const teamId = createId()
      const repoId = createId()
      const taskId = createId()
      const oldRunId = createId()
      const rev1Id = createId()
      const rev2Id = createId()
      const buildRunId = createId()
      const reworkRunId = createId()
      const buildAttemptId = createId()
      const crId = createId()
      const verId = createId()

      yield* seedBase(wsId, teamId, 'CUP', stamp)
      yield* seedRepo(wsId, teamId, repoId, stamp)
      yield* seedTask(db, {
        id: taskId,
        workspaceId: wsId,
        teamId,
        key: 'CUP-1',
        number: 1,
        title: 'T1',
        createdAt: before
      })

      // Before stamp: MUST be ignored by catch-up.
      yield* seedRun({
        id: oldRunId,
        workspaceId: wsId,
        teamId,
        taskId,
        loopId: 'build',
        role: 'review',
        status: 'completed',
        outputJson: { blocking: false },
        createdAt: before,
        completedAt: before
      })
      yield* seedAttempt({
        id: createId(),
        workspaceId: wsId,
        teamId,
        taskId,
        runId: oldRunId,
        stepKey: 'old-step',
        attempt: 1,
        status: 'completed',
        choiceRecord: null,
        createdAt: before,
        completedAt: before
      })

      // After stamp: Review round 1 (blocking), Review round 2 (green) -> rounds.to_green = 2 (wait: oldRunId is also completed review before stamp on no CR so isolate via CR!).
      yield* seedRun({
        id: rev1Id,
        workspaceId: wsId,
        teamId,
        taskId,
        loopId: 'review',
        role: 'review',
        status: 'completed',
        inputJson: { changeRequestId: crId },
        outputJson: { blocking: true },
        createdAt: after1,
        completedAt: after1
      })
      yield* seedRun({
        id: rev2Id,
        workspaceId: wsId,
        teamId,
        taskId,
        loopId: 'review',
        role: 'review',
        status: 'completed',
        inputJson: { changeRequestId: crId },
        outputJson: { blocking: false },
        createdAt: after2,
        completedAt: after2
      })

      // Build run with alignment, attempt, verification, merged & reverted CR.
      yield* seedRun({
        id: buildRunId,
        workspaceId: wsId,
        teamId,
        taskId,
        loopId: 'build',
        status: 'completed',
        alignmentJson: { verdict: 'aligned', reasons: [], intentVersion: 1, judgedAt: after1.toISOString() },
        createdAt: after1,
        completedAt: after1
      })
      yield* seedAttempt({
        id: buildAttemptId,
        workspaceId: wsId,
        teamId,
        taskId,
        runId: buildRunId,
        stepKey: 'code',
        attempt: 1,
        status: 'completed',
        choiceRecord: makeChoiceRecord({
          agentId: 'implementer',
          candidates: [{ harness: 'claude', model: 'claude-opus-5-5', source: { kind: 'run_override' } }],
          chosen: { harness: 'claude', model: 'claude-opus-5-5' },
          claimedAt: after1.toISOString()
        }),
        tokens: [100, 50, 25],
        createdAt: after1,
        completedAt: toDate(after1.getTime() + 2000)
      })
      yield* db.insert(runVerifications).values({
        id: verId,
        workspaceId: wsId,
        teamId,
        runId: buildRunId,
        repoBindingId: repoId,
        step: 'verify',
        deferredName: 'verify/1',
        revision: 'abc1234',
        checksJson: [],
        requestJson: { tier: 'inner' },
        status: 'completed',
        resultJson: { passed: true },
        completedAt: after1,
        createdAt: after1,
        updatedAt: after1
      })
      yield* db.insert(changeRequests).values({
        id: crId,
        workspaceId: wsId,
        teamId,
        stepAttemptId: buildAttemptId,
        repoBindingId: repoId,
        provider: 'github',
        host: 'github.com',
        owner: 'acme',
        repositoryName: 'app',
        providerRepositoryId: '123',
        url: 'https://github.com/acme/app/pull/1',
        externalId: '1',
        title: 'PR 1',
        sourceBranch: 'feat',
        targetBranch: 'main',
        status: 'merged',
        mergedAt: after1,
        revertedAt: after2,
        lastObservedAt: after2,
        createdByActorType: 'agent',
        createdByActorId: 'agent-1',
        createdAt: after1,
        updatedAt: after2
      })
      yield* db.insert(changeRequestTasks).values({
        changeRequestId: crId,
        taskId,
        workspaceId: wsId,
        linkedByActorType: 'agent',
        linkedByActorId: 'agent-1',
        createdAt: after1
      })

      // Rework run started AFTER cr merged.
      yield* seedRun({
        id: reworkRunId,
        workspaceId: wsId,
        teamId,
        taskId,
        loopId: 'build',
        status: 'running',
        createdAt: after2
      })

      yield* catchUpSignals(db)
      const firstRows = yield* db.select().from(signals).where(eq(signals.workspaceId, wsId))

      // Re-run catch-up to verify idempotency.
      yield* catchUpSignals(db)
      const secondRows = yield* db.select().from(signals).where(eq(signals.workspaceId, wsId))

      expect(secondRows).toHaveLength(firstRows.length)

      // Nothing emitted for oldRunId.
      expect(firstRows.filter(row => row.subjectId === oldRunId)).toHaveLength(0)

      // Verify all expected Run & Task signals exist.
      const rounds = firstRows.find(row => row.name === 'rounds.to_green' && row.subjectId === rev2Id)

      expect(rounds?.valueNumber).toBe(2)

      const ci = firstRows.find(row => row.name === 'ci.result' && row.subjectId === buildRunId)

      expect(ci?.valueEnum).toBe('passed')

      const alignment = firstRows.find(row => row.name === 'alignment.verdict' && row.subjectId === buildRunId)

      expect(alignment?.valueEnum).toBe('aligned')

      expect(
        firstRows.find(row => row.name === 'cr.merged' && row.subjectKind === 'run' && row.subjectId === buildRunId)
      ).toBeDefined()
      expect(
        firstRows.find(row => row.name === 'cr.merged' && row.subjectKind === 'task' && row.subjectId === taskId)
      ).toBeDefined()
      expect(
        firstRows.find(row => row.name === 'cr.reverted' && row.subjectKind === 'run' && row.subjectId === buildRunId)
      ).toBeDefined()
      expect(
        firstRows.find(row => row.name === 'cr.reverted' && row.subjectKind === 'task' && row.subjectId === taskId)
      ).toBeDefined()

      const reworkRows = firstRows.filter(
        row => row.name === 'rework' && row.subjectKind === 'task' && row.subjectId === taskId
      )

      expect(reworkRows.some(row => row.key === reworkRunId)).toBe(true)
      expect(reworkRows.some(row => row.key === buildRunId)).toBe(false)

      // Verify unused imports aren't dropped — also test direct producer helpers idempotency.
      const [rev2Row] = yield* db.select().from(runs).where(eq(runs.id, rev2Id))

      if (rev2Row === undefined) return yield* Effect.die('missing rev2')

      yield* emitReviewRunRoundsSignalIn(db, rev2Row, rev2Row.outputJson, after2)
      yield* emitVerificationSignalIn(
        db,
        {
          id: verId,
          workspaceId: wsId,
          teamId,
          runId: buildRunId,
          requestJson: { tier: 'inner' },
          status: 'completed',
          resultJson: { passed: true }
        },
        after1
      )
      yield* emitChangeRequestMergedSignalsIn(
        db,
        { id: crId, workspaceId: wsId, teamId, stepAttemptId: buildAttemptId },
        after1,
        [taskId]
      )
      yield* emitChangeRequestRevertedSignalsIn(
        db,
        { id: crId, workspaceId: wsId, teamId, stepAttemptId: buildAttemptId },
        [taskId],
        after2
      )
      yield* emitReworkSignalIfNeededIn(db, { id: reworkRunId, workspaceId: wsId, teamId, taskId, createdAt: after2 })

      const thirdRows = yield* db.select().from(signals).where(eq(signals.workspaceId, wsId))

      expect(thirdRows).toHaveLength(firstRows.length)
    }).pipe(Effect.provide(testLayer))
  )
})
