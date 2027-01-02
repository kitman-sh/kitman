import { beforeAll, beforeEach, expect, it } from '@effect/vitest'
import { createId, type Classifier, type RunDiffStatFile } from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { encodeJsonStringSync } from '@kitman/core/json'
import type { JsonObject } from '@kitman/core/runtime-type'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  agentHosts,
  agentRules,
  agents,
  classifierModelCache,
  classifiers,
  kitVersions,
  members,
  organizations,
  repoBindings,
  runClassifications,
  runDiffStats,
  runnerReplicas,
  runners,
  runnerTeamGrants,
  runs,
  stepAttempts,
  tasks,
  teamMembers,
  teams,
  users,
  workUnits
} from '@kitman/db'
import { missingParts } from '@kitman/db/runs-below'
import { seedTask, seedTeam } from '@kitman/db/test-tasks'
import { and, eq, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import { createAgentRule } from './agent-rule'
import { classificationInput } from './classification-input'
import { createClassifier, updateClassifier } from './classifier'
import { KitmanDb } from './db'
import { settleAgentStep, type AgentStepResult } from './program-journal'
import { readRunClassificationForStep } from './program-run/classifier-step'
import { ProgramRunStore } from './program-run.store'
import { contract, createProgramRunHarness, withDb } from './program-run.store.test-support'
import {
  classifierStepPrefix,
  isClassifierStep,
  resolveVisibilityPartition,
  triggerRunClassificationsForRun,
  triggerRunClassificationsIn
} from './run-classifications'
import { admissionStore } from './program-run/admission'
import { storeContext } from './program-run/shared'
import { failedStepsOf } from './run-events'
import { deployedLoop } from './deployed-loop.test-support'
import { secretKeyringFrom } from './secret-keyring'
import { newTestKey } from './secret-keyring.fixture'
import { SecretStore, SecretStoreLive } from './secret.store'
import { MissionGate, Notifications, TaskCommands, TaskProgress } from '@kitman/tasks/application'
import * as Layer from 'effect/Layer'
import * as Redacted from 'effect/Redacted'

const { id, workspaceId, teamId, run } = createProgramRunHarness('run-classifications')

const userId = `${id}-user`

const otherUserId = `${id}-other-user`

const hostId = `${id}-host`

const now = toDate(wallClockMillis())

let taskNumber = 0

const requireValue = <T>(value: T | undefined | null, label: string): T => {
  if (value === undefined || value === null) throw new Error(`Expected ${label} to be defined`)

  return value
}

const settleAttempt = (attempt: typeof stepAttempts.$inferSelect, outcome: AgentStepResult) =>
  run(Effect.flatMap(KitmanDb, db => db.transaction(tx => settleAgentStep(tx, attempt, outcome, now))))

const rowContainsText = (
  record: typeof runClassifications.$inferSelect | typeof classifierModelCache.$inferSelect,
  needle: string
): boolean =>
  (record.reason?.includes(needle) ?? false) ||
  (record.model?.includes(needle) ?? false) ||
  (record.tagsJson?.some(tag => tag.includes(needle)) ?? false) ||
  (record.tentativeTagsJson?.some(tag => tag.includes(needle)) ?? false)

const seedUser = (uid: string) =>
  run(
    withDb(db =>
      Effect.gen(function* () {
        yield* db
          .insert(users)
          .values({
            id: uid,
            name: uid,
            email: `${uid}@example.test`,
            emailVerified: true,
            createdAt: now,
            updatedAt: now
          })
          .onConflictDoNothing()

        yield* db
          .insert(members)
          .values({
            id: createId(),
            organizationId: workspaceId,
            userId: uid,
            role: 'member',
            createdAt: now
          })
          .onConflictDoNothing()
      })
    )
  )

const seedPrivateTeam = (suffix: string) => {
  const tid = `${id}-private-${suffix}`

  const key = `P${suffix
    .replace(/[^a-zA-Z0-9]/g, '')
    .slice(0, 4)
    .toUpperCase()}`

  return run(
    withDb(db =>
      Effect.gen(function* () {
        yield* seedTeam(db, {
          workspaceId,
          teamId: tid,
          key,
          name: `Private ${suffix}`
        })

        yield* db.update(teams).set({ visibility: 'private' }).where(eq(teams.id, tid))

        yield* db
          .insert(teamMembers)
          .values({
            id: createId(),
            teamId: tid,
            userId,
            membershipKey: `${tid}:${userId}`,
            createdAt: now
          })
          .onConflictDoNothing()

        return { teamId: tid, key }
      })
    )
  )
}

const seedRunner = (options: {
  readonly runnerId: string
  readonly scopeKind?: 'workspace' | 'team' | 'personal'
  readonly teamAccessMode?: 'all' | 'selected'
  readonly scopeTeamId?: string | null
  readonly grantedTeamIds?: readonly string[]
  readonly ownerUserId?: string | null
  readonly toollessMode?: boolean
  readonly harnesses?: readonly string[]
}) =>
  run(
    withDb(db =>
      Effect.gen(function* () {
        const agentIdentityId = `${options.runnerId}-agent`
        const harnesses = options.harnesses ?? ['claude', 'pi']

        yield* db
          .insert(agents)
          .values({
            id: agentIdentityId,
            name: options.runnerId,
            hostId,
            mode: 'autonomous',
            publicKey: '{}',
            metadata: encodeJsonStringSync({ workspaceId, runnerId: options.runnerId }),
            createdAt: now,
            updatedAt: now
          })
          .onConflictDoNothing()

        yield* db
          .insert(runners)
          .values({
            id: options.runnerId,
            workspaceId,
            agentIdentityId,
            scopeKind: options.scopeKind ?? 'workspace',
            teamAccessMode: options.teamAccessMode ?? 'all',
            scopeTeamId: options.scopeTeamId ?? null,
            ownerUserId: options.ownerUserId ?? null,
            name: options.runnerId,
            status: 'active',
            capabilitiesJson: {
              harnesses: [...harnesses],
              configWriters: [],
              sandboxBackends: ['srt'],
              deliveryTools: [],
              bun: { available: true },
              secretProviderTypes: [],
              resourceLimits: {},
              ...(options.toollessMode === false
                ? undefined
                : { toollessMode: true, toollessHarnesses: [...harnesses] })
            },
            lastHeartbeatAt: now,
            createdAt: now,
            updatedAt: now
          })
          .onConflictDoNothing()

        yield* db
          .insert(runnerReplicas)
          .values({
            id: `${options.runnerId}-replica`,
            runnerId: options.runnerId,
            workspaceId,
            name: options.runnerId,
            status: 'active',
            healthStatus: 'healthy',
            drainState: 'accepting',
            capacityJson: {},
            lastHeartbeatAt: now,
            createdAt: now,
            updatedAt: now
          })
          .onConflictDoNothing()

        for (const grantedTeamId of options.grantedTeamIds ?? []) {
          yield* db
            .insert(runnerTeamGrants)
            .values({
              id: createId(),
              runnerId: options.runnerId,
              workspaceId,
              teamId: grantedTeamId,
              createdAt: now
            })
            .onConflictDoNothing()
        }
      })
    )
  )

const createTaskWithRun = (options: {
  readonly title: string
  readonly description?: string
  readonly teamId?: string
  readonly teamKey?: string
  readonly plannedPaths?: readonly string[]
  readonly loop?: string
  readonly headRevision?: string | null
  readonly withOrchestration?: boolean
}) =>
  Effect.gen(function* () {
    const taskTeamId = options.teamId ?? teamId
    const taskId = createId()

    taskNumber += 1

    yield* run(
      withDb(db =>
        seedTask(db, {
          id: taskId,
          workspaceId,
          teamId: taskTeamId,
          key: options.teamKey ?? 'RC',
          number: taskNumber,
          title: options.title,
          ...(options.description === undefined ? undefined : { description: options.description }),
          ...(options.plannedPaths === undefined ? undefined : { plannedPaths: [...options.plannedPaths] })
        })
      )
    )

    const admitted = yield* run(
      Effect.flatMap(ProgramRunStore, store =>
        store.admit({
          workspaceId,
          teamId: taskTeamId,
          loop: options.loop ?? `${id}-hello`,
          input: {},
          actor: { actorType: 'human', actorId: userId },
          requestedByUserId: userId,
          taskId
        })
      )
    )

    if (options.headRevision !== undefined) {
      yield* run(
        withDb(db => db.update(runs).set({ headRevision: options.headRevision }).where(eq(runs.id, admitted.id)))
      )
    }

    return { taskId, run: admitted }
  })

const readClassificationsForRun = (runId: string) =>
  run(withDb(db => db.select().from(runClassifications).where(eq(runClassifications.runId, runId))))

const readClassifierAttemptsForRun = (runId: string) =>
  run(
    withDb(db =>
      db
        .select()
        .from(stepAttempts)
        .where(and(eq(stepAttempts.runId, runId), sql`${stepAttempts.deferredName} LIKE ${`${classifierStepPrefix}%`}`))
    )
  )

const readCacheEntriesForClassifier = (classifierId: string) =>
  run(withDb(db => db.select().from(classifierModelCache).where(eq(classifierModelCache.classifierId, classifierId))))

const claimStepWith = (options: {
  readonly runnerId: string
  readonly teamIds: readonly string[]
  readonly everyTeam?: boolean
  readonly wholeWorkspace?: boolean
  readonly personalOwnerUserId?: string
  readonly harnesses?: readonly string[]
  readonly toollessMode?: boolean
  readonly toollessHarnesses?: readonly string[]
}) =>
  run(
    Effect.flatMap(ProgramRunStore, store =>
      store.claimAgentStep({
        workspaceId,
        teamIds: options.teamIds,
        ...(options.everyTeam === undefined ? undefined : { everyTeam: options.everyTeam }),
        ...(options.wholeWorkspace === undefined ? undefined : { wholeWorkspace: options.wholeWorkspace }),
        ...(options.personalOwnerUserId === undefined
          ? undefined
          : { personalOwnerUserId: options.personalOwnerUserId }),
        runnerId: options.runnerId,
        runnerReplicaId: `${options.runnerId}-replica`,
        pool: 'io',
        capacitySlot: `slot-${createId()}`,
        idempotencyKey: `claim-${createId()}`,
        harnesses: options.harnesses ?? ['claude', 'pi'],
        defaultHarness: 'claude',
        sandboxBackends: ['srt'],
        readsProfiles: true,
        ...(options.toollessMode === false
          ? undefined
          : {
              toollessMode: true,
              toollessHarnesses: options.toollessHarnesses ?? options.harnesses ?? ['claude', 'pi']
            }),
        now
      })
    )
  )

const makeLoopWithTagClassifier = (options: {
  readonly slug: string
  readonly mode?: 'live' | 'shadow'
  readonly cardinality?: 'one' | 'many'
  readonly tags?: readonly { readonly name: string; readonly description: string }[]
  readonly staticEntries?: Classifier['stages'][number] extends infer _
    ? readonly { readonly when: JsonObject; readonly tags: readonly string[] }[]
    : never
  readonly inputs?: readonly (
    | 'task.title'
    | 'task.description'
    | 'plan.ticket'
    | 'work.paths'
    | 'work.diff.stat'
    | 'work.diff.excerpt'
  )[]
  readonly loop?: string
}) =>
  Effect.gen(function* () {
    const cardinality = options.cardinality ?? 'one'

    const tags = options.tags ?? [
      { name: 'low', description: 'Small isolated change.' },
      { name: 'high', description: 'Large cross-cutting change.' }
    ]

    const classifier = yield* run(
      withDb(db =>
        createClassifier(
          db,
          { workspaceId },
          {
            name: options.slug,
            description: `Complexity classifier ${options.slug}.`,
            cardinality,
            tags,
            stages: [
              { kind: 'human' },
              {
                kind: 'static',
                // SAFETY: test helper passes closed valid FactPredicate objects.
                entries: (options.staticEntries ?? []) as never
              },
              {
                kind: 'model',
                mode: options.mode ?? 'live',
                inputs: options.inputs ?? ['task.title', 'task.description']
              }
            ],
            userId,
            now
          }
        )
      )
    )

    const rule = yield* run(
      withDb(db =>
        createAgentRule(
          db,
          { workspaceId },
          {
            match: {
              agent: 'planner',
              ...(options.loop === undefined ? undefined : { loop: options.loop }),
              facts:
                cardinality === 'one'
                  ? { fact: `tag.${classifier.name}`, is: tags[0]?.name ?? 'low' }
                  : { fact: `tag.${classifier.name}`, has: tags[0]?.name ?? 'low' }
            },
            set: { effort: 'high' },
            userId,
            now
          }
        )
      )
    )

    return { classifier, rule }
  })

const startAndReadPlannerStep = (admittedRun: {
  readonly id: string
  readonly workspaceId: string
  readonly teamId?: string | null
}) =>
  Effect.gen(function* () {
    const [foundOrchUnit] = yield* run(
      withDb(db =>
        db
          .select()
          .from(workUnits)
          .where(and(eq(workUnits.runId, admittedRun.id), sql`${workUnits.kind} = 'orchestration'`))
          .limit(1)
      )
    )

    const orchUnit = requireValue(foundOrchUnit, 'orchestration work unit')
    const runnerId = `${id}-orch-runner`
    const replicaId = `${runnerId}-replica`
    const leaseId = `lease-${createId()}`
    const fencingToken = `fence-${createId()}`
    const capacitySlot = `orch-${createId()}`

    yield* run(
      withDb(db =>
        db
          .update(workUnits)
          .set({
            status: 'active',
            leaseOwnerId: runnerId,
            leaseRunnerReplicaId: replicaId,
            leaseId,
            fencingToken,
            capacitySlot,
            leaseExpiresAt: toDate(now.getTime() + 60_000),
            lastHeartbeatAt: now
          })
          .where(eq(workUnits.id, orchUnit.id))
      )
    )

    const orchLease = {
      workUnitId: orchUnit.id,
      leaseOwnerId: runnerId,
      runnerReplicaId: replicaId,
      leaseId,
      attempt: orchUnit.leaseAttempt,
      fencingToken,
      capacitySlot
    }

    const started = yield* run(
      Effect.flatMap(ProgramRunStore, store =>
        store.startAgentStep(orchLease, {
          step: `plan-${createId().slice(0, 6)}`,
          deferredName: `step/plan-${createId().slice(0, 6)}`,
          role: 'planner',
          agentId: 'planner',
          prompt: 'Plan this task.',
          outputSchema: { type: 'object' }
        })
      )
    )

    const [attempt] = yield* run(
      withDb(db => db.select().from(stepAttempts).where(eq(stepAttempts.id, started.stepAttemptId)).limit(1))
    )

    return requireValue(attempt, 'planner step attempt')
  })

contract('run_classifications and classifier model stage execution (KIT-828)', () => {
  beforeAll(() =>
    Effect.runPromise(
      Effect.gen(function* () {
        yield* seedUser(userId)
        yield* seedUser(otherUserId)
        yield* run(
          withDb(db =>
            db
              .insert(agentHosts)
              .values({
                id: hostId,
                name: hostId,
                userId,
                status: 'active',
                createdAt: now,
                updatedAt: now
              })
              .onConflictDoNothing()
          )
        )
        yield* seedRunner({ runnerId: `${id}-orch-runner`, harnesses: ['claude', 'pi'] })
      })
    )
  )

  beforeEach(() =>
    Effect.runPromise(
      run(
        withDb(db =>
          Effect.gen(function* () {
            yield* db.delete(agentRules).where(eq(agentRules.workspaceId, workspaceId))
            yield* db.delete(classifiers).where(eq(classifiers.workspaceId, workspaceId))
          })
        )
      )
    )
  )

  it.effect(
    'AC1: enqueues one classification Step at Run admission in parallel with the orchestration Work Unit and never stores promptText in DB tables',
    () =>
      Effect.gen(function* () {
        const slug = `ac1-${createId().slice(0, 6)}`
        const { classifier } = yield* makeLoopWithTagClassifier({ slug })

        const secretTitle = `Classify-me-${createId().slice(0, 8)}`

        const { run: admitted } = yield* createTaskWithRun({
          title: secretTitle,
          description: 'Detailed prompt text that must only live on the Step brief.'
        })

        // Orchestration Work Unit (first Step path) is active immediately without waiting for classification.
        const units = yield* run(withDb(db => db.select().from(workUnits).where(eq(workUnits.runId, admitted.id))))

        expect(units.some(unit => unit.kind === 'orchestration' && unit.status === 'active')).toBe(true)

        const rows = yield* readClassificationsForRun(admitted.id)

        expect(rows).toHaveLength(1)
        const row = requireValue(rows[0], 'classification row')

        expect(row.classifierId).toBe(classifier.id)
        expect(row.classifierName).toBe(classifier.name)
        expect(row.classifierRevision).toBe(1)
        expect(row.status).toBe('pending')
        expect(row.mode).toBe('live')
        expect(row.stepAttemptId).toBeTruthy()
        expect('promptText' in row).toBe(false)
        expect(rowContainsText(row, secretTitle)).toBe(false)
        expect(rowContainsText(row, 'Detailed prompt text')).toBe(false)

        const attempts = yield* readClassifierAttemptsForRun(admitted.id)

        expect(attempts).toHaveLength(1)
        const attempt = requireValue(attempts[0], 'classification attempt')

        expect(attempt.id).toBe(row.stepAttemptId)
        expect(attempt.checkout).toBe('none')
        expect(attempt.required).toBe(false)
        expect(attempt.launchJson?.agentId).toBe('classifier')
        expect(attempt.launchJson?.toolless).toBe(true)
        expect(attempt.launchJson?.prompt).toContain(secretTitle)
        expect(attempt.launchJson?.outputSchema).toMatchObject({ type: 'object', additionalProperties: false })
        expect(isClassifierStep(attempt)).toBe(true)

        // Ensure an agent_step Work Unit exists for the classification Step in parallel with orchestration.
        expect(
          units.some(unit => unit.kind === 'agent_step' && unit.id === attempt.id && unit.status === 'active')
        ).toBe(true)
      })
  )

  it.effect('AC2: skips classification when the static stage already decides from admission-known Facts', () =>
    Effect.gen(function* () {
      const slug = `ac2-${createId().slice(0, 6)}`

      yield* makeLoopWithTagClassifier({
        slug,
        staticEntries: [
          {
            when: { fact: 'work.paths.planned', matchesAny: ['docs/**'] },
            tags: ['low']
          }
        ]
      })

      const { run: admitted } = yield* createTaskWithRun({
        title: `Docs update ${createId().slice(0, 6)}`,
        plannedPaths: ['docs/architecture.md']
      })

      expect(yield* readClassificationsForRun(admitted.id)).toHaveLength(0)
      expect(yield* readClassifierAttemptsForRun(admitted.id)).toHaveLength(0)
    })
  )

  it.effect(
    'AC3: reuses cache in same visibility partition, isolates private Teams, and misses on revision change',
    () =>
      Effect.gen(function* () {
        const slug = `ac3-${createId().slice(0, 6)}`
        const { classifier } = yield* makeLoopWithTagClassifier({ slug })
        const sharedTitle = `Shared-input-${createId().slice(0, 8)}`

        // First Run in default workspace-visible Team: cache miss -> enqueues classification Step.
        const { run: run1 } = yield* createTaskWithRun({ title: sharedTitle })
        const [rawAttempt1] = yield* readClassifierAttemptsForRun(run1.id)
        const attempt1 = requireValue(rawAttempt1, 'attempt1')

        // Complete classification Step with valid tags -> populates cache under workspace:<id>.
        yield* settleAttempt(attempt1, { status: 'completed', output: { tag: 'high', reason: 'Complex work.' } })

        const cache1 = yield* readCacheEntriesForClassifier(classifier.id)

        expect(cache1).toHaveLength(1)
        expect(cache1[0]?.visibilityPartition).toBe(`workspace:${workspaceId}`)
        expect(cache1[0]?.status).toBe('tags')
        expect(cache1[0]?.tagsJson).toEqual(['high'])
        expect(cache1[0] !== undefined && 'promptText' in cache1[0]).toBe(false)
        expect(cache1[0] !== undefined && rowContainsText(cache1[0], sharedTitle)).toBe(false)

        // Second Run with identical input in same visibility partition -> cache hit, NO Step enqueued!
        const { run: run2 } = yield* createTaskWithRun({ title: sharedTitle })
        const rows2 = yield* readClassificationsForRun(run2.id)

        expect(rows2).toHaveLength(1)
        expect(rows2[0]?.status).toBe('tags')
        expect(rows2[0]?.tagsJson).toEqual(['high'])
        expect(rows2[0]?.stepAttemptId).toBeNull()
        expect(yield* readClassifierAttemptsForRun(run2.id)).toHaveLength(0)

        // Private Team A Task with identical input using the same Workspace Classifier -> MISSES workspace cache!
        const privateTeamA = yield* seedPrivateTeam(`a-${createId().slice(0, 4)}`)

        const { run: runPrivateA } = yield* createTaskWithRun({
          title: sharedTitle,
          teamId: privateTeamA.teamId,
          teamKey: privateTeamA.key
        })

        expect(
          yield* run(
            withDb(db =>
              resolveVisibilityPartition(db, {
                workspaceId: runPrivateA.workspaceId,
                teamId: runPrivateA.teamId ?? null,
                taskId: runPrivateA.taskId ?? null
              })
            )
          )
        ).toBe(`team:${privateTeamA.teamId}`)

        const rowsA = yield* readClassificationsForRun(runPrivateA.id)

        expect(rowsA).toHaveLength(1)
        expect(rowsA[0]?.status).toBe('pending')
        const [rawAttemptA] = yield* readClassifierAttemptsForRun(runPrivateA.id)
        const attemptA = requireValue(rawAttemptA, 'attemptA')

        yield* settleAttempt(attemptA, { status: 'completed', output: { tag: 'low', reason: 'Private view.' } })

        // Private Team B Task with identical input -> MISSES both workspace and Team A cache entries!
        const privateTeamB = yield* seedPrivateTeam(`b-${createId().slice(0, 4)}`)

        const { run: runPrivateB } = yield* createTaskWithRun({
          title: sharedTitle,
          teamId: privateTeamB.teamId,
          teamKey: privateTeamB.key
        })

        const rowsB = yield* readClassificationsForRun(runPrivateB.id)

        expect(rowsB).toHaveLength(1)
        expect(rowsB[0]?.status).toBe('pending')
        expect(yield* readClassifierAttemptsForRun(runPrivateB.id)).toHaveLength(1)

        // Revision change on Classifier -> MISSES old revision's cache entry!
        yield* run(
          withDb(db =>
            updateClassifier(db, { workspaceId }, classifier.name, {
              description: 'Updated description bumps revision.',
              userId,
              now
            })
          )
        )

        const { run: runRev2 } = yield* createTaskWithRun({ title: sharedTitle })
        const rowsRev2 = yield* readClassificationsForRun(runRev2.id)

        expect(rowsRev2).toHaveLength(1)
        expect(rowsRev2[0]?.classifierRevision).toBe(2)
        expect(rowsRev2[0]?.status).toBe('pending')
        expect(yield* readClassifierAttemptsForRun(runRev2.id)).toHaveLength(1)
      })
  )

  it.effect('AC4: classification Work Unit is not claimable by a Runner that may not claim the Run agent Steps', () =>
    Effect.gen(function* () {
      const slug = `ac4-${createId().slice(0, 6)}`

      yield* makeLoopWithTagClassifier({ slug })
      const privateTeam = yield* seedPrivateTeam(`ac4-${createId().slice(0, 4)}`)

      const { run: admitted } = yield* createTaskWithRun({
        title: `Placement check ${createId().slice(0, 6)}`,
        teamId: privateTeam.teamId,
        teamKey: privateTeam.key
      })

      const [rawAttempt] = yield* readClassifierAttemptsForRun(admitted.id)
      const attempt = requireValue(rawAttempt, 'classification attempt')

      // Selected-teams Runner WITHOUT grant to privateTeam must NOT claim it.
      const ungrantedRunnerId = `${id}-ungranted-${createId().slice(0, 4)}`

      yield* seedRunner({
        runnerId: ungrantedRunnerId,
        scopeKind: 'workspace',
        teamAccessMode: 'selected',
        grantedTeamIds: [teamId]
      })

      const ungrantedClaim = yield* claimStepWith({
        runnerId: ungrantedRunnerId,
        teamIds: [teamId],
        everyTeam: false
      })

      expect(ungrantedClaim?.attempt.id).not.toBe(attempt.id)

      // Personal Runner owned by someone NOT in the private Team must NOT claim it.
      const outsiderRunnerId = `${id}-outsider-${createId().slice(0, 4)}`

      yield* seedRunner({
        runnerId: outsiderRunnerId,
        scopeKind: 'personal',
        teamAccessMode: 'all',
        ownerUserId: otherUserId
      })

      const outsiderClaim = yield* claimStepWith({
        runnerId: outsiderRunnerId,
        teamIds: [privateTeam.teamId],
        personalOwnerUserId: otherUserId
      })

      expect(outsiderClaim?.attempt.id).not.toBe(attempt.id)

      // Authorized Runner WITH grant to privateTeam, but WITHOUT toollessMode, must NOT claim it.
      const noToollessRunnerId = `${id}-notoolless-${createId().slice(0, 4)}`

      yield* seedRunner({
        runnerId: noToollessRunnerId,
        scopeKind: 'workspace',
        teamAccessMode: 'selected',
        grantedTeamIds: [privateTeam.teamId],
        toollessMode: false
      })

      const noToollessClaim = yield* claimStepWith({
        runnerId: noToollessRunnerId,
        teamIds: [privateTeam.teamId],
        everyTeam: false,
        toollessMode: false
      })

      expect(noToollessClaim?.attempt.id).not.toBe(attempt.id)

      // Authorized Runner WITH grant to privateTeam CAN claim it.
      const grantedRunnerId = `${id}-granted-${createId().slice(0, 4)}`

      yield* seedRunner({
        runnerId: grantedRunnerId,
        scopeKind: 'workspace',
        teamAccessMode: 'selected',
        grantedTeamIds: [privateTeam.teamId]
      })

      const grantedClaim = yield* claimStepWith({
        runnerId: grantedRunnerId,
        teamIds: [privateTeam.teamId],
        everyTeam: false
      })

      expect(grantedClaim?.attempt.id).toBe(attempt.id)
    })
  )

  it.effect(
    'AC5: unsure caches as unknown, invalid Output and step failure do NOT cache, shadow hides tags from routing, and classifier skips tag.* rules',
    () =>
      Effect.gen(function* () {
        // 1. `unsure` on cardinality 'many' caches and stores tentativeTagsJson.
        const unsureSlug = `ac5-unsure-${createId().slice(0, 4)}`

        const { classifier: unsureClf } = yield* makeLoopWithTagClassifier({
          slug: unsureSlug,
          cardinality: 'many',
          tags: [
            { name: 'auth', description: 'Auth code.' },
            { name: 'billing', description: 'Billing code.' }
          ]
        })

        // Add a tag.* rule targeting `classifier` itself -> must be skipped & recorded on ChoiceRecord!
        const tagRuleOnClassifier = yield* run(
          withDb(db =>
            createAgentRule(
              db,
              { workspaceId },
              {
                match: {
                  agent: 'classifier',
                  facts: { fact: `tag.${unsureClf.name}`, has: 'auth' }
                },
                set: { effort: 'high' },
                userId,
                now
              }
            )
          )
        )

        const { run: unsureRun } = yield* createTaskWithRun({ title: `Unsure task ${createId().slice(0, 6)}` })
        const [rawUnsureAttempt] = yield* readClassifierAttemptsForRun(unsureRun.id)
        const unsureAttempt = requireValue(rawUnsureAttempt, 'unsure attempt')

        // Verify Choice Record recorded why the tag.* rule was skipped for the classifier Agent.
        expect(unsureAttempt.choiceRecordJson?.rules).toContainEqual(
          expect.objectContaining({
            ruleId: tagRuleOnClassifier.id,
            matched: false,
            skippedReason: 'tag_fact_for_classifier'
          })
        )

        yield* settleAttempt(unsureAttempt, {
          status: 'completed',
          output: { tags: ['auth'], unsure: true, reason: 'Maybe auth.' }
        })

        const [unsureRow] = yield* readClassificationsForRun(unsureRun.id)

        expect(unsureRow).toMatchObject({
          status: 'unknown',
          unknownReason: 'unsure',
          reason: 'Maybe auth.',
          tentativeTagsJson: ['auth']
        })
        expect(yield* readCacheEntriesForClassifier(unsureClf.id)).toMatchObject([
          {
            status: 'unsure',
            reason: 'Maybe auth.',
            tentativeTagsJson: ['auth']
          }
        ])

        // 2. Invalid Output stores unknown + invalid_output + tentativeTags and is NOT cached.
        const invalidSlug = `ac5-inv-${createId().slice(0, 4)}`
        const { classifier: invalidClf } = yield* makeLoopWithTagClassifier({ slug: invalidSlug })
        const { run: invalidRun } = yield* createTaskWithRun({ title: `Invalid task ${createId().slice(0, 6)}` })

        const [invalidRowPending] = (yield* readClassificationsForRun(invalidRun.id)).filter(
          row => row.classifierId === invalidClf.id
        )

        const [rawInvalidAttempt] = (yield* readClassifierAttemptsForRun(invalidRun.id)).filter(
          attempt => attempt.id === invalidRowPending?.stepAttemptId
        )

        const invalidAttempt = requireValue(rawInvalidAttempt, 'invalid attempt')

        yield* settleAttempt(invalidAttempt, {
          status: 'completed',
          output: { tag: 'bogus', reason: 'Bad tag guess.' }
        })

        const [invalidRow] = (yield* readClassificationsForRun(invalidRun.id)).filter(
          row => row.classifierId === invalidClf.id
        )

        expect(invalidRow).toMatchObject({
          status: 'unknown',
          unknownReason: 'invalid_output',
          reason: 'Bad tag guess.',
          tentativeTagsJson: ['bogus']
        })
        expect(yield* readCacheEntriesForClassifier(invalidClf.id)).toHaveLength(0)

        // 3. Failed Step stores unknown + step_failed and is NOT cached.
        const failSlug = `ac5-fail-${createId().slice(0, 4)}`
        const { classifier: failClf } = yield* makeLoopWithTagClassifier({ slug: failSlug })
        const { run: failRun } = yield* createTaskWithRun({ title: `Fail task ${createId().slice(0, 6)}` })

        const [failRowPending] = (yield* readClassificationsForRun(failRun.id)).filter(
          row => row.classifierId === failClf.id
        )

        const [rawFailAttempt] = (yield* readClassifierAttemptsForRun(failRun.id)).filter(
          attempt => attempt.id === failRowPending?.stepAttemptId
        )

        const failAttempt = requireValue(rawFailAttempt, 'fail attempt')

        yield* settleAttempt(failAttempt, { status: 'failed', reason: 'Harness crashed' })

        const [failRow] = (yield* readClassificationsForRun(failRun.id)).filter(row => row.classifierId === failClf.id)

        expect(failRow).toMatchObject({
          status: 'unknown',
          unknownReason: 'step_failed'
        })
        expect(yield* readCacheEntriesForClassifier(failClf.id)).toHaveLength(0)

        // 4. Shadow mode stores tags while Step-start routing sees `unknown`.
        const shadowSlug = `ac5-shad-${createId().slice(0, 4)}`
        const { classifier: shadowClf } = yield* makeLoopWithTagClassifier({ slug: shadowSlug, mode: 'shadow' })
        const { run: shadowRun } = yield* createTaskWithRun({ title: `Shadow task ${createId().slice(0, 6)}` })

        const [shadowRowPending] = (yield* readClassificationsForRun(shadowRun.id)).filter(
          row => row.classifierId === shadowClf.id
        )

        const [rawShadowAttempt] = (yield* readClassifierAttemptsForRun(shadowRun.id)).filter(
          attempt => attempt.id === shadowRowPending?.stepAttemptId
        )

        const shadowAttempt = requireValue(rawShadowAttempt, 'shadow attempt')

        yield* settleAttempt(shadowAttempt, {
          status: 'completed',
          output: { tag: 'low', reason: 'Small change.' }
        })

        const [shadowRow] = (yield* readClassificationsForRun(shadowRun.id)).filter(
          row => row.classifierId === shadowClf.id
        )

        expect(shadowRow).toMatchObject({
          status: 'tags',
          mode: 'shadow',
          tagsJson: ['low']
        })

        const plannerAttempt = yield* startAndReadPlannerStep(shadowRun)

        expect(plannerAttempt.launchJson?.facts?.[`tag.${shadowClf.name}`]).toEqual({ status: 'unknown' })

        const shadowRecord = plannerAttempt.choiceRecordJson?.classifiers?.find(
          entry => entry.classifierId === shadowClf.id
        )

        expect(shadowRecord?.tags).toBe('unknown')
        expect(shadowRecord?.reasons).toContainEqual(
          expect.objectContaining({
            stage: 'model',
            code: 'shadow_mode',
            mode: 'shadow',
            tags: ['low']
          })
        )
      })
  )

  it.effect(
    'AC6: ignores older-head result when new head changes declared inputs, and reuses stored result when no declared input changes',
    () =>
      Effect.gen(function* () {
        const slug = `ac6-${createId().slice(0, 6)}`

        const { classifier } = yield* makeLoopWithTagClassifier({
          slug,
          mode: 'live',
          inputs: ['task.title', 'work.diff.stat']
        })

        const head1 = '1'.repeat(40)
        const head2 = '2'.repeat(40)
        const head3 = '3'.repeat(40)

        const { run: targetRun } = yield* createTaskWithRun({
          title: `Head tracking ${createId().slice(0, 6)}`,
          headRevision: head1
        })

        const files1: readonly RunDiffStatFile[] = [{ path: 'src/a.ts', added: 5, removed: 1 }]

        yield* run(
          withDb(db =>
            db.insert(runDiffStats).values({
              runId: targetRun.id,
              baseSha: '0'.repeat(40),
              headSha: head1,
              filesJson: [...files1],
              complete: true,
              at: now
            })
          )
        )

        // Trigger at head1 -> enqueues classification Step for head1's inputHash.
        const triggers1 = yield* run(withDb(db => triggerRunClassificationsForRun(db, targetRun.id, { now })))
        const head1Trigger = triggers1.find(item => item.classifierId === classifier.id)

        expect(head1Trigger?.action).toBe('enqueued')

        const head1StepAttemptId = requireValue(head1Trigger?.stepAttemptId, 'head1 stepAttemptId')

        const [rawHead1Attempt] = yield* run(
          withDb(db => db.select().from(stepAttempts).where(eq(stepAttempts.id, head1StepAttemptId)).limit(1))
        )

        const head1Attempt = requireValue(rawHead1Attempt, 'head1 attempt')

        yield* settleAttempt(head1Attempt, {
          status: 'completed',
          output: { tag: 'low', reason: 'Tiny diff at head1.' }
        })

        // Move head to head2 with identical diff stat -> same inputHash -> REUSES stored result!
        yield* run(
          withDb(db =>
            Effect.gen(function* () {
              yield* db.update(runs).set({ headRevision: head2 }).where(eq(runs.id, targetRun.id))
              yield* db.insert(runDiffStats).values({
                runId: targetRun.id,
                baseSha: '0'.repeat(40),
                headSha: head2,
                filesJson: [...files1],
                complete: true,
                at: now
              })
            })
          )
        )

        const triggers2 = yield* run(withDb(db => triggerRunClassificationsForRun(db, targetRun.id, { now })))
        const head2Trigger = triggers2.find(item => item.classifierId === classifier.id)

        expect(head2Trigger?.action).toBe('reused')
        expect(head2Trigger?.row?.status).toBe('tags')
        expect(head2Trigger?.row?.tagsJson).toEqual(['low'])

        // Move head to head3 with DIFFERENT diff stat -> new inputHash -> old head1 result MUST NOT be used!
        const files3: readonly RunDiffStatFile[] = [{ path: 'src/big.ts', added: 400, removed: 200 }]

        yield* run(
          withDb(db =>
            Effect.gen(function* () {
              yield* db.update(runs).set({ headRevision: head3 }).where(eq(runs.id, targetRun.id))
              yield* db.insert(runDiffStats).values({
                runId: targetRun.id,
                baseSha: '0'.repeat(40),
                headSha: head3,
                filesJson: [...files3],
                complete: true,
                at: now
              })
            })
          )
        )

        const [rawRunAtHead3] = yield* run(
          withDb(db => db.select().from(runs).where(eq(runs.id, targetRun.id)).limit(1))
        )

        const runAtHead3 = requireValue(rawRunAtHead3, 'run at head3')
        const head3Input = yield* run(withDb(db => classificationInput(db, runAtHead3, classifier, { now })))

        expect(head3Input.inputHash).not.toBe(head1Trigger?.inputHash)

        // Start a Step at head3 BEFORE head3's classification completes -> must see `unknown`, NOT head1's `'low'`!
        const plannerAtHead3 = yield* startAndReadPlannerStep(runAtHead3)

        expect(plannerAtHead3.launchJson?.facts?.[`tag.${classifier.name}`]).toEqual({ status: 'unknown' })
      })
  )

  it.effect(
    'matches work.diff.excerpt rows via baseInputHash without forges, runs diffPatches outside tx, skips diff triggers at settlement, and uses 16-char stepKey',
    () =>
      Effect.gen(function* () {
        const slug = `excerpt-${createId().slice(0, 6)}`
        const nonDiffSlug = `nondiff-${createId().slice(0, 6)}`

        const { classifier: excerptClf } = yield* makeLoopWithTagClassifier({
          slug,
          mode: 'live',
          inputs: ['task.title', 'work.diff.excerpt']
        })

        const { classifier: nonDiffClf } = yield* makeLoopWithTagClassifier({
          slug: nonDiffSlug,
          mode: 'live',
          inputs: ['task.title']
        })

        const repoId = createId()
        const headSha = 'a'.repeat(40)
        const baseSha = 'b'.repeat(40)

        yield* run(
          withDb(db =>
            db.insert(repoBindings).values({
              id: repoId,
              workspaceId,
              teamId,
              provider: 'github',
              host: 'github.com',
              owner: 'kitman',
              name: `excerpt-repo-${createId().slice(0, 6)}`,
              defaultTargetBranch: 'main'
            })
          )
        )

        const { taskId, run: targetRun } = yield* createTaskWithRun({
          title: `Excerpt task ${createId().slice(0, 6)}`,
          headRevision: headSha
        })

        yield* run(
          withDb(db =>
            db
              .update(runs)
              .set({ repoBindingId: repoId, branch: 'feat/excerpt', baseBranch: 'main' })
              .where(eq(runs.id, targetRun.id))
          )
        )

        yield* run(
          withDb(db =>
            db.insert(runDiffStats).values({
              runId: targetRun.id,
              baseSha,
              headSha,
              filesJson: [{ path: 'src/excerpt.ts', added: 2, removed: 0 }],
              complete: true,
              at: now
            })
          )
        )

        // Add a runner reporting a model contextWindow so excerpt budgeting enables excerpt inclusion.
        const excerptRunnerId = createId()
        const excerptAgentIdentityId = `${excerptRunnerId}-agent`

        yield* run(
          withDb(db =>
            Effect.gen(function* () {
              yield* db.insert(agents).values({
                id: excerptAgentIdentityId,
                name: excerptRunnerId,
                hostId,
                mode: 'autonomous',
                publicKey: '{}',
                metadata: encodeJsonStringSync({ workspaceId, runnerId: excerptRunnerId }),
                createdAt: now,
                updatedAt: now
              })

              yield* db.insert(runners).values({
                id: excerptRunnerId,
                workspaceId,
                agentIdentityId: excerptAgentIdentityId,
                scopeKind: 'workspace',
                teamAccessMode: 'all',
                name: `excerpt-runner-${excerptRunnerId.slice(0, 6)}`,
                status: 'active',
                capabilitiesJson: {
                  harnesses: ['claude'],
                  configWriters: [],
                  sandboxBackends: ['srt'],
                  deliveryTools: [],
                  bun: { available: true },
                  secretProviderTypes: [],
                  resourceLimits: {},
                  toollessMode: true,
                  toollessHarnesses: ['claude'],
                  harnessModels: [
                    {
                      harness: 'claude',
                      listedAt: now.toISOString(),
                      models: [{ id: 'haiku', contextWindow: 100_000 }]
                    }
                  ]
                },
                lastHeartbeatAt: now,
                createdAt: now,
                updatedAt: now
              })

              yield* db.insert(runnerReplicas).values({
                id: `${excerptRunnerId}-replica`,
                runnerId: excerptRunnerId,
                workspaceId,
                name: excerptRunnerId,
                status: 'active',
                healthStatus: 'healthy',
                drainState: 'accepting',
                capacityJson: {},
                lastHeartbeatAt: now,
                createdAt: now,
                updatedAt: now
              })
            })
          )
        )

        // Ensure the Kit declares the `classifier` agent so runner `contextWindow` reporting applies.
        const [runPin] = yield* run(
          withDb(db =>
            db.select({ kitVersionId: runs.kitVersionId }).from(runs).where(eq(runs.id, targetRun.id)).limit(1)
          )
        )

        const kitVersionId = runPin?.kitVersionId

        if (kitVersionId != null) {
          yield* run(
            withDb(db =>
              db
                .update(kitVersions)
                .set({
                  declarationsJson: sql`jsonb_set(${kitVersions.declarationsJson}, '{agents}', coalesce(${kitVersions.declarationsJson} -> 'agents', '{}'::jsonb) || ${encodeJsonStringSync({ classifier: { role: 'judge', harness: 'claude', model: 'haiku', effort: 'low', toolless: true } })}::jsonb)`
                })
                .where(eq(kitVersions.id, kitVersionId))
            )
          )
        }

        const [rawRun] = yield* run(withDb(db => db.select().from(runs).where(eq(runs.id, targetRun.id)).limit(1)))

        const runRow = requireValue(rawRun, 'excerpt run')

        // (d) Settlement with `skipDiffInputs: true` skips diff-declaring classifiers, while keeping non-diff ones.
        const skippedResults = yield* run(
          withDb(db => db.transaction(tx => triggerRunClassificationsIn(tx, runRow, { now, skipDiffInputs: true })))
        )

        expect(skippedResults.find(item => item.classifierId === excerptClf.id)).toBeUndefined()
        expect(skippedResults.find(item => item.classifierId === nonDiffClf.id)).toBeDefined()

        // Track whether `diffPatches` runs outside an open DB transaction.
        let sawTxIdDuringDiffPatches: string | null | undefined

        const triggers = yield* run(
          withDb(db =>
            triggerRunClassificationsForRun(db, targetRun.id, {
              forges: {
                changeRequests: () =>
                  Effect.succeed({
                    diffPatches: () =>
                      db
                        .execute<{ readonly txid: string | null }>(
                          sql`SELECT pg_current_xact_id_if_assigned()::text AS txid`
                        )
                        .pipe(
                          Effect.map(res => {
                            sawTxIdDuringDiffPatches = res.rows[0]?.txid ?? null

                            return {
                              baseSha,
                              headSha,
                              files: [
                                {
                                  path: 'src/excerpt.ts',
                                  added: 2,
                                  removed: 0,
                                  patch: '@@ -1 +1,2 @@\n+export const excerptValue = 42\n+export const more = true\n'
                                }
                              ]
                            }
                          })
                        )
                  })
              },
              now
            })
          )
        )

        expect(sawTxIdDuringDiffPatches).toBeNull()

        const excerptTrigger = requireValue(
          triggers.find(item => item.classifierId === excerptClf.id),
          'excerpt trigger'
        )

        expect(excerptTrigger.action).toBe('enqueued')
        expect(excerptTrigger.row?.excerpt).toBe('included')
        expect(excerptTrigger.row?.baseInputHash).toBeTruthy()
        expect(excerptTrigger.row?.inputHash).not.toBe(excerptTrigger.row?.baseInputHash)

        // MINOR 10: stepKey includes revision and 16-char inputHash prefix.
        const [attempt] = yield* run(
          withDb(db =>
            db
              .select()
              .from(stepAttempts)
              .where(eq(stepAttempts.id, requireValue(excerptTrigger.stepAttemptId, 'excerpt stepAttemptId')))
              .limit(1)
          )
        )

        expect(attempt?.stepKey).toBe(
          `classify:${excerptClf.name}:r${excerptClf.revision}:${excerptTrigger.inputHash?.slice(0, 16)}`
        )

        // (b) Step-start lookup WITHOUT `forges` matches the row for the same headSha and Task inputs.
        const lookupInput = yield* run(withDb(db => classificationInput(db, runRow, excerptClf, { now })))

        expect(lookupInput.inputHash).toBe(lookupInput.baseInputHash)
        expect(lookupInput.baseInputHash).toBe(excerptTrigger.row?.baseInputHash)

        const matched = yield* run(
          withDb(db =>
            readRunClassificationForStep(db, {
              runId: runRow.id,
              classifierId: excerptClf.id,
              classifierRevision: excerptClf.revision,
              inputHash: lookupInput.inputHash,
              baseInputHash: lookupInput.baseInputHash,
              headSha: lookupInput.headSha,
              usesDiffExcerpt: true
            })
          )
        )

        expect(matched?.id).toBe(excerptTrigger.row?.id)

        // (c) Changing headSha misses.
        const wrongHead = yield* run(
          withDb(db =>
            readRunClassificationForStep(db, {
              runId: runRow.id,
              classifierId: excerptClf.id,
              classifierRevision: excerptClf.revision,
              inputHash: lookupInput.inputHash,
              baseInputHash: lookupInput.baseInputHash,
              headSha: 'c'.repeat(40),
              usesDiffExcerpt: true
            })
          )
        )

        expect(wrongHead).toBeUndefined()

        // (c) Changing Task title misses.
        yield* run(withDb(db => db.update(tasks).set({ title: 'Renamed task title' }).where(eq(tasks.id, taskId))))
        const renamedInput = yield* run(withDb(db => classificationInput(db, runRow, excerptClf, { now })))

        expect(renamedInput.baseInputHash).not.toBe(lookupInput.baseInputHash)

        const wrongTitle = yield* run(
          withDb(db =>
            readRunClassificationForStep(db, {
              runId: runRow.id,
              classifierId: excerptClf.id,
              classifierRevision: excerptClf.revision,
              inputHash: renamedInput.inputHash,
              baseInputHash: renamedInput.baseInputHash,
              headSha: renamedInput.headSha,
              usesDiffExcerpt: true
            })
          )
        )

        expect(wrongTitle).toBeUndefined()
      })
  )

  it.effect(
    'handles revision bump with identical inputHash, guards stale/duplicate settlements, keeps settled.reason on failed rawOutput, scrubs secrets, and enforces composite FKs',
    () =>
      Effect.gen(function* () {
        const slug = `revbump-${createId().slice(0, 6)}`
        const { classifier: rev1Clf } = yield* makeLoopWithTagClassifier({ slug, mode: 'live' })
        const secretValue = 'super-secret-token-value-12345'
        const redact = (text: string) => text.replaceAll(secretValue, '[REDACTED]')

        const { run: targetRun } = yield* createTaskWithRun({
          title: `Rev bump task ${createId().slice(0, 6)}`,
          description: `Contains secret ${secretValue}`
        })

        // Trigger with redactor so secret is scrubbed from launchJson.prompt.
        const [rawRun] = yield* run(withDb(db => db.select().from(runs).where(eq(runs.id, targetRun.id)).limit(1)))

        const runRow = requireValue(rawRun, 'revbump run')

        const firstTrigger = yield* run(
          withDb(db => db.transaction(tx => triggerRunClassificationsIn(tx, runRow, { now, redact })))
        )

        const rev1Result = requireValue(
          firstTrigger.find(item => item.classifierId === rev1Clf.id),
          'rev1 trigger'
        )

        expect(rev1Result.action).toBe('enqueued')

        const rev1AttemptId = requireValue(rev1Result.stepAttemptId, 'rev1 attempt id')

        const [rawRev1Attempt] = yield* run(
          withDb(db => db.select().from(stepAttempts).where(eq(stepAttempts.id, rev1AttemptId)).limit(1))
        )

        const rev1Attempt = requireValue(rawRev1Attempt, 'rev1 attempt')

        expect(rev1Attempt.launchJson?.prompt).not.toContain(secretValue)
        expect(rev1Attempt.launchJson?.prompt).toContain('[REDACTED]')

        // Hash matches between trigger and lookup when both pass `redact`.
        const redactedLookup = yield* run(withDb(db => classificationInput(db, runRow, rev1Clf, { now, redact })))

        expect(redactedLookup.inputHash).toBe(rev1Result.inputHash)

        // Bump Classifier revision (1 -> 2) with identical inputHash.
        const rev2Clf = yield* run(
          withDb(db =>
            updateClassifier(db, { workspaceId }, rev1Clf.name, {
              description: 'Updated description for rev 2',
              tags: [
                { name: 'low', description: 'Low impact rev 2' },
                { name: 'high', description: 'High impact rev 2' }
              ],
              userId
            })
          )
        )

        expect(rev2Clf.revision).toBe(2)

        const secondTrigger = yield* run(
          withDb(db => triggerRunClassificationsForRun(db, targetRun.id, { now, redact }))
        )

        const rev2Result = requireValue(
          secondTrigger.find(item => item.classifierId === rev1Clf.id),
          'rev2 trigger'
        )

        expect(rev2Result.action).toBe('enqueued')
        expect(rev2Result.row?.id).toBe(rev1Result.row?.id)
        expect(rev2Result.row?.classifierRevision).toBe(2)
        expect(rev2Result.row?.status).toBe('pending')

        const rev2AttemptId = requireValue(rev2Result.stepAttemptId, 'rev2 attempt id')

        expect(rev2AttemptId).not.toBe(rev1AttemptId)

        // Stale rev1 attempt settles -> MUST NOT overwrite rev2 row or populate rev2 cache.
        yield* settleAttempt(rev1Attempt, {
          status: 'completed',
          output: { tag: 'low', reason: 'Stale rev1 answer.' }
        })

        const [afterStale] = (yield* readClassificationsForRun(targetRun.id)).filter(
          row => row.id === rev1Result.row?.id
        )

        expect(afterStale?.classifierRevision).toBe(2)
        expect(afterStale?.status).toBe('pending')
        expect(yield* readCacheEntriesForClassifier(rev1Clf.id)).toHaveLength(0)

        // Settle rev2 attempt -> succeeds and populates cache.
        const [rawRev2Attempt] = yield* run(
          withDb(db => db.select().from(stepAttempts).where(eq(stepAttempts.id, rev2AttemptId)).limit(1))
        )

        const rev2Attempt = requireValue(rawRev2Attempt, 'rev2 attempt')

        yield* settleAttempt(rev2Attempt, {
          status: 'completed',
          output: { tag: 'high', reason: 'Rev2 high answer.' }
        })

        // Duplicate settlement call -> MUST NOT overwrite already-settled row.
        yield* settleAttempt(rev2Attempt, {
          status: 'completed',
          output: { tag: 'low', reason: 'Duplicate overwrite attempt.' }
        })

        const [afterDup] = (yield* readClassificationsForRun(targetRun.id)).filter(row => row.id === rev1Result.row?.id)

        expect(afterDup?.tagsJson).toEqual(['high'])
        expect(afterDup?.reason).toBe('Rev2 high answer.')

        // Failed settlement whose rawOutput unexpectedly parses as valid tags keeps `settled.reason` and `step_failed`.
        const { run: failRun } = yield* createTaskWithRun({
          title: `Failed rawOutput task ${createId().slice(0, 6)}`
        })

        const [failRowPending] = (yield* readClassificationsForRun(failRun.id)).filter(
          row => row.classifierId === rev1Clf.id
        )

        const [rawFailAttempt] = (yield* readClassifierAttemptsForRun(failRun.id)).filter(
          attempt => attempt.id === failRowPending?.stepAttemptId
        )

        const failAttempt = requireValue(rawFailAttempt, 'fail rawOutput attempt')

        yield* settleAttempt(failAttempt, {
          status: 'failed',
          reason: 'Harness crashed mid-flight',
          rawOutput: { tag: 'high', reason: 'Unexpectedly valid raw output.' }
        })

        const [afterFail] = (yield* readClassificationsForRun(failRun.id)).filter(
          row => row.classifierId === rev1Clf.id
        )

        expect(afterFail).toMatchObject({
          status: 'unknown',
          unknownReason: 'step_failed',
          reason: 'Harness crashed mid-flight'
        })

        // Completed Run whose background classification Step failed is NOT marked partial by `missingParts`.
        yield* run(
          withDb(db => db.update(runs).set({ status: 'completed', completedAt: now }).where(eq(runs.id, failRun.id)))
        )

        const [partialCheck] = yield* run(
          withDb(db =>
            db
              .select({ partial: sql<boolean>`${missingParts(undefined)}` })
              .from(runs)
              .where(eq(runs.id, failRun.id))
          )
        )

        expect(partialCheck?.partial).toBe(false)

        // MINOR 7: composite FK rejects mismatched workspace_id even when the other workspace exists.
        const wrongWorkspaceId = createId()

        yield* run(
          withDb(db =>
            db.insert(organizations).values({
              id: wrongWorkspaceId,
              name: wrongWorkspaceId,
              slug: `wrong-ws-${wrongWorkspaceId.slice(0, 8)}`,
              createdAt: now
            })
          )
        )

        const fkError = yield* Effect.exit(
          run(
            withDb(db =>
              db.insert(runClassifications).values({
                id: createId(),
                workspaceId: wrongWorkspaceId,
                runId: targetRun.id,
                classifierId: rev1Clf.id,
                classifierName: rev1Clf.name,
                classifierRevision: 1,
                inputHash: 'd'.repeat(64),
                excerpt: 'none',
                mode: 'live',
                status: 'pending',
                at: now,
                createdAt: now,
                updatedAt: now
              })
            )
          )
        )

        expect(fkError._tag).toBe('Failure')

        const cacheFkError = yield* Effect.exit(
          run(
            withDb(db =>
              db.insert(classifierModelCache).values({
                id: createId(),
                workspaceId: wrongWorkspaceId,
                classifierId: rev1Clf.id,
                classifierRevision: 1,
                visibilityPartition: `workspace:${wrongWorkspaceId}`,
                inputHash: 'e'.repeat(64),
                status: 'tags',
                tagsJson: ['low'],
                createdAt: now
              })
            )
          )
        )

        expect(cacheFkError._tag).toBe('Failure')

        // Revision bump with existing cache hit updates row in-place with `action: 'cache_hit'`.
        const { run: cacheHitRun } = yield* createTaskWithRun({
          title: `Rev bump cache hit ${createId().slice(0, 6)}`
        })

        // Manually downgrade its row to rev1 so re-trigger exercises rev1->rev2 cache_hit path.
        yield* run(
          withDb(db =>
            db
              .update(runClassifications)
              .set({ classifierRevision: 1, status: 'tags', tagsJson: ['low'], stepAttemptId: null })
              .where(and(eq(runClassifications.runId, cacheHitRun.id), eq(runClassifications.classifierId, rev1Clf.id)))
          )
        )

        const [cacheHitRow] = (yield* readClassificationsForRun(cacheHitRun.id)).filter(
          row => row.classifierId === rev1Clf.id
        )

        yield* run(
          withDb(db =>
            db
              .insert(classifierModelCache)
              .values({
                id: createId(),
                workspaceId,
                classifierId: rev1Clf.id,
                classifierRevision: 2,
                visibilityPartition: `workspace:${workspaceId}`,
                inputHash: requireValue(cacheHitRow?.inputHash, 'cacheHit inputHash'),
                status: 'tags',
                tagsJson: ['high'],
                reason: 'Cached rev2 hit.',
                model: 'claude/haiku',
                createdAt: now
              })
              .onConflictDoNothing()
          )
        )

        const rev2CacheTrigger = yield* run(
          withDb(db => triggerRunClassificationsForRun(db, cacheHitRun.id, { now, redact }))
        )

        const rev2CacheResult = rev2CacheTrigger.find(item => item.classifierId === rev1Clf.id)

        expect(rev2CacheResult?.action).toBe('cache_hit')
        expect(rev2CacheResult?.row?.classifierRevision).toBe(2)
        expect(rev2CacheResult?.row?.tagsJson).toEqual(['high'])
      })
  )

  it.effect(
    'admits with SecretStoreLive on an uncommitted Run row, scrubs secrets from launchJson.prompt, and matches Step-start inputHash',
    () =>
      Effect.gen(function* () {
        const secretSlug = `secret-admit-${createId().slice(0, 6)}`
        const loopSlug = `${id}-secret-loop-${createId().slice(0, 6)}`
        const secretName = 'CLF_TEST_SECRET'
        const secretValue = `clf-super-secret-${createId()}`

        yield* run(
          deployedLoop({
            workspaceId,
            digest: digestSha256(loopSlug, 'hex'),
            loopSlug,
            manifest: {
              id: loopSlug,
              capabilities: ['agent_work'],
              checkout: 'none',
              secrets: [secretName]
            },
            bundle: 'secret-loop',
            agents: {
              classifier: { role: 'judge', harness: 'claude', model: 'haiku', effort: 'low', toolless: true }
            }
          })
        )

        const { classifier } = yield* makeLoopWithTagClassifier({ slug: secretSlug, loop: loopSlug, mode: 'live' })

        const db = yield* run(KitmanDb)
        const taskCommands = yield* run(TaskCommands)
        const notifications = yield* run(Notifications)
        const progress = yield* run(TaskProgress)

        const secretLayer = SecretStoreLive.pipe(
          Layer.provide(Layer.merge(Layer.succeed(KitmanDb, db), secretKeyringFrom(Redacted.make(newTestKey))))
        )

        // SAFETY: admissionStore never calls MissionGate; stub satisfies storeContext only.
        const missionGateStub = {} as typeof MissionGate.Service

        // Build secretStore and capture storeContext at layer-build time (matching apps/api/src/layer.ts).
        const { secretStore, ctx } = yield* Effect.gen(function* () {
          const secretStore = yield* SecretStore
          yield* secretStore.set({
            workspaceId,
            teamId,
            name: secretName,
            value: Redacted.make(secretValue),
            actor: { actorType: 'human', actorId: userId, workspaceRole: 'admin' }
          })
          const ctx = yield* storeContext

          return { secretStore, ctx }
        }).pipe(
          Effect.provide(secretLayer),
          Effect.provideService(KitmanDb, db),
          Effect.provideService(TaskCommands, taskCommands),
          Effect.provideService(MissionGate, missionGateStub),
          Effect.provideService(Notifications, notifications),
          Effect.provideService(TaskProgress, progress)
        )

        const programs = admissionStore(ctx)

        // Case (a): SecretStore is NOT in call-time runtime fiber context (matches ProgramRunStoreAppLive).
        taskNumber += 1
        const taskAId = createId()

        yield* run(
          withDb(database =>
            seedTask(database, {
              id: taskAId,
              workspaceId,
              teamId,
              key: 'RC',
              number: taskNumber,
              title: `Secret admit task A ${createId().slice(0, 6)}`,
              description: `Contains secret ${secretValue}`
            })
          )
        )

        const admittedA = yield* programs.admit({
          workspaceId,
          teamId,
          loop: loopSlug,
          input: {},
          actor: { actorType: 'human', actorId: userId },
          requestedByUserId: userId,
          taskId: taskAId
        })

        const [rowA] = (yield* readClassificationsForRun(admittedA.id)).filter(
          row => row.classifierId === classifier.id
        )

        const classifiedA = requireValue(rowA, 'rowA classification')

        const [attemptA] = yield* run(
          withDb(database =>
            database
              .select()
              .from(stepAttempts)
              .where(eq(stepAttempts.id, requireValue(classifiedA.stepAttemptId, 'attemptA id')))
              .limit(1)
          )
        )

        expect(attemptA?.launchJson?.prompt).not.toContain(secretValue)
        expect(attemptA?.launchJson?.prompt).toContain(`[Secret ${secretName}]`)

        const [rawRunA] = yield* run(
          withDb(database => database.select().from(runs).where(eq(runs.id, admittedA.id)).limit(1))
        )

        const redactA = yield* secretStore.redactor(admittedA.id)

        const lookupA = yield* run(
          withDb(database =>
            classificationInput(database, requireValue(rawRunA, 'rawRunA'), classifier, { now, redact: redactA })
          )
        )

        expect(lookupA.inputHash).toBe(classifiedA.inputHash)

        // Case (b): SecretStore IS in call-time runtime fiber context (must NOT throw Run not found on uncommitted row).
        taskNumber += 1
        const taskBId = createId()

        yield* run(
          withDb(database =>
            seedTask(database, {
              id: taskBId,
              workspaceId,
              teamId,
              key: 'RC',
              number: taskNumber,
              title: `Secret admit task B ${createId().slice(0, 6)}`,
              description: `Also contains secret ${secretValue}`
            })
          )
        )

        const admittedB = yield* programs
          .admit({
            workspaceId,
            teamId,
            loop: loopSlug,
            input: {},
            actor: { actorType: 'human', actorId: userId },
            requestedByUserId: userId,
            taskId: taskBId
          })
          .pipe(Effect.provideService(SecretStore, secretStore))

        const [rowB] = (yield* readClassificationsForRun(admittedB.id)).filter(
          row => row.classifierId === classifier.id
        )

        const classifiedB = requireValue(rowB, 'rowB classification')

        const [attemptB] = yield* run(
          withDb(database =>
            database
              .select()
              .from(stepAttempts)
              .where(eq(stepAttempts.id, requireValue(classifiedB.stepAttemptId, 'attemptB id')))
              .limit(1)
          )
        )

        expect(attemptB?.launchJson?.prompt).not.toContain(secretValue)
        expect(attemptB?.launchJson?.prompt).toContain(`[Secret ${secretName}]`)
      })
  )

  it.effect(
    'reuses work.diff.excerpt classification on an empty commit / unchanged diff and updates headSha for Step-start lookup',
    () =>
      Effect.gen(function* () {
        const slug = `empty-commit-${createId().slice(0, 6)}`

        const { classifier: excerptClf } = yield* makeLoopWithTagClassifier({
          slug,
          mode: 'live',
          inputs: ['task.title', 'work.diff.excerpt']
        })

        const head1 = '1'.repeat(40)
        const head2 = '2'.repeat(40)

        const { run: targetRun } = yield* createTaskWithRun({
          title: `Empty commit task ${createId().slice(0, 6)}`,
          headRevision: head1
        })

        yield* run(
          withDb(db =>
            db.insert(repoBindings).values({
              id: `${id}-empty-repo-${targetRun.id}`,
              workspaceId,
              teamId,
              provider: 'gitlab',
              host: 'gitlab.com',
              owner: 'acme',
              name: `empty-${targetRun.id.slice(0, 8)}`,
              defaultTargetBranch: 'master',
              createdAt: now,
              updatedAt: now
            })
          )
        )

        yield* run(
          withDb(db =>
            db
              .update(runs)
              .set({ repoBindingId: `${id}-empty-repo-${targetRun.id}` })
              .where(eq(runs.id, targetRun.id))
          )
        )

        const forges = {
          changeRequests: () =>
            Effect.succeed({
              diffPatches: () =>
                Effect.succeed({
                  baseSha: '0'.repeat(40),
                  truncated: false,
                  files: [
                    {
                      path: 'src/unchanged.ts',
                      added: 1,
                      removed: 0,
                      patch: '@@ -1 +1 @@\n+export const same = true\n'
                    }
                  ]
                })
            })
        }

        const first = yield* run(withDb(db => triggerRunClassificationsForRun(db, targetRun.id, { forges, now })))

        const firstResult = requireValue(
          first.find(item => item.classifierId === excerptClf.id),
          'first excerpt trigger'
        )

        expect(firstResult.action).toBe('enqueued')
        expect(firstResult.row?.headSha).toBe(head1)

        const attemptsAfterFirst = (yield* readClassifierAttemptsForRun(targetRun.id)).filter(attempt =>
          attempt.stepKey.startsWith(`classify:${excerptClf.name}:`)
        )

        // Advance headSha with identical diff (empty commit / unchanged diff).
        yield* run(withDb(db => db.update(runs).set({ headRevision: head2 }).where(eq(runs.id, targetRun.id))))

        const second = yield* run(withDb(db => triggerRunClassificationsForRun(db, targetRun.id, { forges, now })))

        const secondResult = requireValue(
          second.find(item => item.classifierId === excerptClf.id),
          'second excerpt trigger'
        )

        expect(secondResult.action).toBe('reused')
        expect(secondResult.row?.id).toBe(firstResult.row?.id)
        expect(secondResult.row?.headSha).toBe(head2)

        const attemptsAfterSecond = (yield* readClassifierAttemptsForRun(targetRun.id)).filter(attempt =>
          attempt.stepKey.startsWith(`classify:${excerptClf.name}:`)
        )

        expect(attemptsAfterSecond.map(attempt => attempt.id)).toEqual(attemptsAfterFirst.map(attempt => attempt.id))

        const [rawRun] = yield* run(withDb(db => db.select().from(runs).where(eq(runs.id, targetRun.id)).limit(1)))
        const runRow = requireValue(rawRun, 'empty commit run')
        const lookup = yield* run(withDb(db => classificationInput(db, runRow, excerptClf, { now })))

        const atNewHead = yield* run(
          withDb(db =>
            readRunClassificationForStep(db, {
              runId: runRow.id,
              classifierId: excerptClf.id,
              classifierRevision: excerptClf.revision,
              inputHash: lookup.inputHash,
              baseInputHash: lookup.baseInputHash,
              headSha: head2,
              usesDiffExcerpt: true
            })
          )
        )

        expect(atNewHead?.id).toBe(firstResult.row?.id)

        const atOldHead = yield* run(
          withDb(db =>
            readRunClassificationForStep(db, {
              runId: runRow.id,
              classifierId: excerptClf.id,
              classifierRevision: excerptClf.revision,
              inputHash: lookup.inputHash,
              baseInputHash: lookup.baseInputHash,
              headSha: head1,
              usesDiffExcerpt: true
            })
          )
        )

        expect(atOldHead).toBeUndefined()
      })
  )

  it.effect(
    'ignores settlement when stepAttemptId is null and excludes failed classifier Steps from failedStepsOf',
    () =>
      Effect.gen(function* () {
        const slug = `guards-${createId().slice(0, 6)}`
        const { classifier } = yield* makeLoopWithTagClassifier({ slug, mode: 'live' })
        const { run: targetRun } = yield* createTaskWithRun({ title: `Guard task ${createId().slice(0, 6)}` })

        const [pendingRow] = (yield* readClassificationsForRun(targetRun.id)).filter(
          row => row.classifierId === classifier.id
        )

        const row = requireValue(pendingRow, 'pending guard row')

        const [attempt] = (yield* readClassifierAttemptsForRun(targetRun.id)).filter(
          found => found.id === row.stepAttemptId
        )

        const classifierAttemptRow = requireValue(attempt, 'guard classifier attempt')

        // MINOR 3: null stepAttemptId on a pending row must reject settlement.
        yield* run(
          withDb(db =>
            db.update(runClassifications).set({ stepAttemptId: null }).where(eq(runClassifications.id, row.id))
          )
        )
        yield* settleAttempt(classifierAttemptRow, {
          status: 'completed',
          output: { tag: 'low', reason: 'Should be ignored while stepAttemptId is null.' }
        })

        const [afterNull] = (yield* readClassificationsForRun(targetRun.id)).filter(found => found.id === row.id)

        expect(afterNull?.status).toBe('pending')

        // Restore stepAttemptId and fail the classifier Step; failedStepsOf must exclude it.
        yield* run(
          withDb(db =>
            db
              .update(runClassifications)
              .set({ stepAttemptId: classifierAttemptRow.id })
              .where(eq(runClassifications.id, row.id))
          )
        )
        yield* settleAttempt(classifierAttemptRow, {
          status: 'failed',
          reason: 'Background classifier failed'
        })
        yield* run(
          withDb(db =>
            db
              .update(stepAttempts)
              .set({ status: 'failed', completedAt: now })
              .where(eq(stepAttempts.id, classifierAttemptRow.id))
          )
        )

        // Insert a regular failed Step attempt alongside the failed classifier attempt so the assertion is non-vacuous.
        const regularStepAttemptId = createId()

        yield* run(
          withDb(db =>
            db.insert(stepAttempts).values({
              id: regularStepAttemptId,
              workspaceId,
              runId: targetRun.id,
              stepKey: 'implement',
              sequence: 1,
              required: true,
              outputRejections: 0,
              reviewEvidenceJson: [],
              deferredName: 'agent_work/implement',
              attempt: 1,
              status: 'failed',
              inputManifestJson: { manifestVersion: 1, assembledAt: now.toISOString(), entries: [] },
              executionJson: { agent: { id: 'implement' }, metadata: {} },
              failureSummary: 'Implement failed',
              createdAt: now,
              completedAt: now,
              updatedAt: now
            })
          )
        )

        const completedAt = toDate(now.getTime() + 1_000)

        yield* run(
          withDb(db => db.update(runs).set({ status: 'completed', completedAt }).where(eq(runs.id, targetRun.id)))
        )

        const [completedRun] = yield* run(
          withDb(db => db.select().from(runs).where(eq(runs.id, targetRun.id)).limit(1))
        )

        const failedSteps = yield* run(
          withDb(db => failedStepsOf(db, requireValue(completedRun, 'completed guard run')))
        )

        expect(failedSteps.map(step => step.step)).toEqual(['agent_work/implement'])
      })
  )
})
