import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import {
  CitedProposalAccess,
  computeClassifierAgreementSeriesIn,
  evaluateAgreementExperimentsForClassifier,
  KitmanDb
} from '@kitman/application'
import {
  Classifier,
  classifierAgreementExperimentAgent,
  classifierAgreementSignalKey,
  ClassifierShadowSkippedNotice,
  classify,
  createId,
  ExperimentShow,
  Proposal
} from '@kitman/core'
import { encodeJsonStringSync } from '@kitman/core/json'
import type * as RuntimeType from '@kitman/core/runtime-type'
import { currentDate, toDate, wallClockMillis } from '@kitman/core/time'
import {
  experiments,
  members,
  organizations,
  proposalRevisions,
  proposals,
  signals,
  taskClassifierCorrections,
  tasks,
  taskTeams,
  taskTypes,
  teams,
  users,
  workflowStates
} from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { TaskCommands } from '@kitman/tasks/application'
import { NotificationsPgLive } from '@kitman/tasks/infrastructure'
import { eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Option from 'effect/Option'
import * as Redacted from 'effect/Redacted'
import * as Schema from 'effect/Schema'
import { Elysia } from 'elysia'
import { type ActorContext } from '../auth/actor-context'
import { errorStatus, validationMessage, validationStatus } from '../error-status'
import { ForbiddenError, NotFoundError } from '../http-error'
import { Db, DbLive } from '../infra/db'
import { ForgeContentAccess } from '../services/forge-content-access.service'
import { ProposalService, ProposalServiceLive } from '../services/proposal.service'
import { TeamService } from '../services/team-context.service'
import { WorkspaceAccessService } from '../services/workspace-access.service'
import { ClassifierRoutes } from './classifiers'
import { ExperimentRoutes } from './experiments'
import { ProposalRoutes } from './proposals'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const prefix = `clf-agr-${wallClockMillis().toString(36)}-${createId().slice(0, 6)}`

const workspaceA = `${prefix}-ws-a`

const workspaceB = `${prefix}-ws-b`

const teamOpen = `${prefix}-team-open`

const teamOther = `${prefix}-team-other`

const taskTypeId = `${prefix}-type`

const stateId = `${prefix}-state`

const ownerUser = `${prefix}-owner`

const memberUser = `${prefix}-member`

const humanOwner: ActorContext = { actorType: 'human', actorId: ownerUser, userId: ownerUser }

const delegatedOwner: ActorContext = {
  actorType: 'delegated_agent',
  actorId: 'agent-run-1',
  delegatedByUserId: ownerUser,
  toolName: 'kitman_cli'
}

const autonomousAgent: ActorContext = {
  actorType: 'agent',
  actorId: 'auto-agent-1',
  agentId: 'auto-agent-1'
}

const pgClient = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })

const dbLayer = DbLive.pipe(Layer.provide(pgClient))

const kitmanDbLayer = Layer.effect(
  KitmanDb,
  Effect.map(Db, db => db)
).pipe(Layer.provideMerge(dbLayer))

const accessLayer = Layer.succeed(
  WorkspaceAccessService,
  // SAFETY: test double for WorkspaceAccessService.
  {
    requireWorkspaceMember: (actor: ActorContext, workspaceId: string) => {
      if (workspaceId !== workspaceA) return Effect.fail(new ForbiddenError('Workspace access denied'))

      if (actor.actorType === 'agent') {
        return Effect.succeed({ workspaceRole: 'member' as const, hiddenTeamIds: new Set<string>() })
      }

      const userId = actor.actorType === 'human' ? actor.userId : actor.delegatedByUserId

      if (userId !== ownerUser && userId !== memberUser) {
        return Effect.fail(new ForbiddenError('Workspace access denied'))
      }

      return Effect.succeed({
        workspaceRole: userId === ownerUser ? ('owner' as const) : ('member' as const),
        hiddenTeamIds: new Set<string>()
      })
    }
  } as never
)

const teamLayer = Layer.succeed(
  TeamService,
  // SAFETY: test double for TeamService.
  {
    get: (teamId: string, workspaceId: string) => {
      if (workspaceId !== workspaceA) return Effect.fail(new NotFoundError('Team not found'))

      if (teamId === teamOpen) {
        return Effect.succeed({ id: teamOpen, workspaceId: workspaceA, visibility: 'workspace' as const })
      }

      if (teamId === teamOther) {
        return Effect.succeed({ id: teamOther, workspaceId: workspaceA, visibility: 'workspace' as const })
      }

      return Effect.fail(new NotFoundError('Team not found'))
    }
  } as never
)

const forgeContentLayer = Layer.succeed(
  ForgeContentAccess,
  // SAFETY: test double; allows readable forge content in tests.
  { readable: () => Effect.succeed(true) } as never
)

const citedLayer = Layer.succeed(
  CitedProposalAccess,
  CitedProposalAccess.of({
    hidden: () => Effect.succeed([])
  })
)

const proposalLayer = ProposalServiceLive.pipe(
  Layer.provide(
    Layer.mergeAll(
      dbLayer,
      accessLayer,
      teamLayer,
      NotificationsPgLive.pipe(Layer.provide(dbLayer), Layer.provide(pgClient)),
      // SAFETY: test double; classifier Proposals do not file Tasks.
      Layer.succeed(TaskCommands, {} as never)
    )
  )
)

const appLayer = Layer.mergeAll(kitmanDbLayer, accessLayer, teamLayer, forgeContentLayer, citedLayer, proposalLayer)

const ErrorLikeSchema = Schema.Struct({
  code: Schema.optionalKey(Schema.String),
  message: Schema.optionalKey(Schema.String)
})

const decodeErrorLike = Schema.decodeUnknownOption(ErrorLikeSchema)

const decodeClassifier = Schema.decodeUnknownEffect(Classifier)

const decodeExperimentShow = Schema.decodeUnknownEffect(ExperimentShow)

const decodeProposal = Schema.decodeUnknownEffect(Proposal)

const decodeProposalDetail = Schema.decodeUnknownEffect(
  Schema.Struct({
    proposal: Schema.Unknown,
    revisions: Schema.Array(Schema.Struct({ id: Schema.String }))
  })
)

const decodeAppliedBody = Schema.decodeUnknownEffect(
  Schema.Struct({
    id: Schema.String,
    targetVersionBefore: Schema.String,
    targetVersionAfter: Schema.String
  })
)

const decodeErrorBody = Schema.decodeUnknownEffect(
  Schema.Struct({
    error: Schema.Struct({
      code: Schema.String
    })
  })
)

type AppServices =
  | KitmanDb
  | WorkspaceAccessService
  | TeamService
  | ForgeContentAccess
  | CitedProposalAccess
  | ProposalService

const makeApp = (runtime: ManagedRuntime.ManagedRuntime<AppServices | Db, Error>, actor: ActorContext) =>
  new Elysia()
    .onError(({ code, error, set }) => {
      if (code === 'VALIDATION') {
        set.status = validationStatus(error)

        return { error: { code: 'validation_error', message: validationMessage(error) } }
      }

      const status = errorStatus(error)
      const parsed = Option.getOrUndefined(decodeErrorLike(error))

      if (status !== undefined) {
        set.status = status

        return {
          error: {
            code: parsed?.code ?? 'error',
            message: parsed?.message ?? 'Request failed'
          }
        }
      }

      set.status = 500

      return {
        error: {
          code: 'internal',
          message: parsed?.message ?? 'Request failed'
        }
      }
    })
    .derive(() => ({
      actor,
      run: <A, E>(effect: Effect.Effect<A, E, AppServices>) => runtime.runPromise(effect)
    }))
    .use(ClassifierRoutes)
    .use(ExperimentRoutes)
    .use(ProposalRoutes)

type TestApp = ReturnType<typeof makeApp>

const jsonReq = (app: TestApp, method: string, path: string, body?: RuntimeType.JsonValue) =>
  Effect.promise(() =>
    app.handle(
      new Request(`http://localhost${path}`, {
        method,
        ...(body === undefined
          ? undefined
          : {
              headers: { 'content-type': 'application/json' },
              body: encodeJsonStringSync(body)
            })
      })
    )
  )

const readJson = (response: Response) => Effect.promise((): Promise<RuntimeType.JsonValue> => response.json())

contract('classifier shadow default, agreement Experiment, and classifier Proposal (KIT-843)', () => {
  const runtime = ManagedRuntime.make(appLayer)
  const ownerApp = makeApp(runtime, humanOwner)
  const delegatedApp = makeApp(runtime, delegatedOwner)
  const agentApp = makeApp(runtime, autonomousAgent)

  const seedTask = (taskId: string, keyNum: number) =>
    runtime.runPromise(
      Db.use(db =>
        db
          .insert(tasks)
          .values({
            id: taskId,
            workspaceId: workspaceA,
            teamId: teamOpen,
            number: keyNum,
            taskKey: `AGR-${keyNum}`,
            title: `Task ${keyNum}`,
            description: `Description ${keyNum}`,
            typeId: taskTypeId,
            stateId,
            stateCategory: 'unstarted',
            priority: 0,
            creatorActorType: 'human',
            creatorActorId: ownerUser,
            originJson: { kind: 'human' },
            sortKey: String(keyNum).padStart(6, '0')
          })
          .onConflictDoNothing()
      )
    )

  beforeAll(() =>
    runtime.runPromise(
      Effect.gen(function* () {
        const now = yield* currentDate

        yield* Db.use(db =>
          Effect.gen(function* () {
            yield* db
              .insert(users)
              .values([
                { id: ownerUser, name: 'Owner', email: `${ownerUser}@example.test`, emailVerified: true },
                { id: memberUser, name: 'Member', email: `${memberUser}@example.test`, emailVerified: true }
              ])
              .onConflictDoNothing()

            yield* db
              .insert(organizations)
              .values([
                { id: workspaceA, name: 'WS A', slug: workspaceA, createdAt: now },
                { id: workspaceB, name: 'WS B', slug: workspaceB, createdAt: now }
              ])
              .onConflictDoNothing()

            yield* db
              .insert(members)
              .values([
                { id: `${prefix}-m1`, organizationId: workspaceA, userId: ownerUser, role: 'owner', createdAt: now },
                { id: `${prefix}-m2`, organizationId: workspaceA, userId: memberUser, role: 'member', createdAt: now }
              ])
              .onConflictDoNothing()

            yield* db
              .insert(teams)
              .values([
                { id: teamOpen, name: 'Open', organizationId: workspaceA, createdAt: now },
                { id: teamOther, name: 'Other', organizationId: workspaceA, createdAt: now }
              ])
              .onConflictDoNothing()

            yield* db
              .insert(taskTeams)
              .values({
                teamId: teamOpen,
                workspaceId: workspaceA,
                key: 'AGR',
                defaultStateId: stateId
              })
              .onConflictDoNothing()

            yield* db.insert(taskTypes).values({
              id: taskTypeId,
              workspaceId: workspaceA,
              name: 'AgreementTest',
              color: '#000000',
              position: 99,
              isDefault: false
            })

            yield* db
              .insert(workflowStates)
              .values({
                id: stateId,
                teamId: teamOpen,
                name: 'Todo',
                category: 'unstarted',
                position: 0,
                color: '#888888'
              })
              .onConflictDoNothing()
          })
        )
      })
    )
  )

  afterAll(() =>
    Effect.runPromise(
      Effect.promise(() =>
        runtime.runPromise(
          Db.use(db =>
            Effect.gen(function* () {
              yield* db.delete(organizations).where(eq(organizations.id, workspaceA))
              yield* db.delete(organizations).where(eq(organizations.id, workspaceB))
              yield* db.delete(users).where(eq(users.id, ownerUser))
              yield* db.delete(users).where(eq(users.id, memberUser))
            })
          )
        )
      ).pipe(Effect.ensuring(Effect.promise(() => runtime.dispose())))
    )
  )

  it.effect(
    'AC1 & AC5: defaults new model stage to shadow with 0.05 errorRate, honours 0.1, refuses out-of-range, and notes explicit live skip',
    () =>
      Effect.gen(function* () {
        for (const badRate of [0, 1, -0.1, 1.5]) {
          const badRes = yield* jsonReq(ownerApp, 'POST', `/workspaces/${workspaceA}/classifiers`, {
            name: `bad-rate-${createId().slice(0, 6).toLowerCase()}`,
            description: 'Bad rate',
            cardinality: 'one',
            tags: [{ name: 'frontend', description: 'UI' }],
            stages: [{ kind: 'human' }, { kind: 'model', inputs: ['task.title'], agreementErrorRate: badRate }]
          })

          expect(badRes.status).toBeGreaterThanOrEqual(400)
          expect(badRes.status).toBeLessThan(500)
        }

        const defaultRes = yield* jsonReq(ownerApp, 'POST', `/workspaces/${workspaceA}/classifiers`, {
          name: 'default-shadow',
          description: 'Default shadow classifier',
          cardinality: 'one',
          tags: [
            { name: 'frontend', description: 'UI' },
            { name: 'backend', description: 'API' }
          ],
          stages: [{ kind: 'human' }, { kind: 'model', inputs: ['task.title'] }]
        })

        expect(defaultRes.status).toBe(200)
        const defaultClf = yield* decodeClassifier(yield* readJson(defaultRes))

        expect(defaultClf.stages[1]).toEqual({ kind: 'model', mode: 'shadow', inputs: ['task.title'] })
        expect(defaultClf.shadowSkipped).toBeUndefined()
        expect(defaultClf.agreementExperimentId).toBeDefined()

        const expDefaultRes = yield* jsonReq(
          ownerApp,
          'GET',
          `/workspaces/${workspaceA}/experiments/${defaultClf.agreementExperimentId}`
        )

        expect(expDefaultRes.status).toBe(200)
        const expDefault = yield* decodeExperimentShow(yield* readJson(expDefaultRes))

        expect(expDefault.design).toBe('shadow')
        expect(expDefault.unit).toBe('task')
        expect(expDefault.status).toBe('running')
        expect(expDefault.errorRate).toBe(0.05)
        expect(expDefault.match).toEqual({ agent: classifierAgreementExperimentAgent(defaultClf.id), exact: true })
        expect(expDefault.measure).toEqual({ signals: ['classifier.agreement'] })
        expect(expDefault.arms).toEqual([
          { name: 'baseline', set: { classifierRevision: 0 } },
          { name: 'challenger', set: { classifierRevision: 1 } }
        ])

        const rateRes = yield* jsonReq(ownerApp, 'POST', `/workspaces/${workspaceA}/classifiers`, {
          name: 'custom-rate',
          description: 'Custom rate classifier',
          cardinality: 'one',
          tags: [{ name: 'frontend', description: 'UI' }],
          stages: [{ kind: 'human' }, { kind: 'model', inputs: ['task.title'], agreementErrorRate: 0.1 }]
        })

        expect(rateRes.status).toBe(200)
        const rateClf = yield* decodeClassifier(yield* readJson(rateRes))

        expect(rateClf.stages[1]).toEqual({
          kind: 'model',
          mode: 'shadow',
          inputs: ['task.title'],
          agreementErrorRate: 0.1
        })
        expect(rateClf.agreementExperimentId).toBeDefined()

        const expRateRes = yield* jsonReq(
          ownerApp,
          'GET',
          `/workspaces/${workspaceA}/experiments/${rateClf.agreementExperimentId}`
        )

        const expRate = yield* decodeExperimentShow(yield* readJson(expRateRes))

        expect(expRate.errorRate).toBe(0.1)
        expect(expRate.status).toBe('running')

        const liveRes = yield* jsonReq(ownerApp, 'POST', `/workspaces/${workspaceA}/classifiers`, {
          name: 'direct-live',
          description: 'Direct live classifier',
          cardinality: 'one',
          tags: [{ name: 'frontend', description: 'UI' }],
          stages: [{ kind: 'human' }, { kind: 'model', mode: 'live', inputs: ['task.title'] }]
        })

        expect(liveRes.status).toBe(200)
        const liveClf = yield* decodeClassifier(yield* readJson(liveRes))

        expect(liveClf.stages[1]).toEqual({ kind: 'model', mode: 'live', inputs: ['task.title'] })
        expect(liveClf.shadowSkipped).toBe(true)
        expect(liveClf.shadowSkippedNotice).toBe(ClassifierShadowSkippedNotice)
        expect(liveClf.agreementExperimentId).toBeUndefined()
      })
  )

  it.effect(
    'AC2: editing a live stage inputs puts it back in shadow and starts a new agreement Experiment unless mode live is set',
    () =>
      Effect.gen(function* () {
        const createRes = yield* jsonReq(ownerApp, 'POST', `/workspaces/${workspaceA}/classifiers`, {
          name: 'reinput-test',
          description: 'Reinput test',
          cardinality: 'one',
          tags: [{ name: 'frontend', description: 'UI' }],
          stages: [{ kind: 'human' }, { kind: 'static', entries: [] }]
        })

        expect(createRes.status).toBe(200)

        const addLiveRes = yield* jsonReq(ownerApp, 'PATCH', `/workspaces/${workspaceA}/classifiers/reinput-test`, {
          stages: [
            { kind: 'human' },
            { kind: 'static', entries: [] },
            { kind: 'model', mode: 'live', inputs: ['task.title'] }
          ]
        })

        expect(addLiveRes.status).toBe(200)
        const rev2 = yield* decodeClassifier(yield* readJson(addLiveRes))

        expect(rev2.stages[2]).toEqual({ kind: 'model', mode: 'live', inputs: ['task.title'] })
        expect(rev2.shadowSkipped).toBe(true)

        const reinputRes = yield* jsonReq(ownerApp, 'PATCH', `/workspaces/${workspaceA}/classifiers/reinput-test`, {
          stages: [
            { kind: 'human' },
            { kind: 'static', entries: [] },
            { kind: 'model', inputs: ['task.title', 'work.paths'] }
          ]
        })

        expect(reinputRes.status).toBe(200)
        const rev3 = yield* decodeClassifier(yield* readJson(reinputRes))

        expect(rev3.stages[2]).toEqual({ kind: 'model', mode: 'shadow', inputs: ['task.title', 'work.paths'] })
        expect(rev3.agreementExperimentId).toBeDefined()

        const expRes = yield* jsonReq(
          ownerApp,
          'GET',
          `/workspaces/${workspaceA}/experiments/${rev3.agreementExperimentId}`
        )

        const exp = yield* decodeExperimentShow(yield* readJson(expRes))

        expect(exp.arms).toEqual([
          { name: 'baseline', set: { classifierRevision: 1 } },
          { name: 'challenger', set: { classifierRevision: 3 } }
        ])

        const reinputLiveRes = yield* jsonReq(ownerApp, 'PATCH', `/workspaces/${workspaceA}/classifiers/reinput-test`, {
          stages: [
            { kind: 'human' },
            { kind: 'static', entries: [] },
            { kind: 'model', mode: 'live', inputs: ['task.description', 'work.paths'] }
          ]
        })

        expect(reinputLiveRes.status).toBe(200)
        const rev4 = yield* decodeClassifier(yield* readJson(reinputLiveRes))

        expect(rev4.stages[2]).toEqual({ kind: 'model', mode: 'live', inputs: ['task.description', 'work.paths'] })
        expect(rev4.shadowSkipped).toBe(true)
        expect(rev4.shadowSkippedNotice).toBe(ClassifierShadowSkippedNotice)

        const oldExpRes = yield* jsonReq(
          ownerApp,
          'GET',
          `/workspaces/${workspaceA}/experiments/${rev3.agreementExperimentId}`
        )

        const oldExp = yield* decodeExperimentShow(yield* readJson(oldExpRes))

        expect(oldExp.status).toBe('stopped')
      })
  )

  it.effect(
    'AC3 & AC4: computes net score from fixture corrections, opens classifier Proposal while staying shadow, applies to live so routing reads tags, reverts, and refuses stale 409',
    () =>
      Effect.gen(function* () {
        const createRes = yield* jsonReq(ownerApp, 'POST', `/workspaces/${workspaceA}/classifiers`, {
          name: 'area-flow',
          description: 'Flow test',
          cardinality: 'one',
          tags: [
            { name: 'frontend', description: 'UI' },
            { name: 'backend', description: 'API' }
          ],
          stages: [{ kind: 'human' }, { kind: 'static', entries: [] }]
        })

        expect(createRes.status).toBe(200)

        const addShadowRes = yield* jsonReq(ownerApp, 'PATCH', `/workspaces/${workspaceA}/classifiers/area-flow`, {
          stages: [
            { kind: 'human' },
            { kind: 'static', entries: [] },
            { kind: 'model', inputs: ['task.title'], agreementErrorRate: 0.2 }
          ]
        })

        expect(addShadowRes.status).toBe(200)
        const clf = yield* decodeClassifier(yield* readJson(addShadowRes))
        const expId = clf.agreementExperimentId

        if (expId === undefined) throw new Error('Expected agreementExperimentId')

        const [expRow] = yield* Effect.promise(() =>
          runtime.runPromise(Db.use(db => db.select().from(experiments).where(eq(experiments.id, expId)).limit(1)))
        )

        if (expRow === undefined || expRow.startedAt === null) {
          throw new Error('Expected running agreement experiment row with startedAt')
        }

        const now = expRow.startedAt

        const insertAgreement = (taskId: string, stage: 'static' | 'model', agrees: boolean, atOffsetMs: number) =>
          Effect.promise(() =>
            runtime.runPromise(
              Db.use(db =>
                db.insert(signals).values({
                  id: createId(),
                  workspaceId: workspaceA,
                  teamId: teamOpen,
                  subjectKind: 'task',
                  subjectId: taskId,
                  name: 'classifier.agreement',
                  valueKind: 'boolean',
                  valueBoolean: agrees,
                  valueNumber: null,
                  valueEnum: null,
                  unit: null,
                  at: toDate(now.getTime() + atOffsetMs),
                  source: 'classifier.correction',
                  key: classifierAgreementSignalKey(clf.id, stage),
                  attributionJson: {
                    kind: 'classifier.agreement',
                    classifierId: clf.id,
                    classifierName: clf.name,
                    revision: clf.revision,
                    stage,
                    ...(stage === 'model' ? { mode: 'shadow' as const } : undefined),
                    correctionId: `corr-${taskId}`
                  }
                })
              )
            )
          )

        const insertCorrection = (taskId: string, atOffsetMs: number) =>
          Effect.promise(() =>
            runtime.runPromise(
              Db.use(db =>
                db.insert(taskClassifierCorrections).values({
                  id: `corr-${taskId}`,
                  workspaceId: workspaceA,
                  taskId,
                  classifierId: clf.id,
                  classifierRevision: clf.revision,
                  revision: 1,
                  tagsJson: ['frontend'],
                  by: ownerUser,
                  at: toDate(now.getTime() + atOffsetMs)
                })
              )
            )
          )

        const tNeg = `${prefix}-t-neg`

        yield* Effect.promise(() => seedTask(tNeg, 1))
        yield* insertCorrection(tNeg, 1000)
        yield* insertAgreement(tNeg, 'static', true, 1000)
        yield* insertAgreement(tNeg, 'model', false, 1000)

        const tZero = `${prefix}-t-zero`

        yield* Effect.promise(() => seedTask(tZero, 2))
        yield* insertCorrection(tZero, 2000)
        yield* insertAgreement(tZero, 'static', true, 2000)
        yield* insertAgreement(tZero, 'model', true, 2000)

        const tMissing = `${prefix}-t-miss`

        yield* Effect.promise(() => seedTask(tMissing, 3))
        yield* insertCorrection(tMissing, 3000)

        const preSeries = yield* Effect.promise(() =>
          runtime.runPromise(Db.use(db => computeClassifierAgreementSeriesIn(db, { workspaceId: workspaceA }, expRow)))
        )

        expect(preSeries.stats).toEqual([-1, 0])
        expect(preSeries.excluded.missingData).toBe(1)

        for (let i = 0; i < 25; i++) {
          const tid = `${prefix}-t-pos-${i}`

          yield* Effect.promise(() => seedTask(tid, 100 + i))
          yield* insertCorrection(tid, 4000 + i * 100)
          yield* insertAgreement(tid, 'model', true, 4000 + i * 100)
        }

        const results = yield* Effect.promise(() =>
          runtime.runPromise(
            Db.use(db => evaluateAgreementExperimentsForClassifier(db, workspaceA, teamOpen, clf.id, { now }))
          )
        )

        expect(results.length).toBe(1)
        expect(results[0]?.concluded).toBe(true)
        expect(results[0]?.verdicts.measures[0]?.verdict).toBe('better')
        expect(results[0]?.verdicts.measures[0]?.interval.low).toBeGreaterThan(0)
        const proposalId = results[0]?.proposalId

        if (proposalId === undefined) throw new Error('Expected proposalId')

        // Stage MUST still be shadow! Nothing switches by itself.
        const stillShadowRes = yield* jsonReq(ownerApp, 'GET', `/workspaces/${workspaceA}/classifiers/area-flow`)
        const stillShadow = yield* decodeClassifier(yield* readJson(stillShadowRes))

        expect(stillShadow.stages[2]?.kind === 'model' ? stillShadow.stages[2].mode : undefined).toBe('shadow')

        const propRes = yield* jsonReq(ownerApp, 'GET', `/proposals/${proposalId}`)

        expect(propRes.status).toBe(200)
        const propDetail = yield* decodeProposalDetail(yield* readJson(propRes))
        const prop = yield* decodeProposal(propDetail.proposal)
        const revId = propDetail.revisions[0]?.id

        if (revId === undefined) throw new Error('Expected revision id')

        expect(prop.target).toEqual({ type: 'classifier', id: clf.id })
        expect(prop.status).toBe('proposed')

        // Delegated agent without personsWords AND autonomous agent are BLOCKED.
        expect(
          (yield* jsonReq(delegatedApp, 'POST', `/proposals/${proposalId}/approve`, { revisionId: revId })).status
        ).toBe(400)
        expect(
          (yield* jsonReq(delegatedApp, 'POST', `/proposals/${proposalId}/reject`, { revisionId: revId })).status
        ).toBe(400)
        expect(
          (yield* jsonReq(agentApp, 'POST', `/proposals/${proposalId}/approve`, { revisionId: revId })).status
        ).toBe(400)

        // Cross-workspace and cross-team mismatch refused on amend & propose.
        const badWsAmend = yield* Effect.promise(() =>
          runtime.runPromise(
            ProposalService.use(svc =>
              svc.amend(humanOwner, proposalId, {
                payload: {
                  classifier: {
                    owner: { workspaceId: workspaceB },
                    classifierId: clf.id,
                    name: clf.name,
                    baseRevision: clf.revision,
                    mode: 'live'
                  }
                },
                renderedDiff: { format: 'field_diff', title: 'Bad WS', summary: 'Mismatch', sections: [], refs: [] },
                riskSummary: { level: 'medium', summary: 'Mismatch', reasons: [] }
              })
            ).pipe(Effect.flip)
          )
        )

        expect(badWsAmend.message).toContain('Workspace must match')

        const badTeamAmend = yield* Effect.promise(() =>
          runtime.runPromise(
            ProposalService.use(svc =>
              svc.amend(humanOwner, proposalId, {
                payload: {
                  classifier: {
                    owner: { workspaceId: workspaceA, teamId: teamOther },
                    classifierId: clf.id,
                    name: clf.name,
                    baseRevision: clf.revision,
                    mode: 'live'
                  }
                },
                renderedDiff: { format: 'field_diff', title: 'Bad Team', summary: 'Mismatch', sections: [], refs: [] },
                riskSummary: { level: 'medium', summary: 'Mismatch', reasons: [] }
              })
            ).pipe(Effect.flip)
          )
        )

        expect(badTeamAmend.message).toContain('Team must match')

        const badWsPropose = yield* Effect.promise(() =>
          runtime.runPromise(
            ProposalService.use(svc =>
              svc.propose(humanOwner, {
                workspaceId: workspaceA,
                target: { type: 'classifier', id: clf.id },
                title: 'Cross WS propose',
                summary: 'Should fail',
                riskLevel: 'medium',
                approvalPolicy: {
                  mode: 'require_workspace_owner_or_admin',
                  autonomousAgentApprovalAllowed: false,
                  deniedViolationCodes: ['autonomous_self_approval']
                },
                payload: {
                  classifier: {
                    owner: { workspaceId: workspaceB },
                    classifierId: clf.id,
                    name: clf.name,
                    baseRevision: clf.revision,
                    mode: 'live'
                  }
                },
                renderedDiff: { format: 'field_diff', title: 'Bad WS', summary: 'Mismatch', sections: [], refs: [] },
                riskSummary: { level: 'medium', summary: 'Mismatch', reasons: [] }
              })
            ).pipe(Effect.flip)
          )
        )

        expect(badWsPropose.message).toContain('Workspace must match')

        // Human approves Proposal.
        const approveRes = yield* jsonReq(ownerApp, 'POST', `/proposals/${proposalId}/approve`, { revisionId: revId })

        expect(approveRes.status).toBe(200)

        // Delegated agent without personsWords is BLOCKED on apply.
        expect(
          (yield* jsonReq(delegatedApp, 'POST', `/proposals/${proposalId}/apply`, { revisionId: revId })).status
        ).toBe(400)

        // Human applies Proposal -> writes rev 3 with mode: 'live'.
        const applyRes = yield* jsonReq(ownerApp, 'POST', `/proposals/${proposalId}/apply`, { revisionId: revId })

        expect(applyRes.status).toBe(200)
        const appliedBody = yield* decodeAppliedBody(yield* readJson(applyRes))

        expect(appliedBody.targetVersionBefore).toBe('2')
        expect(appliedBody.targetVersionAfter).toBe('3')

        const afterApplyRes = yield* jsonReq(ownerApp, 'GET', `/workspaces/${workspaceA}/classifiers/area-flow`)
        const afterApply = yield* decodeClassifier(yield* readJson(afterApplyRes))

        expect(afterApply.revision).toBe(3)
        expect(afterApply.stages[2]?.kind === 'model' ? afterApply.stages[2].mode : undefined).toBe('live')

        const routedBefore = classify(stillShadow, {}, undefined, {
          mode: 'shadow',
          status: 'tags',
          tags: ['frontend']
        })

        expect(routedBefore.value).toEqual({ status: 'unknown' })

        const routedAfter = classify(afterApply, {}, undefined, {
          mode: 'live',
          status: 'tags',
          tags: ['frontend']
        })

        expect(routedAfter.value).toEqual({ status: 'known', value: 'frontend' })
        expect(routedAfter.stage).toBe('model')

        // Delegated agent without personsWords is BLOCKED on revert.
        expect(
          (yield* jsonReq(delegatedApp, 'POST', `/proposals/${proposalId}/revert`, {
            revisionId: revId,
            revertOfApplicationId: appliedBody.id
          })).status
        ).toBe(400)

        // Human reverts Proposal -> restores rev 2 (mode: 'shadow') as rev 4.
        const revertRes = yield* jsonReq(ownerApp, 'POST', `/proposals/${proposalId}/revert`, {
          revisionId: revId,
          revertOfApplicationId: appliedBody.id
        })

        expect(revertRes.status).toBe(200)

        const afterRevertRes = yield* jsonReq(ownerApp, 'GET', `/workspaces/${workspaceA}/classifiers/area-flow`)
        const afterRevert = yield* decodeClassifier(yield* readJson(afterRevertRes))

        expect(afterRevert.revision).toBe(4)
        expect(afterRevert.stages[2]?.kind === 'model' ? afterRevert.stages[2].mode : undefined).toBe('shadow')
        expect(afterRevert.agreementExperimentId).toBeDefined()
        expect(afterRevert.agreementExperimentId).not.toBe(expId)

        const revertedExpRes = yield* jsonReq(
          ownerApp,
          'GET',
          `/workspaces/${workspaceA}/experiments/${afterRevert.agreementExperimentId}`
        )

        expect(revertedExpRes.status).toBe(200)
        const revertedExp = yield* decodeExperimentShow(yield* readJson(revertedExpRes))

        expect(revertedExp.status).toBe('running')
        expect(revertedExp.arms).toEqual([
          { name: 'baseline', set: { classifierRevision: 1 } },
          { name: 'challenger', set: { classifierRevision: 4 } }
        ])

        // Applying a Proposal pinned to rev 2 after the Classifier moved to rev 4 is refused as 409 stale.
        const stalePropId = createId()
        const staleRevId = createId()

        yield* Effect.promise(() =>
          runtime.runPromise(
            Db.use(db =>
              Effect.gen(function* () {
                yield* db.insert(proposals).values({
                  id: stalePropId,
                  workspaceId: workspaceA,
                  teamId: null,
                  taskId: null,
                  targetType: 'classifier',
                  targetId: clf.id,
                  title: 'Stale live promotion',
                  summary: 'Pinned to old rev 2',
                  status: 'approved',
                  riskLevel: 'medium',
                  approvalPolicyJson: {
                    mode: 'require_workspace_owner_or_admin',
                    autonomousAgentApprovalAllowed: false,
                    deniedViolationCodes: ['autonomous_self_approval']
                  },
                  proposedByActorType: 'agent',
                  proposedByActorId: 'experiment:stale',
                  delegatedByUserId: null,
                  createdAt: now,
                  updatedAt: now
                })

                yield* db.insert(proposalRevisions).values({
                  id: staleRevId,
                  proposalId: stalePropId,
                  revisionNumber: 1,
                  payloadJson: {
                    classifier: {
                      owner: { workspaceId: workspaceA },
                      classifierId: clf.id,
                      name: clf.name,
                      baseRevision: 2,
                      mode: 'live'
                    }
                  },
                  renderedDiffJson: {
                    format: 'field_diff',
                    title: 'Stale',
                    summary: 'Stale diff',
                    sections: [],
                    refs: []
                  },
                  riskSummaryJson: { level: 'medium', summary: 'Stale', reasons: [] },
                  createdByActorType: 'agent',
                  createdByActorId: 'experiment:stale',
                  createdAt: now
                })
              })
            )
          )
        )

        const staleApplyRes = yield* jsonReq(ownerApp, 'POST', `/proposals/${stalePropId}/apply`, {
          revisionId: staleRevId
        })

        expect(staleApplyRes.status).toBe(409)
        const staleBody = yield* decodeErrorBody(yield* readJson(staleApplyRes))

        expect(staleBody.error.code).toBe('proposal_target_stale')
      })
  )

  it.effect(
    'allows multiple Classifiers in the same Owner to run shadow agreement Experiments concurrently without overlapping',
    () =>
      Effect.gen(function* () {
        const resA = yield* jsonReq(ownerApp, 'POST', `/workspaces/${workspaceA}/classifiers`, {
          name: 'concurrent-a',
          description: 'First concurrent classifier',
          cardinality: 'one',
          tags: [{ name: 'frontend', description: 'UI' }],
          stages: [{ kind: 'human' }, { kind: 'model', inputs: ['task.title'] }]
        })

        const resB = yield* jsonReq(ownerApp, 'POST', `/workspaces/${workspaceA}/classifiers`, {
          name: 'concurrent-b',
          description: 'Second concurrent classifier',
          cardinality: 'one',
          tags: [{ name: 'backend', description: 'API' }],
          stages: [{ kind: 'human' }, { kind: 'model', inputs: ['work.paths'] }]
        })

        expect(resA.status).toBe(200)
        expect(resB.status).toBe(200)
        const clfA = yield* decodeClassifier(yield* readJson(resA))
        const clfB = yield* decodeClassifier(yield* readJson(resB))

        expect(clfA.agreementExperimentId).toBeDefined()
        expect(clfB.agreementExperimentId).toBeDefined()
        expect(clfA.agreementExperimentId).not.toBe(clfB.agreementExperimentId)
      })
  )

  it.effect('Major #1: scopes agreement Experiment series and missingData to experiment.startedAt', () =>
    Effect.gen(function* () {
      const createRes = yield* jsonReq(ownerApp, 'POST', `/workspaces/${workspaceA}/classifiers`, {
        name: 'window-scoped',
        description: 'Window scoping test',
        cardinality: 'one',
        tags: [
          { name: 'frontend', description: 'UI' },
          { name: 'backend', description: 'API' }
        ],
        stages: [{ kind: 'human' }, { kind: 'static', entries: [] }]
      })

      expect(createRes.status).toBe(200)

      const addShadowRes = yield* jsonReq(ownerApp, 'PATCH', `/workspaces/${workspaceA}/classifiers/window-scoped`, {
        stages: [{ kind: 'human' }, { kind: 'static', entries: [] }, { kind: 'model', inputs: ['task.title'] }]
      })

      expect(addShadowRes.status).toBe(200)
      const rev2 = yield* decodeClassifier(yield* readJson(addShadowRes))

      const reinputRes = yield* jsonReq(ownerApp, 'PATCH', `/workspaces/${workspaceA}/classifiers/window-scoped`, {
        stages: [
          { kind: 'human' },
          { kind: 'static', entries: [] },
          { kind: 'model', inputs: ['task.title', 'work.paths'] }
        ]
      })

      expect(reinputRes.status).toBe(200)
      const rev3 = yield* decodeClassifier(yield* readJson(reinputRes))
      const exp2Id = rev3.agreementExperimentId

      if (exp2Id === undefined) throw new Error('Expected agreementExperimentId on rev 3')

      const [exp2Row] = yield* Effect.promise(() =>
        runtime.runPromise(Db.use(db => db.select().from(experiments).where(eq(experiments.id, exp2Id)).limit(1)))
      )

      if (exp2Row === undefined || exp2Row.startedAt === null) {
        throw new Error('Expected running exp2 row with startedAt')
      }

      const startedMs = exp2Row.startedAt.getTime()

      const seedCorrectionAndSignal = (
        taskId: string,
        keyNum: number,
        atMs: number,
        signalsToInsert: readonly {
          readonly stage: 'static' | 'model'
          readonly revision: number
          readonly agrees: boolean
        }[]
      ) =>
        Effect.gen(function* () {
          yield* Effect.promise(() => seedTask(taskId, keyNum))
          yield* Effect.promise(() =>
            runtime.runPromise(
              Db.use(db =>
                Effect.gen(function* () {
                  yield* db.insert(taskClassifierCorrections).values({
                    id: `corr-${taskId}`,
                    workspaceId: workspaceA,
                    taskId,
                    classifierId: rev3.id,
                    classifierRevision: signalsToInsert[0]?.revision ?? rev2.revision,
                    revision: 1,
                    tagsJson: ['frontend'],
                    by: ownerUser,
                    at: toDate(atMs)
                  })

                  for (const sig of signalsToInsert) {
                    yield* db.insert(signals).values({
                      id: createId(),
                      workspaceId: workspaceA,
                      teamId: teamOpen,
                      subjectKind: 'task',
                      subjectId: taskId,
                      name: 'classifier.agreement',
                      valueKind: 'boolean',
                      valueBoolean: sig.agrees,
                      valueNumber: null,
                      valueEnum: null,
                      unit: null,
                      at: toDate(atMs),
                      source: 'classifier.correction',
                      key: classifierAgreementSignalKey(rev3.id, sig.stage),
                      attributionJson: {
                        kind: 'classifier.agreement',
                        classifierId: rev3.id,
                        classifierName: rev3.name,
                        revision: sig.revision,
                        stage: sig.stage,
                        ...(sig.stage === 'model' ? { mode: 'shadow' as const } : undefined),
                        correctionId: `corr-${taskId}`
                      }
                    })
                  }
                })
              )
            )
          )
        })

      // Pre-window static-only correction (would have become net = 0 without startedAt scoping).
      yield* seedCorrectionAndSignal(`${prefix}-win-pre-static`, 501, startedMs - 10_000, [
        { stage: 'static', revision: 1, agrees: true }
      ])

      // Pre-window rev-2 correction with static + rev-2 model (would have become net = 0 without startedAt scoping).
      yield* seedCorrectionAndSignal(`${prefix}-win-pre-rev2`, 502, startedMs - 5_000, [
        { stage: 'static', revision: 2, agrees: false },
        { stage: 'model', revision: 2, agrees: true }
      ])

      // Pre-window correction without signals (must not enter rev 3 missingData).
      yield* seedCorrectionAndSignal(`${prefix}-win-pre-miss`, 503, startedMs - 5_000, [])

      // In-window rev-3 model agreement signal (must be included as +1).
      yield* seedCorrectionAndSignal(`${prefix}-win-in-ok`, 504, startedMs + 1_000, [
        { stage: 'model', revision: 3, agrees: true }
      ])

      // In-window correction without signals (must be counted as missingData = 1).
      yield* seedCorrectionAndSignal(`${prefix}-win-in-miss`, 505, startedMs + 2_000, [])

      const series = yield* Effect.promise(() =>
        runtime.runPromise(Db.use(db => computeClassifierAgreementSeriesIn(db, { workspaceId: workspaceA }, exp2Row)))
      )

      expect(series.stats).toEqual([1])
      expect(series.excluded.missingData).toBe(1)
      expect(series.excluded.total).toBe(1)
    })
  )

  it.effect(
    'Major #2: restarts agreement Experiment on non-input and static edits so rev predictions count and Proposal applies cleanly',
    () =>
      Effect.gen(function* () {
        const createRes = yield* jsonReq(ownerApp, 'POST', `/workspaces/${workspaceA}/classifiers`, {
          name: 'non-input-restart',
          description: 'Initial description',
          cardinality: 'one',
          tags: [
            { name: 'frontend', description: 'UI' },
            { name: 'backend', description: 'API' }
          ],
          stages: [
            { kind: 'human' },
            { kind: 'static', entries: [] },
            { kind: 'model', inputs: ['task.title'], agreementErrorRate: 0.2 }
          ]
        })

        expect(createRes.status).toBe(200)
        const rev1 = yield* decodeClassifier(yield* readJson(createRes))
        const exp1Id = rev1.agreementExperimentId

        if (exp1Id === undefined) throw new Error('Expected agreementExperimentId on rev 1')

        // Non-input edit (description + tags) bumps revision 1 -> 2 while keeping shadow model stage.
        const descEditRes = yield* jsonReq(
          ownerApp,
          'PATCH',
          `/workspaces/${workspaceA}/classifiers/non-input-restart`,
          {
            description: 'Updated description',
            tags: [
              { name: 'frontend', description: 'Web UI' },
              { name: 'backend', description: 'API' },
              { name: 'infra', description: 'Infrastructure' }
            ]
          }
        )

        expect(descEditRes.status).toBe(200)
        const rev2 = yield* decodeClassifier(yield* readJson(descEditRes))
        const exp2Id = rev2.agreementExperimentId

        expect(rev2.revision).toBe(2)
        expect(exp2Id).toBeDefined()
        expect(exp2Id).not.toBe(exp1Id)

        const exp1AfterDesc = yield* decodeExperimentShow(
          yield* readJson(yield* jsonReq(ownerApp, 'GET', `/workspaces/${workspaceA}/experiments/${exp1Id}`))
        )

        expect(exp1AfterDesc.status).toBe('stopped')

        const exp2AfterDesc = yield* decodeExperimentShow(
          yield* readJson(yield* jsonReq(ownerApp, 'GET', `/workspaces/${workspaceA}/experiments/${exp2Id}`))
        )

        expect(exp2AfterDesc.status).toBe('running')
        expect(exp2AfterDesc.errorRate).toBe(0.2)
        expect(exp2AfterDesc.arms).toEqual([
          { name: 'baseline', set: { classifierRevision: 0 } },
          { name: 'challenger', set: { classifierRevision: 2 } }
        ])

        // Static-entry edit keeping identical shadow model stage bumps revision 2 -> 3.
        const staticEditRes = yield* jsonReq(
          ownerApp,
          'PATCH',
          `/workspaces/${workspaceA}/classifiers/non-input-restart`,
          {
            stages: [
              { kind: 'human' },
              {
                kind: 'static',
                entries: [{ when: { fact: 'work.paths.planned', matchesAny: ['apps/web/**'] }, tags: ['frontend'] }]
              },
              { kind: 'model', mode: 'shadow', inputs: ['task.title'], agreementErrorRate: 0.2 }
            ]
          }
        )

        expect(staticEditRes.status).toBe(200)
        const rev3 = yield* decodeClassifier(yield* readJson(staticEditRes))
        const exp3Id = rev3.agreementExperimentId

        expect(rev3.revision).toBe(3)
        expect(exp3Id).toBeDefined()
        expect(exp3Id).not.toBe(exp2Id)

        const exp2AfterStatic = yield* decodeExperimentShow(
          yield* readJson(yield* jsonReq(ownerApp, 'GET', `/workspaces/${workspaceA}/experiments/${exp2Id}`))
        )

        expect(exp2AfterStatic.status).toBe('stopped')

        const exp3AfterStatic = yield* decodeExperimentShow(
          yield* readJson(yield* jsonReq(ownerApp, 'GET', `/workspaces/${workspaceA}/experiments/${exp3Id}`))
        )

        expect(exp3AfterStatic.status).toBe('running')
        expect(exp3AfterStatic.errorRate).toBe(0.2)
        expect(exp3AfterStatic.arms).toEqual([
          { name: 'baseline', set: { classifierRevision: 0 } },
          { name: 'challenger', set: { classifierRevision: 3 } }
        ])

        const [exp3Row] = yield* Effect.promise(() =>
          runtime.runPromise(
            Db.use(db =>
              db
                .select()
                .from(experiments)
                .where(eq(experiments.id, exp3Id ?? ''))
                .limit(1)
            )
          )
        )

        if (exp3Row === undefined || exp3Row.startedAt === null) {
          throw new Error('Expected running exp3 row with startedAt')
        }

        const exp3StartedMs = exp3Row.startedAt.getTime()
        const evalNow = toDate(exp3StartedMs + 50_000)

        for (let i = 0; i < 25; i++) {
          const tid = `${prefix}-nonin-${i}`

          yield* Effect.promise(() => seedTask(tid, 600 + i))
          yield* Effect.promise(() =>
            runtime.runPromise(
              Db.use(db =>
                Effect.gen(function* () {
                  const at = toDate(exp3StartedMs + 1000 + i * 100)

                  yield* db.insert(taskClassifierCorrections).values({
                    id: `corr-${tid}`,
                    workspaceId: workspaceA,
                    taskId: tid,
                    classifierId: rev3.id,
                    classifierRevision: 3,
                    revision: 1,
                    tagsJson: ['frontend'],
                    by: ownerUser,
                    at
                  })

                  yield* db.insert(signals).values({
                    id: createId(),
                    workspaceId: workspaceA,
                    teamId: teamOpen,
                    subjectKind: 'task',
                    subjectId: tid,
                    name: 'classifier.agreement',
                    valueKind: 'boolean',
                    valueBoolean: true,
                    valueNumber: null,
                    valueEnum: null,
                    unit: null,
                    at,
                    source: 'classifier.correction',
                    key: classifierAgreementSignalKey(rev3.id, 'model'),
                    attributionJson: {
                      kind: 'classifier.agreement',
                      classifierId: rev3.id,
                      classifierName: rev3.name,
                      revision: 3,
                      stage: 'model',
                      mode: 'shadow',
                      correctionId: `corr-${tid}`
                    }
                  })
                })
              )
            )
          )
        }

        const results = yield* Effect.promise(() =>
          runtime.runPromise(
            Db.use(db => evaluateAgreementExperimentsForClassifier(db, workspaceA, teamOpen, rev3.id, { now: evalNow }))
          )
        )

        expect(results.length).toBe(1)
        expect(results[0]?.concluded).toBe(true)
        expect(results[0]?.verdicts.measures[0]?.nClusters).toBe(25)
        expect(results[0]?.verdicts.measures[0]?.excluded.missingData).toBe(0)

        const proposalId = results[0]?.proposalId

        if (proposalId === undefined) throw new Error('Expected auto-opened proposalId')

        const propDetail = yield* decodeProposalDetail(
          yield* readJson(yield* jsonReq(ownerApp, 'GET', `/proposals/${proposalId}`))
        )

        const revId = propDetail.revisions[0]?.id

        if (revId === undefined) throw new Error('Expected proposal revision id')

        const approveRes = yield* jsonReq(ownerApp, 'POST', `/proposals/${proposalId}/approve`, { revisionId: revId })

        expect(approveRes.status).toBe(200)

        const applyRes = yield* jsonReq(ownerApp, 'POST', `/proposals/${proposalId}/apply`, { revisionId: revId })

        expect(applyRes.status).toBe(200)
        const applied = yield* decodeAppliedBody(yield* readJson(applyRes))

        expect(applied.targetVersionBefore).toBe('3')
        expect(applied.targetVersionAfter).toBe('4')

        const afterApply = yield* decodeClassifier(
          yield* readJson(yield* jsonReq(ownerApp, 'GET', `/workspaces/${workspaceA}/classifiers/non-input-restart`))
        )

        expect(afterApply.stages[2]?.kind === 'model' ? afterApply.stages[2].mode : undefined).toBe('live')
      })
  )
})
