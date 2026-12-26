import { createId, type Memory } from '@kitman/core'
import { currentDate, wallClockMillis } from '@kitman/core/time'
import { members, missionMembers, missions, organizations, users, visionMembers, visions } from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testBetterAuthSecret, testPostgresUrl } from '@kitman/db/test-postgres'
import { Notifications } from '@kitman/tasks/application'
import { eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import { teamReaderOf, type ActorContext } from '../auth/actor-context'
import { BetterAuthLive } from '../auth/auth'
import { AppConfig } from '../infra/config'
import { Db, DbLive } from '../infra/db'
import { silentNotifications } from '../notifications.test-support'
import { AuditService, AuditServiceLive } from './audit.service'
import { LiveEventService, LiveEventServiceLive } from './live-event.service'
import { createLiveEventFanoutRuntime, LiveEventFanoutService } from './live-event-fanout.service'
import { MemoryService, MemoryServiceLive } from './memory.service'
import { programProposals } from './program-proposals'
import { WorkspaceAccessServiceLive } from './workspace-access.service'

const postgresUrl = testPostgresUrl

const contract = postgresUrl === undefined ? describe.skip : describe

const id = `mvm-${wallClockMillis().toString(36)}-${createId().slice(0, 8)}`

const workspaceId = `${id}-workspace`

const person = (name: string): ActorContext => ({
  actorType: 'human',
  actorId: `${id}-${name}`,
  userId: `${id}-${name}`,
  credentialType: 'human_session'
})

const admin = person('admin')

/** Owns both Visions. */
const owner = person('owner')

const lead = person('lead')

const member = person('member')

/** A member who cannot see the private Vision. */
const outsider = person('outsider')

const agent: ActorContext = { actorType: 'agent', actorId: `${id}-agent`, agentId: `${id}-agent`, workspaceId }

const vision = `${id}-vision`

const privateVision = `${id}-private-vision`

const ledMission = `${id}-led-mission`

const leadlessMission = `${id}-leadless-mission`

/** Private, standalone and lead-less: only `member` can see it. */
const hiddenMission = `${id}-hidden-mission`

/** Private and lead-less, serving `vision` whose owner cannot see it: `admin` and `member` can. */
const fallbackMission = `${id}-fallback-mission`

/** Private, owned by `owner` and deleted once Memory is about it. */
const deletedVision = `${id}-deleted-vision`

/** Acts for `admin`, who reviews; an agent never does. */
const adminsAgent: ActorContext = {
  actorType: 'delegated_agent',
  actorId: `${id}-admins-agent`,
  toolName: 'kitman',
  delegatedByUserId: admin.actorId,
  workspaceId
}

const deciders = new Array<{ readonly memoryId: string; readonly deciders: readonly string[] }>()

const database = DbLive.pipe(
  Layer.provide(kitmanPgClientLayer({ url: Redacted.make(postgresUrl ?? 'postgres://unused') }))
)

const config = Layer.succeed(
  AppConfig,
  AppConfig.of({
    postgresUrl: Redacted.make(postgresUrl ?? 'postgres://unused'),
    betterAuthSecret: Redacted.make(testBetterAuthSecret),
    betterAuthUrl: 'http://localhost:3000',
    cliOauthClientId: 'kitman-cli',
    corsOrigins: [],
    port: 3000
  })
)

const access = WorkspaceAccessServiceLive.pipe(
  Layer.provide(Layer.mergeAll(database, BetterAuthLive.pipe(Layer.provide(config))))
)

const fanout = Layer.effect(
  LiveEventFanoutService,
  Effect.acquireRelease(
    createLiveEventFanoutRuntime({ connectionString: postgresUrl ?? 'postgres://unused' }),
    runtime => runtime.dispose()
  ).pipe(Effect.map(runtime => LiveEventFanoutService.of(runtime)))
)

/** Set while no Notification can be stored. */
let unreachable = false

const recordingNotifications = Notifications.of({
  ...silentNotifications,
  notify: input =>
    Effect.sync(() => {
      if (unreachable) throw new Error('No Notification can be stored')

      if ('deciders' in input) deciders.push({ memoryId: input.subject.id, deciders: input.deciders })
    })
})

const dependencies = Layer.mergeAll(
  database,
  access,
  LiveEventServiceLive.pipe(Layer.provide(Layer.mergeAll(database, access, fanout))),
  AuditServiceLive.pipe(Layer.provide(database)),
  Layer.succeed(Notifications, recordingNotifications)
)

const runtime = ManagedRuntime.make(Layer.merge(dependencies, MemoryServiceLive.pipe(Layer.provide(dependencies))))

/** Runs as the actor with no ambient reader, as an Agent Auth capability does: the service reads for the actor itself. */
const as = <A>(_actor: ActorContext, use: (service: MemoryService['Service']) => Effect.Effect<A, Error>) =>
  Effect.promise(() => runtime.runPromise(MemoryService.use(use)))

const refusal = <A>(_actor: ActorContext, use: (service: MemoryService['Service']) => Effect.Effect<A, Error>) =>
  Effect.promise(() =>
    runtime.runPromise(
      MemoryService.use(use).pipe(
        Effect.flip,
        Effect.map(error => error.constructor.name)
      )
    )
  )

/** The status the action left, or the name of the error that refused it. */
const refusalOrStatus = (
  _actor: ActorContext,
  use: (service: MemoryService['Service']) => Effect.Effect<{ readonly memory: Memory }, Error>
) =>
  Effect.promise(() =>
    runtime.runPromise(
      MemoryService.use(use).pipe(
        Effect.match({ onFailure: error => error.constructor.name, onSuccess: result => result.memory.status })
      )
    )
  )

/** The Memory ids the actor's replay of the Workspace's live events names. */
const replayedMemory = (actor: ActorContext) =>
  Effect.promise(() =>
    runtime.runPromise(
      Effect.flatMap(LiveEventService, live => live.replay(actor, { scope: { kind: 'workspace', workspaceId } }))
    )
  ).pipe(Effect.map(events => new Set(events.flatMap(event => (event.memoryid === undefined ? [] : [event.memoryid])))))

/** How many audit records about the Memory the actor's Workspace audit search shows. */
const audited = (actor: ActorContext, memoryId: string) =>
  Effect.promise(() =>
    runtime.runPromise(
      Effect.flatMap(AuditService, audit => {
        const reader = teamReaderOf(actor)

        return audit.list({
          workspaceId,
          entityType: 'memory',
          entityId: memoryId,
          ...(reader === undefined ? undefined : { reader })
        })
      })
    )
  ).pipe(Effect.map(found => found.items.length))

type About = { visionId: string } | { missionId: string }

const propose = (actor: ActorContext, about: About, content: string) =>
  as(actor, memories => memories.propose(actor, workspaceId, { ...about, content }))

const remember = (actor: ActorContext, about: About, content: string) =>
  Effect.map(propose(actor, about, content), result => {
    if (result.status === 'already_proposed') throw new Error(`"${content}" was already proposed`)

    return result
  })

/** What the lead finds waiting for review about the Mission they lead, by its words. */
const waiting = (content: string) =>
  Effect.map(
    as(lead, memories => memories.list(lead, workspaceId, { missionId: ledMission, status: 'proposed', limit: 100 })),
    ({ items }) => items.filter(item => item.content.toLowerCase().includes(content))
  )

contract('Memory about a Vision or a Mission on real PostgreSQL', () => {
  beforeAll(() =>
    runtime.runPromise(
      Effect.gen(function* () {
        const db = yield* Db
        const now = yield* currentDate

        const people = [
          [admin, 'admin'],
          [owner, 'member'],
          [lead, 'member'],
          [member, 'member'],
          [outsider, 'member']
        ] as const

        yield* db.insert(users).values(
          people.map(([someone]) => ({
            id: someone.actorId,
            name: someone.actorId,
            email: `${someone.actorId}@example.test`
          }))
        )
        yield* db
          .insert(organizations)
          .values({ id: workspaceId, name: 'Workspace', slug: workspaceId, createdAt: now })
        yield* db.insert(members).values(
          people.map(([someone, role]) => ({
            id: `${someone.actorId}-membership`,
            organizationId: workspaceId,
            userId: someone.actorId,
            role,
            createdAt: now
          }))
        )
        yield* db.insert(visions).values([
          { id: vision, workspaceId, name: 'Grow', ownerId: owner.actorId, status: 'active' },
          {
            id: privateVision,
            workspaceId,
            name: 'Secret',
            ownerId: owner.actorId,
            status: 'active',
            visibility: 'private'
          },
          {
            id: deletedVision,
            workspaceId,
            name: 'Gone',
            ownerId: owner.actorId,
            status: 'active',
            visibility: 'private'
          }
        ])
        yield* db.insert(visionMembers).values([
          { visionId: privateVision, userId: owner.actorId },
          { visionId: deletedVision, userId: owner.actorId }
        ])
        yield* db.insert(missions).values([
          { id: ledMission, workspaceId, name: 'Led', leadId: lead.actorId, visionId: vision, status: 'active' },
          { id: leadlessMission, workspaceId, name: 'Lead-less', visionId: vision, status: 'active' },
          { id: hiddenMission, workspaceId, name: 'Hidden', status: 'active', visibility: 'private' },
          {
            id: fallbackMission,
            workspaceId,
            name: 'Fallback',
            visionId: vision,
            status: 'active',
            visibility: 'private'
          }
        ])
        yield* db.insert(missionMembers).values([
          { missionId: hiddenMission, userId: member.actorId },
          { missionId: fallbackMission, userId: member.actorId },
          { missionId: fallbackMission, userId: admin.actorId }
        ])
      })
    )
  )

  afterAll(() => runtime.dispose())

  it.live(
    "accepts a Mission lead's Memory at once, keeps a member's and an agent's proposed, and lets the lead accept one",
    () =>
      Effect.gen(function* () {
        const fromLead = yield* remember(lead, { missionId: ledMission }, 'Ship behind a flag.')
        const fromMember = yield* remember(member, { missionId: ledMission }, 'Ask support first.')
        const fromAgent = yield* remember(agent, { missionId: ledMission }, 'The API is slow on Mondays.')

        expect(fromLead).toMatchObject({ scopeType: 'mission', scopeId: ledMission, status: 'accepted' })
        expect(fromMember.status).toBe('proposed')
        expect(fromAgent.status).toBe('proposed')
        expect(deciders.find(sent => sent.memoryId === fromMember.id)?.deciders).toEqual(
          expect.arrayContaining([lead.actorId, owner.actorId, admin.actorId])
        )

        const accepted = yield* as(lead, memories => memories.approve(lead, fromMember.id))

        expect(accepted.memory).toMatchObject({ status: 'accepted', approvedByUserId: lead.actorId })
      })
  )

  it.live(
    'refuses acceptance, editing and deprecation by a member who is not a reviewer and by an agent, and lets an admin who can see the Mission do each',
    () =>
      Effect.gen(function* () {
        const proposal = yield* remember(member, { missionId: ledMission }, 'Prefer small Milestones.')
        const accepted = yield* remember(lead, { missionId: ledMission }, 'Keep the changelog current.')

        for (const actor of [member, agent]) {
          expect(yield* refusal(actor, memories => memories.approve(actor, proposal.id))).toBe('ForbiddenError')
          expect(yield* refusal(actor, memories => memories.reject(actor, proposal.id))).toBe('ForbiddenError')
          expect(yield* refusal(actor, memories => memories.edit(actor, accepted.id, { content: 'Changed.' }))).toBe(
            'ForbiddenError'
          )
          expect(yield* refusal(actor, memories => memories.deprecate(actor, accepted.id))).toBe('ForbiddenError')
        }

        expect((yield* as(admin, memories => memories.approve(admin, proposal.id))).memory.status).toBe('accepted')
        expect(
          (yield* as(admin, memories => memories.edit(admin, accepted.id, { content: 'Keep it short.' }))).content
        ).toBe('Keep it short.')
        expect((yield* as(admin, memories => memories.deprecate(admin, accepted.id))).memory.status).toBe('deprecated')
      })
  )

  it.live("lets a member withdraw their own proposal, and nobody else's", () =>
    Effect.gen(function* () {
      const proposal = yield* remember(member, { missionId: ledMission }, 'Withdraw me.')

      expect(yield* refusal(outsider, memories => memories.withdraw(outsider, proposal.id))).toBe('ForbiddenError')
      expect(yield* as(member, memories => memories.withdraw(member, proposal.id))).toEqual({
        id: proposal.id,
        withdrawn: true
      })
      expect(yield* refusal(lead, memories => memories.get(lead, proposal.id))).toBe('NotFoundError')
    })
  )

  it.live("routes review of a lead-less Mission's proposal to its Vision's owner", () =>
    Effect.gen(function* () {
      const proposal = yield* remember(member, { missionId: leadlessMission }, 'Measure activation weekly.')

      expect(proposal.status).toBe('proposed')
      expect(deciders.find(sent => sent.memoryId === proposal.id)?.deciders).toEqual([owner.actorId])
      expect(yield* refusal(admin, memories => memories.approve(admin, proposal.id))).toBe('ForbiddenError')
      expect((yield* as(owner, memories => memories.approve(owner, proposal.id))).memory.status).toBe('accepted')
    })
  )

  it.live("falls back to admins who can see a lead-less Mission when its Vision's owner cannot", () =>
    Effect.gen(function* () {
      const proposal = yield* remember(member, { missionId: fallbackMission }, 'Admins review this one.')

      expect(deciders.find(sent => sent.memoryId === proposal.id)?.deciders).toEqual([admin.actorId])
      expect((yield* as(admin, memories => memories.approve(admin, proposal.id))).memory.status).toBe('accepted')
    })
  )

  it.live("queues a subject's proposals for its human reviewers alone, not for an admin's agent", () =>
    Effect.gen(function* () {
      const proposal = yield* remember(member, { missionId: ledMission }, 'Queue me for the lead.')

      const queued = (actor: ActorContext) =>
        Effect.map(
          as(actor, memories => memories.proposals(actor, workspaceId)),
          items => items.map(item => item.id)
        )

      expect(yield* queued(lead)).toContain(proposal.id)
      expect(yield* queued(member)).not.toContain(proposal.id)
      expect(yield* queued(adminsAgent)).not.toContain(proposal.id)
      expect(
        (yield* as(adminsAgent, memories => memories.list(adminsAgent, workspaceId, { status: 'proposed' }))).items.map(
          item => item.id
        )
      ).not.toContain(proposal.id)
      expect(yield* refusal(adminsAgent, memories => memories.get(adminsAgent, proposal.id))).toBe('NotFoundError')
      expect((yield* as(lead, memories => memories.get(lead, proposal.id))).status).toBe('proposed')
    })
  )

  it.live('accepts a proposal once when two reviewers decide it together', () =>
    Effect.gen(function* () {
      const proposal = yield* remember(member, { missionId: ledMission }, 'Decide me once.')

      const outcomes = yield* Effect.all(
        [
          refusalOrStatus(lead, memories => memories.approve(lead, proposal.id)),
          refusalOrStatus(admin, memories => memories.reject(admin, proposal.id))
        ],
        { concurrency: 'unbounded' }
      )

      expect(outcomes.filter(outcome => outcome === 'accepted' || outcome === 'rejected')).toHaveLength(1)
    })
  )

  it.live('refuses Memory longer than the content limit from any writer', () =>
    Effect.gen(function* () {
      expect(
        yield* refusal(agent, memories =>
          memories.propose(agent, workspaceId, { missionId: ledMission, content: 'x'.repeat(10_001) })
        )
      ).toBe('BadRequestError')
    })
  )

  it.live("answers an agent already_proposed for another writer's open proposal, storing and telling nothing", () =>
    Effect.gen(function* () {
      const open = yield* remember(member, { missionId: ledMission }, 'Retry the flaky\n suite once.')
      const told = deciders.length

      expect(yield* propose(agent, { missionId: ledMission }, '  retry THE flaky suite   once. ')).toEqual({
        status: 'already_proposed'
      })
      expect((yield* waiting('flaky')).map(item => item.id)).toEqual([open.id])
      expect(deciders).toHaveLength(told)
    })
  )

  it.live('answers already_proposed only for the same words about the same subject, while the proposal is open', () =>
    Effect.gen(function* () {
      const words = 'Split schema changes from features.'
      const open = yield* remember(agent, { missionId: ledMission }, words)

      expect((yield* propose(agent, { missionId: ledMission }, 'Split schema changes.')).status).toBe('proposed')
      expect((yield* propose(agent, { visionId: vision }, words)).status).toBe('proposed')
      expect((yield* propose(agent, { missionId: ledMission }, words)).status).toBe('already_proposed')

      yield* as(lead, memories => memories.reject(lead, open.id))

      expect((yield* propose(agent, { missionId: ledMission }, words)).status).toBe('proposed')
    })
  )

  it.live("keeps a PM's lesson proposed, for the Mission's reviewers, though its Run acts for one", () =>
    Effect.gen(function* () {
      const text = 'Build exports without the PDF library.'

      const recorded: string[] = []

      const proposeLesson = as(lead, memories =>
        programProposals({
          // SAFETY: test double; a lesson reads neither forge content nor Proposals.
          forgeContent: {} as never,
          memories,
          // SAFETY: as above.
          proposals: {} as never
        }).proposeLesson(
          {
            runId: 'pm-run-1',
            workspaceId,
            actsFor: lead.actorId,
            subject: { missionId: ledMission },
            text
          },
          (_tx, subject) => Effect.sync(() => void recorded.push(subject.id))
        )
      )

      const proposed = yield* proposeLesson
      const [memory] = yield* waiting('pdf library')

      expect(proposed).toEqual({ status: 'proposed', memoryId: memory?.id })
      expect(memory).toMatchObject({
        scopeType: 'mission',
        scopeId: ledMission,
        content: text,
        status: 'proposed',
        createdByActorType: 'delegated_agent',
        sourceType: 'run',
        sourceId: 'pm-run-1'
      })
      expect(memory?.approvedByUserId).toBeUndefined()
      expect(deciders.find(sent => sent.memoryId === memory?.id)?.deciders).toEqual(
        expect.arrayContaining([lead.actorId, owner.actorId, admin.actorId])
      )
      expect(yield* proposeLesson).toEqual({ status: 'already_proposed' })
      expect(recorded).toEqual([memory?.id])
    })
  )

  it.live('stores no proposal whose reviewers cannot be told', () =>
    Effect.gen(function* () {
      unreachable = true

      const told = yield* Effect.exit(propose(agent, { missionId: ledMission }, 'Tell its reviewers.'))

      unreachable = false

      expect(Exit.isFailure(told)).toBe(true)
      expect(yield* waiting('tell its reviewers')).toEqual([])
      expect((yield* propose(agent, { missionId: ledMission }, 'Tell its reviewers.')).status).toBe('proposed')
    })
  )

  it.live("accepts a reviewer's Memory with the words of an open proposal at once", () =>
    Effect.gen(function* () {
      yield* remember(agent, { missionId: ledMission }, 'Tag every release.')

      expect((yield* propose(lead, { missionId: ledMission }, 'tag every release.')).status).toBe('accepted')
    })
  )

  it.live('stores one of several identical proposals made together', () =>
    Effect.gen(function* () {
      const results = yield* Effect.forEach(
        [member, agent, adminsAgent, member, agent],
        actor => propose(actor, { missionId: ledMission }, 'Prove it together.'),
        { concurrency: 'unbounded' }
      )

      expect(results.map(result => result.status).toSorted()).toEqual([
        'already_proposed',
        'already_proposed',
        'already_proposed',
        'already_proposed',
        'proposed'
      ])
      expect(yield* waiting('prove it together')).toHaveLength(1)
    })
  )

  it.live('pages past the newest Memory about a subject', () =>
    Effect.gen(function* () {
      const written = yield* Effect.forEach([1, 2, 3], index =>
        remember(lead, { missionId: ledMission }, `Paged note ${index}.`)
      )

      const first = yield* as(lead, memories => memories.list(lead, workspaceId, { missionId: ledMission, limit: 2 }))

      expect(first.nextCursor).toBeDefined()

      const rest = yield* as(lead, memories =>
        memories.list(lead, workspaceId, { missionId: ledMission, limit: 100, cursor: first.nextCursor ?? '' })
      )

      const seen = [...first.items, ...rest.items].map(item => item.id)

      for (const memory of written) expect(seen).toContain(memory.id)
      expect(new Set(seen).size).toBe(seen.length)
    })
  )

  it.live('hides Memory about a Vision once the Vision is deleted, keeping its audit for admins', () =>
    Effect.gen(function* () {
      const kept = yield* remember(owner, { visionId: deletedVision }, 'About a Vision that goes.')

      yield* Effect.promise(() =>
        runtime.runPromise(Effect.flatMap(Db, db => db.delete(visions).where(eq(visions.id, deletedVision))))
      )

      const everything = yield* as(owner, memories => memories.list(owner, workspaceId, { limit: 100 }))

      expect(everything.items.map(item => item.id)).not.toContain(kept.id)
      expect(yield* refusal(owner, memories => memories.get(owner, kept.id))).toBe('NotFoundError')
      expect(yield* audited(admin, kept.id)).toBeGreaterThan(0)
      expect(yield* audited(outsider, kept.id)).toBe(0)
    })
  )

  it.live("leaves a private lead-less standalone Mission's proposal with no reviewer when no admin can see it", () =>
    Effect.gen(function* () {
      const proposal = yield* remember(member, { missionId: hiddenMission }, 'Nobody can accept this yet.')

      expect(proposal.status).toBe('proposed')
      expect(deciders.some(sent => sent.memoryId === proposal.id)).toBe(false)

      const listed = yield* as(member, memories => memories.list(member, workspaceId, { missionId: hiddenMission }))

      expect(listed.review).toEqual({ reviewer: false, hasReviewer: false })
      expect(yield* refusal(admin, memories => memories.approve(admin, proposal.id))).toBe('NotFoundError')
      expect(yield* refusal(member, memories => memories.approve(member, proposal.id))).toBe('ForbiddenError')
    })
  )

  it.live('hides Memory about a private Vision from someone who cannot see the Vision', () =>
    Effect.gen(function* () {
      const secret = yield* remember(owner, { visionId: privateVision }, 'The secret plan.')
      const shown = yield* remember(owner, { visionId: vision }, 'The open plan.')

      expect(secret.status).toBe('accepted')

      const ids = (items: readonly Memory[]) => items.map(item => item.id)
      const everything = yield* as(outsider, memories => memories.list(outsider, workspaceId, { limit: 100 }))

      expect(ids(everything.items)).toContain(shown.id)
      expect(ids(everything.items)).not.toContain(secret.id)
      expect(
        yield* refusal(outsider, memories => memories.list(outsider, workspaceId, { visionId: privateVision }))
      ).toBe('NotFoundError')
      expect(yield* refusal(outsider, memories => memories.get(outsider, secret.id))).toBe('NotFoundError')
      expect(
        yield* refusal(outsider, memories =>
          memories.propose(outsider, workspaceId, { visionId: privateVision, content: 'Hi' })
        )
      ).toBe('NotFoundError')

      const ownersView = yield* as(owner, memories => memories.list(owner, workspaceId, { visionId: privateVision }))

      expect(ids(ownersView.items)).toContain(secret.id)
      expect(ownersView.review).toEqual({ reviewer: true, hasReviewer: true })
      expect((yield* replayedMemory(outsider)).has(secret.id)).toBe(false)
      expect((yield* replayedMemory(owner)).has(secret.id)).toBe(true)
      expect(yield* audited(admin, secret.id)).toBe(0)
      expect(yield* audited(owner, secret.id)).toBeGreaterThan(0)
    })
  )

  it.live("sends a subject's unaccepted Memory events to its reviewers, not to admins who do not review it", () =>
    Effect.gen(function* () {
      const proposal = yield* remember(member, { missionId: leadlessMission }, 'Only the owner reviews this.')

      expect((yield* replayedMemory(owner)).has(proposal.id)).toBe(true)
      expect((yield* replayedMemory(admin)).has(proposal.id)).toBe(false)
      expect((yield* replayedMemory(member)).has(proposal.id)).toBe(false)
    })
  )
})
