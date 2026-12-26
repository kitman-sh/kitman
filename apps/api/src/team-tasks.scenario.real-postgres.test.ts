import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import {
  CredentialEncryptionService,
  KitmanDb,
  ProgramRunStore,
  type ClaimedOrchestration,
  type ProgramLease
} from '@kitman/application'
import { deployedLoop } from '@kitman/application/deployed-loop'
import { createId } from '@kitman/core'
import { digestSha256, hmacSha256 } from '@kitman/core/crypto'
import { encodeJsonStringSync } from '@kitman/core/json'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  agentHosts,
  agents,
  changeRequests,
  changeRequestTasks,
  deploys,
  integrations,
  members,
  organizations,
  releaseCommits,
  releases,
  repoBindings,
  runnerReplicas,
  runners,
  runs,
  users
} from '@kitman/db'
import { testBetterAuthSecret, testPostgresUrl } from '@kitman/db/test-postgres'
import {
  KitmanEffectClient,
  type KitmanClientError,
  type TeamDetail,
  type TeamTask,
  type TeamTaskEdit
} from '@kitman-sh/sdk/effect'
import { eq } from 'drizzle-orm'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import { tmpdir } from 'node:os'
import { createApp } from './app'
import { AppConfig, AppConfigLive } from './infra/config'
import { AppLayer } from './layer'

const scenario = testPostgresUrl === undefined ? describe.skip : describe

const id = `team-tasks-${process.pid}-${wallClockMillis()}-${createId()}`

const workspaceId = `${id}-workspace`

const runnerId = `${id}-runner`

const replicaId = `${id}-replica`

const webhookSecret = 'scenario-webhook-secret'

const ada = `${id}-ada`

const bob = `${id}-bob`

const cy = `${id}-cy`

const runtime = ManagedRuntime.make(
  Layer.merge(AppLayer, AppConfigLive).pipe(
    Layer.provide(
      ConfigProvider.layer(
        ConfigProvider.fromUnknown({
          POSTGRES_URL: testPostgresUrl ?? 'postgres://unused',
          BETTER_AUTH_SECRET: testBetterAuthSecret,
          BETTER_AUTH_URL: 'http://localhost:3000',
          KITMAN_CREDENTIAL_ENCRYPTION_KEY: `${id}-credential-key`,
          KITMAN_ASSET_LOCAL_DIR: `${tmpdir()}/${id}-assets`
        })
      )
    )
  )
)

type Services = ManagedRuntime.ManagedRuntime.Services<typeof runtime>

const inApp = <A, E>(effect: Effect.Effect<A, E, Services>) => Effect.promise(() => runtime.runPromise(effect))

/** Sign-in stubbed: the bearer token is the person's id. */
const auth = {
  handler: () => new Response('auth'),
  api: {
    oauth2UserInfo: ({ headers }: { readonly headers: Headers }) => {
      const userId = headers.get('authorization')?.replace('Bearer ', '')

      return Promise.resolve(userId === undefined ? null : { sub: userId, name: userId })
    },
    getSession: () => Promise.resolve(null),
    getAgentSession: () => Promise.resolve(null)
  }
}

const app = Effect.gen(function* () {
  const context = yield* Effect.context<never>()

  // SAFETY: the stub covers the auth calls the routes under test make.
  return yield* createApp({ context, config: yield* AppConfig, auth: auth as never })
})

const started = Effect.runSync(Effect.cached(Effect.promise(() => runtime.runPromise(app))))

const handle = (request: Request) => Effect.runPromise(started).then(api => api.handle(request))

const as = (userId: string) =>
  new KitmanEffectClient({
    baseUrl: 'http://kitman.test',
    headers: { authorization: `Bearer ${userId}` },
    fetch: Object.assign((input: RequestInfo | URL, init?: RequestInit) => handle(new Request(input, init)), {
      preconnect: () => {}
    })
  })

/** Ada, Bob and Cy in a Workspace with a GitHub-connected repository, a Runner serving all of it, and Build and Research. */
const seed = Effect.gen(function* () {
  const db = yield* KitmanDb
  const encryption = yield* CredentialEncryptionService
  const now = toDate(wallClockMillis())
  const later = toDate(now.getTime() + 60 * 60 * 1000)

  yield* db.insert(organizations).values({ id: workspaceId, name: 'Scenario', slug: workspaceId, createdAt: now })

  for (const person of [ada, bob, cy]) {
    yield* db.insert(users).values({ id: person, name: person, email: `${person}@example.test` })
    yield* db
      .insert(members)
      .values({ id: `${person}-member`, organizationId: workspaceId, userId: person, role: 'member', createdAt: now })
  }

  yield* db.insert(repoBindings).values({
    id: `${id}-repo`,
    workspaceId,
    provider: 'github',
    host: 'github.com',
    owner: 'acme',
    name: 'platform',
    repositoryUrl: 'https://github.com/acme/platform.git',
    defaultTargetBranch: 'master',
    createdAt: now,
    updatedAt: now
  })
  yield* db.insert(integrations).values({
    id: `${id}-github`,
    workspaceId,
    provider: 'github',
    encryptedCredentialsJson: yield* encryption.encryptJson({ webhookSecret }),
    settingsJson: { host: 'github.com', authKind: 'github_app', appId: '1', installationId: '2' },
    connectedAt: now,
    createdAt: now,
    updatedAt: now
  })
  yield* db.insert(agentHosts).values({ id: `${id}-host`, createdAt: now, updatedAt: now })
  yield* db.insert(agents).values({
    id: `${id}-agent`,
    name: 'runner',
    hostId: `${id}-host`,
    mode: 'autonomous',
    publicKey: '{}',
    createdAt: now,
    updatedAt: now
  })
  yield* db.insert(runners).values({
    id: runnerId,
    workspaceId,
    agentIdentityId: `${id}-agent`,
    scopeKind: 'workspace',
    teamAccessMode: 'all',
    name: 'Scenario runner',
    status: 'active',
    capabilitiesJson: {
      harnesses: ['pi'],
      configWriters: [],
      sandboxBackends: [],
      deliveryTools: [],
      bun: { available: true },
      secretProviderTypes: [],
      resourceLimits: {}
    },
    lastHeartbeatAt: later,
    credentialProvisionedAt: now,
    createdAt: now,
    updatedAt: now
  })
  yield* db.insert(runnerReplicas).values({
    id: replicaId,
    workspaceId,
    runnerId,
    name: 'a',
    status: 'active',
    healthStatus: 'healthy',
    drainState: 'accepting',
    capacityJson: { ioConcurrency: 2, computeConcurrency: 2 },
    lastHeartbeatAt: later,
    createdAt: now,
    updatedAt: now
  })

  const taskInput = { type: 'object', properties: { taskId: { type: 'string' } }, required: ['taskId'] }

  for (const [loopSlug, capabilities, checkout] of [
    ['build', ['agent_work', 'ask', 'call', 'verify', 'change_request', 'write_back'], 'write'],
    ['research', ['agent_work'], 'none']
  ] as const)
    yield* deployedLoop({
      workspaceId,
      digest: digestSha256(`${id}:${loopSlug}`, 'hex'),
      loopSlug,
      manifest: { id: loopSlug, capabilities: [...capabilities], checkout, input: taskInput },
      bundle: loopSlug
    })
})

/** The next Run on offer to the Runner, as its replica claims it. */
const claim = (teamId: string) =>
  inApp(
    Effect.flatMap(ProgramRunStore, store =>
      store.claimOrchestration({
        workspaceId,
        teamIds: [teamId],
        runnerId,
        runnerReplicaId: replicaId,
        capacitySlot: createId(),
        idempotencyKey: createId(),
        leaseDurationSeconds: 600
      })
    )
  ).pipe(
    Effect.filterOrElse(
      (claimed): claimed is ClaimedOrchestration => claimed !== undefined,
      () => Effect.die('nothing on offer')
    )
  )

const leaseOf = (claimed: ClaimedOrchestration): ProgramLease => ({
  workUnitId: claimed.id,
  leaseOwnerId: claimed.lease.leaseOwnerId,
  runnerReplicaId: claimed.lease.runnerReplicaId,
  leaseId: claimed.lease.leaseId,
  attempt: claimed.lease.attempt,
  fencingToken: claimed.lease.fencingToken,
  capacitySlot: claimed.lease.capacitySlot
})

const pullRequest = (input: { readonly number: number; readonly branch: string; readonly merged: boolean }) =>
  encodeJsonStringSync({
    action: input.merged ? 'closed' : 'opened',
    number: input.number,
    repository: {
      id: 'repository-1',
      full_name: 'acme/platform',
      html_url: 'https://github.com/acme/platform'
    },
    pull_request: {
      number: input.number,
      html_url: `https://github.com/acme/platform/pull/${input.number}`,
      title: 'Fix the login loop',
      state: input.merged ? 'closed' : 'open',
      draft: false,
      merged: input.merged,
      head: { ref: input.branch, sha: 'abcdef1234567890abcdef1234567890abcdef12' },
      base: { ref: 'master', sha: '1111111234567890abcdef1234567890abcdef12' }
    }
  })

/** A signed GitHub delivery to the provider webhook route. */
const deliver = (body: string) =>
  Effect.promise(() =>
    handle(
      new Request(`http://kitman.test/v1/workspaces/${workspaceId}/connections/github/events`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'X-GitHub-Event': 'pull_request',
          'X-GitHub-Delivery': createId(),
          'X-Hub-Signature-256': `sha256=${hmacSha256(webhookSecret, new TextEncoder().encode(body), 'hex')}`
        },
        body
      })
    )
  ).pipe(Effect.map(response => response.status))

const stateOf = (team: TeamDetail, name: string) => {
  const found = team.states.find(state => state.name === name)

  if (found === undefined) throw new Error(`${team.key} has no ${name}`)

  return found.id
}

/** The states the Task moved to, by name, with what moved it. */
const movesOf = (task: TeamTask, team: TeamDetail) =>
  Effect.map(as(ada).getTeamTaskHistory(workspaceId, task.id), history =>
    history.items.flatMap(({ change, cause }) =>
      change.event === 'TaskStateChanged'
        ? [{ to: team.states.find(state => state.id === change.toStateId)?.name, cause: cause.kind }]
        : []
    )
  )

/** The person's Inbox item about a subject: the kinds it holds and what it still asks of them. */
const inboxAbout = (userId: string, subjectId: string) =>
  Effect.map(as(userId).listInbox(workspaceId, { filter: 'inbox' }), inbox => {
    const item = inbox.items.find(candidate => candidate.subject.id === subjectId)

    return { kinds: (item?.notifications ?? []).map(notification => notification.kind), action: item?.action }
  })

scenario('Teams, Triage, the Inbox and agents, end to end through the SDK on Postgres', () => {
  beforeAll(() => runtime.runPromise(seed))

  afterAll(() => runtime.dispose())

  it.live(
    'takes work from a Team’s Triage through agents, ChangeRequests, other Teams and the Inbox',
    () =>
      Effect.gen(function* () {
        // 1. A Workspace member creates Teams ENG and SEC.
        const engCreated = yield* as(ada).createTeam(workspaceId, { name: 'Engineering', key: 'ENG' })
        const sec = yield* as(ada).createTeam(workspaceId, { name: 'Security', key: 'SEC' })

        yield* as(ada).addTeamMember(workspaceId, engCreated.id, { userId: bob })
        yield* as(ada).setTeamTriage(workspaceId, engCreated.id, true)
        const eng = yield* as(ada).setTeamTriageRotation(workspaceId, engCreated.id, [bob])
        const delivery = yield* as(ada).getTeamDeliverySettings(eng.id)

        yield* as(ada).updateTeamDeliverySettings(eng.id, {
          defaultRepoBindingId: `${id}-repo`,
          expectedRevision: delivery.revision
        })
        const outside = yield* as(ada).createLabel(workspaceId, { name: 'From outside', color: '#eb5757' })

        yield* as(ada).createTriageRule(workspaceId, eng.id, {
          name: 'Label outside work',
          enabled: true,
          match: 'all',
          conditions: [{ field: 'creatorIsMember', negate: true }],
          actions: [{ kind: 'addLabels', labelIds: [outside.id] }]
        })

        expect((yield* as(cy).listTeams(workspaceId)).items.map(team => team.key).toSorted()).toEqual(['ENG', 'SEC'])

        // 2. A non-member of ENG creates a Task in ENG: Triage, the rotation and a rule take it.
        const types = (yield* as(ada).listTaskTypes(workspaceId)).items
        const typeNamed = (name: string) => types.find(type => type.name === name)?.id ?? ''

        const created = yield* as(cy).createTeamTask(workspaceId, {
          teamId: eng.id,
          title: 'Fix the login loop',
          typeId: typeNamed('Bug')
        })

        expect(created).toMatchObject({
          key: 'ENG-1',
          state: { category: 'triage' },
          triageReason: 'non_member',
          assigneeId: bob,
          labels: [{ id: outside.id }]
        })
        expect(yield* inboxAbout(bob, created.id)).toMatchObject({ kinds: ['assigned'] })

        // 3. A triager accepts it.
        const accepted = yield* as(ada).acceptTriageTask(workspaceId, created.id)

        expect(accepted.state.name).toBe('Backlog')

        // 4. Moving the Bug to Ready for agents starts Build, owned by the mover, in the Team's repository.
        yield* as(ada).changeTeamTaskState(workspaceId, created.id, { stateId: stateOf(eng, 'Ready for agents') })
        const [build] = (yield* as(ada).listTaskRuns(workspaceId, created.key)).items

        expect(build?.run).toMatchObject({ loopId: 'build', teamId: eng.id, status: 'running' })
        expect(build?.run.trigger).toMatchObject({ metadata: { requestedByUserId: ada } })

        const buildId = build?.run.id ?? ''

        // 5. A Question opens; its Delivery Owner is told, answers, and the Notification resolves.
        const asking = leaseOf(yield* claim(eng.id))

        expect(asking).toMatchObject({ runnerReplicaId: replicaId })
        yield* inApp(
          Effect.flatMap(ProgramRunStore, store =>
            Effect.andThen(
              store.putQuestion(asking, {
                step: 'scope',
                prompt: 'Fix the redirect only?',
                options: ['yes', 'no'],
                deferredName: 'ask/scope'
              }),
              store.suspend(asking)
            )
          )
        )

        expect(yield* inboxAbout(ada, buildId)).toEqual({ kinds: ['question_waiting'], action: 'answer' })

        yield* as(ada).answerRun(buildId, { value: 'yes', idempotencyKey: createId() })

        expect((yield* inboxAbout(ada, buildId)).action).toBeUndefined()

        // 6. The Run starts, its ChangeRequest opens and merges, and the Task follows; a repeat moves nothing.
        const working = leaseOf(yield* claim(eng.id))

        yield* inApp(Effect.flatMap(ProgramRunStore, store => store.recordWriteBack(working, 'started')))

        // The Build's own branch, so its merge is the Build landing.
        const [own] = yield* inApp(
          Effect.flatMap(KitmanDb, db => db.select({ branch: runs.branch }).from(runs).where(eq(runs.id, buildId)))
        )

        const branch = own?.branch ?? ''

        expect(yield* deliver(pullRequest({ number: 7, branch, merged: false }))).toBe(200)
        expect(yield* deliver(pullRequest({ number: 7, branch, merged: true }))).toBe(200)
        expect(yield* deliver(pullRequest({ number: 7, branch, merged: true }))).toBe(200)

        expect(yield* movesOf(created, eng)).toEqual([
          { to: 'Backlog', cause: 'person' },
          { to: 'Ready for agents', cause: 'person' },
          { to: 'In Progress', cause: 'run' },
          { to: 'In Review', cause: 'change_request' },
          { to: 'Done', cause: 'change_request' }
        ])

        for (const subscriber of [bob, cy])
          expect((yield* inboxAbout(subscriber, created.id)).kinds).toEqual(
            expect.arrayContaining(['run_progress', 'change_request_update'])
          )

        // 7. The Task moves to SEC; its key changes and the old one still resolves.
        const moved = yield* as(ada).moveTeamTask(workspaceId, created.id, { teamId: sec.id })

        expect(moved.key).toBe('SEC-1')
        expect((yield* as(cy).getTeamTask(workspaceId, 'ENG-1')).id).toBe(created.id)

        // 8. A Saved View on "has an active Run" returns the Task while its Run is running.
        const active = yield* as(ada).createSavedView(workspaceId, {
          name: 'Agents at work',
          scope: 'workspace',
          query: {
            filter: { match: 'all', conditions: [{ field: 'run', op: 'is', value: 'active' }] },
            grouping: 'none',
            ordering: 'created',
            layout: 'list',
            includeTriage: false
          }
        })

        const activeKeys = Effect.map(as(ada).runSavedView(workspaceId, active.id), list =>
          list.items.map(task => task.key)
        )

        expect(yield* activeKeys).toEqual(['SEC-1'])

        yield* inApp(
          Effect.flatMap(ProgramRunStore, store =>
            store.finish(working, { status: 'completed', output: { summary: 'Fixed' } })
          )
        )

        expect(yield* activeKeys).toEqual([])

        // 9. An Investigation runs Research in its Team, which reports, posts its summary and moves the Task.
        const question = yield* as(ada).createTeamTask(workspaceId, {
          teamId: eng.id,
          title: 'Which login providers do our customers use?',
          typeId: typeNamed('Investigation')
        })

        yield* as(ada).changeTeamTaskState(workspaceId, question.id, { stateId: stateOf(eng, 'Ready for agents') })
        const [research] = (yield* as(ada).listTaskRuns(workspaceId, question.id)).items

        expect(research?.run).toMatchObject({ loopId: 'research', teamId: eng.id, status: 'running' })

        const researching = leaseOf(yield* claim(eng.id))

        yield* inApp(
          Effect.flatMap(ProgramRunStore, store =>
            Effect.gen(function* () {
              const report = yield* store.storeArtifact(researching, {
                step: 'research',
                kind: 'report',
                title: 'Login providers',
                text: 'Most customers sign in with Google.'
              })

              yield* store.recordNote(researching, {
                step: 'summary',
                text: 'Most customers sign in with Google.',
                artifactId: report.artifactId
              })
              yield* store.finish(researching, { status: 'completed', output: { summary: 'Google' } })
            })
          )
        )

        const [reported] = (yield* as(ada).listTaskRuns(workspaceId, question.id)).items

        expect(reported?.run.status).toBe('completed')
        expect(reported?.artifacts).toMatchObject([{ kind: 'report', title: 'Login providers' }])
        expect((yield* as(ada).listTaskThreadEntries(question.id)).items).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ kind: 'note', content: 'Most customers sign in with Google.' })
          ])
        )
        expect((yield* as(ada).getTeamTask(workspaceId, question.id)).state.name).toBe('In Review')

        // 10. A Type with no default Loop asks its mover to start a Run, and starting one resolves the ask.
        const chore = yield* as(ada).createTaskType(workspaceId, { name: 'Chore' })

        const tidy = yield* as(ada).createTeamTask(workspaceId, {
          teamId: eng.id,
          title: 'Tidy the login page',
          typeId: chore.id
        })

        yield* as(ada).changeTeamTaskState(workspaceId, tidy.id, { stateId: stateOf(eng, 'Ready for agents') })

        expect(yield* inboxAbout(ada, tidy.id)).toEqual({ kinds: ['start_blocked'], action: 'start' })

        yield* as(ada).startRun({ workspaceId, task: tidy.key, loop: 'build' })

        expect((yield* inboxAbout(ada, tidy.id)).action).toBeUndefined()
      }),
    120_000
  )

  it.live('changes, edits and comments on a Task by its key, and answers 404 for a key naming none', () =>
    Effect.gen(function* () {
      const ops = yield* as(ada).createTeam(workspaceId, { name: 'Operations', key: 'OPS' })
      const task = yield* as(ada).createTeamTask(workspaceId, { teamId: ops.id, title: 'Rotate the keys' })

      const statusOf = <A>(call: Effect.Effect<A, KitmanClientError>) =>
        Effect.map(Effect.flip(call), error => error.status)

      const moved = yield* as(ada).changeTeamTaskState(workspaceId, task.key, { stateId: stateOf(ops, 'Todo') })
      const edited = yield* as(ada).editTeamTask(workspaceId, task.key.toLowerCase(), { title: 'Rotate every key' })
      const entry = yield* as(ada).createTaskThreadEntry(task.key, { kind: 'note', content: 'On it' })

      expect([moved.id, moved.state.name, edited.id, edited.title]).toEqual([
        task.id,
        'Todo',
        task.id,
        'Rotate every key'
      ])
      expect(entry.taskId).toBe(task.id)
      expect((yield* as(ada).listTaskThreadEntries(task.key)).items.map(item => item.content)).toContain('On it')

      expect([
        yield* statusOf(as(ada).changeTeamTaskState(workspaceId, 'OPS-999', { stateId: stateOf(ops, 'Todo') })),
        yield* statusOf(as(ada).editTeamTask(workspaceId, 'OPS-999', { title: 'Nobody' })),
        yield* statusOf(as(ada).createTaskThreadEntry('OPS-999', { kind: 'note', content: 'Nobody' }))
      ]).toEqual([404, 404, 404])
    })
  )

  it.live('refuses Acceptance Criteria saved without the revision they were read at, or over a stale one', () =>
    Effect.gen(function* () {
      const team = yield* as(ada).createTeam(workspaceId, { name: 'Criteria', key: 'CRT' })
      const task = yield* as(ada).createTeamTask(workspaceId, { teamId: team.id, title: 'Check the criteria' })

      const statusOf = <A>(call: Effect.Effect<A, KitmanClientError>) =>
        Effect.map(Effect.flip(call), error => error.status)

      // SAFETY: the request breaks the edit's type on purpose, to show the API refuses it.
      const unread: TeamTaskEdit = { acceptanceCriteria: ['It is read'] } as TeamTaskEdit

      expect(yield* statusOf(as(ada).editTeamTask(workspaceId, task.key, unread))).toBe(422)

      const saved = yield* as(ada).editTeamTask(workspaceId, task.key, {
        acceptanceCriteria: ['It is read'],
        expectedRevision: task.revision
      })

      expect(saved.acceptanceCriteria).toEqual(['It is read'])
      expect(
        yield* statusOf(
          as(ada).editTeamTask(workspaceId, task.key, {
            acceptanceCriteria: ['Stale'],
            expectedRevision: task.revision
          })
        )
      ).toBe(409)
      expect((yield* as(ada).getTeamTask(workspaceId, task.key)).acceptanceCriteria).toEqual(['It is read'])
    })
  )

  it.live("makes, reads and edits a Task's Promise and Out of scope list, and lists each edit in its history", () =>
    Effect.gen(function* () {
      const team = yield* as(ada).createTeam(workspaceId, { name: 'Billing', key: 'BIL' })

      const task = yield* as(ada).createTeamTask(workspaceId, {
        teamId: team.id,
        title: 'Export invoices',
        promise: 'A Team can export its invoices.',
        outOfScope: ['PDF']
      })

      expect(yield* as(ada).getTeamTask(workspaceId, task.key)).toMatchObject({
        promise: 'A Team can export its invoices.',
        outOfScope: ['PDF']
      })

      yield* as(ada).editTeamTask(workspaceId, task.key, { promise: 'Anyone can export invoices.' })
      yield* as(ada).editTeamTask(workspaceId, task.key, { outOfScope: ['PDF', 'Archived years'] })

      expect(yield* as(ada).getTeamTask(workspaceId, task.key)).toMatchObject({
        promise: 'Anyone can export invoices.',
        outOfScope: ['PDF', 'Archived years']
      })
      expect((yield* as(ada).getTeamTaskHistory(workspaceId, task.key)).items.map(entry => entry.change)).toEqual([
        expect.objectContaining({ event: 'TaskCreated' }),
        { event: 'TaskEdited', promise: 'Anyone can export invoices.' },
        { event: 'TaskEdited', outOfScope: ['PDF', 'Archived years'] }
      ])

      const bare = yield* as(ada).createTeamTask(workspaceId, { teamId: team.id, title: 'Tidy up' })

      expect(bare).not.toHaveProperty('promise')
      expect(bare).not.toHaveProperty('outOfScope')
    })
  )

  it.live('teamTasks.get and Task lists say where a Task’s change is: merged, then released and deployed', () =>
    Effect.gen(function* () {
      const ops = yield* as(ada).createTeam(workspaceId, { name: 'Releases', key: 'REL' })
      const task = yield* as(ada).createTeamTask(workspaceId, { teamId: ops.id, title: 'Ship the totals' })
      const now = toDate(wallClockMillis())
      const changeRequestId = `${id}-delivery-cr`

      yield* inApp(
        Effect.gen(function* () {
          const db = yield* KitmanDb

          yield* db.insert(changeRequests).values({
            id: changeRequestId,
            workspaceId,
            teamId: ops.id,
            repoBindingId: `${id}-repo`,
            provider: 'github',
            host: 'github.com',
            owner: 'acme',
            repositoryName: 'platform',
            providerRepositoryId: 'acme/platform',
            url: 'https://github.com/acme/platform/pull/41',
            externalId: '41',
            title: 'Ship the totals',
            sourceBranch: 'feature/REL-1',
            targetBranch: 'feature/KIT-493',
            status: 'merged',
            mergeRevision: 'abc1234',
            lastObservedAt: now,
            createdByActorType: 'agent',
            createdByActorId: 'run:build',
            createdAt: now,
            updatedAt: now
          })
          yield* db.insert(changeRequestTasks).values({
            changeRequestId,
            taskId: task.id,
            workspaceId,
            linkedByActorType: 'agent',
            linkedByActorId: 'run:build',
            createdAt: now,
            updatedAt: now
          })
        })
      )

      const unreleased = { match: 'all', conditions: [{ field: 'delivery', op: 'is', value: 'unreleased' }] } as const
      const query = { grouping: 'delivery', ordering: 'key', layout: 'list', includeTriage: false } as const

      expect((yield* as(ada).getTeamTask(workspaceId, task.key)).delivery).toEqual({
        status: 'unreleased',
        changeRequests: [
          expect.objectContaining({
            changeRequestId,
            number: '41',
            repository: 'acme/platform',
            branch: 'feature/KIT-493',
            mergeRevision: 'abc1234',
            status: 'merged',
            prereleases: [],
            deployTargets: []
          })
        ]
      })
      expect(
        (yield* as(ada).listTeamTasks(workspaceId, ops.id, { query: { ...query, filter: unreleased } })).items.map(
          item => item.key
        )
      ).toEqual([task.key])

      yield* inApp(
        Effect.gen(function* () {
          const db = yield* KitmanDb

          yield* db.insert(releases).values({
            id: `${id}-release`,
            workspaceId,
            teamId: ops.id,
            repoBindingId: `${id}-repo`,
            tag: 'v0.14.0',
            version: '0.14.0',
            prerelease: false,
            revision: 'abc1234',
            url: 'https://github.com/acme/platform/releases/tag/v0.14.0',
            source: 'forge',
            state: 'read',
            publishedAt: now
          })
          yield* db.insert(releaseCommits).values({ releaseId: `${id}-release`, revision: 'abc1234' })
          yield* db.insert(deploys).values({
            id: `${id}-deploy`,
            workspaceId,
            repoBindingId: `${id}-repo`,
            target: 'production',
            tag: 'v0.14.0',
            status: 'deployed',
            source: 'event',
            sourceKey: `event:${id}-deploy`,
            deployedAt: now
          })
        })
      )

      const released = yield* as(ada).getTeamTask(workspaceId, task.key)

      expect(released.delivery?.status).toBe('released')
      expect(released.delivery?.changeRequests[0]?.release).toEqual({
        id: `${id}-release`,
        tag: 'v0.14.0',
        version: '0.14.0',
        url: 'https://github.com/acme/platform/releases/tag/v0.14.0'
      })
      expect(released.delivery?.changeRequests[0]?.deployTargets).toEqual([
        { target: 'production', tag: 'v0.14.0', since: now.toISOString() }
      ])
      expect(
        (yield* as(ada).listTeamTasks(workspaceId, ops.id, { query: { ...query, filter: unreleased } })).items
      ).toEqual([])
    })
  )

  it.live('uploads a Task asset through the local asset route', () =>
    Effect.gen(function* () {
      const docs = yield* as(ada).createTeam(workspaceId, { name: 'Docs', key: 'DOC' })
      const task = yield* as(ada).createTeamTask(workspaceId, { teamId: docs.id, title: 'Attach the notes' })

      const { asset, upload } = yield* as(ada).createTaskAssetUpload(task.id, {
        filename: 'notes.txt',
        contentType: 'text/plain',
        byteSize: 5,
        checksumSha256: digestSha256('hello', 'hex')
      })

      const put = yield* Effect.promise(() =>
        handle(
          new Request(upload.url, {
            method: 'PUT',
            headers: { ...upload.headers, authorization: `Bearer ${ada}` },
            body: 'hello'
          })
        )
      )

      // The route reads the AssetStorageService that presigned the URL, so the app layer must provide it.
      expect(put.status).toBe(204)
      expect((yield* as(ada).completeTaskAssetUpload(asset.id)).asset.status).toBe('available')
    })
  )
})
