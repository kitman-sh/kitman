import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import { KitmanDb, ProgramRunStore, type ClaimedOrchestration, type ProgramLease } from '@kitman/application'
import { deployedLoop } from '@kitman/application/deployed-loop'
import { createId, type DecisionDeclaration, type Precedent } from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { encodeJsonStringSync } from '@kitman/core/json'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  agentHosts,
  agents,
  decisions,
  members,
  memories,
  missions,
  organizations,
  pmRuns,
  questions,
  repoBindings,
  runnerReplicas,
  runners,
  runs,
  runVerifications,
  tasks,
  teamMembers,
  users,
  visions,
  workUnits
} from '@kitman/db'
import { scratchDatabaseUrl } from '@kitman/db/migration-test-support'
import { testBetterAuthSecret, testPostgresUrl } from '@kitman/db/test-postgres'
import { seedTask, seedTeam } from '@kitman/db/test-tasks'
import { eq } from 'drizzle-orm'
import { ApplicationError } from '@kitman/application'
import * as Predicate from 'effect/Predicate'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import { tmpdir } from 'node:os'
import { AppConfigLive } from './infra/config'
import { AppLayer } from './layer'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `pm-answer-precedent-${process.pid}-${wallClockMillis()}-${createId()}`

const workspaceId = `${id}-workspace`

const ada = `${id}-ada`

const teamId = `${id}-team`

const runnerId = `${id}-runner`

const loopId = 'decide'

const runtime = ManagedRuntime.make(
  Layer.unwrap(
    Effect.map(scratchDatabaseUrl('pm-answer-precedent'), url =>
      Layer.merge(AppLayer, AppConfigLive).pipe(
        Layer.provide(
          ConfigProvider.layer(
            ConfigProvider.fromUnknown({
              POSTGRES_URL: url,
              BETTER_AUTH_SECRET: testBetterAuthSecret,
              BETTER_AUTH_URL: 'http://localhost:3000',
              KITMAN_CREDENTIAL_ENCRYPTION_KEY: `${id}-credential-key`,
              KITMAN_ASSET_LOCAL_DIR: `${tmpdir()}/${id}-assets`
            })
          )
        )
      )
    )
  )
)

type Services = ManagedRuntime.ManagedRuntime.Services<typeof runtime>

const inApp = <A, E>(effect: Effect.Effect<A, E, Services>) => Effect.promise(() => runtime.runPromise(effect))

const inDb = <A, E>(effect: (db: KitmanDb['Service']) => Effect.Effect<A, E>) => inApp(KitmanDb.use(effect))

const leaseOf = (claimed: ClaimedOrchestration): ProgramLease => ({
  workUnitId: claimed.id,
  leaseOwnerId: claimed.lease.leaseOwnerId,
  runnerReplicaId: claimed.lease.runnerReplicaId,
  leaseId: claimed.lease.leaseId,
  attempt: claimed.lease.attempt,
  fencingToken: claimed.lease.fencingToken,
  capacitySlot: claimed.lease.capacitySlot
})

const claimOf = (runId: string) =>
  Effect.gen(function* () {
    let claimed: ClaimedOrchestration | undefined

    for (let slot = 0; slot < 8 && claimed?.runId !== runId; slot += 1)
      claimed = yield* inApp(
        ProgramRunStore.use(store =>
          store.claimOrchestration({
            workspaceId,
            teamIds: [teamId],
            runnerId,
            runnerReplicaId: `${runnerId}-replica`,
            capacitySlot: `slot-${createId()}`,
            idempotencyKey: createId()
          })
        )
      )

    return claimed?.runId === runId ? claimed : yield* Effect.die(`Could not claim Run ${runId}`)
  })

const asking = (
  options: { readonly missionId?: string; readonly taskId?: string; readonly repoBindingId?: string } = {}
) =>
  Effect.gen(function* () {
    const admitted = yield* inApp(
      ProgramRunStore.use(store =>
        store.admit({
          workspaceId,
          teamId,
          loop: loopId,
          input: {},
          actor: { actorType: 'human', actorId: ada },
          requestedByUserId: ada,
          ...(options.missionId === undefined ? undefined : { missionId: options.missionId }),
          ...(options.taskId === undefined ? undefined : { taskId: options.taskId }),
          ...(options.repoBindingId === undefined ? undefined : { repoBindingId: options.repoBindingId })
        })
      )
    )

    const claimed = yield* claimOf(admitted.id)

    return { runId: admitted.id, lease: leaseOf(claimed) }
  })

const drivenMission = (options: { readonly promise?: string; readonly description?: string } = {}) =>
  Effect.gen(function* () {
    const visionId = `${id}-vision-${createId()}`
    const missionId = `${id}-mission-${createId()}`

    yield* inDb(db =>
      db.insert(visions).values({ id: visionId, workspaceId, name: 'Calm delivery', status: 'active', ownerId: ada })
    )
    yield* inDb(db =>
      db.insert(missions).values({
        id: missionId,
        workspaceId,
        name: 'Checkout',
        status: 'active',
        visionId,
        leadId: ada,
        promise: options.promise ?? null,
        description: options.description ?? null
      })
    )

    const pm = yield* asking()
    const child = yield* asking({ missionId })

    yield* inDb(db =>
      db.insert(pmRuns).values({ runId: pm.runId, workspaceId, visionId, startedBy: ada, idempotencyKey: pm.runId })
    )
    yield* inDb(db => db.update(visions).set({ pmRunId: pm.runId }).where(eq(visions.id, visionId)))
    yield* inDb(db =>
      db
        .update(runs)
        .set({ parentRunId: pm.runId, parentDeferredName: 'call/pm-mission' })
        .where(eq(runs.id, child.runId))
    )
    yield* inDb(db => db.update(missions).set({ pmChildRunId: child.runId }).where(eq(missions.id, missionId)))

    return { visionId, missionId, pmRunId: child.runId, pmLease: child.lease }
  })

const copyDecision = (overrides: Partial<DecisionDeclaration> = {}): DecisionDeclaration => ({
  options: [
    { id: 'short', label: 'Keep it concise', consequence: 'Shows a one-line button label.' },
    { id: 'long', label: 'Keep it verbose', consequence: 'Shows a full sentence label.' }
  ],
  recommendation: { option: 'short', why: 'Fits the toolbar without wrapping.' },
  ...overrides
})

const ask = (lease: ProgramLease, prompt: string, decision: DecisionDeclaration) => {
  const step = `decide-${createId()}`

  return inApp(
    ProgramRunStore.use(store =>
      store.putQuestion(lease, {
        step,
        prompt,
        deferredName: `ask/${step}`,
        decision
      })
    )
  )
}

const decisionsForQuestion = (questionId: string) =>
  inDb(db => db.select().from(decisions).where(eq(decisions.questionId, questionId)))

const questionRow = (questionId: string) =>
  inDb(db =>
    db
      .select()
      .from(questions)
      .where(eq(questions.id, questionId))
      .limit(1)
      .pipe(Effect.map(([row]) => row))
  )

import * as ConfigProvider from 'effect/ConfigProvider'

const failureCodeOf = <A, E>(effect: Effect.Effect<A, E, Services>) =>
  inApp(Effect.flip(effect)).pipe(
    Effect.map(error =>
      error instanceof ApplicationError
        ? error.code
        : Predicate.hasProperty(error, 'code')
          ? String(error.code)
          : undefined
    )
  )

contract('PM answer kind and precedent checks (real Postgres)', () => {
  beforeAll(() =>
    runtime.runPromise(
      Effect.gen(function* () {
        const db = yield* KitmanDb
        const now = toDate(wallClockMillis())

        yield* db
          .insert(organizations)
          .values({ id: workspaceId, name: 'Precedent', slug: workspaceId, createdAt: now })
        yield* db.insert(users).values({ id: ada, name: 'Ada', email: `${ada}@example.test` })
        yield* db
          .insert(members)
          .values({ id: `${ada}-member`, organizationId: workspaceId, userId: ada, role: 'owner', createdAt: now })
        yield* seedTeam(db, { workspaceId, teamId, key: 'PRC' })
        yield* db.insert(teamMembers).values({ id: `${ada}-team`, teamId, userId: ada, createdAt: now })

        yield* db.insert(agentHosts).values({ id: `${id}-host`, createdAt: now, updatedAt: now })
        yield* db.insert(agents).values({
          id: `${runnerId}-agent`,
          name: 'runner',
          hostId: `${id}-host`,
          mode: 'autonomous',
          publicKey: '{}',
          metadata: encodeJsonStringSync({ workspaceId, runnerId }),
          createdAt: now,
          updatedAt: now
        })
        yield* db.insert(runners).values({
          id: runnerId,
          workspaceId,
          agentIdentityId: `${runnerId}-agent`,
          scopeKind: 'workspace',
          teamAccessMode: 'all',
          name: runnerId,
          status: 'active',
          capabilitiesJson: {
            harnesses: ['pi'],
            configWriters: [],
            sandboxBackends: ['host'],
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
          id: `${runnerId}-replica`,
          workspaceId,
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

        yield* deployedLoop({
          workspaceId,
          digest: digestSha256(`${id}:${loopId}`, 'hex'),
          loopSlug: loopId,
          manifest: { id: loopId, capabilities: ['ask'], checkout: 'none', input: { type: 'object' } },
          bundle: loopId
        })
      })
    )
  )

  afterAll(() => runtime.dispose())

  it.live(
    'accepts a taste answer citing an accepted Taste Memory and records kind and precedent on Question and Decision',
    () =>
      Effect.gen(function* () {
        const { missionId, pmRunId, pmLease } = yield* drivenMission({ promise: 'Ship clear copy.' })
        const memoryId = `${id}-taste-memory-${createId()}`
        const now = toDate(wallClockMillis())

        yield* inDb(db =>
          db.insert(memories).values({
            id: memoryId,
            workspaceId,
            scopeType: 'mission',
            scopeId: missionId,
            kind: 'taste',
            content: 'Keep primary action button labels to two words.',
            status: 'accepted',
            confidence: 'high',
            createdByActorType: 'human',
            createdByActorId: ada,
            createdAt: now,
            updatedAt: now
          })
        )

        const { lease } = yield* asking({ missionId })
        const asked = yield* ask(lease, 'Which button label should we use?', copyDecision({ kind: 'taste' }))
        const precedent: Precedent = { tasteMemory: memoryId }

        const grounds = yield* inApp(
          ProgramRunStore.use(store => store.pmQuestionGrounds(pmLease, { questionId: asked.id }))
        )

        expect(grounds.tasteMemories?.map(memory => memory.id)).toContain(memoryId)

        const answered = yield* inApp(
          ProgramRunStore.use(store =>
            store.pmAnswer(pmLease, {
              questionId: asked.id,
              value: 'short',
              reason: 'Matches our accepted Taste Memory for button labels.',
              kind: 'taste',
              precedent
            })
          )
        )

        expect(answered.pmAnswer).toEqual({
          answeredByRunId: pmRunId,
          reason: 'Matches our accepted Taste Memory for button labels.',
          kind: 'taste',
          precedent
        })
        expect((yield* questionRow(asked.id))?.pmAnswerJson).toEqual({
          answeredByRunId: pmRunId,
          reason: 'Matches our accepted Taste Memory for button labels.',
          kind: 'taste',
          precedent
        })

        const rows = yield* decisionsForQuestion(asked.id)

        expect(rows).toHaveLength(1)
        expect(rows[0]).toMatchObject({
          scopeType: 'mission',
          scopeId: missionId,
          kind: 'taste',
          precedentJson: precedent
        })
      })
  )

  it.live(
    "accepts a routine answer citing the Mission's Promise and records kind and precedent on Question and Decision",
    () =>
      Effect.gen(function* () {
        const { missionId, pmRunId, pmLease } = yield* drivenMission({ promise: 'Shoppers keep their carts.' })
        const { lease } = yield* asking({ missionId })
        const asked = yield* ask(lease, 'Retry the flaky migration?', copyDecision())
        const precedent: Precedent = { mission: { missionId, part: 'promise' } }

        const answered = yield* inApp(
          ProgramRunStore.use(store =>
            store.pmAnswer(pmLease, {
              questionId: asked.id,
              value: 'short',
              reason: 'Reversible retry inside the Mission Promise.',
              kind: 'routine',
              precedent
            })
          )
        )

        expect(answered.pmAnswer).toEqual({
          answeredByRunId: pmRunId,
          reason: 'Reversible retry inside the Mission Promise.',
          kind: 'routine',
          precedent
        })

        const rows = yield* decisionsForQuestion(asked.id)

        expect(rows).toHaveLength(1)
        expect(rows[0]).toMatchObject({
          scopeType: 'mission',
          scopeId: missionId,
          kind: 'routine',
          precedentJson: precedent
        })
      })
  )

  it.live(
    'refuses a direction Question, a taste answer citing Mission text, a deprecated Decision, an undeclared guide, and an unset Mission Promise',
    () =>
      Effect.gen(function* () {
        const { missionId, pmLease } = yield* drivenMission()
        const now = toDate(wallClockMillis())
        const repoBindingId = `${id}-repo-${createId()}`
        const taskId = `${id}-task-${createId()}`
        const verificationId = `${id}-ver-${createId()}`
        const declaredGuide = 'docs/surfaces/checkout.md'

        yield* inDb(db =>
          db.insert(repoBindings).values({
            id: repoBindingId,
            workspaceId,
            teamId,
            provider: 'github',
            host: 'github.com',
            owner: 'kitman-sh',
            name: `repo-${createId()}`,
            defaultTargetBranch: 'main',
            status: 'active',
            createdAt: now,
            updatedAt: now
          })
        )
        yield* inDb(db =>
          Effect.gen(function* () {
            yield* seedTask(db, {
              id: taskId,
              workspaceId,
              teamId,
              key: 'PRC',
              number: 1,
              repoBindingId,
              title: 'Checkout UI',
              state: 'In Progress',
              createdAt: now
            })
            yield* db.update(tasks).set({ missionId }).where(eq(tasks.id, taskId))
          })
        )

        const { runId: askerRunId, lease } = yield* asking({ missionId, taskId, repoBindingId })

        yield* inDb(db =>
          db.insert(workUnits).values({
            id: verificationId,
            workspaceId,
            teamId,
            runId: askerRunId,
            kind: 'verification',
            resourceClass: 'io',
            status: 'completed',
            rootRunCreatedAt: now,
            createdAt: now,
            updatedAt: now
          })
        )
        yield* inDb(db =>
          db.insert(runVerifications).values({
            id: verificationId,
            workspaceId,
            teamId,
            runId: askerRunId,
            repoBindingId,
            step: 'surfaces',
            deferredName: 'surfaces/main',
            revision: 'origin/main',
            profileBranch: 'main',
            checksJson: [],
            status: 'completed',
            completedAt: now,
            surfacesReadJson: {
              kind: 'described',
              baseCommit: 'a'.repeat(40),
              surfaces: [
                {
                  definition: {
                    name: 'checkout',
                    address: 'http://localhost:3000',
                    up: { command: 'true' },
                    ports: [],
                    secrets: [],
                    variants: {},
                    postgres: false,
                    paths: ['apps/web'],
                    guide: declaredGuide,
                    skills: []
                  },
                  guide: { path: declaredGuide, text: '# Checkout\n\nKeep buttons concise.' }
                }
              ],
              problems: []
            },
            createdAt: now,
            updatedAt: now
          })
        )

        const deprecatedDecisionId = `${id}-dep-dec-${createId()}`

        yield* inDb(db =>
          db.insert(decisions).values({
            id: deprecatedDecisionId,
            workspaceId,
            scopeType: 'mission',
            scopeId: missionId,
            title: 'Old label rule',
            status: 'deprecated',
            decision: 'Use long labels.',
            rationale: 'Superseded.',
            alternativesJson: [],
            consequencesJson: [],
            questionId: `${id}-old-q`,
            approvedByActorType: 'human',
            approvedByActorId: ada,
            createdAt: now,
            updatedAt: now
          })
        )

        // 1. direction kind is never answered by a PM.
        const directionQuestion = yield* ask(lease, 'Should we pivot the Mission?', copyDecision({ kind: 'direction' }))

        const directionCode = yield* failureCodeOf(
          ProgramRunStore.use(store =>
            store.pmAnswer(pmLease, {
              questionId: directionQuestion.id,
              value: 'short',
              reason: 'Trying to answer direction.',
              kind: 'routine',
              precedent: { decision: deprecatedDecisionId }
            })
          )
        )

        expect(directionCode).toBe('pm_answer_hand_on_kind')

        // 2. taste answer citing Mission text only is refused.
        const tasteQuestion = yield* ask(lease, 'Which tone?', copyDecision({ kind: 'taste' }))

        const tasteCode = yield* failureCodeOf(
          ProgramRunStore.use(store =>
            store.pmAnswer(pmLease, {
              questionId: tasteQuestion.id,
              value: 'short',
              reason: 'Mission text only.',
              kind: 'taste',
              precedent: { mission: { missionId, part: 'promise' } }
            })
          )
        )

        expect(tasteCode).toBe('pm_answer_taste_needs_precedent')

        // 3. deprecated Decision is refused.
        const depCode = yield* failureCodeOf(
          ProgramRunStore.use(store =>
            store.pmAnswer(pmLease, {
              questionId: tasteQuestion.id,
              value: 'short',
              reason: 'Old rule.',
              kind: 'taste',
              precedent: { decision: deprecatedDecisionId }
            })
          )
        )

        expect(depCode).toBe('pm_answer_decision_not_active')

        // 4. guide path no Surface declares is refused.
        const guideCode = yield* failureCodeOf(
          ProgramRunStore.use(store =>
            store.pmAnswer(pmLease, {
              questionId: tasteQuestion.id,
              value: 'short',
              reason: 'Missing guide.',
              kind: 'taste',
              precedent: { guide: { repoBindingId, path: 'docs/surfaces/missing.md', section: 'Buttons' } }
            })
          )
        )

        expect(guideCode).toBe('pm_answer_guide_not_declared')

        // 5. declared guide path IS accepted even with arbitrary section text (section is never matched).
        const guideAccepted = yield* inApp(
          ProgramRunStore.use(store =>
            store.pmAnswer(pmLease, {
              questionId: tasteQuestion.id,
              value: 'short',
              reason: 'Follows the checkout Surface guide.',
              kind: 'taste',
              precedent: { guide: { repoBindingId, path: declaredGuide, section: 'Unmatched section heading' } }
            })
          )
        )

        expect(guideAccepted.pmAnswer?.precedent).toEqual({
          guide: { repoBindingId, path: declaredGuide, section: 'Unmatched section heading' }
        })

        // 6. unset Mission Promise is refused, then passTurn records the rule name.
        const routineQuestion = yield* ask(lease, 'Retry build?', copyDecision())

        const unsetCode = yield* failureCodeOf(
          ProgramRunStore.use(store =>
            store.pmAnswer(pmLease, {
              questionId: routineQuestion.id,
              value: 'short',
              reason: 'No promise set.',
              kind: 'routine',
              precedent: { mission: { missionId, part: 'promise' } }
            })
          )
        )

        expect(unsetCode).toBe('pm_answer_mission_part_unset')

        const passed = yield* inApp(
          ProgramRunStore.use(store =>
            store.passTurn(pmLease, {
              questionId: routineQuestion.id,
              reason: `Passed: Kitman refused its answer (${unsetCode}): Mission ${missionId}'s promise is not set`
            })
          )
        )

        expect(passed.pmTurn).toBe('ended')
        expect(passed.pmPassed?.reason).toContain('pm_answer_mission_part_unset')
        expect((yield* questionRow(directionQuestion.id))?.status).toBe('open')
      })
  )
})
