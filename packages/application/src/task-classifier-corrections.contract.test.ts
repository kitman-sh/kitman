import { beforeAll, expect, it } from '@effect/vitest'
import { createId, type ClassifierTag } from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { encodeUnknownJsonStringSync } from '@kitman/core/json'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  agentHosts,
  agents,
  kitBundles,
  kits,
  kitVersions,
  members,
  organizations,
  runClassifications,
  runnerReplicas,
  runners,
  runs,
  stepAttempts,
  taskClassifierCorrections,
  tasks,
  teamMembers,
  teams,
  users,
  workUnits
} from '@kitman/db'
import { seedTask, seedTeam } from '@kitman/db/test-tasks'
import { and, eq, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import { readAgentResolveTask, resolveAgentDryRun } from './agent-resolve'
import { createAgentRule } from './agent-rule'
import { createClassifier, deleteClassifier, updateClassifier } from './classifier'
import { KitmanDb } from './db'
import { deployedLoop } from './deployed-loop.test-support'
import { ApplicationError } from './errors'
import { ProgramRunStore } from './program-run.store'
import { contract, createProgramRunHarness, withDb } from './program-run.store.test-support'
import { triggerRunClassificationsForRun } from './run-classifications'
import { correctTaskClassifierTags, readTaskCorrectionHistory } from './task-classifier-corrections'
import { readTaskClassifierTags } from './task-classifier-tags'

const { id, workspaceId, teamId, run } = createProgramRunHarness('task-clf-corr')

const userId = `${id}-user`

const outsiderId = `${id}-outsider`

const now = toDate(wallClockMillis())

let taskNumber = 0

const requireValue = <T>(value: T | undefined | null, label: string): T => {
  if (value === undefined || value === null) throw new Error(`Expected ${label} to be defined`)

  return value
}

const seedTaskRow = (targetTeamId: string, teamKey: string, plannedPaths: readonly string[] = []) => {
  taskNumber += 1
  const taskId = createId()

  return Effect.gen(function* () {
    yield* run(
      withDb(db =>
        seedTask(db, {
          id: taskId,
          workspaceId,
          teamId: targetTeamId,
          number: taskNumber,
          key: teamKey,
          title: `Task ${teamKey}-${taskNumber}`,
          ...(plannedPaths.length === 0 ? undefined : { plannedPaths: [...plannedPaths] })
        })
      )
    )

    const [row] = yield* run(withDb(db => db.select().from(tasks).where(eq(tasks.id, taskId)).limit(1)))

    return requireValue(row, `task ${teamKey}-${taskNumber}`)
  })
}

const seedRunForTask = (input: {
  readonly taskId: string
  readonly runTeamId: string
  readonly headRevision: string | null
}) => {
  const runId = `${id}-run-${createId().slice(-8)}`
  const loopId = `${id}-loop`
  const kitId = `${id}-kit`
  const versionId = `${id}-kv`
  const digest = digestSha256(`${id}-kit-1`, 'hex')

  return Effect.gen(function* () {
    yield* run(
      withDb(db =>
        Effect.gen(function* () {
          yield* db
            .insert(kitBundles)
            .values({ digest, bundle: Buffer.from('fixture-bundle') })
            .onConflictDoNothing()

          yield* db
            .insert(kits)
            .values({ id: kitId, workspaceId, layer: 'workspace', name: kitId })
            .onConflictDoNothing()

          yield* db
            .insert(kitVersions)
            .values({
              id: versionId,
              kitId,
              number: 1,
              bundleDigest: digest,
              declarationsJson: { loops: [], agents: {} },
              protocolVersion: 1,
              clean: true,
              deployedByActorType: 'human',
              deployedByActorId: userId,
              deployedAt: now,
              status: 'current'
            })
            .onConflictDoNothing()
        })
      )
    )

    yield* run(
      withDb(db =>
        db.insert(runs).values({
          id: runId,
          workspaceId,
          teamId: input.runTeamId,
          taskId: input.taskId,
          loopId,
          kitVersionId: versionId,
          kitBundleDigest: digest,
          headRevision: input.headRevision,
          resourceVersion: 1,
          claimable: false,
          resumeRequested: false,
          attempt: 1,
          subscriptionsBlocked: false,
          status: 'running',
          inputJson: {},
          stateJson: { stepStates: [], resultMetadata: {} },
          triggerJson: {
            event: 'manual',
            eventId: runId,
            occurredAt: now.toISOString(),
            metadata: { requestedByUserId: userId }
          },
          createdAt: now,
          updatedAt: now
        })
      )
    )

    return runId
  })
}

const startPlannerStep = (admittedRun: { readonly id: string }) =>
  Effect.gen(function* () {
    const [orchUnit] = yield* run(
      withDb(db =>
        db
          .select()
          .from(workUnits)
          .where(and(eq(workUnits.runId, admittedRun.id), sql`${workUnits.kind} = 'orchestration'`))
          .limit(1)
      )
    )

    const unit = requireValue(orchUnit, 'orchestration work unit')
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
          .where(eq(workUnits.id, unit.id))
      )
    )

    const started = yield* run(
      Effect.flatMap(ProgramRunStore, store =>
        store.startAgentStep(
          {
            workUnitId: unit.id,
            leaseOwnerId: runnerId,
            runnerReplicaId: replicaId,
            leaseId,
            attempt: unit.leaseAttempt,
            fencingToken,
            capacitySlot
          },
          {
            step: `plan-${createId().slice(-8)}`,
            deferredName: `step/plan-${createId().slice(-8)}`,
            role: 'planner',
            agentId: 'planner',
            prompt: 'Plan this task.',
            outputSchema: { type: 'object' }
          }
        )
      )
    )

    const [attempt] = yield* run(
      withDb(db => db.select().from(stepAttempts).where(eq(stepAttempts.id, started.stepAttemptId)).limit(1))
    )

    return requireValue(attempt, 'planner step attempt')
  })

contract('task classifier corrections and tags (KIT-830)', () => {
  const areaTags: readonly ClassifierTag[] = [
    { name: 'frontend', description: 'Web UI' },
    { name: 'backend', description: 'API and DB' },
    { name: 'design', description: 'Design work' }
  ]

  let areaClassifierId = ''
  const privateTeamId = `${id}-priv-team`
  const loopSlug = `${id}-build-ac1`

  beforeAll(() =>
    Effect.runPromise(
      Effect.gen(function* () {
        yield* run(
          withDb(db =>
            Effect.gen(function* () {
              yield* db
                .insert(organizations)
                .values({ id: workspaceId, name: workspaceId, slug: workspaceId, createdAt: now })
                .onConflictDoNothing()

              yield* db
                .insert(users)
                .values([
                  {
                    id: userId,
                    name: 'Ada',
                    email: `${userId}@example.test`,
                    emailVerified: true,
                    createdAt: now,
                    updatedAt: now
                  },
                  {
                    id: outsiderId,
                    name: 'Bo',
                    email: `${outsiderId}@example.test`,
                    emailVerified: true,
                    createdAt: now,
                    updatedAt: now
                  }
                ])
                .onConflictDoNothing()

              yield* db
                .insert(members)
                .values([
                  { id: createId(), organizationId: workspaceId, userId, role: 'owner', createdAt: now },
                  { id: createId(), organizationId: workspaceId, userId: outsiderId, role: 'member', createdAt: now }
                ])
                .onConflictDoNothing()

              yield* seedTeam(db, { workspaceId, teamId: privateTeamId, key: 'PRV', name: 'Private Team' })
              yield* db.update(teams).set({ visibility: 'private' }).where(eq(teams.id, privateTeamId))
              yield* db
                .insert(teamMembers)
                .values({ id: createId(), teamId: privateTeamId, userId, createdAt: now })
                .onConflictDoNothing()

              const hostId = `${id}-host`
              const runnerId = `${id}-orch-runner`
              const agentIdentityId = `${runnerId}-agent`

              yield* db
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

              yield* db
                .insert(agents)
                .values({
                  id: agentIdentityId,
                  name: runnerId,
                  hostId,
                  mode: 'autonomous',
                  publicKey: '{}',
                  metadata: encodeUnknownJsonStringSync({ workspaceId, runnerId }),
                  createdAt: now,
                  updatedAt: now
                })
                .onConflictDoNothing()

              yield* db
                .insert(runners)
                .values({
                  id: runnerId,
                  workspaceId,
                  agentIdentityId,
                  scopeKind: 'workspace',
                  teamAccessMode: 'all',
                  name: runnerId,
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
                    toollessHarnesses: ['claude']
                  },
                  lastHeartbeatAt: now,
                  createdAt: now,
                  updatedAt: now
                })
                .onConflictDoNothing()

              yield* db
                .insert(runnerReplicas)
                .values({
                  id: `${runnerId}-replica`,
                  runnerId,
                  workspaceId,
                  name: runnerId,
                  status: 'active',
                  healthStatus: 'healthy',
                  drainState: 'accepting',
                  capacityJson: {},
                  lastHeartbeatAt: now,
                  createdAt: now,
                  updatedAt: now
                })
                .onConflictDoNothing()
            })
          )
        )

        yield* run(
          deployedLoop({
            workspaceId,
            digest: digestSha256(loopSlug, 'hex'),
            loopSlug,
            manifest: {
              id: loopSlug,
              capabilities: ['agent_work'],
              checkout: 'none'
            },
            bundle: 'ac1-loop',
            agents: {
              planner: {
                role: 'planner',
                harness: 'claude',
                model: 'sonnet',
                effort: 'medium'
              }
            }
          })
        )

        const created = yield* run(
          Effect.flatMap(KitmanDb, db =>
            createClassifier(
              db,
              { workspaceId },
              {
                name: 'area',
                description: 'Engineering area',
                cardinality: 'one',
                tags: areaTags,
                stages: [
                  { kind: 'human' },
                  {
                    kind: 'static',
                    entries: [{ when: { fact: 'work.paths.planned', matchesAny: ['apps/api/**'] }, tags: ['backend'] }]
                  },
                  { kind: 'model', mode: 'live', inputs: ['task.title'] }
                ],
                userId
              }
            )
          )
        )

        areaClassifierId = created.id

        yield* run(
          Effect.flatMap(KitmanDb, db =>
            createAgentRule(
              db,
              { workspaceId },
              {
                match: {
                  role: 'planner',
                  facts: { fact: 'tag.area', in: ['design', 'backend'] }
                },
                set: { effort: 'high' },
                userId
              }
            )
          )
        )
      })
    )
  )

  it.live(
    'AC1: correcting a Task to area=design makes its next Step Choice Record show human/design, and clearing returns to static',
    () =>
      Effect.gen(function* () {
        const taskRow = yield* seedTaskRow(teamId, 'OPN', ['apps/api/src/routes/index.ts'])

        const admitted = yield* run(
          Effect.flatMap(ProgramRunStore, store =>
            store.admit({
              workspaceId,
              teamId,
              loop: loopSlug,
              input: {},
              actor: { actorType: 'human', actorId: userId },
              requestedByUserId: userId,
              taskId: taskRow.id
            })
          )
        )

        // Correct the Task to area=design.
        const corrected = yield* run(
          Effect.flatMap(KitmanDb, db =>
            correctTaskClassifierTags(db, {
              workspaceId,
              taskId: taskRow.id,
              teamId: taskRow.teamId,
              classifierName: 'area',
              tags: ['design'],
              by: userId
            })
          )
        )

        expect(corrected.tags).toEqual(['design'])
        expect(corrected.revision).toBe(1)

        // Next Step Choice Record shows stage `human` with tag `design`.
        const correctedAttempt = yield* startPlannerStep(admitted)

        const correctedClassifier = correctedAttempt.choiceRecordJson?.classifiers?.find(
          entry => entry.classifierId === areaClassifierId
        )

        expect(correctedClassifier?.stage).toBe('human')
        expect(correctedClassifier?.tags).toEqual(['design'])
        expect(correctedClassifier?.reasons.some(reason => reason.code === 'correction_matched')).toBe(true)

        // Admission precheck also respects the valid human correction (skips model stage).
        const precheckCorrected = yield* run(
          Effect.flatMap(KitmanDb, db => triggerRunClassificationsForRun(db, admitted.id))
        )

        expect(precheckCorrected.find(entry => entry.classifierId === areaClassifierId)?.action).toBe('skipped_decided')

        // Dry-run Try it also reads the human correction.
        const resolveTask = yield* run(
          withDb(db => readAgentResolveTask(db, workspaceId, taskRow.id, { person: userId }))
        )

        const dryRunCorrected = yield* run(
          withDb(db =>
            resolveAgentDryRun(db, {
              workspaceId,
              teamId,
              agent: 'planner',
              loop: loopSlug,
              role: 'planner',
              task: resolveTask
            })
          )
        )

        expect(dryRunCorrected.classifiers.find(entry => entry.name === 'area')?.stage).toBe('human')
        expect(dryRunCorrected.classifiers.find(entry => entry.name === 'area')?.tags).toEqual(['design'])

        // Clear the correction: next Step falls back to `static` (`backend` from work.paths.planned).
        const cleared = yield* run(
          Effect.flatMap(KitmanDb, db =>
            correctTaskClassifierTags(db, {
              workspaceId,
              taskId: taskRow.id,
              teamId: taskRow.teamId,
              classifierName: 'area',
              tags: null,
              by: userId
            })
          )
        )

        expect(cleared.tags).toBeNull()
        expect(cleared.revision).toBe(2)

        // Full append-only history is preserved.
        const history = yield* run(withDb(db => readTaskCorrectionHistory(db, taskRow.id, areaClassifierId)))

        expect(history.map(entry => ({ revision: entry.revision, tags: entry.tags }))).toEqual([
          { revision: 2, tags: null },
          { revision: 1, tags: ['design'] }
        ])

        const clearedAttempt = yield* startPlannerStep(admitted)

        const clearedClassifier = clearedAttempt.choiceRecordJson?.classifiers?.find(
          entry => entry.classifierId === areaClassifierId
        )

        expect(clearedClassifier?.stage).toBe('static')
        expect(clearedClassifier?.tags).toEqual(['backend'])
      })
  )

  it.live(
    'AC2: refuses invalid corrections and marks corrections outdated after a Classifier edit removes the tag',
    () =>
      Effect.gen(function* () {
        const taskRow = yield* seedTaskRow(teamId, 'OPN', ['apps/api/src/index.ts'])

        const outsideErr = yield* run(
          Effect.flatMap(KitmanDb, db =>
            correctTaskClassifierTags(db, {
              workspaceId,
              taskId: taskRow.id,
              teamId: taskRow.teamId,
              classifierName: 'area',
              tags: ['mobile'],
              by: userId
            })
          ).pipe(Effect.flip)
        )

        expect(outsideErr).toBeInstanceOf(ApplicationError)

        if (outsideErr instanceof ApplicationError) {
          expect(outsideErr.code).toBe('classifier_correction_invalid')
        }

        const twoTagErr = yield* run(
          Effect.flatMap(KitmanDb, db =>
            correctTaskClassifierTags(db, {
              workspaceId,
              taskId: taskRow.id,
              teamId: taskRow.teamId,
              classifierName: 'area',
              tags: ['frontend', 'backend'],
              by: userId
            })
          ).pipe(Effect.flip)
        )

        expect(twoTagErr).toBeInstanceOf(ApplicationError)

        if (twoTagErr instanceof ApplicationError) {
          expect(twoTagErr.code).toBe('classifier_correction_invalid')
        }

        // Save a separate Classifier we can edit to remove the corrected tag.
        const scoped = yield* run(
          Effect.flatMap(KitmanDb, db =>
            createClassifier(
              db,
              { workspaceId },
              {
                name: 'surface',
                description: 'Product surface',
                cardinality: 'one',
                tags: [
                  { name: 'web', description: 'Web' },
                  { name: 'cli', description: 'CLI' }
                ],
                stages: [
                  { kind: 'human' },
                  {
                    kind: 'static',
                    entries: [{ when: { fact: 'work.paths.planned', matchesAny: ['apps/api/**'] }, tags: ['web'] }]
                  }
                ],
                userId
              }
            )
          )
        )

        yield* run(
          Effect.flatMap(KitmanDb, db =>
            correctTaskClassifierTags(db, {
              workspaceId,
              taskId: taskRow.id,
              teamId: taskRow.teamId,
              classifierName: 'surface',
              tags: ['cli'],
              by: userId
            })
          )
        )

        // Remove tag `cli` from `surface`.
        yield* run(
          Effect.flatMap(KitmanDb, db =>
            updateClassifier(db, { workspaceId }, 'surface', {
              tags: [{ name: 'web', description: 'Web only' }],
              userId
            })
          )
        )

        // Correction is kept (not deleted), marked `outdated`, and human stage ignores it.
        const rows = yield* run(
          withDb(db =>
            db
              .select()
              .from(taskClassifierCorrections)
              .where(
                and(
                  eq(taskClassifierCorrections.taskId, taskRow.id),
                  eq(taskClassifierCorrections.classifierId, scoped.id)
                )
              )
          )
        )

        expect(rows).toHaveLength(1)

        const view = yield* run(
          withDb(db =>
            readTaskClassifierTags(db, taskRow, {
              reader: { person: userId },
              canCorrect: true,
              canReadForgeContent: () => Effect.succeed(true)
            })
          )
        )

        const entry = requireValue(
          view.items.find(item => item.classifier.name === 'surface'),
          'surface entry'
        )

        expect(entry.correction?.outdated).toBe(true)
        expect(entry.correction?.tags).toEqual(['cli'])
        expect(entry.human.outdated).toBe(true)
        expect(entry.human.source).toBe('none')
        expect(entry.stage).toBe('static')
        expect(entry.tags).toEqual(['web'])
      })
  )

  it.live(
    'AC3: marks model result stale after head moved, excludes unreadable private Runs, and redacts excerpt-derived fields without ForgeContentAccess',
    () =>
      Effect.gen(function* () {
        const taskRow = yield* seedTaskRow(teamId, 'OPN')

        const readableRunId = yield* seedRunForTask({
          taskId: taskRow.id,
          runTeamId: teamId,
          headRevision: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
        })

        const privateRunId = yield* seedRunForTask({
          taskId: taskRow.id,
          runTeamId: privateTeamId,
          headRevision: 'cccccccccccccccccccccccccccccccccccccccc'
        })

        const olderAt = toDate(now.getTime() - 10_000)
        const newerAt = toDate(now.getTime() - 1_000)

        yield* run(
          withDb(db =>
            db.insert(runClassifications).values([
              {
                id: createId(),
                workspaceId,
                runId: readableRunId,
                classifierId: areaClassifierId,
                classifierName: 'area',
                classifierRevision: 1,
                inputHash: 'hash-readable',
                headSha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
                excerpt: 'included',
                mode: 'live',
                status: 'unknown',
                unknownReason: 'unsure',
                reason: 'Diff touches secret/internal/file.ts',
                tentativeTagsJson: ['frontend'],
                model: 'claude/haiku',
                at: olderAt,
                createdAt: olderAt,
                updatedAt: olderAt
              },
              {
                id: createId(),
                workspaceId,
                runId: privateRunId,
                classifierId: areaClassifierId,
                classifierName: 'area',
                classifierRevision: 1,
                inputHash: 'hash-private',
                headSha: 'cccccccccccccccccccccccccccccccccccccccc',
                excerpt: 'none',
                mode: 'live',
                status: 'tags',
                tagsJson: ['design'],
                reason: 'Private run reason',
                at: newerAt,
                createdAt: newerAt,
                updatedAt: newerAt
              }
            ])
          )
        )

        // Outsider CANNOT read privateRunId, CAN read readableRunId, and lacks ForgeContentAccess.
        const outsiderView = yield* run(
          withDb(db =>
            readTaskClassifierTags(db, taskRow, {
              reader: { person: outsiderId },
              canCorrect: true,
              canReadForgeContent: () => Effect.succeed(false)
            })
          )
        )

        const outsiderArea = requireValue(
          outsiderView.items.find(item => item.classifier.name === 'area'),
          'area entry for outsider'
        )

        // Private Run result is excluded; readable Run result is returned and marked stale (head moved aaa -> bbb).
        expect(outsiderArea.model?.runId).toBe(readableRunId)
        expect(outsiderArea.model?.stale).toBe(true)
        expect(outsiderArea.model?.redacted).toBe(true)
        expect(outsiderArea.model?.reason).toBeUndefined()
        expect(outsiderArea.model?.tentativeTags).toBeUndefined()
        expect(outsiderArea.tentativeTags).toBeUndefined()
        expect(encodeUnknownJsonStringSync(outsiderArea)).not.toContain('secret/internal/file.ts')

        // Reader with ForgeContentAccess sees excerpt-derived reason and tentativeTags.
        const readableView = yield* run(
          withDb(db =>
            readTaskClassifierTags(db, taskRow, {
              reader: { person: outsiderId },
              canCorrect: true,
              canReadForgeContent: () => Effect.succeed(true)
            })
          )
        )

        const readableArea = requireValue(
          readableView.items.find(item => item.classifier.name === 'area'),
          'area entry with forge content access'
        )

        expect(readableArea.model?.redacted).toBeUndefined()
        expect(readableArea.model?.reason).toBe('Diff touches secret/internal/file.ts')
        expect(readableArea.model?.tentativeTags).toEqual(['frontend'])
        expect(readableArea.tentativeTags).toEqual(['frontend'])

        // Private Team member sees the newer private Run result instead.
        const memberView = yield* run(
          withDb(db =>
            readTaskClassifierTags(db, taskRow, {
              reader: { person: userId },
              canCorrect: true,
              canReadForgeContent: () => Effect.succeed(true)
            })
          )
        )

        const memberArea = requireValue(
          memberView.items.find(item => item.classifier.name === 'area'),
          'area entry for private team member'
        )

        expect(memberArea.model?.runId).toBe(privateRunId)
        expect(memberArea.model?.stale).toBe(false)
        expect(memberArea.model?.tags).toEqual(['design'])
      })
  )

  it.live(
    'redacts excerpt-derived tags, tentativeTags, reason, and derived reasons for non-stale and malformed status=tags rows without ForgeContentAccess',
    () =>
      Effect.gen(function* () {
        const taskRow = yield* seedTaskRow(teamId, 'OPN')

        const runId = yield* seedRunForTask({
          taskId: taskRow.id,
          runTeamId: teamId,
          headRevision: 'dddddddddddddddddddddddddddddddddddddddd'
        })

        yield* run(
          withDb(db =>
            db.insert(runClassifications).values({
              id: createId(),
              workspaceId,
              runId,
              classifierId: areaClassifierId,
              classifierName: 'area',
              classifierRevision: 1,
              inputHash: 'hash-excerpt-tags-non-stale',
              headSha: 'dddddddddddddddddddddddddddddddddddddddd',
              excerpt: 'included',
              mode: 'live',
              status: 'tags',
              tagsJson: ['design'],
              reason: 'Diff adds Figma tokens',
              model: 'claude/haiku',
              at: now,
              createdAt: now,
              updatedAt: now
            })
          )
        )

        const withoutAccess = yield* run(
          withDb(db =>
            readTaskClassifierTags(db, taskRow, {
              reader: { person: outsiderId },
              canCorrect: true,
              canReadForgeContent: () => Effect.succeed(false)
            })
          )
        )

        const redactedEntry = requireValue(
          withoutAccess.items.find(item => item.classifier.name === 'area'),
          'redacted area entry'
        )

        expect(redactedEntry.model?.redacted).toBe(true)
        expect(redactedEntry.model?.stale).toBe(false)
        expect(redactedEntry.model?.tags).toBeUndefined()
        expect(redactedEntry.model?.reason).toBeUndefined()
        expect(redactedEntry.model?.tentativeTags).toBeUndefined()
        expect(redactedEntry.tentativeTags).toBeUndefined()
        expect(redactedEntry.stage).toBeUndefined()
        expect(redactedEntry.tags).toBe('unknown')
        expect(redactedEntry.reasons.some(reason => reason.stage === 'model')).toBe(false)
        expect(encodeUnknownJsonStringSync(redactedEntry)).not.toContain('Figma tokens')

        // Caller WITH ForgeContentAccess sees the full tags, reason, and model decision.
        const withAccess = yield* run(
          withDb(db =>
            readTaskClassifierTags(db, taskRow, {
              reader: { person: outsiderId },
              canCorrect: true,
              canReadForgeContent: () => Effect.succeed(true)
            })
          )
        )

        const visibleEntry = requireValue(
          withAccess.items.find(item => item.classifier.name === 'area'),
          'visible area entry'
        )

        expect(visibleEntry.model?.redacted).toBeUndefined()
        expect(visibleEntry.model?.tags).toEqual(['design'])
        expect(visibleEntry.model?.reason).toBe('Diff adds Figma tokens')
        expect(visibleEntry.stage).toBe('model')
        expect(visibleEntry.tags).toEqual(['design'])

        // Malformed status=tags row (2 tags on cardinality: one) must NOT leak tentativeTags into reasons when redacted.
        const malformedAt = toDate(now.getTime() + 1_000)

        yield* run(
          withDb(db =>
            db.insert(runClassifications).values({
              id: createId(),
              workspaceId,
              runId,
              classifierId: areaClassifierId,
              classifierName: 'area',
              classifierRevision: 1,
              inputHash: 'hash-excerpt-tags-malformed',
              headSha: 'dddddddddddddddddddddddddddddddddddddddd',
              excerpt: 'included',
              mode: 'live',
              status: 'tags',
              tagsJson: ['frontend', 'design'],
              reason: 'Diff touches both UI and Figma',
              model: 'claude/haiku',
              at: malformedAt,
              createdAt: malformedAt,
              updatedAt: malformedAt
            })
          )
        )

        const malformedRedacted = yield* run(
          withDb(db =>
            readTaskClassifierTags(db, taskRow, {
              reader: { person: outsiderId },
              canCorrect: true,
              canReadForgeContent: () => Effect.succeed(false)
            })
          )
        )

        const malformedEntry = requireValue(
          malformedRedacted.items.find(item => item.classifier.name === 'area'),
          'malformed redacted area entry'
        )

        expect(malformedEntry.model?.redacted).toBe(true)
        expect(malformedEntry.model?.tags).toBeUndefined()
        expect(malformedEntry.model?.reason).toBeUndefined()
        expect(malformedEntry.model?.tentativeTags).toBeUndefined()
        expect(malformedEntry.tentativeTags).toBeUndefined()
        expect(malformedEntry.tags).toBe('unknown')
        expect(malformedEntry.reasons.some(reason => reason.stage === 'model')).toBe(false)
      })
  )

  it.live('does not let an in-flight pending model row mask an earlier completed result', () =>
    Effect.gen(function* () {
      const taskRow = yield* seedTaskRow(teamId, 'OPN')

      const runId = yield* seedRunForTask({
        taskId: taskRow.id,
        runTeamId: teamId,
        headRevision: 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee'
      })

      const completedAt = toDate(now.getTime() - 5_000)
      const pendingAt = toDate(now.getTime() + 5_000)

      yield* run(
        withDb(db =>
          db.insert(runClassifications).values([
            {
              id: createId(),
              workspaceId,
              runId,
              classifierId: areaClassifierId,
              classifierName: 'area',
              classifierRevision: 1,
              inputHash: 'hash-completed-before-pending',
              headSha: 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee',
              excerpt: 'none',
              mode: 'live',
              status: 'tags',
              tagsJson: ['backend'],
              reason: 'API handler change',
              model: 'claude/haiku',
              at: completedAt,
              createdAt: completedAt,
              updatedAt: completedAt
            },
            {
              id: createId(),
              workspaceId,
              runId,
              classifierId: areaClassifierId,
              classifierName: 'area',
              classifierRevision: 1,
              inputHash: 'hash-pending-newer',
              headSha: 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee',
              excerpt: 'none',
              mode: 'live',
              status: 'pending',
              at: pendingAt,
              createdAt: pendingAt,
              updatedAt: pendingAt
            }
          ])
        )
      )

      const view = yield* run(
        withDb(db =>
          readTaskClassifierTags(db, taskRow, {
            reader: { person: userId },
            canCorrect: true,
            canReadForgeContent: () => Effect.succeed(true)
          })
        )
      )

      const entry = requireValue(
        view.items.find(item => item.classifier.name === 'area'),
        'area entry with pending row'
      )

      expect(entry.model?.status).toBe('tags')
      expect(entry.model?.tags).toEqual(['backend'])
      expect(entry.stage).toBe('model')
      expect(entry.tags).toEqual(['backend'])
    })
  )

  it.live('marks a multi-tag correction outdated when cardinality narrows from many to one', () =>
    Effect.gen(function* () {
      const taskRow = yield* seedTaskRow(teamId, 'OPN')

      const multi = yield* run(
        Effect.flatMap(KitmanDb, db =>
          createClassifier(
            db,
            { workspaceId },
            {
              name: 'components',
              description: 'Affected components',
              cardinality: 'many',
              tags: [
                { name: 'api', description: 'API' },
                { name: 'web', description: 'Web' },
                { name: 'cli', description: 'CLI' }
              ],
              stages: [{ kind: 'human' }],
              userId
            }
          )
        )
      )

      yield* run(
        Effect.flatMap(KitmanDb, db =>
          correctTaskClassifierTags(db, {
            workspaceId,
            taskId: taskRow.id,
            teamId: taskRow.teamId,
            classifierName: 'components',
            tags: ['api', 'web'],
            by: userId
          })
        )
      )

      yield* run(
        Effect.flatMap(KitmanDb, db =>
          updateClassifier(db, { workspaceId }, 'components', {
            cardinality: 'one',
            userId
          })
        )
      )

      const rows = yield* run(
        withDb(db =>
          db
            .select()
            .from(taskClassifierCorrections)
            .where(
              and(
                eq(taskClassifierCorrections.taskId, taskRow.id),
                eq(taskClassifierCorrections.classifierId, multi.id)
              )
            )
        )
      )

      expect(rows).toHaveLength(1)

      const view = yield* run(
        withDb(db =>
          readTaskClassifierTags(db, taskRow, {
            reader: { person: userId },
            canCorrect: true,
            canReadForgeContent: () => Effect.succeed(true)
          })
        )
      )

      const entry = requireValue(
        view.items.find(item => item.classifier.name === 'components'),
        'components entry'
      )

      expect(entry.correction?.outdated).toBe(true)
      expect(entry.correction?.tags).toEqual(['api', 'web'])
      expect(entry.human.outdated).toBe(true)
      expect(entry.human.source).toBe('none')
      expect(entry.tags).toBe('unknown')
    })
  )

  it.live('isolates corrections across Team-shadows-Workspace Classifiers and restores on unshadowing', () =>
    Effect.gen(function* () {
      const taskRow = yield* seedTaskRow(teamId, 'OPN')

      const wsClassifier = yield* run(
        Effect.flatMap(KitmanDb, db =>
          createClassifier(
            db,
            { workspaceId },
            {
              name: 'shadowed',
              description: 'Workspace classifier',
              cardinality: 'one',
              tags: [
                { name: 'alpha', description: 'Alpha' },
                { name: 'beta', description: 'Beta' }
              ],
              stages: [{ kind: 'human' }],
              userId
            }
          )
        )
      )

      // Correct the Workspace Classifier first.
      yield* run(
        Effect.flatMap(KitmanDb, db =>
          correctTaskClassifierTags(db, {
            workspaceId,
            taskId: taskRow.id,
            teamId: taskRow.teamId,
            classifierName: 'shadowed',
            tags: ['alpha'],
            by: userId
          })
        )
      )

      // Create a Team Classifier with the same name shadowing the Workspace Classifier.
      const teamClassifier = yield* run(
        Effect.flatMap(KitmanDb, db =>
          createClassifier(
            db,
            { workspaceId, teamId },
            {
              name: 'shadowed',
              description: 'Team classifier',
              cardinality: 'one',
              tags: [
                { name: 'alpha', description: 'Alpha' },
                { name: 'beta', description: 'Beta' }
              ],
              stages: [{ kind: 'human' }],
              userId
            }
          )
        )
      )

      const shadowedView = yield* run(
        withDb(db =>
          readTaskClassifierTags(db, taskRow, {
            reader: { person: userId },
            canCorrect: true,
            canReadForgeContent: () => Effect.succeed(true)
          })
        )
      )

      const shadowedEntry = requireValue(
        shadowedView.items.find(item => item.classifier.name === 'shadowed'),
        'shadowed entry while Team shadows Workspace'
      )

      expect(shadowedEntry.classifier.id).toBe(teamClassifier.id)
      expect(shadowedEntry.correction).toBeUndefined()
      expect(shadowedEntry.human.source).toBe('none')
      expect(shadowedEntry.tags).toBe('unknown')

      // Delete the shadowing Team Classifier -> Workspace Classifier and its correction return.
      yield* run(Effect.flatMap(KitmanDb, db => deleteClassifier(db, { workspaceId, teamId }, 'shadowed', { userId })))

      const unshadowedView = yield* run(
        withDb(db =>
          readTaskClassifierTags(db, taskRow, {
            reader: { person: userId },
            canCorrect: true,
            canReadForgeContent: () => Effect.succeed(true)
          })
        )
      )

      const unshadowedEntry = requireValue(
        unshadowedView.items.find(item => item.classifier.name === 'shadowed'),
        'shadowed entry after unshadowing'
      )

      expect(unshadowedEntry.classifier.id).toBe(wsClassifier.id)
      expect(unshadowedEntry.correction?.tags).toEqual(['alpha'])
      expect(unshadowedEntry.human.source).toBe('correction')
      expect(unshadowedEntry.tags).toEqual(['alpha'])
    })
  )
})
