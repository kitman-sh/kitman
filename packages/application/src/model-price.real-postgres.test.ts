import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import { createId, MODEL_PRICE_CATALOGUE_VERSION, type ChoiceRecord } from '@kitman/core'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  experimentPairElements,
  experiments,
  experimentSideAttempts,
  organizations,
  runs,
  signals,
  stepAttempts,
  teams,
  users
} from '@kitman/db'
import { scratchDatabase } from '@kitman/db/migration-test-support'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { and, desc, eq, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import { KitmanDb, KitmanDbLive } from './db'
import { computeExperimentVerdictsIn } from './experiment-verdicts'
import { settleExperimentSideAttemptIn } from './experiment-side-attempts'
import { createModelProfile } from './model-profile'
import { modelPriceHistory, setModelPriceOverride, showModelPrice } from './model-price'
import { emitAttemptEndedSignalsIn, supersedeAttemptTokenSignalsIn } from './signal-producers'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const testLayer = Layer.suspend(() => {
  const client = scratchDatabase(`model-prices-${createId()}`)
  const database = KitmanDbLive.pipe(Layer.provide(client))

  return Layer.mergeAll(database, BunServices.layer)
})

const seedRunRow = (input: {
  readonly id: string
  readonly workspaceId: string
  readonly teamId: string
  readonly now: Date
}) => ({
  id: input.id,
  workspaceId: input.workspaceId,
  teamId: input.teamId,
  loopId: 'build',
  resourceVersion: 1,
  status: 'completed' as const,
  claimable: false,
  resumeRequested: false,
  attempt: 1,
  triggerJson: {
    event: 'manual.requested',
    eventId: `evt-${input.id}`,
    occurredAt: input.now.toISOString(),
    metadata: {}
  },
  stateJson: { stepStates: [], resultMetadata: {} },
  inputJson: null,
  outputJson: null,
  createdAt: input.now,
  updatedAt: input.now,
  completedAt: input.now
})

const seedAttemptRow = (input: {
  readonly id: string
  readonly workspaceId: string
  readonly teamId: string
  readonly runId: string
  readonly stepKey: string
  readonly sequence: number
  readonly attempt?: number
  readonly choiceRecordJson: ChoiceRecord
  readonly tokensReported?: boolean | null
  readonly inputTokens: number | null
  readonly outputTokens: number | null
  readonly cachedTokens: number | null
  readonly now: Date
}) => ({
  id: input.id,
  workspaceId: input.workspaceId,
  teamId: input.teamId,
  runId: input.runId,
  stepKey: input.stepKey,
  sequence: input.sequence,
  required: true,
  attempt: input.attempt ?? 1,
  status: 'completed' as const,
  inputManifestJson: { manifestVersion: 1, assembledAt: input.now.toISOString(), entries: [] },
  executionJson: { metadata: {} },
  choiceRecordJson: input.choiceRecordJson,
  tokensReported: input.tokensReported === undefined ? true : input.tokensReported,
  inputTokens: input.inputTokens,
  outputTokens: input.outputTokens,
  cachedTokens: input.cachedTokens,
  completedAt: input.now,
  createdAt: input.now,
  updatedAt: input.now
})

const seedWorkspace = (prefix: string, now: Date) =>
  Effect.gen(function* () {
    const db = yield* KitmanDb
    const workspaceId = `${prefix}-ws`
    const teamId = `${prefix}-team`
    const userId = `${prefix}-user`
    const runId = `${prefix}-run`

    yield* db.insert(organizations).values({
      id: workspaceId,
      name: `WS ${prefix}`,
      slug: workspaceId,
      createdAt: now,
      signalsStartedAt: toDate(now.getTime() - 60_000)
    })
    yield* db.insert(teams).values({
      id: teamId,
      name: 'Backend',
      organizationId: workspaceId,
      visibility: 'workspace',
      createdAt: now
    })
    yield* db.insert(users).values({
      id: userId,
      name: 'Owner',
      email: `${userId}@example.test`,
      emailVerified: true
    })
    yield* db.insert(runs).values(seedRunRow({ id: runId, workspaceId, teamId, now }))

    return { workspaceId, teamId, userId, runId }
  })

const activePriceSignal = (workspaceId: string, attemptId: string) =>
  Effect.gen(function* () {
    const db = yield* KitmanDb

    const [row] = yield* db
      .select()
      .from(signals)
      .where(
        and(
          eq(signals.workspaceId, workspaceId),
          eq(signals.subjectKind, 'attempt'),
          eq(signals.subjectId, attemptId),
          eq(signals.name, 'price.usd'),
          sql`NOT EXISTS (SELECT 1 FROM signals s2 WHERE s2.supersedes = ${signals.id})`
        )
      )
      .orderBy(desc(signals.at), desc(signals.id))
      .limit(1)

    return row
  })

const makeChoice = (input: {
  readonly harness: string
  readonly model?: string
  readonly profileId?: string
  readonly profileRevision?: number
}): ChoiceRecord => ({
  version: 1,
  agent: { id: 'builder', kit: 'test-kit', kitVersion: '1.0.0', extendsChain: ['builder'] },
  candidates: [
    {
      harness: input.harness,
      ...(input.model === undefined ? undefined : { model: input.model }),
      source:
        input.profileId !== undefined
          ? { kind: 'profile', profileId: input.profileId, revision: input.profileRevision ?? 1 }
          : { kind: 'kit_agent', kit: 'test-kit', agent: 'builder', fields: {} }
    }
  ],
  claim: {
    chosenIndex: 0,
    chosen: {
      harness: input.harness,
      ...(input.model === undefined ? undefined : { model: input.model })
    },
    skipped: [],
    runnerId: 'runner-1',
    claimedAt: '2027-01-02T10:00:00.000Z'
  }
})

contract('model-price real-postgres contract', () => {
  it.live('prices catalogued, overridden, alias, reported-model, and unpriced attempts (AC #1–#4)', () =>
    Effect.gen(function* () {
      const db = yield* KitmanDb
      const prefix = `mp-${wallClockMillis().toString(36)}-${createId().slice(0, 6)}`
      const now = toDate(Date.parse('2027-01-02T10:05:00.000Z'))
      const { workspaceId, teamId, userId, runId } = yield* seedWorkspace(prefix, now)

      // AC #1: catalogued model gets price.usd with catalogue version recorded.
      const att1 = `${prefix}-att-1`
      const choice1 = makeChoice({ harness: 'antigravity', model: 'gemini-4-neon-high' })

      yield* db.insert(stepAttempts).values(
        seedAttemptRow({
          id: att1,
          workspaceId,
          teamId,
          runId,
          stepKey: 's1',
          sequence: 1,
          choiceRecordJson: choice1,
          inputTokens: 1_000_000,
          outputTokens: 500_000,
          cachedTokens: 2_000_000,
          now
        })
      )

      yield* emitAttemptEndedSignalsIn(
        db,
        {
          id: att1,
          workspaceId,
          teamId,
          status: 'completed',
          choiceRecordJson: choice1,
          tokensReported: true,
          inputTokens: 1_000_000,
          outputTokens: 500_000,
          cachedTokens: 2_000_000,
          failureSummary: null,
          completedAt: now
        },
        now
      )

      const sig1 = yield* activePriceSignal(workspaceId, att1)

      expect(sig1?.valueKind).toBe('number')
      expect(sig1?.unit).toBe('usd')
      expect(sig1?.valueNumber).toBeCloseTo(2.0 + 6.0 + 0.4, 10)
      expect(sig1?.attributionJson?.kind).toBe('price.usd')

      if (sig1?.attributionJson?.kind === 'price.usd') {
        expect(sig1.attributionJson.canonicalModel).toBe('gemini-4-neon')
        expect(sig1.attributionJson.catalogueVersion).toBe(MODEL_PRICE_CATALOGUE_VERSION)
        expect(sig1.attributionJson.fields.input?.layer).toBe('catalogue')
        expect(sig1.attributionJson.fields.input?.catalogueVersion).toBe(MODEL_PRICE_CATALOGUE_VERSION)
      }

      // AC #2: Workspace Profile override (input=0, output=11, cache=0.15) + Team model override (output=7.5).
      const savedProfile = yield* createModelProfile(
        db,
        { workspaceId },
        { name: 'neon', harness: 'antigravity', model: 'gemini-4-neon', userId }
      )

      const wsProfOverride = yield* setModelPriceOverride(db, { workspaceId }, 'gemini-4-neon', {
        profile: 'neon',
        harness: 'antigravity',
        input: 0,
        output: 11,
        cache: 0.15,
        userId
      })

      const wsProfRevId = wsProfOverride.overrides.find(
        row => row.profileId === savedProfile.profile.id
      )?.currentRevisionId

      expect(wsProfRevId).toBeDefined()

      const teamModelOverride = yield* setModelPriceOverride(db, { workspaceId, teamId }, 'gemini-4-neon-high', {
        harness: 'antigravity',
        output: 7.5,
        userId
      })

      const teamModelRevId = teamModelOverride.overrides.find(row => row.owner.teamId === teamId)?.currentRevisionId

      expect(teamModelRevId).toBeDefined()

      const att2 = `${prefix}-att-2`

      const choice2 = makeChoice({
        harness: 'antigravity',
        model: 'gemini-4-neon-high',
        profileId: savedProfile.profile.id,
        profileRevision: savedProfile.profile.revision
      })

      yield* db.insert(stepAttempts).values(
        seedAttemptRow({
          id: att2,
          workspaceId,
          teamId,
          runId,
          stepKey: 's2',
          sequence: 2,
          choiceRecordJson: choice2,
          inputTokens: 1_000_000,
          outputTokens: 1_000_000,
          cachedTokens: 1_000_000,
          now
        })
      )

      yield* emitAttemptEndedSignalsIn(
        db,
        {
          id: att2,
          workspaceId,
          teamId,
          status: 'completed',
          choiceRecordJson: choice2,
          tokensReported: true,
          inputTokens: 1_000_000,
          outputTokens: 1_000_000,
          cachedTokens: 1_000_000,
          failureSummary: null,
          completedAt: now
        },
        now
      )

      const sig2 = yield* activePriceSignal(workspaceId, att2)

      expect(sig2?.valueKind).toBe('number')
      expect(sig2?.valueNumber).toBeCloseTo(7.65, 10)

      if (sig2?.attributionJson?.kind === 'price.usd') {
        expect(sig2.attributionJson.fields.input).toEqual({
          usdPerMillion: 0,
          layer: 'workspace_profile',
          overrideRevisionId: wsProfRevId
        })
        expect(sig2.attributionJson.fields.output).toEqual({
          usdPerMillion: 7.5,
          layer: 'team_model',
          overrideRevisionId: teamModelRevId
        })
        expect(sig2.attributionJson.fields.cache).toEqual({
          usdPerMillion: 0.15,
          layer: 'workspace_profile',
          overrideRevisionId: wsProfRevId
        })
      }

      // Override revision history records multiple revisions.
      yield* setModelPriceOverride(db, { workspaceId, teamId }, 'gemini-4-neon', {
        harness: 'antigravity',
        output: 6.0,
        userId
      })

      const history = yield* modelPriceHistory(db, { workspaceId, teamId }, 'gemini-4-neon-medium', {
        harness: 'antigravity'
      })

      expect(history.items.map(item => item.revision)).toEqual([1, 2])
      expect(history.items.map(item => item.prices.output)).toEqual([7.5, 6.0])

      // AC #3: uncatalogued model -> unknown.
      const att3 = `${prefix}-att-3`
      const choice3 = makeChoice({ harness: 'codex', model: 'totally-unknown-model' })

      yield* emitAttemptEndedSignalsIn(
        db,
        {
          id: att3,
          workspaceId,
          teamId,
          status: 'completed',
          choiceRecordJson: choice3,
          tokensReported: true,
          inputTokens: 1000,
          outputTokens: 500,
          cachedTokens: 0,
          failureSummary: null,
          completedAt: now
        },
        now
      )

      const sig3 = yield* activePriceSignal(workspaceId, att3)

      expect(sig3?.valueKind).toBe('unknown')

      if (sig3?.attributionJson?.kind === 'price.usd') {
        expect(sig3.attributionJson.unknownReason).toBe('model_uncatalogued')
      }

      // AC #3: non-zero cache tokens with no cache price -> unknown.
      yield* setModelPriceOverride(db, { workspaceId }, 'custom-no-cache', {
        harness: 'codex',
        input: 1.0,
        output: 2.0,
        userId
      })

      const att4 = `${prefix}-att-4`
      const choice4 = makeChoice({ harness: 'codex', model: 'custom-no-cache' })

      yield* emitAttemptEndedSignalsIn(
        db,
        {
          id: att4,
          workspaceId,
          teamId,
          status: 'completed',
          choiceRecordJson: choice4,
          tokensReported: true,
          inputTokens: 1000,
          outputTokens: 500,
          cachedTokens: 250,
          failureSummary: null,
          completedAt: now
        },
        now
      )

      const sig4 = yield* activePriceSignal(workspaceId, att4)

      expect(sig4?.valueKind).toBe('unknown')

      if (sig4?.attributionJson?.kind === 'price.usd') {
        expect(sig4.attributionJson.unknownReason).toBe('missing_price')
        expect(sig4.attributionJson.missingClasses).toEqual(['cache'])
      }

      // AC #3: Harness-default attempt (no chosen model) priced by reported model `launchJson.ranModel`.
      const att5 = `${prefix}-att-5`
      const choice5 = makeChoice({ harness: 'claude' })

      yield* emitAttemptEndedSignalsIn(
        db,
        {
          id: att5,
          workspaceId,
          teamId,
          status: 'completed',
          choiceRecordJson: choice5,
          launchJson: { harness: 'claude', ranModel: 'claude-sonnet-4-5' },
          tokensReported: true,
          inputTokens: 1_000_000,
          outputTokens: 100_000,
          cachedTokens: 0,
          failureSummary: null,
          completedAt: now
        },
        now
      )

      const sig5 = yield* activePriceSignal(workspaceId, att5)

      expect(sig5?.valueKind).toBe('number')
      expect(sig5?.valueNumber).toBeCloseTo(3.0 + 1.5, 10)

      if (sig5?.attributionJson?.kind === 'price.usd') {
        expect(sig5.attributionJson.lookupSource).toBe('reported_model')
        expect(sig5.attributionJson.canonicalModel).toBe('sonnet')
      }

      // Late token update supersedes price.usd.
      yield* supersedeAttemptTokenSignalsIn(
        db,
        {
          id: att5,
          workspaceId,
          teamId,
          choiceRecordJson: choice5,
          launchJson: { harness: 'claude', ranModel: 'claude-sonnet-4-5' },
          tokensReported: true,
          inputTokens: 2_000_000,
          outputTokens: 100_000,
          cachedTokens: 0,
          completedAt: now
        },
        toDate(now.getTime() + 1000)
      )

      const sig5Updated = yield* activePriceSignal(workspaceId, att5)

      expect(sig5Updated?.valueKind).toBe('number')
      expect(sig5Updated?.valueNumber).toBeCloseTo(6.0 + 1.5, 10)

      const shown = yield* showModelPrice(db, { workspaceId, teamId }, 'gemini-4-neon-low', {
        harness: 'antigravity',
        profile: 'neon'
      })

      expect(shown.effective.input?.usdPerMillion).toBe(0)
      expect(shown.effective.output?.usdPerMillion).toBe(6.0)
      expect(shown.effective.cache?.usdPerMillion).toBe(0.15)
    }).pipe(Effect.provide(testLayer))
  )

  it.live('Experiment measuring price.usd computes sign verdict and counts unpriced pairs as excluded (AC #6)', () =>
    Effect.gen(function* () {
      const db = yield* KitmanDb
      const prefix = `mpx-${wallClockMillis().toString(36)}-${createId().slice(0, 6)}`
      const now = toDate(Date.parse('2027-01-02T11:00:00.000Z'))
      const { workspaceId, teamId, userId } = yield* seedWorkspace(prefix, now)

      const expId = `${prefix}-exp`

      yield* db.insert(experiments).values({
        id: expId,
        workspaceId,
        teamId,
        name: 'Price trial',
        matchJson: { agent: 'builder' },
        armsJson: [
          { name: 'base', set: { effort: 'high' } },
          { name: 'cheap', set: { effort: 'low' } }
        ],
        baseline: 'base',
        design: 'paired',
        unit: 'step',
        measureJson: { signals: ['price.usd'] },
        errorRate: 0.05,
        stop: 'auto',
        status: 'running',
        revision: 1,
        createdBy: userId,
        createdAt: now,
        updatedAt: now
      })

      const totalPairs = 32

      for (let i = 0; i < totalPairs; i++) {
        const pairTime = toDate(now.getTime() + i * 1000)
        const runId = `${prefix}-run-${i}`
        const peId = `${prefix}-pe-${i}`
        const baseAttId = `${prefix}-base-att-${i}`
        const chalAttId = `${prefix}-chal-att-${i}`

        yield* db.insert(runs).values(seedRunRow({ id: runId, workspaceId, teamId, now: pairTime }))

        let baseTokensReported: boolean | null = true
        let baseInputTokens: number | null = 1_000_000
        let baseOutputTokens: number | null = 1_000_000
        let baseCachedTokens: number | null = 0

        if (i === 30) {
          baseTokensReported = null
          baseInputTokens = null
          baseOutputTokens = null
          baseCachedTokens = null
        } else if (i === 31) {
          baseInputTokens = 1000
          baseOutputTokens = 1000
        }

        yield* db.insert(stepAttempts).values([
          seedAttemptRow({
            id: baseAttId,
            workspaceId,
            teamId,
            runId,
            stepKey: 's1',
            sequence: 1,
            attempt: 1,
            choiceRecordJson: makeChoice({
              harness: i === 31 ? 'codex' : 'claude',
              model: i === 31 ? 'uncatalogued-xyz' : 'opus'
            }),
            tokensReported: baseTokensReported,
            inputTokens: baseInputTokens,
            outputTokens: baseOutputTokens,
            cachedTokens: baseCachedTokens,
            now: pairTime
          }),
          seedAttemptRow({
            id: chalAttId,
            workspaceId,
            teamId,
            runId,
            stepKey: 's1',
            sequence: 2,
            attempt: 2,
            choiceRecordJson: makeChoice({ harness: 'claude', model: 'haiku' }),
            tokensReported: i === 30 ? null : true,
            inputTokens: i === 30 ? null : 1_000_000,
            outputTokens: i === 30 ? null : 1_000_000,
            cachedTokens: i === 30 ? null : 0,
            now: pairTime
          })
        ])

        yield* db.insert(experimentPairElements).values({
          id: `${prefix}-pair-row-${i}`,
          experimentId: expId,
          workspaceId,
          teamId,
          runId,
          liveStepAttemptId: baseAttId,
          pairElementId: peId,
          design: 'paired',
          status: 'complete',
          liveArmUnavailable: false,
          liveHasOutput: true,
          expectedArmsJson: ['base', 'cheap'],
          createdAt: pairTime,
          updatedAt: pairTime,
          completedAt: pairTime
        })

        yield* db.insert(experimentSideAttempts).values([
          {
            id: `${prefix}-side-base-${i}`,
            experimentId: expId,
            workspaceId,
            teamId,
            runId,
            stepAttemptId: baseAttId,
            pairElementId: peId,
            arm: 'base',
            pinnedCommitSha: 'a'.repeat(40),
            checkout: 'read',
            status: 'running',
            attemptNumber: 1,
            overhead: false,
            createdAt: pairTime,
            updatedAt: pairTime
          },
          {
            id: `${prefix}-side-chal-${i}`,
            experimentId: expId,
            workspaceId,
            teamId,
            runId,
            stepAttemptId: chalAttId,
            pairElementId: peId,
            arm: 'cheap',
            pinnedCommitSha: 'a'.repeat(40),
            checkout: 'read',
            status: 'running',
            attemptNumber: 1,
            overhead: false,
            createdAt: pairTime,
            updatedAt: pairTime
          }
        ])

        // Settle through the real side-attempt settlement path (no manual emitAttemptEndedSignalsIn).
        const [baseAttRow] = yield* db.select().from(stepAttempts).where(eq(stepAttempts.id, baseAttId)).limit(1)
        const [chalAttRow] = yield* db.select().from(stepAttempts).where(eq(stepAttempts.id, chalAttId)).limit(1)

        if (baseAttRow === undefined || chalAttRow === undefined) {
          return yield* Effect.die('Expected seeded side step attempts')
        }

        yield* db.transaction(tx =>
          Effect.gen(function* () {
            yield* settleExperimentSideAttemptIn(tx, baseAttRow, { status: 'completed' }, pairTime)
            yield* settleExperimentSideAttemptIn(tx, chalAttRow, { status: 'completed' }, pairTime)
          })
        )
      }

      const [expRow] = yield* db.select().from(experiments).where(eq(experiments.id, expId)).limit(1)

      expect(expRow).toBeDefined()

      if (expRow === undefined) return

      const computed = yield* computeExperimentVerdictsIn(db, { workspaceId, teamId }, expRow)
      const measure = computed.verdicts.measures[0]

      expect(measure).toBeDefined()
      expect(measure?.measure).toBe('price.usd')
      expect(measure?.kind).toBe('sign')
      expect(measure?.direction).toBe('lower_is_better')
      expect(measure?.nClusters).toBe(30)
      expect(measure?.excluded.missingData).toBe(2)
      expect(measure?.excluded.total).toBe(2)
      expect(measure?.verdict).toBe('better')
    }).pipe(Effect.provide(testLayer))
  )

  it.live('serializes concurrent first-time setModelPriceOverride calls without unique violation', () =>
    Effect.gen(function* () {
      const db = yield* KitmanDb
      const prefix = `mpc-${wallClockMillis().toString(36)}-${createId().slice(0, 6)}`
      const now = toDate(Date.parse('2027-01-02T12:00:00.000Z'))
      const { workspaceId, userId } = yield* seedWorkspace(prefix, now)

      const results = yield* Effect.all(
        [
          setModelPriceOverride(db, { workspaceId }, 'concurrent-custom-model', {
            harness: 'claude',
            input: 1.5,
            userId
          }),
          setModelPriceOverride(db, { workspaceId }, 'concurrent-custom-model', {
            harness: 'claude',
            input: 2.5,
            userId
          })
        ],
        { concurrency: 'unbounded' }
      )

      expect(results).toHaveLength(2)

      const history = yield* modelPriceHistory(db, { workspaceId }, 'concurrent-custom-model', { harness: 'claude' })

      expect(history.items.map(item => item.revision)).toEqual([1, 2])
      expect(new Set(history.items.map(item => item.prices.input))).toEqual(new Set([1.5, 2.5]))
    }).pipe(Effect.provide(testLayer))
  )
})
