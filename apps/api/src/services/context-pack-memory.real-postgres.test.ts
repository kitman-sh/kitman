import { createId } from '@kitman/core'
import { currentDate, wallClockMillis } from '@kitman/core/time'
import {
  members,
  memories,
  organizations,
  kitBundles,
  kits,
  kitVersions,
  proposals,
  repoBindings,
  users
} from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testBetterAuthSecret, testPostgresUrl } from '@kitman/db/test-postgres'
import { seedTask, seedTeam } from '@kitman/db/test-tasks'
import { Notifications } from '@kitman/tasks/application'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import type { ActorContext } from '../auth/actor-context'
import { BetterAuthLive } from '../auth/auth'
import { AppConfig } from '../infra/config'
import { Db, DbLive } from '../infra/db'
import { silentNotifications } from '../notifications.test-support'
import { AuditServiceLive } from './audit.service'
import { ContextPackService, ContextPackServiceLive } from './context-pack.service'
import { ForgeContentAccessLive } from './forge-content-access.service'
import { LiveEventServiceLive } from './live-event.service'
import { createLiveEventFanoutRuntime, LiveEventFanoutService } from './live-event-fanout.service'
import { WorkspaceAccessServiceLive } from './workspace-access.service'

const postgresUrl = testPostgresUrl

const contract = postgresUrl === undefined ? describe.skip : describe

const id = `cpm-${wallClockMillis().toString(36)}-${createId().slice(0, 8)}`

const workspaceId = `${id}-workspace`

const teamId = `${id}-team`

const otherTeamId = `${id}-other-team`

const taskId = `${id}-task`

const otherTaskId = `${id}-other-task`

const runRepository = `${id}-run-repo`

const taskRepository = `${id}-task-repo`

const teamKit = '@acme/review'

const workspaceKit = '@acme/house-style'

const otherKit = '@acme/elsewhere'

const teamProposalId = `${id}-team-proposal`

const missionProposalId = `${id}-mission-proposal`

const digest = (character: string) => character.repeat(64)

const member: ActorContext = {
  actorType: 'human',
  actorId: `${id}-member`,
  userId: `${id}-member`,
  credentialType: 'human_session'
}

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

const dependencies = Layer.mergeAll(
  database,
  access,
  LiveEventServiceLive.pipe(Layer.provide(Layer.mergeAll(database, access, fanout))),
  AuditServiceLive.pipe(Layer.provide(database)),
  ForgeContentAccessLive.pipe(Layer.provide(access)),
  Layer.succeed(Notifications, silentNotifications)
)

const runtime = ManagedRuntime.make(Layer.merge(dependencies, ContextPackServiceLive.pipe(Layer.provide(dependencies))))

/** One accepted Memory per scope that applies to the Run, and one beside each that does not. */
const remembered = [
  ['workspace', workspaceId, 'workspace'],
  ['repository', runRepository, 'run repository'],
  ['repository', taskRepository, 'task repository'],
  ['loop', 'build', 'build loop'],
  ['loop', 'triage', 'triage loop'],
  ['kit', teamKit, 'team kit'],
  ['kit', otherKit, 'other kit'],
  ['team', teamId, 'team'],
  ['team', otherTeamId, 'other team'],
  ['task', taskId, 'task'],
  ['task', otherTaskId, 'other task']
] as const

const rememberedFacts = remembered.map(([, , fact]) => `Remember the ${fact}.`)

const factsIn = (markdown: string) => rememberedFacts.filter(fact => markdown.includes(fact))

contract("A Run's ContextPack Memory on real PostgreSQL", () => {
  beforeAll(() =>
    runtime.runPromise(
      Effect.gen(function* () {
        const db = yield* Db
        const now = yield* currentDate

        yield* db.insert(users).values({ id: member.actorId, name: 'Member', email: `${member.actorId}@example.test` })
        yield* db
          .insert(organizations)
          .values({ id: workspaceId, name: 'Workspace', slug: workspaceId, createdAt: now })
        yield* db.insert(members).values({
          id: `${id}-membership`,
          organizationId: workspaceId,
          userId: member.actorId,
          role: 'member',
          createdAt: now
        })
        yield* seedTeam(db, { workspaceId, teamId, key: 'CPM' })
        yield* seedTeam(db, { workspaceId, teamId: otherTeamId, key: 'CPO' })
        yield* db.insert(repoBindings).values(
          [runRepository, taskRepository].map(repository => ({
            id: repository,
            workspaceId,
            provider: 'github' as const,
            host: 'github.com',
            owner: 'acme',
            name: repository,
            defaultTargetBranch: 'main',
            createdAt: now,
            updatedAt: now
          }))
        )
        yield* seedTask(db, { id: taskId, workspaceId, teamId, key: 'CPM', number: 1, repoBindingId: taskRepository })
        yield* seedTask(db, { id: otherTaskId, workspaceId, teamId, key: 'CPM', number: 2 })
        yield* db
          .insert(kitBundles)
          .values({ digest: digest('a'), bundle: Buffer.from([1]) })
          .onConflictDoNothing()

        const owned = [
          { id: `${id}-team-install`, teamId, layer: 'team', source: 'npm', kit: teamKit, version: '1.2.0' },
          {
            id: `${id}-deployed`,
            teamId: null,
            layer: 'workspace',
            source: 'deploy',
            kit: workspaceKit,
            version: '2.0.0'
          },
          { id: `${id}-other-team`, teamId: otherTeamId, layer: 'team', source: 'npm', kit: otherKit, version: '3.0.0' }
        ] as const

        yield* db.insert(kits).values(
          owned.map(({ id: kitId, teamId: owner, layer, source, kit }) => ({
            id: kitId,
            workspaceId,
            teamId: owner,
            name: kit,
            layer,
            source
          }))
        )
        yield* db.insert(kitVersions).values(
          owned.map(({ id: kitId, kit, version }) => ({
            id: `${kitId}-version`,
            kitId,
            number: 1,
            bundleDigest: digest('a'),
            declarationsJson: { carried: [{ name: kit, version, setup: digest('b'), loops: [], agents: [] }] },
            protocolVersion: 1,
            clean: true,
            deployedByActorType: 'human' as const,
            deployedByActorId: member.actorId,
            deployedAt: now,
            status: 'current' as const
          }))
        )
        yield* db.insert(memories).values(
          remembered.map(([scopeType, scopeId, fact], index) => ({
            id: `${id}-memory-${index}`,
            workspaceId,
            scopeType,
            scopeId,
            content: `Remember the ${fact}.`,
            status: 'accepted',
            createdByActorType: 'human',
            createdByActorId: member.actorId
          }))
        )
        yield* db.insert(proposals).values(
          (
            [
              [teamProposalId, 'memory', 'Team proposal'],
              [missionProposalId, 'mission', 'Private Vision mission']
            ] as const
          ).map(([proposalId, targetType, title]) => ({
            id: proposalId,
            workspaceId,
            teamId,
            targetType,
            targetId: `${id}-vision`,
            title,
            summary: `${title} summary`,
            riskLevel: 'low' as const,
            approvalPolicyJson: {
              mode: 'require_workspace_owner_or_admin' as const,
              autonomousAgentApprovalAllowed: false as const,
              deniedViolationCodes: []
            },
            proposedByActorType: 'human',
            proposedByActorId: member.actorId,
            createdAt: now,
            updatedAt: now
          }))
        )
      })
    )
  )

  afterAll(() => runtime.dispose())

  it.live(
    "lists the Team's Kit chain and includes Memory of the Workspace, the Run's repository and Loop, its Kits, Team and Task alone",
    () =>
      Effect.gen(function* () {
        const pack = yield* Effect.promise(() =>
          runtime.runPromise(
            ContextPackService.use(packs =>
              packs.generate(
                member,
                taskId,
                { mode: 'implementation' },
                { repoBindingId: runRepository, loopId: 'build' }
              )
            )
          )
        )

        expect(factsIn(pack.contentMarkdown)).toEqual([
          'Remember the workspace.',
          'Remember the run repository.',
          'Remember the build loop.',
          'Remember the team kit.',
          'Remember the team.',
          'Remember the task.'
        ])
        expect(pack.contentMarkdown).toContain(`## Kits\n- ${teamKit} 1.2.0\n- ${workspaceKit} 2.0.0`)
        expect(pack.contentMarkdown).not.toContain(otherKit)
        expect(pack.contentMarkdown).toContain(`## Kit Memory\n### ${teamKit}\n- Remember the team kit.`)
        expect(pack.contentMarkdown).toContain('## Repository Memory\n- Remember the run repository.')
        expect(pack.contentMarkdown).toContain('## Loop Memory\n- Remember the build loop.')
      })
  )

  it.live("takes the Task's repository, and no Loop, for a pack outside a Run", () =>
    Effect.gen(function* () {
      const pack = yield* Effect.promise(() =>
        runtime.runPromise(ContextPackService.use(packs => packs.generate(member, taskId, { mode: 'implementation' })))
      )

      expect(factsIn(pack.contentMarkdown)).toEqual([
        'Remember the workspace.',
        'Remember the task repository.',
        'Remember the team kit.',
        'Remember the team.',
        'Remember the task.'
      ])
    })
  )

  it.live("leaves out the Team's mission Proposals, whose Vision its readers may not see", () =>
    Effect.gen(function* () {
      const pack = yield* Effect.promise(() =>
        runtime.runPromise(ContextPackService.use(packs => packs.generate(member, taskId, { mode: 'implementation' })))
      )

      expect(pack.includedProposalIds).toEqual([teamProposalId])
      expect(pack.contentMarkdown).toContain('Team proposal')
      expect(pack.contentMarkdown).not.toContain('Private Vision mission')

      const retrieved = yield* Effect.promise(() =>
        runtime.runPromise(
          ContextPackService.use(packs =>
            packs.retrieve(member, {
              contextPackId: pack.contextPackId,
              ref: { kind: 'proposal', id: missionProposalId, label: 'Private Vision mission' }
            })
          ).pipe(Effect.flip)
        )
      )

      expect(retrieved.message).toBe('ContextPack retrieval reference not found')
    })
  )
})
