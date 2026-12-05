import * as BunServices from '@effect/platform-bun/BunServices'
import {
  KitmanDb,
  KitmanDbLive,
  KitStore,
  KitStoreLive,
  programLoopDetail,
  programLoops,
  resolveProgramAgent
} from '@kitman/application'
import { agentChoices, createId, defaultKitName, offeredChoice } from '@kitman/core'
import { toDate, wallClockMillis } from '@kitman/core/time'
import { organizations, teams } from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { buildKit, type KitBuild } from '@kitman-sh/sdk/build'
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { inArray } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Path from 'effect/Path'
import * as Redacted from 'effect/Redacted'
import { loops as kitLoops } from './index'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `software-engineering-${process.pid}-${wallClockMillis()}-${createId()}`

const workspaceId = `${id}-workspace`

const teamId = `${id}-team`

const efforts = new Map([
  ['implementer', 'medium'],
  ['investigator', 'high'],
  ['planner', 'high'],
  ['releaser', 'medium'],
  ['researcher', 'high'],
  ['reviewer', 'high'],
  ['writer', 'medium'],
  // These extend another of the Kit's Agents and take its effort, but for the planned-implementer's own.
  ['planned-implementer', 'low'],
  ['code-reviewer', 'high'],
  ['quality-reviewer', 'high'],
  ['plan-reviewer', 'high'],
  ['climber', 'high'],
  ['surveyor', 'high']
])

const agentIds = [...efforts.keys()]

contract('the Kit deployed on a Workspace against Postgres', () => {
  const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })
  const runtime = ManagedRuntime.make(Layer.provideMerge(KitStoreLive, KitmanDbLive.pipe(Layer.provide(client))))
  const run = <A, E>(effect: Effect.Effect<A, E, KitStore | KitmanDb>) => runtime.runPromise(effect)
  let built: KitBuild

  beforeAll(
    () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const path = yield* Path.Path

          return yield* buildKit(path.resolve(import.meta.dirname, '..'))
        }).pipe(Effect.provide(BunServices.layer))
      )
        .then(result => void (built = result))
        .then(() =>
          run(
            Effect.gen(function* () {
              yield* KitmanDb.use(db =>
                db.insert(organizations).values({
                  id: workspaceId,
                  name: workspaceId,
                  slug: workspaceId,
                  createdAt: toDate(wallClockMillis())
                })
              )

              yield* KitmanDb.use(db =>
                db.insert(teams).values({
                  id: teamId,
                  organizationId: workspaceId,
                  name: teamId,
                  createdAt: toDate(wallClockMillis()),
                  updatedAt: toDate(wallClockMillis())
                })
              )

              const store = yield* KitStore

              for (const { digest, archive } of built.setupArchives)
                yield* store.uploadBundle({ digest, bundle: archive })

              yield* store.uploadBundle({ digest: built.digest, bundle: built.bundle })
              yield* store.deploy({
                workspaceId,
                name: built.name,
                digest: built.digest,
                declarations: built.declarations,
                protocolVersion: built.protocolVersion,
                provenance: { clean: true },
                expectedVersion: null,
                actor: { actorType: 'human', actorId: 'owner', userId: 'owner', workspaceRole: 'owner' }
              })
            })
          )
        ),
    300_000
  )

  // Deleting the Workspace cascades through the deployed Kit and its bundles, which takes longer than 5 s under load.
  afterAll(
    () =>
      run(KitmanDb.use(db => db.delete(organizations).where(inArray(organizations.id, [workspaceId])))).then(() =>
        runtime.dispose()
      ),
    60_000
  )

  it('holds Build and Hillclimb to their Task, and every other Loop to its own goal', () => {
    const intents = new Map(built.declarations.loops.map(loop => [loop.id, loop.intent]))

    expect(intents.get('build')).toBe('task')
    expect(intents.get('hillclimb')).toBe('task')
    expect(intents.get('review')).toEqual({ goal: 'Run the review Loop', doneWhen: [] })
  })

  it('resolves every Loop and Agent of the Kit', async () => {
    const loops = await run(KitmanDb.use(db => programLoops(db, { workspaceId })))

    expect(Object.keys(kitLoops).map(loopId => loops.find(loop => loop.id === loopId))).toEqual(
      Object.keys(kitLoops).map(loopId =>
        expect.objectContaining({ id: loopId, layer: 'workspace', kit: defaultKitName, digest: built.digest })
      )
    )

    const agents = await Promise.all(
      agentIds.map(agent => run(KitmanDb.use(db => resolveProgramAgent(db, { workspaceId, agent }))))
    )

    expect(agents.map(resolved => resolved?.agent.harness)).toEqual(
      agentIds.map(agentId => {
        if (agentId.endsWith('reviewer')) return 'pi'

        return agentId === 'planner' || agentId.endsWith('implementer') ? 'claude' : undefined
      })
    )
    expect(agents).toEqual(
      agentIds.map(agentId => ({
        layer: 'workspace',
        agent: expect.objectContaining({ id: agentId, effort: efforts.get(agentId) }),
        fieldLayers: expect.objectContaining({ effort: 'workspace' })
      }))
    )
  })

  it('resolves the implementer to Claude and then Neon, the planner to Opus, and the reviewers to Sol, Neon at medium effort, Opus on Antigravity and then Opus on Claude Code, at high effort for plans and medium otherwise', async () => {
    const choices = async (agent: string) =>
      agentChoices((await run(KitmanDb.use(db => resolveProgramAgent(db, { workspaceId, agent }))))?.agent)

    expect(await choices('implementer')).toEqual([
      { harness: 'claude', effort: 'medium' },
      { harness: 'antigravity', model: 'gemini-4-neon', effort: 'medium' }
    ])
    expect(await choices('planner')).toEqual([
      { harness: 'claude', model: 'opus', effort: 'high' },
      { harness: 'pi', effort: 'high' }
    ])

    for (const reviewer of ['reviewer', 'code-reviewer', 'quality-reviewer'])
      expect(await choices(reviewer)).toEqual([
        { harness: 'pi', model: 'openai-codex/gpt-6.2-sol', effort: 'high' },
        { harness: 'antigravity', model: 'gemini-4-neon', effort: 'medium' },
        { harness: 'antigravity', model: 'claude-opus-5-5', effort: 'medium' },
        { harness: 'claude', model: 'opus', effort: 'medium' }
      ])

    expect(await choices('plan-reviewer')).toEqual([
      { harness: 'pi', model: 'openai-codex/gpt-6.2-sol', effort: 'high' },
      { harness: 'antigravity', model: 'gemini-4-neon', effort: 'medium' },
      { harness: 'antigravity', model: 'claude-opus-5-5', effort: 'high' },
      { harness: 'claude', model: 'opus', effort: 'high' }
    ])
  })

  it('resolves the implement Step of a plan-reviewed Task to Claude at low effort and its other Steps to medium, until a Team replaces the Agent', async () => {
    const build = await run(KitmanDb.use(db => programLoopDetail(db, { workspaceId, loop: 'build' })))
    const agents: Readonly<Record<string, string>> = build?.agents ?? {}

    const launched = async (role: 'implementer' | 'planned-implementer', teamId?: string) => {
      const resolved = await run(
        KitmanDb.use(db =>
          resolveProgramAgent(db, {
            workspaceId,
            agent: agents[role] ?? '',
            ...(teamId === undefined ? undefined : { teamId })
          })
        )
      )

      return offeredChoice({ harnesses: ['claude', 'pi'], defaultHarness: 'claude' }, agentChoices(resolved?.agent), [])
        ?.choice
    }

    expect(await launched('planned-implementer')).toEqual({ harness: 'claude', effort: 'low' })
    expect(await launched('implementer')).toEqual({ harness: 'claude', effort: 'medium' })

    await run(
      Effect.flatMap(KitStore, store =>
        store.deploy({
          workspaceId,
          teamId,
          name: `${id}-team-kit`,
          digest: built.digest,
          declarations: {
            loops: [],
            agents: { 'planned-implementer': { extends: 'planned-implementer', effort: 'medium' } }
          },
          protocolVersion: built.protocolVersion,
          provenance: { clean: true },
          expectedVersion: null,
          actor: { actorType: 'human', actorId: 'owner', userId: 'owner', workspaceRole: 'owner' }
        })
      )
    )

    expect(await launched('planned-implementer', teamId)).toEqual({ harness: 'claude', effort: 'medium' })
    expect(await launched('planned-implementer')).toEqual({ harness: 'claude', effort: 'low' })
  })

  it('serves a Loop with its Agents by role and what starts it', async () => {
    const detail = (loop: string) => run(KitmanDb.use(db => programLoopDetail(db, { workspaceId, loop })))

    expect(await detail('review')).toMatchObject({
      id: 'review',
      layer: 'workspace',
      agents: { 'code-review': 'code-reviewer', quality: 'quality-reviewer' },
      when: []
    })
    expect(await detail('firewatch')).toMatchObject({
      id: 'firewatch',
      agents: { investigator: 'investigator' },
      when: [{ event: 'monitoring.alert', input: { alert: 'alert' } }]
    })
    expect((await detail('hindsight'))?.schedule).toEqual({
      rule: { frequency: 'weekly', daysOfWeek: [1], hour: 9, minute: 0 },
      timezone: 'UTC',
      on: false
    })
    expect(await detail('project-update')).toMatchObject({
      id: 'project-update',
      layer: 'workspace',
      agents: { writer: 'writer' },
      when: []
    })
    expect((await detail('review'))?.schedule).toBeUndefined()
    expect(await detail(`${id}-undeclared`)).toBeUndefined()
  })

  it('carries its own setup archive', () => {
    expect(built.declarations.carried).toEqual(
      built.setupArchives.map(({ digest }) =>
        expect.objectContaining({ name: defaultKitName, version: '0.0.0-dev', setup: digest })
      )
    )
    expect(built.setupArchives).toHaveLength(1)
  })
})
