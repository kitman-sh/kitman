import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import {
  assignExperimentArm,
  createExperiment,
  experimentUnitKey,
  KitmanDb,
  startExperiment,
  updateExperiment
} from '@kitman/application'
import {
  createId,
  Experiment,
  ExperimentDeleted,
  ExperimentHistory,
  ExperimentList,
  ExperimentShow,
  ModelProfileSaved,
  Proposal,
  resolveWithArm
} from '@kitman/core'
import { encodeJsonStringSync } from '@kitman/core/json'
import type * as RuntimeType from '@kitman/core/runtime-type'
import { currentDate, wallClockMillis } from '@kitman/core/time'
import { members, organizations, teams, users } from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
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
import { ProposalService, ProposalServiceLive } from '../services/proposal.service'
import { TeamService } from '../services/team-context.service'
import { WorkspaceAccessService } from '../services/workspace-access.service'
import { NotificationsPgLive } from '@kitman/tasks/infrastructure'
import { TaskCommands } from '@kitman/tasks/application'
import { ExperimentRoutes } from './experiments'
import { ModelProfileRoutes } from './model-profiles'
import { ProposalRoutes } from './proposals'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const prefix = `exp-${wallClockMillis().toString(36)}-${createId().slice(0, 6)}`

const workspaceA = `${prefix}-ws-a`

const teamOpen = `${prefix}-team-open`

const teamPrivate = `${prefix}-team-priv`

const ownerUser = `${prefix}-owner`

const memberUser = `${prefix}-member`

const actorOf = (userId: string): ActorContext => ({ actorType: 'human', actorId: userId, userId })

const pgClient = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })

const dbLayer = DbLive.pipe(Layer.provide(pgClient))

const kitmanDbLayer = Layer.effect(
  KitmanDb,
  Effect.map(Db, db => db)
).pipe(Layer.provideMerge(dbLayer))

const accessLayer = Layer.succeed(
  WorkspaceAccessService,
  // SAFETY: test double; ExperimentRoutes and ModelProfileRoutes check requireWorkspaceMember and hiddenTeamIds.
  {
    requireWorkspaceMember: (actor: ActorContext, workspaceId: string) => {
      if (workspaceId !== workspaceA) return Effect.fail(new ForbiddenError('Workspace access denied'))

      if (actor.actorType === 'agent') {
        return Effect.succeed({ workspaceRole: 'member' as const, hiddenTeamIds: new Set<string>() })
      }

      let userId = ''

      if (actor.actorType === 'human') userId = actor.userId
      else if (actor.actorType === 'delegated_agent') userId = actor.delegatedByUserId

      if (userId !== ownerUser && userId !== memberUser)
        return Effect.fail(new ForbiddenError('Workspace access denied'))

      const role = userId === ownerUser ? ('owner' as const) : ('member' as const)

      return Effect.succeed({
        workspaceRole: role,
        hiddenTeamIds: role === 'owner' ? new Set<string>() : new Set<string>([teamPrivate])
      })
    }
  } as never
)

const teamLayer = Layer.succeed(
  TeamService,
  // SAFETY: test double; returns seeded Teams for this Workspace.
  {
    get: (teamId: string, workspaceId: string) => {
      if (workspaceId !== workspaceA) return Effect.fail(new NotFoundError('Team not found'))

      if (teamId === teamOpen)
        return Effect.succeed({ id: teamOpen, workspaceId: workspaceA, visibility: 'workspace' as const })

      if (teamId === teamPrivate)
        return Effect.succeed({ id: teamPrivate, workspaceId: workspaceA, visibility: 'private' as const })

      return Effect.fail(new NotFoundError('Team not found'))
    }
  } as never
)

const proposalLayer = ProposalServiceLive.pipe(
  Layer.provide(
    Layer.mergeAll(
      dbLayer,
      accessLayer,
      NotificationsPgLive.pipe(Layer.provide(pgClient)),
      // SAFETY: test double; these Proposals target Model Profiles / Agent Rules, not Tasks.
      Layer.succeed(TaskCommands, TaskCommands.of({} as never))
    )
  )
)

const runtimeLayer = Layer.mergeAll(kitmanDbLayer, accessLayer, teamLayer, proposalLayer)

const runtime = ManagedRuntime.make(runtimeLayer)

const ErrorLikeSchema = Schema.Struct({
  code: Schema.optionalKey(Schema.String),
  message: Schema.optionalKey(Schema.String)
})

const decodeErrorLike = Schema.decodeUnknownOption(ErrorLikeSchema)

const makeApp = (actor: ActorContext) =>
  new Elysia()
    .onError(({ code, error, set }) => {
      if (code === 'VALIDATION') {
        set.status = validationStatus(error)

        return { error: { code: 'validation_error', message: validationMessage(error) } }
      }

      const status = errorStatus(error)

      if (status !== undefined) {
        set.status = status
        const parsed = Option.getOrUndefined(decodeErrorLike(error))

        return {
          error: {
            code: parsed?.code ?? 'error',
            message: parsed?.message ?? 'Request failed'
          }
        }
      }

      set.status = 500
      const parsed = Option.getOrUndefined(decodeErrorLike(error))

      return {
        error: {
          code: 'internal',
          message: parsed?.message ?? 'Request failed'
        }
      }
    })
    .derive(() => ({
      actor,
      run: <A, E>(effect: Effect.Effect<A, E, KitmanDb | ProposalService | TeamService | WorkspaceAccessService>) =>
        runtime.runPromise(effect)
    }))
    .use(ModelProfileRoutes)
    .use(ExperimentRoutes)
    .use(ProposalRoutes)

const jsonRequest = (app: ReturnType<typeof makeApp>, method: string, path: string, body?: RuntimeType.JsonObject) => {
  const init: RequestInit = { method }

  if (body !== undefined) {
    init.headers = { 'content-type': 'application/json' }
    init.body = encodeJsonStringSync(body)
  }

  return Effect.tryPromise(() => app.handle(new Request(`http://localhost${path}`, init)))
}

const readJson = (response: Response) => Effect.tryPromise(() => response.json())

const decodeExp = Schema.decodeUnknownEffect(Experiment)

const decodeShow = Schema.decodeUnknownEffect(ExperimentShow)

const decodeHistory = Schema.decodeUnknownEffect(ExperimentHistory)

const decodeDeleted = Schema.decodeUnknownEffect(ExperimentDeleted)

const decodeList = Schema.decodeUnknownEffect(ExperimentList)

const decodeProfileSaved = Schema.decodeUnknownEffect(ModelProfileSaved)

const ErrorBodySchema = Schema.Struct({
  error: Schema.Struct({
    code: Schema.String,
    message: Schema.String
  })
})

const decodeErrorBody = Schema.decodeUnknownEffect(ErrorBodySchema)

const baseDraftBody = (overrides: RuntimeType.JsonObject = {}): RuntimeType.JsonObject => ({
  name: 'Builder trial',
  match: { agent: 'builder' },
  arms: [
    { name: 'control', set: {} },
    { name: 'challenger', set: { effort: 'high' } }
  ],
  baseline: 'control',
  design: 'paired',
  unit: 'task',
  measure: { signals: ['latency.ms', 'tokens.input'] },
  ...overrides
})

contract('ExperimentRoutes against Postgres (KIT-836)', () => {
  beforeAll(() =>
    runtime.runPromise(
      Effect.gen(function* () {
        const now = yield* currentDate

        yield* KitmanDb.use(db =>
          Effect.gen(function* () {
            yield* db
              .insert(users)
              .values([
                {
                  id: ownerUser,
                  name: 'Owner',
                  email: `${ownerUser}@test.local`,
                  emailVerified: true,
                  createdAt: now,
                  updatedAt: now
                },
                {
                  id: memberUser,
                  name: 'Member',
                  email: `${memberUser}@test.local`,
                  emailVerified: true,
                  createdAt: now,
                  updatedAt: now
                }
              ])
              .onConflictDoNothing()

            yield* db
              .insert(organizations)
              .values({ id: workspaceA, name: 'Workspace A', slug: workspaceA, createdAt: now, metadata: '{}' })
              .onConflictDoNothing()

            yield* db
              .insert(members)
              .values([
                {
                  id: `${prefix}-m-owner`,
                  organizationId: workspaceA,
                  userId: ownerUser,
                  role: 'owner',
                  createdAt: now
                },
                {
                  id: `${prefix}-m-member`,
                  organizationId: workspaceA,
                  userId: memberUser,
                  role: 'member',
                  createdAt: now
                }
              ])
              .onConflictDoNothing()

            yield* db
              .insert(teams)
              .values([
                { id: teamOpen, name: 'Open', organizationId: workspaceA, visibility: 'workspace', createdAt: now },
                { id: teamPrivate, name: 'Private', organizationId: workspaceA, visibility: 'private', createdAt: now }
              ])
              .onConflictDoNothing()
          })
        )
      })
    )
  )

  afterAll(() =>
    runtime
      .runPromise(KitmanDb.use(db => db.delete(organizations).where(eq(organizations.id, workspaceA))))
      .then(() => runtime.dispose())
  )

  it.live(
    'AC1: draft edits write revisions, running edits are refused, only drafts can be deleted, history is preserved',
    () =>
      Effect.gen(function* () {
        const owner = makeApp(actorOf(ownerUser))

        // Create draft
        const createRes = yield* jsonRequest(owner, 'POST', `/workspaces/${workspaceA}/experiments`, baseDraftBody())

        expect(createRes.status).toBe(200)
        const created = yield* decodeExp(yield* readJson(createRes))

        expect(created.status).toBe('draft')
        expect(created.revision).toBe(1)
        expect(created.errorRate).toBe(0.05)

        // Edit draft -> revision 2
        const updateRes = yield* jsonRequest(owner, 'PATCH', `/workspaces/${workspaceA}/experiments/${created.id}`, {
          name: 'Builder trial v2',
          errorRate: 0.08
        })

        expect(updateRes.status).toBe(200)
        const updated = yield* decodeExp(yield* readJson(updateRes))

        expect(updated.revision).toBe(2)
        expect(updated.name).toBe('Builder trial v2')
        expect(updated.errorRate).toBe(0.08)

        // Delete a separate draft -> preserves history
        const delDraftRes = yield* jsonRequest(
          owner,
          'POST',
          `/workspaces/${workspaceA}/experiments`,
          baseDraftBody({ name: 'Disposable draft', match: { agent: 'planner' } })
        )

        const delDraft = yield* decodeExp(yield* readJson(delDraftRes))
        const delRes = yield* jsonRequest(owner, 'DELETE', `/workspaces/${workspaceA}/experiments/${delDraft.id}`)

        expect(delRes.status).toBe(200)
        expect((yield* decodeDeleted(yield* readJson(delRes))).deleted).toBe(true)

        const delHistRes = yield* jsonRequest(
          owner,
          'GET',
          `/workspaces/${workspaceA}/experiments/${delDraft.id}/history`
        )

        expect(delHistRes.status).toBe(200)
        const delHist = yield* decodeHistory(yield* readJson(delHistRes))

        expect(delHist.deleted).toBe(true)
        expect(delHist.items.map(item => item.action)).toEqual(['created', 'deleted'])

        // Start first experiment
        const startRes = yield* jsonRequest(
          owner,
          'POST',
          `/workspaces/${workspaceA}/experiments/${created.id}/start`,
          {}
        )

        expect(startRes.status).toBe(200)
        const started = yield* decodeExp(yield* readJson(startRes))

        expect(started.status).toBe('running')
        expect(started.revision).toBe(3)

        // Editing running experiment is refused
        const editRunningRes = yield* jsonRequest(
          owner,
          'PATCH',
          `/workspaces/${workspaceA}/experiments/${created.id}`,
          { errorRate: 0.1 }
        )

        expect(editRunningRes.status).toBe(409)
        expect(yield* decodeErrorBody(yield* readJson(editRunningRes))).toMatchObject({
          error: { code: 'experiment_not_draft' }
        })

        // Deleting running experiment is refused
        const delRunningRes = yield* jsonRequest(owner, 'DELETE', `/workspaces/${workspaceA}/experiments/${created.id}`)

        expect(delRunningRes.status).toBe(409)
        expect(yield* decodeErrorBody(yield* readJson(delRunningRes))).toMatchObject({
          error: { code: 'experiment_not_draft' }
        })

        // Stop experiment -> immutable
        const stopRes = yield* jsonRequest(
          owner,
          'POST',
          `/workspaces/${workspaceA}/experiments/${created.id}/stop`,
          {}
        )

        expect(stopRes.status).toBe(200)
        const stopped = yield* decodeExp(yield* readJson(stopRes))

        expect(stopped.status).toBe('stopped')
        expect(stopped.revision).toBe(4)

        const editStoppedRes = yield* jsonRequest(
          owner,
          'PATCH',
          `/workspaces/${workspaceA}/experiments/${created.id}`,
          { name: 'Nope' }
        )

        expect(editStoppedRes.status).toBe(409)

        const histRes = yield* jsonRequest(owner, 'GET', `/workspaces/${workspaceA}/experiments/${created.id}/history`)

        const hist = yield* decodeHistory(yield* readJson(histRes))

        expect(hist.items.map(item => item.action)).toEqual(['created', 'updated', 'started', 'stopped'])
      })
  )

  it.live(
    'AC2: concurrent overlapping starts in the same Owner leave exactly one running, while a Team Experiment over the same Agent starts',
    () =>
      Effect.gen(function* () {
        const owner = makeApp(actorOf(ownerUser))

        const expA = yield* decodeExp(
          yield* readJson(
            yield* jsonRequest(
              owner,
              'POST',
              `/workspaces/${workspaceA}/experiments`,
              baseDraftBody({ name: 'Overlap A', match: { agent: 'coder', facts: { fact: 'task.type', is: 'bug' } } })
            )
          )
        )

        const expB = yield* decodeExp(
          yield* readJson(
            yield* jsonRequest(
              owner,
              'POST',
              `/workspaces/${workspaceA}/experiments`,
              baseDraftBody({
                name: 'Overlap B',
                match: { agent: 'coder', facts: { fact: 'task.type', is: 'feature' } }
              })
            )
          )
        )

        const teamExp = yield* decodeExp(
          yield* readJson(
            yield* jsonRequest(
              owner,
              'POST',
              `/workspaces/${workspaceA}/experiments`,
              baseDraftBody({ teamId: teamOpen, name: 'Team Coder', match: { agent: 'coder' } })
            )
          )
        )

        const [resA, resB] = yield* Effect.all(
          [
            jsonRequest(owner, 'POST', `/workspaces/${workspaceA}/experiments/${expA.id}/start`, {}),
            jsonRequest(owner, 'POST', `/workspaces/${workspaceA}/experiments/${expB.id}/start`, {})
          ],
          { concurrency: 'unbounded' }
        )

        const statuses = [resA.status, resB.status].sort((a, b) => a - b)

        expect(statuses).toEqual([200, 409])

        const loser = resA.status === 409 ? resA : resB
        const winnerRes = resA.status === 200 ? resA : resB
        const winner = yield* decodeExp(yield* readJson(winnerRes))
        const loserErr = yield* decodeErrorBody(yield* readJson(loser))

        expect(loserErr.error.code).toBe('experiment_overlap')
        expect(loserErr.error.message).toContain(winner.name)

        // Team Experiment over the same Agent starts cleanly
        const teamStartRes = yield* jsonRequest(
          owner,
          'POST',
          `/workspaces/${workspaceA}/experiments/${teamExp.id}/start`,
          { teamId: teamOpen }
        )

        expect(teamStartRes.status).toBe(200)

        // Clean up running experiments so later tests have a clean Owner
        yield* jsonRequest(owner, 'POST', `/workspaces/${workspaceA}/experiments/${winner.id}/stop`, {})
        yield* jsonRequest(owner, 'POST', `/workspaces/${workspaceA}/experiments/${teamExp.id}/stop`, {
          teamId: teamOpen
        })
      })
  )

  it.live('AC3: start pins Model Profile revisions on arms; later Profile edits do not change resolveWithArm', () =>
    Effect.gen(function* () {
      const owner = makeApp(actorOf(ownerUser))

      const profileRes = yield* jsonRequest(owner, 'POST', `/workspaces/${workspaceA}/model-profiles`, {
        name: 'exp-pin-prof',
        harness: 'claude',
        model: 'claude-sonnet-4-5',
        effort: 'medium'
      })

      expect(profileRes.status).toBe(200)
      const createdProfile = (yield* decodeProfileSaved(yield* readJson(profileRes))).profile

      expect(createdProfile.revision).toBe(1)

      const exp = yield* decodeExp(
        yield* readJson(
          yield* jsonRequest(
            owner,
            'POST',
            `/workspaces/${workspaceA}/experiments`,
            baseDraftBody({
              name: 'Pin test',
              match: { agent: 'pin-agent' },
              arms: [
                { name: 'control', set: {} },
                { name: 'challenger', set: { candidates: ['exp-pin-prof'] } }
              ]
            })
          )
        )
      )

      const started = yield* decodeExp(
        yield* readJson(yield* jsonRequest(owner, 'POST', `/workspaces/${workspaceA}/experiments/${exp.id}/start`, {}))
      )

      const challengerArm = started.arms.find(arm => arm.name === 'challenger')

      expect(challengerArm).toBeDefined()

      if (challengerArm === undefined) return

      expect(challengerArm.pinnedProfiles).toEqual([
        {
          name: 'exp-pin-prof',
          profileId: createdProfile.id,
          revision: 1,
          owner: { workspaceId: workspaceA },
          harness: 'claude',
          model: 'claude-sonnet-4-5',
          effort: 'medium'
        }
      ])

      // Edit the Profile to revision 2
      const editedRes = yield* jsonRequest(owner, 'PATCH', `/workspaces/${workspaceA}/model-profiles/exp-pin-prof`, {
        model: 'claude-opus-9-9',
        effort: 'xhigh'
      })

      expect(editedRes.status).toBe(200)
      const editedProfile = (yield* decodeProfileSaved(yield* readJson(editedRes))).profile

      expect(editedProfile.revision).toBe(2)

      // resolveWithArm still uses revision 1 even when editedProfile (rev 2) is passed as fallback
      const resolved = resolveWithArm(
        {
          agent: { id: 'pin-agent', extendsChain: ['pin-agent'] },
          fallbackProfiles: [editedProfile]
        },
        started,
        challengerArm
      )

      expect(resolved.candidates).toEqual([
        {
          choice: { harness: 'claude', model: 'claude-sonnet-4-5', effort: 'medium' },
          source: { kind: 'profile', profileId: createdProfile.id, revision: 1 },
          effortSource: 'candidate'
        }
      ])

      yield* jsonRequest(owner, 'POST', `/workspaces/${workspaceA}/experiments/${started.id}/stop`, {})
    })
  )

  it.live('AC5: sticky arm assignment on a Task unit is reused for every Step of that Task', () =>
    Effect.gen(function* () {
      const exp = yield* Effect.tryPromise(() =>
        runtime.runPromise(
          KitmanDb.use(db =>
            Effect.gen(function* () {
              const created = yield* createExperiment(
                db,
                { workspaceId: workspaceA },
                {
                  name: 'Sticky Task exp',
                  match: { agent: 'sticky-agent' },
                  arms: [
                    { name: 'control', set: { candidates: [{ harness: 'claude', model: 'claude-sonnet-4-5' }] } },
                    { name: 'challenger', set: { candidates: [{ harness: 'codex', model: 'gpt-5' }] } }
                  ],
                  baseline: 'control',
                  design: 'split',
                  shares: { control: 50, challenger: 50 },
                  guardrails: [{ signal: 'served', margin: 0.1 }],
                  unit: 'task',
                  measure: { signals: ['latency.ms'] },
                  userId: ownerUser
                }
              )

              return yield* startExperiment(db, { workspaceId: workspaceA }, created.id, { userId: ownerUser })
            })
          )
        )
      )

      const taskKey1 = experimentUnitKey('task', { taskId: 'task-42', runId: 'run-1', stepKey: 'plan' })
      const taskKey2 = experimentUnitKey('task', { taskId: 'task-42', runId: 'run-2', stepKey: 'build' })

      expect(taskKey1).toBe(taskKey2)

      const [first, second] = yield* Effect.all(
        [
          Effect.tryPromise(() =>
            runtime.runPromise(KitmanDb.use(db => assignExperimentArm(db, { experimentId: exp.id, unitKey: taskKey1 })))
          ),
          Effect.tryPromise(() =>
            runtime.runPromise(KitmanDb.use(db => assignExperimentArm(db, { experimentId: exp.id, unitKey: taskKey2 })))
          )
        ],
        { concurrency: 'unbounded' }
      )

      expect(first.id).toBe(second.id)
      expect(first.arm).toBe(second.arm)

      // Subsequent call with a different preferredArm still returns the sticky assignment
      const third = yield* Effect.tryPromise(() =>
        runtime.runPromise(
          KitmanDb.use(db =>
            assignExperimentArm(db, {
              experimentId: exp.id,
              unitKey: taskKey1,
              preferredArm: first.arm === 'control' ? 'challenger' : 'control'
            })
          )
        )
      )

      expect(third.arm).toBe(first.arm)
    })
  )

  it.live(
    'AC7: errorRate defaults to 0.05, honors 0.1, refuses 0 and 1 at create/update (DB CHECK guards start), and computes perInterval = errorRate / 2',
    () =>
      Effect.gen(function* () {
        const owner = makeApp(actorOf(ownerUser))

        // Omitted errorRate -> explicitly stored 0.05
        const defaultExp = yield* decodeExp(
          yield* readJson(
            yield* jsonRequest(
              owner,
              'POST',
              `/workspaces/${workspaceA}/experiments`,
              baseDraftBody({ name: 'Default rate', match: { agent: 'rate-a' } })
            )
          )
        )

        expect(defaultExp.errorRate).toBe(0.05)

        const defaultHist = yield* decodeHistory(
          yield* readJson(
            yield* jsonRequest(owner, 'GET', `/workspaces/${workspaceA}/experiments/${defaultExp.id}/history`)
          )
        )

        expect(defaultHist.items[0]?.errorRate).toBe(0.05)

        // Explicit 0.1 -> stored 0.1; show returns perInterval = 0.1 / 2 = 0.05 (2 measures, 1 challenger)
        const explicitExp = yield* decodeExp(
          yield* readJson(
            yield* jsonRequest(
              owner,
              'POST',
              `/workspaces/${workspaceA}/experiments`,
              baseDraftBody({ name: 'Explicit rate', match: { agent: 'rate-b' }, errorRate: 0.1 })
            )
          )
        )

        expect(explicitExp.errorRate).toBe(0.1)

        const shown = yield* decodeShow(
          yield* readJson(yield* jsonRequest(owner, 'GET', `/workspaces/${workspaceA}/experiments/${explicitExp.id}`))
        )

        expect(shown.errorRate).toBe(0.1)
        expect(shown.perInterval).toBeCloseTo(0.05, 10)

        // 0 and 1 refused at create and update
        for (const bad of [0, 1]) {
          const badCreate = yield* jsonRequest(
            owner,
            'POST',
            `/workspaces/${workspaceA}/experiments`,
            baseDraftBody({ name: `Bad ${bad}`, errorRate: bad })
          )

          expect(badCreate.status).toBe(400)

          const badUpdate = yield* jsonRequest(
            owner,
            'PATCH',
            `/workspaces/${workspaceA}/experiments/${explicitExp.id}`,
            { errorRate: bad }
          )

          expect(badUpdate.status).toBe(400)
        }

        // Application layer also refuses out-of-range errorRate
        const appBadUpdate = yield* Effect.tryPromise(() =>
          runtime.runPromise(
            KitmanDb.use(db =>
              Effect.exit(
                updateExperiment(db, { workspaceId: workspaceA }, explicitExp.id, { errorRate: 1, userId: ownerUser })
              )
            )
          )
        )

        expect(appBadUpdate._tag).toBe('Failure')

        // DB CHECK (`experiments_error_rate_check`) prevents inserting invalid errorRate rows to exercise at start.
        // Start explicitExp, verify errorRate cannot change while running
        yield* jsonRequest(owner, 'POST', `/workspaces/${workspaceA}/experiments/${explicitExp.id}/start`, {})

        const runningChange = yield* jsonRequest(
          owner,
          'PATCH',
          `/workspaces/${workspaceA}/experiments/${explicitExp.id}`,
          { errorRate: 0.05 }
        )

        expect(runningChange.status).toBe(409)
        yield* jsonRequest(owner, 'POST', `/workspaces/${workspaceA}/experiments/${explicitExp.id}/stop`, {})
      })
  )

  it.live('enforces the same permissions as Agent Rules (member read-only on Workspace, 404 on private Team)', () =>
    Effect.gen(function* () {
      const member = makeApp(actorOf(memberUser))

      const listRes = yield* jsonRequest(member, 'GET', `/workspaces/${workspaceA}/experiments`)

      expect(listRes.status).toBe(200)
      expect((yield* decodeList(yield* readJson(listRes))).workspaceId).toBe(workspaceA)

      const createRes = yield* jsonRequest(
        member,
        'POST',
        `/workspaces/${workspaceA}/experiments`,
        baseDraftBody({ name: 'Unauthorized' })
      )

      expect(createRes.status).toBe(403)

      const privateRes = yield* jsonRequest(
        member,
        'GET',
        `/workspaces/${workspaceA}/experiments?teamId=${teamPrivate}`
      )

      expect(privateRes.status).toBe(404)
    })
  )

  it.live('allows clearing sample with null when switching a draft replay Experiment to paired', () =>
    Effect.gen(function* () {
      const owner = makeApp(actorOf(ownerUser))

      const createdRes = yield* jsonRequest(
        owner,
        'POST',
        `/workspaces/${workspaceA}/experiments`,
        baseDraftBody({
          name: 'Replay to Paired Switch',
          design: 'replay',
          sample: { since: '2026-01-01T00:00:00.000Z', limit: 5 }
        })
      )

      expect(createdRes.status).toBe(200)
      const created = yield* decodeExp(yield* readJson(createdRes))

      expect(created.design).toBe('replay')
      expect(created.sample).toEqual({ since: '2026-01-01T00:00:00.000Z', limit: 5 })

      const withoutClearRes = yield* jsonRequest(
        owner,
        'PATCH',
        `/workspaces/${workspaceA}/experiments/${created.id}`,
        { design: 'paired' }
      )

      expect(withoutClearRes.status).toBe(400)

      const switchedRes = yield* jsonRequest(owner, 'PATCH', `/workspaces/${workspaceA}/experiments/${created.id}`, {
        design: 'paired',
        sample: null
      })

      expect(switchedRes.status).toBe(200)
      const switched = yield* decodeExp(yield* readJson(switchedRes))

      expect(switched.design).toBe('paired')
      expect(switched.sample).toBeUndefined()
    })
  )

  it.live('refuses starting a replay Experiment via API when no explicit sample is configured', () =>
    Effect.gen(function* () {
      const owner = makeApp(actorOf(ownerUser))

      const createdRes = yield* jsonRequest(
        owner,
        'POST',
        `/workspaces/${workspaceA}/experiments`,
        baseDraftBody({
          name: 'Replay Without Sample',
          design: 'replay'
        })
      )

      expect(createdRes.status).toBe(200)
      const created = yield* decodeExp(yield* readJson(createdRes))

      const startRes = yield* jsonRequest(
        owner,
        'POST',
        `/workspaces/${workspaceA}/experiments/${created.id}/start`,
        {}
      )

      expect(startRes.status).toBe(400)
    })
  )

  it.live(
    'AC3/AC4/AC5: POST /experiments/:id/propose opens a Proposal, agent actor cannot approve, human approve+apply+revert updates and restores revision, stale apply returns 409',
    () =>
      Effect.gen(function* () {
        const owner = makeApp(actorOf(ownerUser))

        const profileRes = yield* jsonRequest(owner, 'POST', `/workspaces/${workspaceA}/model-profiles`, {
          name: `${prefix}-prof`,
          harness: 'pi',
          model: 'sol-base',
          effort: 'high'
        })

        expect(profileRes.status).toBe(200)
        const { profile } = yield* Schema.decodeUnknownEffect(ModelProfileSaved)(yield* readJson(profileRes))

        const expRes = yield* jsonRequest(
          owner,
          'POST',
          `/workspaces/${workspaceA}/experiments`,
          baseDraftBody({
            name: 'Propose Route Experiment',
            arms: [
              { name: 'sol', set: { candidates: [profile.name] } },
              { name: 'astra', set: { candidates: [{ harness: 'pi', model: 'astra-next', effort: 'medium' }] } }
            ],
            baseline: 'sol'
          })
        )

        expect(expRes.status).toBe(200)
        const exp = yield* decodeExp(yield* readJson(expRes))

        // Open proposal by hand for non-qualifying draft arm
        const proposeRes = yield* jsonRequest(
          owner,
          'POST',
          `/workspaces/${workspaceA}/experiments/${exp.id}/propose`,
          { arm: 'astra' }
        )

        expect(proposeRes.status).toBe(200)
        const proposal = yield* Schema.decodeUnknownEffect(Proposal)(yield* readJson(proposeRes))

        expect(proposal.target).toEqual({ type: 'model_profile', id: profile.id })
        expect(proposal.summary).toContain('does not qualify')
        expect(proposal.summary).toContain(exp.id)

        const detail = yield* Effect.promise(() =>
          runtime.runPromise(Effect.flatMap(ProposalService, svc => svc.get(proposal.id)))
        )

        const revId = detail.revisions[0]?.id

        expect(revId).toBeDefined()

        if (revId === undefined) return

        // AC4: autonomous agent actor cannot approve over HTTP
        const agentApp = makeApp({
          actorType: 'agent',
          actorId: `agent-${prefix}`,
          agentId: `agent-${prefix}`
        })

        const agentApproveRes = yield* jsonRequest(agentApp, 'POST', `/proposals/${proposal.id}/approve`, {})

        expect(agentApproveRes.status).toBe(400)
        const agentApproveBody = yield* Schema.decodeUnknownEffect(ErrorBodySchema)(yield* readJson(agentApproveRes))

        expect(agentApproveBody.error.message).toContain('Autonomous agents cannot decide or apply durable Proposals.')

        // AC4: delegated step agent actor cannot approve over HTTP
        const stepAgentApp = makeApp({
          actorType: 'delegated_agent',
          actorId: `step-${prefix}`,
          delegatedByUserId: ownerUser,
          toolName: 'loop',
          credentialType: 'agent_auth',
          inStep: true
        })

        const stepApproveRes = yield* jsonRequest(stepAgentApp, 'POST', `/proposals/${proposal.id}/approve`, {})

        expect(stepApproveRes.status).toBe(400)
        const stepApproveBody = yield* Schema.decodeUnknownEffect(ErrorBodySchema)(yield* readJson(stepApproveRes))

        expect(stepApproveBody.error.message).toContain('Only a person decides, applies, or reverts')

        // Human owner approves over HTTP
        const approveRes = yield* jsonRequest(owner, 'POST', `/proposals/${proposal.id}/approve`, {})

        expect(approveRes.status).toBe(200)
        const approved = yield* Schema.decodeUnknownEffect(Proposal)(yield* readJson(approveRes))

        expect(approved.status).toBe('approved')

        const AppliedBodySchema = Schema.Struct({
          id: Schema.String,
          targetVersionBefore: Schema.optionalKey(Schema.String),
          targetVersionAfter: Schema.optionalKey(Schema.String)
        })

        // Human owner applies over HTTP -> writes rev 2
        const applyRes = yield* jsonRequest(owner, 'POST', `/proposals/${proposal.id}/apply`, { revisionId: revId })

        expect(applyRes.status).toBe(200)
        const applied = yield* Schema.decodeUnknownEffect(AppliedBodySchema)(yield* readJson(applyRes))

        expect(applied.targetVersionBefore).toBe('1')
        expect(applied.targetVersionAfter).toBe('2')

        // Human owner reverts over HTTP -> restores rev 1 as rev 3
        const revertRes = yield* jsonRequest(owner, 'POST', `/proposals/${proposal.id}/revert`, {
          revisionId: revId,
          revertOfApplicationId: applied.id
        })

        expect(revertRes.status).toBe(200)
        const reverted = yield* Schema.decodeUnknownEffect(AppliedBodySchema)(yield* readJson(revertRes))

        expect(reverted.targetVersionBefore).toBe('2')
        expect(reverted.targetVersionAfter).toBe('3')

        // Second proposal opened at rev 3, then profile edited to rev 4 -> HTTP apply refused with 409 proposal_target_stale
        const propose2Res = yield* jsonRequest(
          owner,
          'POST',
          `/workspaces/${workspaceA}/experiments/${exp.id}/propose`,
          { arm: 'astra' }
        )

        expect(propose2Res.status).toBe(200)
        const proposal2 = yield* Schema.decodeUnknownEffect(Proposal)(yield* readJson(propose2Res))

        const detail2 = yield* Effect.promise(() =>
          runtime.runPromise(Effect.flatMap(ProposalService, svc => svc.get(proposal2.id)))
        )

        const rev2Id = detail2.revisions[0]?.id

        expect(rev2Id).toBeDefined()

        if (rev2Id === undefined) return

        const approve2Res = yield* jsonRequest(owner, 'POST', `/proposals/${proposal2.id}/approve`, {})

        expect(approve2Res.status).toBe(200)

        const editRes = yield* jsonRequest(owner, 'PATCH', `/workspaces/${workspaceA}/model-profiles/${profile.name}`, {
          model: 'sol-manually-edited'
        })

        expect(editRes.status).toBe(200)

        const staleRes = yield* jsonRequest(owner, 'POST', `/proposals/${proposal2.id}/apply`, { revisionId: rev2Id })

        expect(staleRes.status).toBe(409)
        const staleBody = yield* Schema.decodeUnknownEffect(ErrorBodySchema)(yield* readJson(staleRes))

        expect(staleBody.error.code).toBe('proposal_target_stale')
        expect(staleBody.error.message).toContain('stale')
      })
  )

  it.live(
    'KIT-847: validates split/canary/guardrails on HTTP create/update and enforces personDeciding on advance',
    () =>
      Effect.gen(function* () {
        const owner = makeApp(actorOf(ownerUser))
        const member = makeApp(actorOf(memberUser))

        const delegatedNoStep = makeApp({
          actorType: 'delegated_agent',
          actorId: 'agent-1',
          delegatedByUserId: ownerUser,
          toolName: 'claude-code',
          credentialType: 'agent_auth'
        })

        const delegatedInStep = makeApp({
          actorType: 'delegated_agent',
          actorId: 'agent-1',
          delegatedByUserId: ownerUser,
          toolName: 'claude-code',
          credentialType: 'agent_auth',
          inStep: true
        })

        const autonomousAgent = makeApp({
          actorType: 'agent',
          actorId: 'auto-agent-1',
          agentId: 'auto-agent-1'
        })

        const humanConverse = makeApp({
          actorType: 'human',
          actorId: ownerUser,
          userId: ownerUser,
          converse: {
            runId: 'run-conv-1',
            step: 'talk',
            lease: 'lease-1',
            grants: []
          }
        })

        const twoArms = [
          { name: 'baseline', set: { candidates: [{ harness: 'claude', model: 'claude-sonnet-4-5' }] } },
          { name: 'challenger', set: { candidates: [{ harness: 'codex', model: 'gpt-5' }] } }
        ]

        // Bad split shares (sum != 100) refused with 400
        const badSplitRes = yield* jsonRequest(owner, 'POST', `/workspaces/${workspaceA}/experiments`, {
          name: 'Bad HTTP split',
          match: { agent: 'http-split-bad' },
          arms: twoArms,
          baseline: 'baseline',
          design: 'split',
          shares: { baseline: 70, challenger: 20 },
          guardrails: [{ signal: 'served', margin: 0.1 }],
          unit: 'task',
          measure: { signals: ['latency.ms'] }
        })

        expect(badSplitRes.status).toBe(400)

        // Bad canary guardrail (failed.reason) refused with 400
        const badGuardrailRes = yield* jsonRequest(owner, 'POST', `/workspaces/${workspaceA}/experiments`, {
          name: 'Bad HTTP canary guardrail',
          match: { agent: 'http-canary-bad' },
          arms: twoArms,
          baseline: 'baseline',
          design: 'canary',
          steps: [10, 50],
          guardrails: [{ signal: 'failed.reason', margin: 0.1 }],
          unit: 'task',
          measure: { signals: ['latency.ms'] }
        })

        expect(badGuardrailRes.status).toBe(400)

        // Valid canary starts at step 0
        const createRes = yield* jsonRequest(owner, 'POST', `/workspaces/${workspaceA}/experiments`, {
          name: 'HTTP canary',
          match: { agent: `http-canary-${createId().slice(0, 6)}` },
          arms: twoArms,
          baseline: 'baseline',
          design: 'canary',
          steps: [20, 60],
          guardrails: [{ signal: 'served', margin: 0.1 }],
          unit: 'task',
          measure: { signals: ['latency.ms'] }
        })

        expect(createRes.status).toBe(200)
        const created = yield* Schema.decodeUnknownEffect(Experiment)(yield* readJson(createRes))

        expect(created.currentStepIndex).toBe(0)

        const startRes = yield* jsonRequest(
          owner,
          'POST',
          `/workspaces/${workspaceA}/experiments/${created.id}/start`,
          {}
        )

        expect(startRes.status).toBe(200)

        // Delegated agent without personsWords refused (403 persons_words_missing)
        const noWordsRes = yield* jsonRequest(
          delegatedNoStep,
          'POST',
          `/workspaces/${workspaceA}/experiments/${created.id}/advance`,
          {}
        )

        expect(noWordsRes.status).toBe(403)
        const noWordsBody = yield* Schema.decodeUnknownEffect(ErrorBodySchema)(yield* readJson(noWordsRes))

        expect(noWordsBody.error.code).toBe('persons_words_missing')

        // Delegated agent inside a Step refused (403)
        const inStepRes = yield* jsonRequest(
          delegatedInStep,
          'POST',
          `/workspaces/${workspaceA}/experiments/${created.id}/advance`,
          { personsWords: 'advance it' }
        )

        expect(inStepRes.status).toBe(403)

        // Autonomous agent refused (403)
        const autoRes = yield* jsonRequest(
          autonomousAgent,
          'POST',
          `/workspaces/${workspaceA}/experiments/${created.id}/advance`,
          { personsWords: 'advance it' }
        )

        expect(autoRes.status).toBe(403)

        // Converse human refused (403)
        const converseRes = yield* jsonRequest(
          humanConverse,
          'POST',
          `/workspaces/${workspaceA}/experiments/${created.id}/advance`,
          {}
        )

        expect(converseRes.status).toBe(403)

        // Non-admin member refused (403)
        const memberRes = yield* jsonRequest(
          member,
          'POST',
          `/workspaces/${workspaceA}/experiments/${created.id}/advance`,
          {}
        )

        expect(memberRes.status).toBe(403)

        // Delegated agent outside Step WITH personsWords advances step 0 -> 1
        const delegatedOkRes = yield* jsonRequest(
          delegatedNoStep,
          'POST',
          `/workspaces/${workspaceA}/experiments/${created.id}/advance`,
          { personsWords: 'advance the canary to 60%' }
        )

        expect(delegatedOkRes.status).toBe(200)
        const advanced = yield* Schema.decodeUnknownEffect(Experiment)(yield* readJson(delegatedOkRes))

        expect(advanced.currentStepIndex).toBe(1)

        // Human owner trying to advance past last step refused (409)
        const pastLastRes = yield* jsonRequest(
          owner,
          'POST',
          `/workspaces/${workspaceA}/experiments/${created.id}/advance`,
          {}
        )

        expect(pastLastRes.status).toBe(409)
      })
  )
})
