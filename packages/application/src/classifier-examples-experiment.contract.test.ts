import { beforeAll, expect, it } from '@effect/vitest'
import {
  ChoiceRecord,
  classifierAgreementSignalKey,
  createId,
  explainChoiceRecord,
  type Classifier,
  type SimilarResult
} from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { encodeJsonStringSync } from '@kitman/core/json'
import type { JsonObject } from '@kitman/core/runtime-type'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  agentHosts,
  agents,
  classifierModelCache,
  experimentAssignments,
  experiments,
  kitVersions,
  members,
  runClassifications,
  runnerReplicas,
  runners,
  runs,
  signals,
  stepAttempts,
  workUnits,
  users
} from '@kitman/db'
import { seedTask } from '@kitman/db/test-tasks'
import { Notifications } from '@kitman/tasks/application'
import { and, eq, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { createAgentRule, deleteAgentRule } from './agent-rule'
import { classificationInput } from './classification-input'
import { createClassifier } from './classifier'
import {
  createExperiment,
  resolveClassifierNeighbourExamplesArmIn,
  startExperiment,
  stopExperiment
} from './experiment'
import { createModelProfile, deleteModelProfile } from './model-profile'
import { classifierStepSettledIn } from './program-run/classifier-step'
import { admitIn, ProgramRunStore } from './program-run.store'
import { contract, createProgramRunHarness, withDb } from './program-run.store.test-support'
import { triggerRunClassificationsForRun } from './run-classifications'
import { querySignals } from './signals'
import type { SimilarServiceValue } from './similar'
import { taskSimilarIn } from './similar-task'
import { correctTaskClassifierTags } from './task-classifier-corrections'

const { id, workspaceId, teamId, run } = createProgramRunHarness('clf-examples-exp')

const userId = `${id}-user`

const now = toDate(wallClockMillis())

const makeSimilarStub = (
  neighbourTaskId: string,
  neighbourTitle: string,
  onCall?: (taskId: string) => void
): SimilarServiceValue => ({
  find: input => {
    if ('id' in input.to) onCall?.(input.to.id)

    return Effect.succeed({
      items: [
        {
          kind: 'task',
          id: neighbourTaskId,
          title: neighbourTitle,
          owner: { kind: 'team', teamId },
          link: `/work/tasks/${neighbourTaskId}`,
          matchedBy: 'lexical',
          rank: 1
        }
      ],
      mode: 'lexical_only',
      lexicalReason: 'no_embedder',
      pageInfo: { limit: input.limit ?? 20, hasNextPage: false }
    } satisfies SimilarResult)
  },
  recordClick: () => Effect.die('recordClick unused in classifier-examples-experiment test')
})

const decodeChoiceRecord = Schema.decodeUnknownEffect(ChoiceRecord)

const requireDefined = <T>(value: T | null | undefined, label: string): T => {
  if (value === null || value === undefined) throw new Error(`Expected ${label} to be defined`)

  return value
}

const pickTaskIdForArm = (
  experimentId: string,
  arms: readonly [string, string],
  targetArm: string,
  prefix: string
): string => {
  for (let i = 0; i < 10_000; i += 1) {
    const candidate = `${prefix}-${i}`
    const hex = digestSha256(`${experimentId}:task:${candidate}`, 'hex')
    const picked = arms[Number.parseInt(hex.slice(0, 8), 16) % arms.length]

    if (picked === targetArm) return candidate
  }

  throw new Error(`Could not find a taskId hashing to arm "${targetArm}"`)
}

let nextTaskNumber = 500

const declareAgents = (runId: string, includePlanner = false) =>
  run(
    withDb(db =>
      Effect.gen(function* () {
        const [row] = yield* db.select({ kitVersionId: runs.kitVersionId }).from(runs).where(eq(runs.id, runId))

        if (row?.kitVersionId == null) throw new Error('expected run to pin a kitVersionId')

        const classifierEntry: JsonObject = {
          role: 'judge',
          harness: 'claude',
          model: 'haiku',
          effort: 'low',
          toolless: true
        }

        const plannerEntry: JsonObject = {
          role: 'planner',
          harness: 'claude',
          model: 'haiku',
          effort: 'low'
        }

        const entries = includePlanner
          ? { classifier: classifierEntry, planner: plannerEntry }
          : { classifier: classifierEntry }

        yield* db
          .update(kitVersions)
          .set({
            declarationsJson: sql`jsonb_set(${kitVersions.declarationsJson}, '{agents}', coalesce(${kitVersions.declarationsJson} -> 'agents', '{}'::jsonb) || ${encodeJsonStringSync(entries)}::jsonb)`
          })
          .where(eq(kitVersions.id, row.kitVersionId))
      })
    )
  )

const createTaskWithRun = (options: {
  readonly taskId: string
  readonly title: string
  readonly includePlanner?: boolean
  readonly seedNewTask?: boolean
}) =>
  Effect.gen(function* () {
    if (options.seedNewTask !== false) {
      nextTaskNumber += 1

      yield* run(
        withDb(db =>
          seedTask(db, {
            id: options.taskId,
            workspaceId,
            teamId,
            key: 'EXP',
            number: nextTaskNumber,
            title: options.title
          })
        )
      )
    }

    const admitted = yield* run(
      Effect.flatMap(Notifications, notifications =>
        withDb(db =>
          db
            .transaction(tx =>
              admitIn(tx, {
                workspaceId,
                teamId,
                loop: `${id}-hello`,
                input: {},
                taskId: options.taskId,
                actor: { actorType: 'human', actorId: userId },
                requestedByUserId: userId
              })
            )
            .pipe(Effect.provideService(Notifications, notifications))
        )
      )
    )

    yield* declareAgents(admitted.id, options.includePlanner === true)

    const [row] = yield* run(withDb(db => db.select().from(runs).where(eq(runs.id, admitted.id)).limit(1)))

    if (row === undefined) throw new Error('expected admitted run row')

    return row
  })

const withClassifierProfile = (contextWindow: number) =>
  Effect.gen(function* () {
    const profile = (yield* run(
      withDb(db =>
        createModelProfile(
          db,
          { workspaceId },
          {
            name: `exp-clf-win-${createId().slice(0, 6)}`,
            harness: 'claude',
            model: 'haiku',
            contextWindow,
            userId
          }
        )
      )
    )).profile

    const rule = yield* run(
      withDb(db =>
        createAgentRule(
          db,
          { workspaceId },
          {
            match: { agent: 'classifier' },
            set: { candidates: [profile.name] },
            userId
          }
        )
      )
    )

    return {
      profile,
      rule,
      cleanup: () =>
        run(
          withDb(db =>
            Effect.gen(function* () {
              yield* deleteAgentRule(db, { workspaceId }, rule.id, { userId })
              yield* deleteModelProfile(db, { workspaceId }, profile.name, { userId })
            })
          )
        )
    }
  })

const createAreaClassifier = (name: string): Effect.Effect<Classifier, Error> =>
  run(
    withDb(db =>
      createClassifier(
        db,
        { workspaceId },
        {
          name,
          description: 'Area classifier for neighbourExamples experiment',
          cardinality: 'one',
          tags: [
            { name: 'frontend', description: 'UI' },
            { name: 'backend', description: 'API' }
          ],
          stages: [{ kind: 'human' }, { kind: 'model', mode: 'live', inputs: ['task.title'] }],
          userId
        }
      )
    )
  )

contract('Classifier neighbourExamples Experiment (KIT-891)', () => {
  beforeAll(() =>
    Effect.runPromise(
      run(
        withDb(db =>
          Effect.gen(function* () {
            yield* db
              .insert(users)
              .values({ id: userId, name: 'Experiment Tester', email: `${userId}@test.local` })
              .onConflictDoNothing()

            yield* db
              .insert(members)
              .values({ id: `${id}-mem-1`, organizationId: workspaceId, userId, role: 'owner', createdAt: now })
              .onConflictDoNothing()
          })
        )
      )
    )
  )

  it.live(
    'AC1/AC2/AC3: sticky per-Task assignment shapes input, records Choice Record arm, and attaches agreement Signal to arm',
    () =>
      Effect.gen(function* () {
        const windowSetup = yield* withClassifierProfile(4096)
        const classifierName = `area-exp-${createId().slice(0, 6)}`
        const classifier = yield* createAreaClassifier(classifierName)

        const routingRule = yield* run(
          withDb(db =>
            createAgentRule(
              db,
              { workspaceId, teamId },
              {
                match: {
                  agent: 'planner',
                  facts: { fact: `tag.${classifier.name}`, is: 'backend' }
                },
                set: { effort: 'high' },
                userId
              }
            )
          )
        )

        const experiment = yield* run(
          withDb(db =>
            Effect.gen(function* () {
              const created = yield* createExperiment(
                db,
                { workspaceId, teamId },
                {
                  name: 'Classifier neighbourExamples on vs off',
                  match: { agent: 'classifier', exact: true },
                  arms: [
                    { name: 'examples-on', set: { neighbourExamples: 'on' } },
                    { name: 'examples-off', set: { neighbourExamples: 'off' } }
                  ],
                  baseline: 'examples-on',
                  design: 'split',
                  unit: 'task',
                  measure: { signals: ['classifier.agreement'] },
                  userId
                }
              )

              return yield* startExperiment(db, { workspaceId, teamId }, created.id, { userId, now })
            })
          )
        )

        try {
          // Seed a human-tagged neighbour Task sharing a unique lexical token so both
          // the real `taskSimilarIn` (used by `admitIn`/`startAgentStep`) and the stub match it.
          const uniqueToken = `expnbr${createId().slice(0, 8)}`
          const neighbourTaskId = `task-nbr-${createId()}`
          const neighbourTitle = `Refactor ${uniqueToken} API middleware checks`

          nextTaskNumber += 1
          yield* run(
            withDb(db =>
              seedTask(db, {
                id: neighbourTaskId,
                workspaceId,
                teamId,
                key: 'NBR',
                number: nextTaskNumber,
                title: neighbourTitle
              })
            )
          )

          yield* run(
            withDb(db =>
              correctTaskClassifierTags(db, {
                workspaceId,
                taskId: neighbourTaskId,
                teamId,
                classifierName: classifier.name,
                tags: ['backend'],
                by: userId,
                now
              })
            )
          )

          const onTaskId = pickTaskIdForArm(experiment.id, ['examples-on', 'examples-off'], 'examples-on', 'task-on')

          const offTaskId = pickTaskIdForArm(experiment.id, ['examples-on', 'examples-off'], 'examples-off', 'task-off')

          const onRun = yield* createTaskWithRun({
            taskId: onTaskId,
            title: `Add ${uniqueToken} OAuth callback endpoint`,
            includePlanner: true
          })

          const offRun = yield* createTaskWithRun({
            taskId: offTaskId,
            title: `Add ${uniqueToken} OAuth callback endpoint`,
            includePlanner: true
          })

          const similarCalls: string[] = []
          const similar = makeSimilarStub(neighbourTaskId, neighbourTitle, taskId => similarCalls.push(taskId))

          // Direct classificationInput check: same task/run shaped with neighbourExamples false vs true.
          const directOn = yield* run(
            withDb(db => classificationInput(db, offRun, classifier, { now, similar, neighbourExamples: true }))
          )

          const directOff = yield* run(
            withDb(db => classificationInput(db, offRun, classifier, { now, similar, neighbourExamples: false }))
          )

          expect(directOn.exampleIds).toEqual([neighbourTaskId])
          expect(directOn.promptText).toContain('## Examples')
          expect(directOff.exampleIds).toEqual([])
          expect(directOff.promptText).not.toContain('## Examples')
          expect(directOff.inputHash).not.toBe(directOn.inputHash)

          // Clear call log before model-stage trigger tests.
          similarCalls.length = 0

          // AC1: Trigger model-stage classification for both Tasks.
          const [onTrigger] = yield* run(withDb(db => triggerRunClassificationsForRun(db, onRun.id, { now, similar })))

          const [offTrigger] = yield* run(
            withDb(db => triggerRunClassificationsForRun(db, offRun.id, { now, similar }))
          )

          const directRealOn = yield* run(
            withDb(db =>
              db.transaction(tx =>
                classificationInput(tx, onRun, classifier, {
                  now,
                  similar: taskSimilarIn(tx),
                  neighbourExamples: true
                })
              )
            )
          )

          expect(directRealOn.exampleIds).toEqual([neighbourTaskId])
          expect(directRealOn.inputHash).toBe(directOn.inputHash)
          expect(onTrigger?.inputHash).toBe(directOn.inputHash)
          expect(offTrigger?.inputHash).toBe(directOff.inputHash)
          expect(onTrigger?.inputHash).not.toBe(offTrigger?.inputHash)
          // `admitIn` ran before `declareAgents` added `classifier`, so `onRun` initially had no context window
          // and `triggerRunClassificationsForRun` enqueues the shaped `on` input; `offRun` reuses the no-examples row.
          expect(onTrigger?.action).toBe('enqueued')
          expect(offTrigger?.action).toBe('reused')

          const onRow = requireDefined(onTrigger?.row, 'onTrigger.row')
          const offRow = requireDefined(offTrigger?.row, 'offTrigger.row')
          const onStepAttemptId = requireDefined(onRow.stepAttemptId, 'onRow.stepAttemptId')
          const offStepAttemptId = requireDefined(offRow.stepAttemptId, 'offRow.stepAttemptId')

          expect(onTrigger?.inputHash).not.toBe(offTrigger?.inputHash)
          expect(onTrigger?.inputHash).toBe(directOn.inputHash)
          expect(offTrigger?.inputHash).toBe(directOff.inputHash)
          // similar() was called for the `on` Task, NOT for the `off` Task.
          expect(similarCalls).toContain(onTaskId)
          expect(similarCalls).not.toContain(offTaskId)

          // AC1: Sticky assignment persisted per Task.
          const assignments = yield* run(
            withDb(db =>
              db.select().from(experimentAssignments).where(eq(experimentAssignments.experimentId, experiment.id))
            )
          )

          const onAssignment = assignments.find(row => row.unitKey === `task:${onTaskId}`)
          const offAssignment = assignments.find(row => row.unitKey === `task:${offTaskId}`)

          expect(onAssignment?.arm).toBe('examples-on')
          expect(onAssignment?.unit).toBe('task')
          expect(offAssignment?.arm).toBe('examples-off')
          expect(offAssignment?.unit).toBe('task')

          // AC2: Classifier model-stage StepAttempt Choice Records record the assigned arm & shaped prompt.
          const [onClfAttemptRow] = yield* run(
            withDb(db => db.select().from(stepAttempts).where(eq(stepAttempts.id, onStepAttemptId)).limit(1))
          )

          const [offClfAttemptRow] = yield* run(
            withDb(db => db.select().from(stepAttempts).where(eq(stepAttempts.id, offStepAttemptId)).limit(1))
          )

          const onClfAttempt = requireDefined(onClfAttemptRow, 'onClfAttempt')
          const offClfAttempt = requireDefined(offClfAttemptRow, 'offClfAttempt')

          expect(onClfAttempt.launchJson?.prompt).toContain('## Examples')
          expect(onClfAttempt.launchJson?.prompt).toContain(neighbourTitle)
          expect(offClfAttempt.launchJson?.prompt).not.toContain('## Examples')
          expect(offClfAttempt.launchJson?.prompt).not.toContain(neighbourTitle)

          expect(onClfAttempt.launchJson?.arm).toEqual({
            experimentId: experiment.id,
            arm: 'examples-on',
            design: 'split',
            role: 'live_arm'
          })
          expect(offClfAttempt.launchJson?.arm).toEqual({
            experimentId: experiment.id,
            arm: 'examples-off',
            design: 'split',
            role: 'live_arm'
          })

          const onClfChoice = yield* decodeChoiceRecord(onClfAttempt.choiceRecordJson)
          const offClfChoice = yield* decodeChoiceRecord(offClfAttempt.choiceRecordJson)

          expect(onClfChoice.arm).toEqual({
            experimentId: experiment.id,
            arm: 'examples-on',
            design: 'split',
            role: 'live_arm'
          })
          expect(offClfChoice.arm).toEqual({
            experimentId: experiment.id,
            arm: 'examples-off',
            design: 'split',
            role: 'live_arm'
          })

          // AC1 stickiness across a SECOND Run for the SAME `off` Task.
          const offRun2 = yield* createTaskWithRun({
            taskId: offTaskId,
            title: `Add ${uniqueToken} OAuth callback endpoint`,
            seedNewTask: false
          })

          similarCalls.length = 0

          const [offTrigger2] = yield* run(
            withDb(db => triggerRunClassificationsForRun(db, offRun2.id, { now, similar }))
          )

          expect(similarCalls).not.toContain(offTaskId)
          expect(offTrigger2?.inputHash).toBe(offTrigger?.inputHash)

          // Settle both Classifier model-stage StepAttempts with prediction ['backend'].
          const settledAt = toDate(now.getTime() + 1_000)

          yield* run(
            withDb(db =>
              db.transaction(tx =>
                Effect.gen(function* () {
                  yield* classifierStepSettledIn(
                    tx,
                    onClfAttempt,
                    { status: 'completed', output: { tag: 'backend', reason: 'Matches neighbour' } },
                    settledAt
                  )
                  yield* classifierStepSettledIn(
                    tx,
                    offClfAttempt,
                    { status: 'completed', output: { tag: 'backend', reason: 'Inferred from title' } },
                    settledAt
                  )
                })
              )
            )
          )

          // AC2 on consuming StepAttempt Choice Record (`choiceRecord.classifiers[].arm` & `exampleIds`).
          const runnerId = `${id}-runner`
          const replicaId = `${runnerId}-replica`
          const hostId = `${runnerId}-host`
          const agentIdentityId = `${runnerId}-agent`

          yield* run(
            withDb(db =>
              Effect.gen(function* () {
                yield* db
                  .insert(agentHosts)
                  .values({ id: hostId, name: hostId, userId, status: 'active', createdAt: now, updatedAt: now })
                  .onConflictDoNothing()
                yield* db
                  .insert(agents)
                  .values({
                    id: agentIdentityId,
                    name: runnerId,
                    hostId,
                    mode: 'autonomous',
                    publicKey: '{}',
                    metadata: encodeJsonStringSync({ workspaceId, runnerId }),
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
                    scopeTeamId: null,
                    ownerUserId: null,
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
                    id: replicaId,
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

          const startPlannerForRun = (runId: string, label: string) =>
            Effect.gen(function* () {
              const [orchUnit] = yield* run(
                withDb(db =>
                  db
                    .select()
                    .from(workUnits)
                    .where(and(eq(workUnits.runId, runId), sql`${workUnits.kind} = 'orchestration'`))
                    .limit(1)
                )
              )

              if (orchUnit === undefined) throw new Error('expected orchestration work unit')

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

              const started = yield* run(
                Effect.flatMap(ProgramRunStore, store =>
                  store.startAgentStep(
                    {
                      workUnitId: orchUnit.id,
                      leaseOwnerId: runnerId,
                      runnerReplicaId: replicaId,
                      leaseId,
                      attempt: orchUnit.leaseAttempt,
                      fencingToken,
                      capacitySlot
                    },
                    {
                      step: `plan-${label}`,
                      deferredName: `step/plan-${label}`,
                      role: 'planner',
                      agentId: 'planner',
                      prompt: 'Plan.',
                      outputSchema: { type: 'object' }
                    }
                  )
                )
              )

              const [attempt] = yield* run(
                withDb(db => db.select().from(stepAttempts).where(eq(stepAttempts.id, started.stepAttemptId)).limit(1))
              )

              return yield* decodeChoiceRecord(attempt?.choiceRecordJson)
            })

          const onPlannerRecord = yield* startPlannerForRun(onRun.id, `on-${createId().slice(0, 6)}`)
          const offPlannerRecord = yield* startPlannerForRun(offRun.id, `off-${createId().slice(0, 6)}`)

          const onClfEntry = onPlannerRecord.classifiers?.find(entry => entry.classifierId === classifier.id)
          const offClfEntry = offPlannerRecord.classifiers?.find(entry => entry.classifierId === classifier.id)

          expect(onClfEntry?.arm).toEqual({
            experimentId: experiment.id,
            arm: 'examples-on',
            design: 'split',
            role: 'live_arm'
          })
          expect(onClfEntry?.exampleIds).toEqual([neighbourTaskId])
          expect(onClfEntry?.inputHash).toBe(onTrigger?.inputHash)

          expect(offClfEntry?.arm).toEqual({
            experimentId: experiment.id,
            arm: 'examples-off',
            design: 'split',
            role: 'live_arm'
          })
          expect(offClfEntry?.exampleIds).toBeUndefined()
          expect(offClfEntry?.inputHash).toBe(offTrigger?.inputHash)

          const offExplanation = explainChoiceRecord({ record: offPlannerRecord })

          expect(offExplanation.sections.find(section => section.kind === 'classifiers')?.items[0]?.detail).toContain(
            'arm: examples-off'
          )

          // AC3: Human tag corrections attach agreement Signals to each Task's assigned arm.
          const correctedAt = toDate(now.getTime() + 2_000)

          yield* run(
            withDb(db =>
              Effect.gen(function* () {
                // `on` predicted ['backend'], human corrects to ['backend'] -> agrees = true
                yield* correctTaskClassifierTags(db, {
                  workspaceId,
                  taskId: onTaskId,
                  teamId,
                  classifierName: classifier.name,
                  tags: ['backend'],
                  by: userId,
                  now: correctedAt
                })
                // `off` predicted ['backend'], human corrects to ['frontend'] -> agrees = false
                yield* correctTaskClassifierTags(db, {
                  workspaceId,
                  taskId: offTaskId,
                  teamId,
                  classifierName: classifier.name,
                  tags: ['frontend'],
                  by: userId,
                  now: correctedAt
                })
              })
            )
          )

          const modelKey = classifierAgreementSignalKey(classifier.id, 'model')

          const signalRows = yield* run(
            withDb(db =>
              db
                .select()
                .from(signals)
                .where(
                  and(
                    eq(signals.workspaceId, workspaceId),
                    eq(signals.name, 'classifier.agreement'),
                    eq(signals.key, modelKey)
                  )
                )
            )
          )

          const onSignal = signalRows.find(row => row.subjectId === onTaskId)
          const offSignal = signalRows.find(row => row.subjectId === offTaskId)

          expect(onSignal?.valueBoolean).toBe(true)
          expect(onSignal?.attributionJson?.kind).toBe('classifier.agreement')
          expect(
            onSignal?.attributionJson?.kind === 'classifier.agreement'
              ? onSignal.attributionJson.experimentId
              : undefined
          ).toBe(experiment.id)
          expect(
            onSignal?.attributionJson?.kind === 'classifier.agreement' ? onSignal.attributionJson.arm : undefined
          ).toBe('examples-on')

          expect(offSignal?.valueBoolean).toBe(false)
          expect(
            offSignal?.attributionJson?.kind === 'classifier.agreement'
              ? offSignal.attributionJson.experimentId
              : undefined
          ).toBe(experiment.id)
          expect(
            offSignal?.attributionJson?.kind === 'classifier.agreement' ? offSignal.attributionJson.arm : undefined
          ).toBe('examples-off')

          // querySignals groups classifier.agreement by arm cleanly.
          const queried = yield* run(
            withDb(db =>
              querySignals(db, {
                workspaceId,
                since: toDate(now.getTime() - 1_000).toISOString(),
                until: toDate(now.getTime() + 10_000).toISOString(),
                signals: ['classifier.agreement'],
                by: ['classifier', 'stage', 'arm'],
                reader: { person: userId }
              })
            )
          )

          const onGroup = queried.groups.find(
            group =>
              group.key.classifier === classifier.name && group.key.stage === 'model' && group.key.arm === 'examples-on'
          )

          const offGroup = queried.groups.find(
            group =>
              group.key.classifier === classifier.name &&
              group.key.stage === 'model' &&
              group.key.arm === 'examples-off'
          )

          expect(onGroup?.count).toBe(1)
          expect(onGroup?.mean).toBe(1)
          expect(offGroup?.count).toBe(1)
          expect(offGroup?.mean).toBe(0)

          // AC3 fallback: cache-hit row with stepAttemptId = null still attaches agreement Signal to assigned arm.
          const cachedOffTaskId = pickTaskIdForArm(
            experiment.id,
            ['examples-on', 'examples-off'],
            'examples-off',
            'task-cached-off'
          )

          const cachedOffRun = yield* createTaskWithRun({
            taskId: cachedOffTaskId,
            title: `Add ${uniqueToken} OAuth callback endpoint`
          })

          const offInputHash = requireDefined(offTrigger?.inputHash, 'offTrigger.inputHash')

          // Verify cache entry exists for offInputHash (written by classifierStepSettledIn).
          const [cacheEntry] = yield* run(
            withDb(db =>
              db
                .select()
                .from(classifierModelCache)
                .where(
                  and(
                    eq(classifierModelCache.classifierId, classifier.id),
                    eq(classifierModelCache.inputHash, offInputHash)
                  )
                )
                .limit(1)
            )
          )

          expect(cacheEntry).toBeDefined()

          const [cachedTrigger] = yield* run(
            withDb(db => triggerRunClassificationsForRun(db, cachedOffRun.id, { now, similar }))
          )

          // `admitIn` hit the cache for the `off` Task directly, so re-triggering reuses the cached row.
          expect(cachedTrigger?.action === 'cache_hit' || cachedTrigger?.action === 'reused').toBe(true)

          const cachedRowId = requireDefined(cachedTrigger?.row?.id, 'cachedTrigger.row.id')

          const [cachedRow] = yield* run(
            withDb(db => db.select().from(runClassifications).where(eq(runClassifications.id, cachedRowId)).limit(1))
          )

          expect(cachedRow?.stepAttemptId).toBeNull()

          yield* run(
            withDb(db =>
              correctTaskClassifierTags(db, {
                workspaceId,
                taskId: cachedOffTaskId,
                teamId,
                classifierName: classifier.name,
                tags: ['backend'],
                by: userId,
                now: toDate(now.getTime() + 3_000)
              })
            )
          )

          const [cachedSignal] = yield* run(
            withDb(db =>
              db
                .select()
                .from(signals)
                .where(
                  and(
                    eq(signals.workspaceId, workspaceId),
                    eq(signals.subjectId, cachedOffTaskId),
                    eq(signals.name, 'classifier.agreement'),
                    eq(signals.key, modelKey)
                  )
                )
                .limit(1)
            )
          )

          expect(cachedSignal?.valueBoolean).toBe(true)
          expect(
            cachedSignal?.attributionJson?.kind === 'classifier.agreement'
              ? cachedSignal.attributionJson.experimentId
              : undefined
          ).toBe(experiment.id)
          expect(
            cachedSignal?.attributionJson?.kind === 'classifier.agreement'
              ? cachedSignal.attributionJson.arm
              : undefined
          ).toBe('examples-off')
        } finally {
          yield* run(withDb(db => stopExperiment(db, { workspaceId, teamId }, experiment.id, { userId })))
          yield* run(withDb(db => deleteAgentRule(db, { workspaceId, teamId }, routingRule.id, { userId })))
          yield* windowSetup.cleanup()
        }
      })
  )

  it.live(
    'Major #1: stepAttemptId !== null with no arm on choiceRecordJson does NOT fall through to experiment_assignments',
    () =>
      Effect.gen(function* () {
        const classifierName = `area-no-fallthrough-${createId().slice(-6)}`
        const classifier = yield* createAreaClassifier(classifierName)
        const modelKey = classifierAgreementSignalKey(classifier.id, 'model')

        const experiment = yield* run(
          withDb(db =>
            Effect.gen(function* () {
              const created = yield* createExperiment(
                db,
                { workspaceId, teamId },
                {
                  name: 'No fallthrough on non-experiment stepAttempt',
                  match: { agent: 'classifier', exact: true, loop: `${id}-hello` },
                  arms: [
                    { name: 'examples-on', set: { neighbourExamples: 'on' } },
                    { name: 'examples-off', set: { neighbourExamples: 'off' } }
                  ],
                  baseline: 'examples-on',
                  design: 'split',
                  unit: 'task',
                  measure: { signals: ['classifier.agreement'] },
                  userId
                }
              )

              return yield* startExperiment(db, { workspaceId, teamId }, created.id, {
                userId,
                now: toDate(now.getTime() - 10_000)
              })
            })
          )
        )

        try {
          const taskId = `task-no-fallthrough-${createId()}`
          const taskRun = yield* createTaskWithRun({ taskId, title: 'Non-experiment attempt task' })
          const attemptId = `att-no-arm-${createId()}`
          const attemptAt = toDate(now.getTime() + 1_000)

          yield* run(
            withDb(db =>
              Effect.gen(function* () {
                // StepAttempt with a valid ChoiceRecord that has NO `arm`.
                yield* db.insert(stepAttempts).values({
                  id: attemptId,
                  workspaceId,
                  teamId,
                  taskId,
                  runId: taskRun.id,
                  stepKey: `classify-${classifier.name}`,
                  sequence: 1,
                  required: false,
                  attempt: 1,
                  status: 'completed',
                  choiceRecordJson: {
                    version: 1,
                    agent: { id: 'classifier', kit: 'platform', kitVersion: '1', extendsChain: ['classifier'] },
                    candidates: []
                  },
                  launchJson: {
                    role: 'judge',
                    agentId: 'classifier',
                    prompt: 'classify',
                    outputSchema: {}
                  },
                  inputManifestJson: { manifestVersion: 1, assembledAt: attemptAt.toISOString(), entries: [] },
                  executionJson: { metadata: {} },
                  reviewEvidenceJson: [],
                  createdAt: attemptAt,
                  completedAt: attemptAt,
                  updatedAt: attemptAt
                })

                yield* db.insert(runClassifications).values({
                  id: createId(),
                  workspaceId,
                  runId: taskRun.id,
                  classifierId: classifier.id,
                  classifierName: classifier.name,
                  classifierRevision: classifier.revision,
                  inputHash: `hash-${createId()}`,
                  baseInputHash: `base-${createId()}`,
                  headSha: null,
                  excerpt: 'none',
                  mode: 'live',
                  stepAttemptId: attemptId,
                  status: 'tags',
                  tagsJson: ['backend'],
                  unknownReason: null,
                  reason: 'test',
                  tentativeTagsJson: null,
                  model: 'claude/haiku',
                  at: attemptAt,
                  createdAt: attemptAt,
                  updatedAt: attemptAt
                })

                // Sticky Task assignment exists for the active Experiment, but the StepAttempt was NOT in it.
                yield* db.insert(experimentAssignments).values({
                  id: createId(),
                  experimentId: experiment.id,
                  workspaceId,
                  teamId,
                  unit: 'task',
                  unitKey: `task:${taskId}`,
                  arm: 'examples-off',
                  pinnedProfilesJson: [],
                  assignedAt: attemptAt
                })

                yield* correctTaskClassifierTags(db, {
                  workspaceId,
                  taskId,
                  teamId,
                  classifierName: classifier.name,
                  tags: ['backend'],
                  by: userId,
                  now: toDate(attemptAt.getTime() + 1_000)
                })
              })
            )
          )

          const [signal] = yield* run(
            withDb(db =>
              db
                .select()
                .from(signals)
                .where(
                  and(
                    eq(signals.workspaceId, workspaceId),
                    eq(signals.subjectId, taskId),
                    eq(signals.name, 'classifier.agreement'),
                    eq(signals.key, modelKey)
                  )
                )
                .limit(1)
            )
          )

          expect(signal?.valueBoolean).toBe(true)
          expect(
            signal?.attributionJson?.kind === 'classifier.agreement' ? signal.attributionJson.experimentId : undefined
          ).toBeUndefined()
          expect(
            signal?.attributionJson?.kind === 'classifier.agreement' ? signal.attributionJson.arm : undefined
          ).toBeUndefined()
        } finally {
          yield* run(withDb(db => stopExperiment(db, { workspaceId, teamId }, experiment.id, { userId })))
        }
      })
  )

  it.live(
    'Major #2: cache-hit fallback ignores stopped, wrong-loop, and non-live-arm Experiments, and respects active window',
    () =>
      Effect.gen(function* () {
        const classifierName = `area-fallback-filter-${createId().slice(-6)}`
        const classifier = yield* createAreaClassifier(classifierName)
        const modelKey = classifierAgreementSignalKey(classifier.id, 'model')
        const startedAt = toDate(now.getTime() - 20_000)
        const stoppedBeforeAt = toDate(now.getTime() - 5_000)
        const predictionAt = toDate(now.getTime())
        const stoppedAfterAt = toDate(now.getTime() + 5_000)
        const correctedAt = toDate(now.getTime() + 10_000)

        const createdIds: string[] = []

        try {
          const createAndAssign = (
            spec: {
              readonly name: string
              readonly design: 'split' | 'replay' | 'paired' | 'shadow'
              readonly loop?: string
              readonly stopAt?: Date
            },
            taskId: string
          ) =>
            run(
              withDb(db =>
                Effect.gen(function* () {
                  const created = yield* createExperiment(
                    db,
                    { workspaceId, teamId },
                    {
                      name: spec.name,
                      match: { agent: 'classifier', exact: true, loop: spec.loop ?? `${id}-hello` },
                      arms: [
                        { name: 'examples-on', set: { neighbourExamples: 'on' } },
                        { name: 'examples-off', set: { neighbourExamples: 'off' } }
                      ],
                      baseline: 'examples-on',
                      design: spec.design,
                      ...(spec.design === 'replay'
                        ? { sample: { since: '2026-01-01T00:00:00.000Z', limit: 1 } }
                        : undefined),
                      unit: 'task',
                      measure: { signals: ['classifier.agreement'] },
                      userId
                    }
                  )

                  createdIds.push(created.id)

                  yield* startExperiment(db, { workspaceId, teamId }, created.id, {
                    userId,
                    now: startedAt,
                    deferReplayDraw: true
                  })

                  if (spec.stopAt !== undefined) {
                    yield* stopExperiment(db, { workspaceId, teamId }, created.id, { userId, now: spec.stopAt })
                  }

                  yield* db.insert(experimentAssignments).values({
                    id: createId(),
                    experimentId: created.id,
                    workspaceId,
                    teamId,
                    unit: 'task',
                    unitKey: `task:${taskId}`,
                    arm: 'examples-off',
                    pinnedProfilesJson: [],
                    assignedAt: startedAt
                  })

                  return created
                })
              )
            )

          const insertCachedPrediction = (taskId: string, runId: string) =>
            run(
              withDb(db =>
                db.insert(runClassifications).values({
                  id: createId(),
                  workspaceId,
                  runId,
                  classifierId: classifier.id,
                  classifierName: classifier.name,
                  classifierRevision: classifier.revision,
                  inputHash: `hash-${createId()}`,
                  baseInputHash: `base-${createId()}`,
                  headSha: null,
                  excerpt: 'none',
                  mode: 'live',
                  stepAttemptId: null,
                  status: 'tags',
                  tagsJson: ['backend'],
                  unknownReason: null,
                  reason: 'cached',
                  tentativeTagsJson: null,
                  model: 'claude/haiku',
                  at: predictionAt,
                  createdAt: predictionAt,
                  updatedAt: predictionAt
                })
              )
            )

          const readSignalForTask = (taskId: string) =>
            run(
              withDb(db =>
                db
                  .select()
                  .from(signals)
                  .where(
                    and(
                      eq(signals.workspaceId, workspaceId),
                      eq(signals.subjectId, taskId),
                      eq(signals.name, 'classifier.agreement'),
                      eq(signals.key, modelKey)
                    )
                  )
                  .limit(1)
              )
            ).pipe(Effect.map(rows => rows[0]))

          const ignoredCases: readonly {
            readonly name: string
            readonly design: 'split' | 'replay' | 'paired' | 'shadow'
            readonly loop?: string
            readonly stopAt?: Date
          }[] = [
            { name: 'Stopped before cache hit', design: 'split', stopAt: stoppedBeforeAt },
            { name: 'Wrong loop', design: 'split', loop: 'different-loop' },
            { name: 'Replay design', design: 'replay' },
            { name: 'Paired design', design: 'paired' },
            { name: 'Shadow design', design: 'shadow' }
          ]

          for (const spec of ignoredCases) {
            const taskId = `task-ign-${createId()}`
            const taskRun = yield* createTaskWithRun({ taskId, title: spec.name })

            yield* insertCachedPrediction(taskId, taskRun.id)
            const exp = yield* createAndAssign(spec, taskId)

            yield* run(
              withDb(db =>
                correctTaskClassifierTags(db, {
                  workspaceId,
                  taskId,
                  teamId,
                  classifierName: classifier.name,
                  tags: ['backend'],
                  by: userId,
                  now: correctedAt
                })
              )
            )

            const sig = yield* readSignalForTask(taskId)

            expect(sig?.valueBoolean).toBe(true)
            expect(
              sig?.attributionJson?.kind === 'classifier.agreement' ? sig.attributionJson.experimentId : undefined
            ).toBeUndefined()
            expect(
              sig?.attributionJson?.kind === 'classifier.agreement' ? sig.attributionJson.arm : undefined
            ).toBeUndefined()

            if (spec.stopAt === undefined) {
              yield* run(withDb(db => stopExperiment(db, { workspaceId, teamId }, exp.id, { userId })))
            }
          }

          // Positive control: Experiment active at predictionAt and stopped AFTER predictionAt still attributes.
          const activeTaskId = `task-active-window-${createId()}`
          const activeTaskRun = yield* createTaskWithRun({ taskId: activeTaskId, title: 'Stopped after cache hit' })

          yield* insertCachedPrediction(activeTaskId, activeTaskRun.id)

          const activeExp = yield* createAndAssign(
            { name: 'Stopped after cache hit', design: 'split', stopAt: stoppedAfterAt },
            activeTaskId
          )

          yield* run(
            withDb(db =>
              correctTaskClassifierTags(db, {
                workspaceId,
                taskId: activeTaskId,
                teamId,
                classifierName: classifier.name,
                tags: ['backend'],
                by: userId,
                now: correctedAt
              })
            )
          )

          const activeSig = yield* readSignalForTask(activeTaskId)

          expect(activeSig?.valueBoolean).toBe(true)
          expect(
            activeSig?.attributionJson?.kind === 'classifier.agreement'
              ? activeSig.attributionJson.experimentId
              : undefined
          ).toBe(activeExp.id)
          expect(
            activeSig?.attributionJson?.kind === 'classifier.agreement' ? activeSig.attributionJson.arm : undefined
          ).toBe('examples-off')
        } finally {
          yield* run(
            withDb(db =>
              Effect.forEach(createdIds, expId =>
                db
                  .update(experiments)
                  .set({ status: 'stopped', stoppedAt: correctedAt })
                  .where(and(eq(experiments.id, expId), eq(experiments.status, 'running')))
              )
            )
          )
        }
      })
  )

  it.live(
    'resolveClassifierNeighbourExamplesArmIn ignores replay, paired, shadow, and classifierRevision-only Experiments',
    () =>
      Effect.gen(function* () {
        const cases = [
          {
            name: 'Replay neighbourExamples',
            design: 'replay' as const,
            baseline: 'examples-on',
            arms: [
              { name: 'examples-on', set: { neighbourExamples: 'on' as const } },
              { name: 'examples-off', set: { neighbourExamples: 'off' as const } }
            ]
          },
          {
            name: 'Paired neighbourExamples',
            design: 'paired' as const,
            baseline: 'examples-on',
            arms: [
              { name: 'examples-on', set: { neighbourExamples: 'on' as const } },
              { name: 'examples-off', set: { neighbourExamples: 'off' as const } }
            ]
          },
          {
            name: 'Shadow neighbourExamples',
            design: 'shadow' as const,
            baseline: 'examples-on',
            arms: [
              { name: 'examples-on', set: { neighbourExamples: 'on' as const } },
              { name: 'examples-off', set: { neighbourExamples: 'off' as const } }
            ]
          },
          {
            name: 'Split classifierRevision-only',
            design: 'split' as const,
            baseline: 'rev-1',
            arms: [
              { name: 'rev-1', set: { classifierRevision: 1 } },
              { name: 'rev-2', set: { classifierRevision: 2 } }
            ]
          }
        ]

        for (const spec of cases) {
          const experiment = yield* run(
            withDb(db =>
              Effect.gen(function* () {
                const created = yield* createExperiment(
                  db,
                  { workspaceId, teamId },
                  {
                    name: spec.name,
                    match: { agent: 'classifier', exact: true, loop: `${id}-ignored-${createId()}` },
                    arms: spec.arms,
                    baseline: spec.baseline,
                    design: spec.design,
                    ...(spec.design === 'replay'
                      ? { sample: { since: '2026-01-01T00:00:00.000Z', limit: 1 } }
                      : undefined),
                    unit: 'task',
                    measure: { signals: ['classifier.agreement'] },
                    userId
                  }
                )

                return yield* startExperiment(db, { workspaceId, teamId }, created.id, {
                  userId,
                  now,
                  deferReplayDraw: true
                })
              })
            )
          )

          try {
            const taskId = `task-resolve-ign-${createId()}`

            const resolved = yield* run(
              withDb(db =>
                db.transaction(tx =>
                  resolveClassifierNeighbourExamplesArmIn(tx, {
                    workspaceId,
                    teamId,
                    runId: `run-${createId()}`,
                    taskId,
                    target: {
                      agent: { id: 'classifier', extendsChain: ['classifier'] },
                      role: 'judge',
                      loop: experiment.match.loop
                    },
                    now
                  })
                )
              )
            )

            expect(resolved).toBeUndefined()

            const rows = yield* run(
              withDb(db =>
                db.select().from(experimentAssignments).where(eq(experimentAssignments.experimentId, experiment.id))
              )
            )

            expect(rows).toEqual([])
          } finally {
            yield* run(withDb(db => stopExperiment(db, { workspaceId, teamId }, experiment.id, { userId })))
          }
        }
      })
  )

  it.live('Minor #1: no experiment_assignments row persisted when all Classifiers are skipped_decided', () =>
    Effect.gen(function* () {
      const windowSetup = yield* withClassifierProfile(4096)
      const classifierName = `area-decided-${createId().slice(-6)}`
      const classifier = yield* createAreaClassifier(classifierName)

      const routingRule = yield* run(
        withDb(db =>
          createAgentRule(
            db,
            { workspaceId, teamId },
            {
              match: {
                agent: 'planner',
                facts: { fact: `tag.${classifier.name}`, is: 'backend' }
              },
              set: { effort: 'high' },
              userId
            }
          )
        )
      )

      const taskId = `task-decided-${createId()}`
      const taskRun = yield* createTaskWithRun({ taskId, title: 'Already decided by human stage' })

      // Human correction satisfies the first (`human`) stage so the model stage is skipped_decided.
      yield* run(
        withDb(db =>
          correctTaskClassifierTags(db, {
            workspaceId,
            taskId,
            teamId,
            classifierName: classifier.name,
            tags: ['backend'],
            by: userId,
            now
          })
        )
      )

      const experiment = yield* run(
        withDb(db =>
          Effect.gen(function* () {
            const created = yield* createExperiment(
              db,
              { workspaceId, teamId },
              {
                name: 'No assignment when all classifiers skipped_decided',
                match: { agent: 'classifier', exact: true },
                arms: [
                  { name: 'examples-on', set: { neighbourExamples: 'on' } },
                  { name: 'examples-off', set: { neighbourExamples: 'off' } }
                ],
                baseline: 'examples-on',
                design: 'split',
                unit: 'task',
                measure: { signals: ['classifier.agreement'] },
                userId
              }
            )

            return yield* startExperiment(db, { workspaceId, teamId }, created.id, { userId, now })
          })
        )
      )

      try {
        const triggerResults = yield* run(withDb(db => triggerRunClassificationsForRun(db, taskRun.id, { now })))

        expect(triggerResults.length).toBeGreaterThanOrEqual(1)
        expect(triggerResults.every(result => result.action === 'skipped_decided')).toBe(true)

        const assignments = yield* run(
          withDb(db =>
            db
              .select()
              .from(experimentAssignments)
              .where(
                and(
                  eq(experimentAssignments.experimentId, experiment.id),
                  eq(experimentAssignments.unitKey, `task:${taskId}`)
                )
              )
          )
        )

        expect(assignments).toEqual([])
      } finally {
        yield* run(withDb(db => stopExperiment(db, { workspaceId, teamId }, experiment.id, { userId })))
        yield* run(withDb(db => deleteAgentRule(db, { workspaceId, teamId }, routingRule.id, { userId })))
        yield* windowSetup.cleanup()
      }
    })
  )
})
