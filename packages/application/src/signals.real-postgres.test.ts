import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import { createId, journalFailure, JournalOutputInvalid, type ChoiceRecord } from '@kitman/core'
import { encodeJsonStringSync } from '@kitman/core/json'
import { refusedRoundName } from '@kitman/core/agent-round'
import { toDate, wallClockMillis } from '@kitman/core/time'
import type { JsonObject } from '@kitman/core/runtime-type'
import {
  agentHosts,
  agents,
  changeRequests,
  changeRequestTasks,
  organizations,
  repoBindings,
  runnerReplicas,
  runners,
  runs,
  runVerifications,
  signals,
  stepAttempts,
  teamMembers,
  teams,
  users,
  workUnits
} from '@kitman/db'
import { databaseBefore, Migrations, scratchDatabase } from '@kitman/db/migration-test-support'
import { emitSignalIn, recordOrSupersedeSignalIn } from '@kitman/db/signals'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { seedTask, seedTeam } from '@kitman/db/test-tasks'
import { JudgeLauncher } from '@kitman/oversight'
import { TasksLive } from '@kitman/tasks/infrastructure'
import { and, eq, sql } from 'drizzle-orm'
import * as Cause from 'effect/Cause'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Layer from 'effect/Layer'
import { KitmanDb, KitmanDbLive } from './db'
import { ApplicationError } from './errors'
import { judgeLauncherOn } from './oversight'
import { ProgramRunStore, ProgramRunStoreLive, recordMergeIn } from './program-run.store'
import { stopIn } from './program-run/lifecycle'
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
  const store = ProgramRunStoreLive.pipe(Layer.provide(Layer.merge(database, tasks)))

  return Layer.mergeAll(database, tasks, store, BunServices.layer)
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

const seedRepo = (workspaceId: string, teamId: string, repoId: string, now: Date, name = 'app') =>
  Effect.gen(function* () {
    const db = yield* KitmanDb

    yield* db.insert(repoBindings).values({
      id: repoId,
      workspaceId,
      teamId,
      provider: 'github',
      host: 'github.com',
      owner: 'acme',
      name,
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
          : {
              ...input.choiceRecord,
              arm: {
                experimentId: 'exp-test',
                arm: input.arm,
                design: 'split',
                role: 'live_arm'
              }
            }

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

  it.live(
    'enforces cross-workspace and cross-tuple supersede rejection at DB level and scopes lookup by workspace',
    () =>
      Effect.gen(function* () {
        const db = yield* KitmanDb
        const now = toDate(Date.parse('2027-01-01T10:00:00.000Z'))
        const ws1 = createId()
        const ws2 = createId()
        const team1 = createId()
        const team2 = createId()
        const subjectId = createId()

        yield* seedBase(ws1, team1, 'CW1', now)
        yield* seedBase(ws2, team2, 'CW2', now)

        expect(
          yield* emitSignalIn(db, {
            workspaceId: ws1,
            teamId: team1,
            subjectKind: 'attempt',
            subjectId,
            name: 'tokens.input',
            value: { kind: 'number', value: 100 },
            unit: 'tokens',
            at: now,
            source: 'attempt.ended',
            key: subjectId
          })
        ).toBe(true)

        const [root] = yield* db
          .select()
          .from(signals)
          .where(and(eq(signals.workspaceId, ws1), eq(signals.subjectId, subjectId)))

        expect(root).toBeDefined()

        if (root === undefined) return

        const badCases = [
          {
            workspaceId: ws2,
            subjectKind: root.subjectKind,
            subjectId: root.subjectId,
            name: root.name,
            key: root.key
          },
          { workspaceId: ws1, subjectKind: 'step' as const, subjectId: root.subjectId, name: root.name, key: root.key },
          { workspaceId: ws1, subjectKind: root.subjectKind, subjectId: createId(), name: root.name, key: root.key },
          {
            workspaceId: ws1,
            subjectKind: root.subjectKind,
            subjectId: root.subjectId,
            name: 'tokens.output' as const,
            key: root.key
          },
          { workspaceId: ws1, subjectKind: root.subjectKind, subjectId: root.subjectId, name: root.name, key: 'other' }
        ]

        for (const bad of badCases) {
          const exit = yield* Effect.exit(
            db.insert(signals).values({
              id: createId(),
              workspaceId: bad.workspaceId,
              teamId: bad.workspaceId === ws1 ? team1 : team2,
              subjectKind: bad.subjectKind,
              subjectId: bad.subjectId,
              name: bad.name,
              valueKind: 'number',
              valueNumber: 999,
              valueBoolean: null,
              valueEnum: null,
              unit: 'tokens',
              at: now,
              source: 'bad-supersede',
              key: bad.key,
              supersedes: root.id
            })
          )

          expect(Exit.isFailure(exit)).toBe(true)
        }

        // recordOrSupersedeSignalIn in ws2 with identical (subjectKind, subjectId, name, key) creates a separate root in ws2.
        expect(
          yield* recordOrSupersedeSignalIn(db, {
            workspaceId: ws2,
            teamId: team2,
            subjectKind: 'attempt',
            subjectId,
            name: 'tokens.input',
            value: { kind: 'number', value: 777 },
            unit: 'tokens',
            at: now,
            source: 'attempt.ended',
            key: subjectId
          })
        ).toBe(true)

        const ws1Rows = yield* db.select().from(signals).where(eq(signals.workspaceId, ws1))
        const ws2Rows = yield* db.select().from(signals).where(eq(signals.workspaceId, ws2))

        expect(ws1Rows).toHaveLength(1)
        expect(ws1Rows[0]?.valueNumber).toBe(100)
        expect(ws2Rows).toHaveLength(1)
        expect(ws2Rows[0]?.supersedes).toBeNull()
        expect(ws2Rows[0]?.valueNumber).toBe(777)
      }).pipe(Effect.provide(testLayer))
  )

  it.live('computes multi-value + unknown stats and selects the first completed attempt for step attribution', () =>
    Effect.gen(function* () {
      const db = yield* KitmanDb
      const t0 = toDate(Date.parse('2027-01-01T10:00:00.000Z'))
      const wsId = createId()
      const teamId = createId()
      const runId = createId()

      yield* seedBase(wsId, teamId, 'STS', t0)
      yield* seedRun({ id: runId, workspaceId: wsId, teamId, loopId: 'build', createdAt: t0, completedAt: t0 })

      // 5 numeric values [10, 20, 30, 40, 100] + 2 unknown rows in one group.
      const values: readonly (number | 'unknown')[] = [100, 10, 'unknown', 40, 20, 'unknown', 30]

      for (const [idx, val] of values.entries()) {
        const aid = createId()

        yield* seedAttempt({
          id: aid,
          workspaceId: wsId,
          teamId,
          runId,
          stepKey: `s-${idx}`,
          attempt: 1,
          status: 'completed',
          choiceRecord: makeChoiceRecord({
            agentId: 'implementer',
            candidates: [{ harness: 'claude', model: 'claude-opus-5-5', source: { kind: 'run_override' } }],
            chosen: { harness: 'claude', model: 'claude-opus-5-5' },
            claimedAt: t0.toISOString()
          }),
          createdAt: t0,
          completedAt: toDate(t0.getTime() + 1000)
        })
        yield* emitSignalIn(db, {
          workspaceId: wsId,
          teamId,
          subjectKind: 'attempt',
          subjectId: aid,
          name: 'tokens.input',
          value: val === 'unknown' ? { kind: 'unknown' } : { kind: 'number', value: val },
          unit: val === 'unknown' ? undefined : 'tokens',
          at: toDate(t0.getTime() + idx * 1000),
          source: 'attempt.ended',
          key: aid
        })
      }

      const stats = yield* querySignals(db, {
        workspaceId: wsId,
        since: '2027-01-01T00:00:00.000Z',
        signals: ['tokens.input'],
        by: ['harness'],
        reader: undefined
      })

      expect(stats.groups).toEqual([
        {
          key: { harness: 'claude' },
          signal: 'tokens.input',
          count: 5,
          sum: 200,
          mean: 40,
          median: 30,
          p90: 100,
          unknown: 2
        }
      ])

      // Step with two completed attempts: attempt 1 (claude) vs attempt 2 (codex) -> matches agents.report (FIRST completed: claude).
      const multiStepRun = createId()

      yield* seedRun({ id: multiStepRun, workspaceId: wsId, teamId, loopId: 'build', createdAt: t0, completedAt: t0 })
      yield* seedAttempt({
        id: createId(),
        workspaceId: wsId,
        teamId,
        runId: multiStepRun,
        stepKey: 'dual',
        attempt: 1,
        status: 'completed',
        choiceRecord: makeChoiceRecord({
          agentId: 'implementer',
          candidates: [{ harness: 'claude', model: 'claude-opus-5-5', source: { kind: 'run_override' } }],
          chosen: { harness: 'claude', model: 'claude-opus-5-5' },
          claimedAt: t0.toISOString()
        }),
        createdAt: t0,
        completedAt: toDate(t0.getTime() + 1000)
      })
      yield* seedAttempt({
        id: createId(),
        workspaceId: wsId,
        teamId,
        runId: multiStepRun,
        stepKey: 'dual',
        attempt: 2,
        status: 'completed',
        choiceRecord: makeChoiceRecord({
          agentId: 'implementer',
          candidates: [{ harness: 'codex', model: 'gpt-6.2', source: { kind: 'run_override' } }],
          chosen: { harness: 'codex', model: 'gpt-6.2' },
          claimedAt: t0.toISOString()
        }),
        createdAt: toDate(t0.getTime() + 2000),
        completedAt: toDate(t0.getTime() + 3000)
      })
      yield* emitStepSettledSignalsIn(
        db,
        { workspaceId: wsId, teamId, runId: multiStepRun, stepKey: 'dual', status: 'completed', attemptCount: 1 },
        toDate(t0.getTime() + 1000)
      )

      const stepRes = yield* querySignals(db, {
        workspaceId: wsId,
        since: '2027-01-01T00:00:00.000Z',
        signals: ['attempts.to_serve'],
        by: ['harness'],
        reader: undefined
      })

      expect(stepRes.groups).toEqual([
        {
          key: { harness: 'claude' },
          signal: 'attempts.to_serve',
          count: 1,
          sum: 1,
          mean: 1,
          median: 1,
          p90: 1,
          unknown: 0
        }
      ])
    }).pipe(Effect.provide(testLayer))
  )

  it.live('enforces private-Team isolation, avoids crLoopMap leakage, and filters/attributes Run/Task agent', () =>
    Effect.gen(function* () {
      const db = yield* KitmanDb
      const t0 = toDate(Date.parse('2027-01-01T10:00:00.000Z'))
      const wsId = createId()
      const pubTeam = createId()
      const privTeam = createId()
      const repoId = createId()
      const memberId = `user-member-${createId()}`
      const outsiderId = `user-outsider-${createId()}`
      const pubTaskId = createId()
      const privRunId = createId()
      const privAttemptId = createId()
      const pubRunId = createId()
      const pubRunNoAttempt = createId()
      const pubAttemptId = createId()
      const privCrId = createId()
      const pubCrId = createId()

      yield* seedBase(wsId, pubTeam, 'PUB', t0)
      yield* seedTeam(db, { teamId: privTeam, workspaceId: wsId, key: 'PRV' })
      yield* db.update(teams).set({ visibility: 'private' }).where(eq(teams.id, privTeam))
      yield* db.insert(users).values([
        {
          id: memberId,
          name: 'Member',
          email: `${memberId}@example.com`,
          emailVerified: true,
          createdAt: t0,
          updatedAt: t0
        },
        {
          id: outsiderId,
          name: 'Outsider',
          email: `${outsiderId}@example.com`,
          emailVerified: true,
          createdAt: t0,
          updatedAt: t0
        }
      ])
      yield* db.insert(teamMembers).values({
        id: createId(),
        teamId: privTeam,
        userId: memberId,
        createdAt: t0
      })
      const privRepoId = createId()

      yield* seedRepo(wsId, pubTeam, repoId, t0)
      yield* seedRepo(wsId, privTeam, privRepoId, t0, 'priv-app')
      yield* seedTask(db, {
        id: pubTaskId,
        workspaceId: wsId,
        teamId: pubTeam,
        key: 'PUB-1',
        number: 1,
        title: 'Public Task',
        createdAt: t0
      })

      const derivedChoice = (agentId: string): ChoiceRecord => ({
        version: 1,
        agent: { id: agentId, kit: 'test-kit', kitVersion: '1.0.0', extendsChain: [agentId, 'base-coder'] },
        candidates: [{ harness: 'claude', model: 'claude-opus-5-5', source: { kind: 'run_override' } }],
        claim: {
          chosenIndex: 0,
          chosen: { harness: 'claude', model: 'claude-opus-5-5' },
          skipped: [],
          runnerId: 'r-1',
          claimedAt: t0.toISOString()
        }
      })

      // Private Team Run + Attempt + CR linked to public Task.
      yield* seedRun({
        id: privRunId,
        workspaceId: wsId,
        teamId: privTeam,
        loopId: 'secret-loop',
        createdAt: t0,
        completedAt: t0
      })
      yield* seedAttempt({
        id: privAttemptId,
        workspaceId: wsId,
        teamId: privTeam,
        runId: privRunId,
        stepKey: 'priv',
        attempt: 1,
        status: 'completed',
        choiceRecord: derivedChoice('secret-agent'),
        createdAt: t0,
        completedAt: toDate(t0.getTime() + 1000)
      })
      yield* db.insert(changeRequests).values({
        id: privCrId,
        workspaceId: wsId,
        teamId: privTeam,
        stepAttemptId: privAttemptId,
        repoBindingId: privRepoId,
        provider: 'github',
        host: 'github.com',
        owner: 'acme',
        repositoryName: 'app',
        providerRepositoryId: '123',
        url: 'https://github.com/acme/app/pull/10',
        externalId: '10',
        title: 'Priv CR',
        sourceBranch: 'priv',
        targetBranch: 'main',
        status: 'merged',
        mergedAt: t0,
        lastObservedAt: t0,
        createdByActorType: 'agent',
        createdByActorId: 'agent-1',
        createdAt: t0,
        updatedAt: t0
      })

      // Public Run with attempt by implementer (extends base-coder) + Public Run with NO attempts.
      yield* seedRun({
        id: pubRunId,
        workspaceId: wsId,
        teamId: pubTeam,
        taskId: pubTaskId,
        loopId: 'build',
        createdAt: t0,
        completedAt: t0
      })
      yield* seedAttempt({
        id: pubAttemptId,
        workspaceId: wsId,
        teamId: pubTeam,
        taskId: pubTaskId,
        runId: pubRunId,
        stepKey: 'code',
        attempt: 1,
        status: 'completed',
        choiceRecord: derivedChoice('implementer'),
        createdAt: t0,
        completedAt: toDate(t0.getTime() + 1000)
      })
      yield* seedRun({
        id: pubRunNoAttempt,
        workspaceId: wsId,
        teamId: pubTeam,
        taskId: pubTaskId,
        loopId: 'build',
        createdAt: t0,
        completedAt: t0
      })
      yield* db.insert(changeRequests).values({
        id: pubCrId,
        workspaceId: wsId,
        teamId: pubTeam,
        stepAttemptId: pubAttemptId,
        repoBindingId: repoId,
        provider: 'github',
        host: 'github.com',
        owner: 'acme',
        repositoryName: 'app',
        providerRepositoryId: '123',
        url: 'https://github.com/acme/app/pull/11',
        externalId: '11',
        title: 'Pub CR',
        sourceBranch: 'pub',
        targetBranch: 'main',
        status: 'merged',
        mergedAt: t0,
        lastObservedAt: t0,
        createdByActorType: 'agent',
        createdByActorId: 'agent-1',
        createdAt: t0,
        updatedAt: t0
      })

      yield* emitSignalIn(db, {
        workspaceId: wsId,
        teamId: privTeam,
        subjectKind: 'attempt',
        subjectId: privAttemptId,
        name: 'tokens.input',
        value: { kind: 'number', value: 500 },
        unit: 'tokens',
        at: t0,
        source: 'attempt.ended',
        key: privAttemptId
      })
      yield* emitSignalIn(db, {
        workspaceId: wsId,
        teamId: pubTeam,
        subjectKind: 'attempt',
        subjectId: pubAttemptId,
        name: 'tokens.input',
        value: { kind: 'number', value: 120 },
        unit: 'tokens',
        at: t0,
        source: 'attempt.ended',
        key: pubAttemptId
      })
      yield* emitSignalIn(db, {
        workspaceId: wsId,
        teamId: pubTeam,
        subjectKind: 'run',
        subjectId: pubRunId,
        name: 'ci.result',
        value: { kind: 'enum', value: 'passed' },
        at: t0,
        source: 'verification.settled',
        key: createId()
      })
      yield* emitSignalIn(db, {
        workspaceId: wsId,
        teamId: pubTeam,
        subjectKind: 'run',
        subjectId: pubRunNoAttempt,
        name: 'ci.result',
        value: { kind: 'enum', value: 'failed' },
        at: t0,
        source: 'verification.settled',
        key: createId()
      })
      // Public Task cr.merged pointing to private Run's CR + public Run's CR.
      yield* emitChangeRequestMergedSignalsIn(
        db,
        { id: privCrId, workspaceId: wsId, teamId: pubTeam, stepAttemptId: privAttemptId },
        t0,
        [pubTaskId]
      )
      yield* emitChangeRequestMergedSignalsIn(
        db,
        { id: pubCrId, workspaceId: wsId, teamId: pubTeam, stepAttemptId: pubAttemptId },
        t0,
        [pubTaskId]
      )

      // Outsider sees ONLY public tokens, and on cr.merged for pubTaskId sees 'unknown' (NOT 'secret-loop' or 'secret-agent')!
      const outsiderTokens = yield* querySignals(db, {
        workspaceId: wsId,
        since: '2027-01-01T00:00:00.000Z',
        signals: ['tokens.input'],
        by: ['loop'],
        reader: { person: outsiderId }
      })

      expect(outsiderTokens.groups).toEqual([
        {
          key: { loop: 'build' },
          signal: 'tokens.input',
          count: 1,
          sum: 120,
          mean: 120,
          median: 120,
          p90: 120,
          unknown: 0
        }
      ])

      const outsiderCr = yield* querySignals(db, {
        workspaceId: wsId,
        since: '2027-01-01T00:00:00.000Z',
        signals: ['cr.merged'],
        by: ['loop', 'agent'],
        reader: { person: outsiderId }
      })

      expect(outsiderCr.groups.some(g => g.key.loop === 'secret-loop' || g.key.agent === 'secret-agent')).toBe(false)
      expect(outsiderCr.groups.some(g => g.key.loop === 'unknown' && g.key.agent === 'unknown')).toBe(true)
      expect(outsiderCr.groups.some(g => g.key.loop === 'build' && g.key.agent === 'implementer')).toBe(true)

      // Member sees private Team tokens AND private CR attribution.
      const memberTokens = yield* querySignals(db, {
        workspaceId: wsId,
        since: '2027-01-01T00:00:00.000Z',
        signals: ['tokens.input'],
        by: ['loop'],
        reader: { person: memberId }
      })

      expect(memberTokens.groups.map(g => g.key.loop)).toEqual(['build', 'secret-loop'])

      // Run/Task agent family filter matches derived agents without dropping Run/Task signals blindly.
      const byBaseCoder = yield* querySignals(db, {
        workspaceId: wsId,
        since: '2027-01-01T00:00:00.000Z',
        signals: ['ci.result', 'cr.merged'],
        agent: 'base-coder',
        exact: false,
        by: ['agent', 'loop'],
        reader: { person: outsiderId }
      })

      expect(byBaseCoder.groups).toEqual([
        {
          key: { agent: 'implementer', loop: 'build' },
          signal: 'ci.result',
          count: 1,
          unknown: 0,
          counts: { passed: 1 }
        },
        {
          key: { agent: 'implementer', loop: 'build' },
          signal: 'cr.merged',
          count: 2,
          sum: 2,
          mean: 1,
          median: 1,
          p90: 1,
          unknown: 0,
          counts: { true: 2 }
        }
      ])

      const byBaseCoderExact = yield* querySignals(db, {
        workspaceId: wsId,
        since: '2027-01-01T00:00:00.000Z',
        signals: ['ci.result', 'cr.merged'],
        agent: 'base-coder',
        exact: true,
        by: ['agent', 'loop'],
        reader: { person: outsiderId }
      })

      expect(byBaseCoderExact.groups).toEqual([])
    }).pipe(Effect.provide(testLayer))
  )

  it.live('checks exact millisecond boundaries for signals_started_at and strict rework exclusion', () =>
    Effect.gen(function* () {
      const db = yield* KitmanDb
      const stamp = toDate(Date.parse('2027-01-01T10:00:00.000Z'))
      const before1ms = toDate(stamp.getTime() - 1)
      const after1ms = toDate(stamp.getTime() + 1)
      const wsId = createId()
      const teamId = createId()
      const repoId = createId()
      const taskId = createId()
      const runBefore = createId()
      const runAt = createId()
      const runEqual = createId()
      const runAfter = createId()
      const aBefore = createId()
      const aAt = createId()
      const crId = createId()

      yield* seedBase(wsId, teamId, 'BND', stamp)
      yield* seedRepo(wsId, teamId, repoId, stamp)
      yield* seedTask(db, {
        id: taskId,
        workspaceId: wsId,
        teamId,
        key: 'BND-1',
        number: 1,
        title: 'T1',
        createdAt: before1ms
      })
      yield* seedRun({
        id: runBefore,
        workspaceId: wsId,
        teamId,
        taskId,
        loopId: 'build',
        createdAt: before1ms,
        completedAt: before1ms
      })
      yield* seedRun({
        id: runAt,
        workspaceId: wsId,
        teamId,
        taskId,
        loopId: 'build',
        createdAt: stamp,
        completedAt: stamp
      })
      yield* seedAttempt({
        id: aBefore,
        workspaceId: wsId,
        teamId,
        taskId,
        runId: runBefore,
        stepKey: 's1',
        attempt: 1,
        status: 'completed',
        choiceRecord: null,
        createdAt: before1ms,
        completedAt: before1ms
      })
      yield* seedAttempt({
        id: aAt,
        workspaceId: wsId,
        teamId,
        taskId,
        runId: runAt,
        stepKey: 's1',
        attempt: 1,
        status: 'completed',
        choiceRecord: null,
        createdAt: stamp,
        completedAt: stamp
      })

      // CR merged at exactly `stamp`.
      yield* db.insert(changeRequests).values({
        id: crId,
        workspaceId: wsId,
        teamId,
        stepAttemptId: aAt,
        repoBindingId: repoId,
        provider: 'github',
        host: 'github.com',
        owner: 'acme',
        repositoryName: 'app',
        providerRepositoryId: '123',
        url: 'https://github.com/acme/app/pull/20',
        externalId: '20',
        title: 'Boundary CR',
        sourceBranch: 'bnd',
        targetBranch: 'main',
        status: 'merged',
        mergedAt: stamp,
        lastObservedAt: stamp,
        createdByActorType: 'agent',
        createdByActorId: 'agent-1',
        createdAt: stamp,
        updatedAt: stamp
      })
      yield* db.insert(changeRequestTasks).values({
        changeRequestId: crId,
        taskId,
        workspaceId: wsId,
        linkedByActorType: 'agent',
        linkedByActorId: 'agent-1',
        createdAt: stamp
      })

      // runEqual starts at exact merged_at (strict < excludes); runAfter starts 1ms later (included).
      yield* seedRun({
        id: runEqual,
        workspaceId: wsId,
        teamId,
        taskId,
        loopId: 'build',
        status: 'running',
        createdAt: stamp
      })
      yield* seedRun({
        id: runAfter,
        workspaceId: wsId,
        teamId,
        taskId,
        loopId: 'build',
        status: 'running',
        createdAt: after1ms
      })

      yield* catchUpSignals(db)

      const rows = yield* db.select().from(signals).where(eq(signals.workspaceId, wsId))

      expect(rows.some(r => r.subjectKind === 'attempt' && r.subjectId === aBefore)).toBe(false)
      expect(rows.some(r => r.subjectKind === 'attempt' && r.subjectId === aAt)).toBe(true)
      expect(rows.some(r => r.name === 'rework' && r.key === runEqual)).toBe(false)
      expect(rows.some(r => r.name === 'rework' && r.key === runAfter)).toBe(true)
    }).pipe(Effect.provide(testLayer))
  )

  it.live('emits and supersedes signals through live store write paths', () =>
    Effect.gen(function* () {
      const db = yield* KitmanDb
      const store = yield* ProgramRunStore
      const now = toDate(Date.parse('2027-01-01T10:00:00.000Z'))
      const wsId = createId()
      const teamId = createId()
      const repoId = createId()
      const taskId = createId()
      const runId = createId()
      const orchId = createId()
      const verFailId = createId()
      const verCancelId = createId()
      const completedAttemptId = createId()
      const canceledAttemptId = createId()
      const withdrawAttemptId = createId()
      const refusedAttemptId = createId()
      const crId = createId()

      const runnerId = `runner-${wsId}`
      const replicaId = `rep-${wsId}`
      const hostId = `host-${wsId}`
      const agentIdentityId = `agent-${wsId}`

      yield* seedBase(wsId, teamId, 'LIV', now)
      yield* seedRepo(wsId, teamId, repoId, now)
      yield* db.insert(agentHosts).values({ id: hostId, createdAt: now, updatedAt: now })
      yield* db.insert(agents).values({
        id: agentIdentityId,
        name: 'runner',
        hostId,
        mode: 'autonomous',
        publicKey: '{}',
        metadata: encodeJsonStringSync({ workspaceId: wsId, runnerId }),
        createdAt: now,
        updatedAt: now
      })
      yield* db.insert(runners).values({
        id: runnerId,
        workspaceId: wsId,
        agentIdentityId,
        scopeKind: 'workspace',
        teamAccessMode: 'all',
        name: runnerId,
        status: 'active',
        capabilitiesJson: {
          harnesses: [],
          configWriters: [],
          sandboxBackends: [],
          deliveryTools: [],
          bun: { available: true },
          secretProviderTypes: [],
          resourceLimits: {}
        },
        lastHeartbeatAt: now,
        createdAt: now,
        updatedAt: now
      })
      yield* db.insert(runnerReplicas).values({
        id: replicaId,
        workspaceId: wsId,
        runnerId,
        name: runnerId,
        status: 'active',
        healthStatus: 'healthy',
        drainState: 'accepting',
        capacityJson: {},
        lastHeartbeatAt: now,
        createdAt: now,
        updatedAt: now
      })
      yield* seedTask(db, {
        id: taskId,
        workspaceId: wsId,
        teamId,
        key: 'LIV-1',
        number: 1,
        title: 'Live Task',
        createdAt: now
      })
      yield* seedRun({
        id: runId,
        workspaceId: wsId,
        teamId,
        taskId,
        loopId: 'build',
        status: 'running',
        createdAt: now
      })

      // 1. Live verification failure via completeVerification.
      yield* db.insert(workUnits).values({
        id: verFailId,
        workspaceId: wsId,
        teamId,
        runId,
        kind: 'verification',
        status: 'active',
        leaseOwnerId: runnerId,
        leaseRunnerReplicaId: replicaId,
        leaseId: 'lease-ver-fail',
        leaseAttempt: 1,
        fencingToken: 'fence-1',
        capacitySlot: 'slot-1',
        leaseExpiresAt: toDate(wallClockMillis() + 60_000),
        createdAt: now,
        updatedAt: now
      })
      yield* db.insert(runVerifications).values({
        id: verFailId,
        workspaceId: wsId,
        teamId,
        runId,
        repoBindingId: repoId,
        step: 'verify',
        deferredName: 'verify/fail',
        revision: 'abc1234',
        checksJson: [],
        requestJson: { tier: 'inner' },
        status: 'waiting',
        createdAt: now,
        updatedAt: now
      })
      yield* store.completeVerification(
        {
          workUnitId: verFailId,
          leaseOwnerId: runnerId,
          runnerReplicaId: replicaId,
          leaseId: 'lease-ver-fail',
          attempt: 1,
          fencingToken: 'fence-1',
          capacitySlot: 'slot-1'
        },
        { status: 'failed', failureSummary: 'tests failed' }
      )

      const [verFailSignal] = yield* db
        .select()
        .from(signals)
        .where(and(eq(signals.name, 'ci.result'), eq(signals.key, verFailId)))

      expect(verFailSignal?.valueEnum).toBe('failed')

      // 2. Live recordMergeIn emits cr.merged on Run and linked Task.
      yield* seedAttempt({
        id: completedAttemptId,
        workspaceId: wsId,
        teamId,
        taskId,
        runId,
        stepKey: 'impl',
        attempt: 1,
        status: 'completed',
        choiceRecord: makeChoiceRecord({
          agentId: 'implementer',
          candidates: [{ harness: 'claude', model: 'claude-opus-5-5', source: { kind: 'run_override' } }],
          chosen: { harness: 'claude', model: 'claude-opus-5-5' },
          claimedAt: now.toISOString()
        }),
        createdAt: now,
        completedAt: toDate(now.getTime() + 1000)
      })
      yield* db.insert(changeRequests).values({
        id: crId,
        workspaceId: wsId,
        teamId,
        stepAttemptId: completedAttemptId,
        repoBindingId: repoId,
        provider: 'github',
        host: 'github.com',
        owner: 'acme',
        repositoryName: 'app',
        providerRepositoryId: '123',
        url: 'https://github.com/acme/app/pull/30',
        externalId: '30',
        title: 'Live CR',
        sourceBranch: 'live',
        targetBranch: 'main',
        status: 'open',
        lastObservedAt: now,
        createdByActorType: 'agent',
        createdByActorId: 'agent-1',
        createdAt: now,
        updatedAt: now
      })
      yield* db.insert(changeRequestTasks).values({
        changeRequestId: crId,
        taskId,
        workspaceId: wsId,
        linkedByActorType: 'agent',
        linkedByActorId: 'agent-1',
        createdAt: now
      })
      yield* db.transaction(tx =>
        recordMergeIn(tx, { workspaceId: wsId, changeRequestId: crId, observationId: 'obs-live' })
      )

      const mergedSignals = yield* db
        .select()
        .from(signals)
        .where(and(eq(signals.name, 'cr.merged'), eq(signals.key, crId)))

      expect(mergedSignals.some(r => r.subjectKind === 'run' && r.subjectId === runId && r.valueBoolean === true)).toBe(
        true
      )
      expect(
        mergedSignals.some(r => r.subjectKind === 'task' && r.subjectId === taskId && r.valueBoolean === true)
      ).toBe(true)

      // 3. Live refuseOutput via recordActivity supersedes served (true -> false), latency.ms (-> unknown), emits failed.reason, and supersedes step.
      const roundName = 'agent/refused-step'

      const [existingOrch] = yield* db
        .select({ id: workUnits.id })
        .from(workUnits)
        .where(and(eq(workUnits.runId, runId), eq(workUnits.kind, 'orchestration'), eq(workUnits.status, 'active')))
        .limit(1)

      const activeOrchId = existingOrch?.id ?? orchId

      if (existingOrch === undefined)
        yield* db.insert(workUnits).values({
          id: activeOrchId,
          workspaceId: wsId,
          teamId,
          runId,
          kind: 'orchestration',
          status: 'active',
          leaseOwnerId: runnerId,
          leaseRunnerReplicaId: replicaId,
          leaseId: 'lease-orch',
          leaseAttempt: 1,
          fencingToken: 'fence-orch',
          capacitySlot: 'slot-1',
          leaseExpiresAt: toDate(wallClockMillis() + 60_000),
          createdAt: now,
          updatedAt: now
        })
      else
        yield* db
          .update(workUnits)
          .set({
            leaseOwnerId: runnerId,
            leaseRunnerReplicaId: replicaId,
            leaseId: 'lease-orch',
            leaseAttempt: 1,
            fencingToken: 'fence-orch',
            capacitySlot: 'slot-1',
            leaseExpiresAt: toDate(wallClockMillis() + 60_000),
            updatedAt: now
          })
          .where(eq(workUnits.id, activeOrchId))
      yield* db.insert(stepAttempts).values({
        id: refusedAttemptId,
        workspaceId: wsId,
        teamId,
        taskId,
        runId,
        stepKey: 'refused-step',
        deferredName: roundName,
        sequence: 1,
        required: true,
        attempt: 1,
        status: 'completed',
        choiceRecordJson: makeChoiceRecord({
          agentId: 'implementer',
          candidates: [{ harness: 'claude', model: 'claude-opus-5-5', source: { kind: 'run_override' } }],
          chosen: { harness: 'claude', model: 'claude-opus-5-5' },
          claimedAt: now.toISOString()
        }),
        inputManifestJson: { manifestVersion: 1, assembledAt: now.toISOString(), entries: [] },
        executionJson: { metadata: {} },
        reviewEvidenceJson: [],
        createdAt: now,
        completedAt: toDate(now.getTime() + 2500),
        updatedAt: toDate(now.getTime() + 2500)
      })
      const [refusedRow] = yield* db.select().from(stepAttempts).where(eq(stepAttempts.id, refusedAttemptId))

      if (refusedRow === undefined) return yield* Effect.die('missing refused attempt')

      yield* emitAttemptEndedSignalsIn(db, refusedRow, toDate(now.getTime() + 2500))
      yield* emitStepSettledSignalsIn(
        db,
        { workspaceId: wsId, teamId, runId, stepKey: 'refused-step', status: 'completed', attemptCount: 1 },
        toDate(now.getTime() + 2500)
      )
      yield* store.recordActivity(
        {
          workUnitId: activeOrchId,
          leaseOwnerId: runnerId,
          runnerReplicaId: replicaId,
          leaseId: 'lease-orch',
          attempt: 1,
          fencingToken: 'fence-orch',
          capacitySlot: 'slot-1'
        },
        {
          name: refusedRoundName(roundName),
          attempt: 1,
          exit: journalFailure(JournalOutputInvalid.make({ step: 'refused-step', message: 'schema mismatch' }))
        }
      )

      const refusedActive = yield* db
        .select()
        .from(signals)
        .where(
          and(
            eq(signals.workspaceId, wsId),
            eq(signals.subjectId, refusedAttemptId),
            sql`NOT EXISTS (SELECT 1 FROM ${signals} AS newer WHERE newer.supersedes = ${signals.id})`
          )
        )

      expect(refusedActive.find(r => r.name === 'served')?.valueBoolean).toBe(false)
      expect(refusedActive.find(r => r.name === 'latency.ms')?.valueKind).toBe('unknown')
      expect(refusedActive.find(r => r.name === 'failed.reason')).toBeDefined()

      const refusedStepActive = yield* db
        .select()
        .from(signals)
        .where(
          and(
            eq(signals.workspaceId, wsId),
            eq(signals.subjectKind, 'step'),
            eq(signals.subjectId, `${runId}:refused-step`),
            sql`NOT EXISTS (SELECT 1 FROM ${signals} AS newer WHERE newer.supersedes = ${signals.id})`
          )
        )

      expect(refusedStepActive.find(r => r.name === 'served')?.valueBoolean).toBe(false)
      expect(refusedStepActive.find(r => r.name === 'attempts.to_serve')?.valueKind).toBe('unknown')

      // 4. Live oversight withdraw emits attempt-ended and step-settled canceled signals.
      yield* db.insert(workUnits).values({
        id: withdrawAttemptId,
        workspaceId: wsId,
        teamId,
        runId,
        kind: 'agent_step',
        status: 'active',
        createdAt: now,
        updatedAt: now
      })
      yield* seedAttempt({
        id: withdrawAttemptId,
        workspaceId: wsId,
        teamId,
        taskId,
        runId,
        stepKey: 'judge-step',
        attempt: 1,
        status: 'waiting',
        choiceRecord: null,
        createdAt: now
      })

      const withdrawn = yield* db.transaction(tx =>
        Effect.flatMap(JudgeLauncher, launcher => launcher.withdraw(withdrawAttemptId, 'no longer needed')).pipe(
          Effect.provide(judgeLauncherOn(tx))
        )
      )

      expect(withdrawn).toBe(true)

      const withdrawnSignals = yield* db.select().from(signals).where(eq(signals.subjectId, withdrawAttemptId))

      expect(withdrawnSignals.find(r => r.name === 'served')?.valueBoolean).toBe(false)

      const withdrawnStep = yield* db
        .select()
        .from(signals)
        .where(and(eq(signals.subjectKind, 'step'), eq(signals.subjectId, `${runId}:judge-step`)))

      expect(withdrawnStep.find(r => r.name === 'served')?.valueBoolean).toBe(false)

      // 5. Live stopIn cancels waiting attempt + verification and does NOT emit step canceled when attempt 1 already completed.
      yield* db.insert(workUnits).values([
        {
          id: canceledAttemptId,
          workspaceId: wsId,
          teamId,
          runId,
          kind: 'agent_step',
          status: 'active',
          createdAt: now,
          updatedAt: now
        },
        {
          id: verCancelId,
          workspaceId: wsId,
          teamId,
          runId,
          kind: 'verification',
          status: 'active',
          createdAt: now,
          updatedAt: now
        }
      ])
      yield* seedAttempt({
        id: canceledAttemptId,
        workspaceId: wsId,
        teamId,
        taskId,
        runId,
        stepKey: 'impl',
        attempt: 2,
        status: 'waiting',
        choiceRecord: null,
        createdAt: now
      })
      yield* db.insert(runVerifications).values({
        id: verCancelId,
        workspaceId: wsId,
        teamId,
        runId,
        repoBindingId: repoId,
        step: 'verify',
        deferredName: 'verify/cancel',
        revision: 'abc1234',
        checksJson: [],
        requestJson: { tier: 'inner' },
        status: 'waiting',
        createdAt: now,
        updatedAt: now
      })
      yield* db.transaction(tx => stopIn(tx, runId, 'stopped by test'))

      const stoppedAttempt = yield* db.select().from(signals).where(eq(signals.subjectId, canceledAttemptId))

      expect(stoppedAttempt.find(r => r.name === 'served')?.valueBoolean).toBe(false)

      const stoppedVer = yield* db
        .select()
        .from(signals)
        .where(and(eq(signals.name, 'ci.result'), eq(signals.key, verCancelId)))

      expect(stoppedVer[0]?.valueEnum).toBe('canceled')

      // Because attempt 1 of `impl` already completed, stopIn must NOT emit step `served: false`.
      const implStepSignals = yield* db
        .select()
        .from(signals)
        .where(and(eq(signals.subjectKind, 'step'), eq(signals.subjectId, `${runId}:impl`)))

      expect(implStepSignals).toHaveLength(0)
    }).pipe(Effect.provide(testLayer))
  )
})
