import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import { createId, type KitDeployRequest } from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { encodeJsonStringSync } from '@kitman/core/json'
import { toDate, wallClockMillis } from '@kitman/core/time'
import { organizations, kitBundles, teams } from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { eq, inArray } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import { KitmanDb, KitmanDbLive } from './db'
import { ApplicationError } from './errors'
import { agentListings, programAgents, programLoops, resolveProgramAgent } from './loop-catalog'
import { KitStore, KitStoreLive, type KitActor } from './kit.store'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `kit-${process.pid}-${wallClockMillis()}-${createId()}`

const workspaceId = `${id}-workspace`

const teamId = `${id}-team`

const member = { actorType: 'human' as const, actorId: 'user-member', userId: 'user-member', workspaceRole: 'member' }

const admin = { actorType: 'human' as const, actorId: 'user-admin', userId: 'user-admin', workspaceRole: 'admin' }

const loop = (loopId: string, title = loopId) => ({
  id: loopId,
  title,
  input: {},
  output: {},
  agents: {},
  checkout: 'none',
  when: [],
  offers: [],
  capabilities: []
})

const bundle = () => {
  const bytes = crypto.getRandomValues(new Uint8Array(64))

  return { bundle: bytes, digest: digestSha256(bytes, 'hex') }
}

const seed = Effect.gen(function* () {
  const db = yield* KitmanDb
  const now = toDate(wallClockMillis())

  yield* db.insert(organizations).values({ id: workspaceId, name: workspaceId, slug: workspaceId, createdAt: now })
  yield* db
    .insert(teams)
    .values({ id: `${id}-team`, organizationId: workspaceId, name: id, createdAt: now, updatedAt: now })
})

contract('Kits against Postgres', () => {
  const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })
  const runtime = ManagedRuntime.make(Layer.provideMerge(KitStoreLive, KitmanDbLive.pipe(Layer.provide(client))))

  const run = <A, E>(effect: Effect.Effect<A, E, KitStore | KitmanDb>) =>
    Effect.promise(() => runtime.runPromise(effect))

  const refusal = <A>(effect: Effect.Effect<A, Error, KitStore>) =>
    run(Effect.flip(effect)).pipe(Effect.map(error => (error instanceof ApplicationError ? error.code : error.message)))

  const uploaded = Effect.gen(function* () {
    const built = bundle()
    yield* run(KitStore.use(store => store.uploadBundle(built)))

    return built.digest
  })

  const request = (
    name: string,
    digest: string,
    declarations: KitDeployRequest['declarations'],
    overrides: Partial<KitDeployRequest> = {}
  ): KitDeployRequest & { readonly workspaceId: string } => ({
    workspaceId,
    name,
    digest,
    declarations,
    protocolVersion: 1,
    provenance: { repository: 'git@example.com:a/b.git', commit: 'abc', clean: true },
    expectedVersion: null,
    ...overrides
  })

  const deploy = (input: KitDeployRequest & { readonly workspaceId: string }, actor: KitActor = admin) =>
    KitStore.use(store => store.deploy({ ...input, actor }))

  const resolvedLoops = (scope: { readonly teamId?: string } = {}) =>
    run(KitmanDb.use(db => programLoops(db, { workspaceId, ...scope }))).pipe(
      Effect.map(loops => loops.map(entry => [entry.id, entry.layer, entry.kit, entry.title]))
    )

  beforeAll(() => runtime.runPromise(seed))

  afterAll(() =>
    runtime
      .runPromise(KitmanDb.use(db => db.delete(organizations).where(eq(organizations.id, workspaceId))))
      .then(() => runtime.dispose())
  )

  it.live('takes a bundle only when its bytes hash to its digest, and takes the same one twice', () =>
    Effect.gen(function* () {
      const built = bundle()

      expect(
        yield* refusal(KitStore.use(store => store.uploadBundle({ ...built, digest: digestSha256('other', 'hex') })))
      ).toBe('bundle_digest_mismatch')
      yield* run(KitStore.use(store => store.uploadBundle(built)))
      yield* run(KitStore.use(store => store.uploadBundle(built)))
    })
  )

  it.live('lists the Schedule a Loop offers, so the Schedules page can point to it', () =>
    Effect.gen(function* () {
      const digest = yield* uploaded
      const schedule = { rule: { frequency: 'weekly' as const, daysOfWeek: [1], hour: 9, minute: 0 }, timezone: 'UTC' }

      yield* run(
        deploy(
          request('offers-schedule', digest, {
            loops: [{ ...loop('weekly-retro'), schedule }, loop('unscheduled')],
            agents: {}
          })
        )
      )

      const listed = yield* run(KitmanDb.use(db => programLoops(db, { workspaceId })))

      expect(listed.find(entry => entry.id === 'weekly-retro')?.schedule).toEqual({
        ...schedule,
        on: false,
        optIns: []
      })
      expect(listed.find(entry => entry.id === 'unscheduled')).not.toHaveProperty('schedule')
    })
  )

  it.live('refuses a bundle built for a Runner RPC protocol this Kitman does not serve', () =>
    Effect.gen(function* () {
      const digest = yield* uploaded

      expect(
        yield* refusal(deploy(request('old-sdk', digest, { loops: [], agents: {} }, { protocolVersion: 99 })))
      ).toBe('kit_protocol_unsupported')
    })
  )

  it.live('lets any member deploy to a Team, and only an owner or admin to the Workspace', () =>
    Effect.gen(function* () {
      const digest = yield* uploaded
      const declarations = { loops: [loop('scoped')], agents: {} }

      expect(yield* refusal(deploy(request('authz', digest, declarations), member))).toBe('forbidden')
      expect((yield* run(deploy(request('authz', digest, declarations, { teamId }), member))).number).toBe(1)
      expect(
        yield* refusal(deploy(request('authz', digest, declarations, { teamId: `${id}-elsewhere` }), member))
      ).toBe('not_found')

      const autonomous: KitActor = { actorType: 'agent', actorId: 'agent-1', workspaceRole: 'member' }
      expect(yield* refusal(deploy(request('authz', digest, declarations, { teamId }), autonomous))).toBe('forbidden')
    })
  )

  it.live('the nearest layer wins, and a stale deploy fails', () =>
    Effect.gen(function* () {
      const first = yield* uploaded

      yield* run(
        deploy(
          request('config', first, { loops: [loop('triage', 'Packaged')], agents: { reviewer: { harness: 'pi' } } })
        )
      )
      expect(yield* resolvedLoops()).toContainEqual(['triage', 'workspace', 'config', 'Packaged'])

      yield* run(
        deploy(request('team-config', first, { loops: [loop('triage', 'Nearest')], agents: {} }, { teamId }), member)
      )
      expect(yield* resolvedLoops({ teamId })).toContainEqual(['triage', 'team', 'team-config', 'Nearest'])

      const second = yield* uploaded
      const next = { loops: [loop('triage', 'Packaged again'), loop('release')], agents: {} }

      expect(yield* refusal(deploy(request('config', second, next)))).toBe('kit_deploy_overtaken')

      const plan = yield* run(KitStore.use(store => store.plan(request('config', second, next))))

      expect(plan).toMatchObject({
        currentVersion: 1,
        loops: { created: ['release'], changed: ['triage'], removed: [] },
        agents: { removed: ['reviewer'] },
        conflicts: []
      })

      expect((yield* run(deploy(request('config', second, next, { expectedVersion: 1 })))).number).toBe(2)
      expect(yield* resolvedLoops()).toEqual(
        expect.arrayContaining([
          ['triage', 'workspace', 'config', 'Packaged again'],
          ['release', 'workspace', 'config', 'release']
        ])
      )
    })
  )

  it.live("lists a Team Kit's harness override of a workspace Agent as the Team's Runs resolve it", () =>
    Effect.gen(function* () {
      const digest = yield* uploaded

      yield* run(
        deploy(
          request('workspace-reviewers', digest, {
            loops: [],
            agents: { 'code-reviewer': { harness: 'pi', effort: 'high' } }
          })
        )
      )
      yield* run(
        deploy(
          request(
            'reviewers-on-claude',
            digest,
            { loops: [], agents: { 'code-reviewer': { extends: 'code-reviewer', harness: 'claude' } } },
            { teamId }
          ),
          member
        )
      )

      const listed = (scope: { readonly teamId?: string }) =>
        run(KitmanDb.use(db => programAgents(db, { workspaceId, ...scope }))).pipe(
          Effect.map(agents => agents.find(agent => agent.id === 'code-reviewer'))
        )

      const forTeam = yield* listed({ teamId })

      expect(forTeam).toMatchObject({
        layer: 'team',
        kit: 'reviewers-on-claude',
        harness: 'claude',
        effort: 'high',
        fieldLayers: { harness: 'team', effort: 'workspace' }
      })
      expect(
        yield* run(KitmanDb.use(db => resolveProgramAgent(db, { workspaceId, teamId, agent: 'code-reviewer' })))
      ).toMatchObject({ agent: { harness: forTeam?.harness }, fieldLayers: forTeam?.fieldLayers })
      expect(yield* listed({})).toMatchObject({
        layer: 'workspace',
        harness: 'pi',
        fieldLayers: { harness: 'workspace' }
      })
    })
  )

  it.live('keeps an id to one Kit per layer, and a refused deploy changes nothing', () =>
    Effect.gen(function* () {
      const digest = yield* uploaded
      const taken = { loops: [loop('triage', 'Taken'), loop('unique-to-library')], agents: {} }

      const plan = yield* run(KitStore.use(store => store.plan(request('library', digest, taken))))

      expect(plan.conflicts).toEqual([{ kind: 'id_taken', resource: 'loop', id: 'triage', kit: 'config' }])
      expect(yield* refusal(deploy(request('library', digest, taken)))).toBe('kit_plan_conflicts')
      expect((yield* resolvedLoops()).map(([loopId]) => loopId)).not.toContain('unique-to-library')
      expect(yield* refusal(KitStore.use(store => store.show({ workspaceId, name: 'library' })))).toBe('not_found')

      const teamOnly = { loops: [], agents: {}, taskTypes: [{ key: 'bug' }] }

      expect(
        (yield* run(KitStore.use(store => store.plan(request('kinds', digest, teamOnly, { teamId }))))).conflicts
      ).toEqual([{ kind: 'not_for_team', declaration: 'taskTypes' }])
    })
  )

  it.live('removing a Kit stops its ids resolving, and only an owner or admin removes a Workspace one', () =>
    Effect.gen(function* () {
      const digest = yield* uploaded

      yield* run(deploy(request('agents', digest, { loops: [], agents: { 'release-notes': { harness: 'codex' } } })))

      const agentIds = () =>
        run(KitmanDb.use(db => agentListings(db, { workspaceId }))).pipe(
          Effect.map(listings => listings.workspace.map(agent => [agent.id, agent.kit]))
        )

      expect(yield* agentIds()).toContainEqual(['release-notes', 'agents'])
      expect(yield* refusal(KitStore.use(store => store.remove({ workspaceId, name: 'agents', actor: member })))).toBe(
        'forbidden'
      )

      yield* run(KitStore.use(store => store.remove({ workspaceId, name: 'agents', actor: admin })))
      expect(yield* agentIds()).not.toContainEqual(['release-notes', 'agents'])

      yield* run(KitStore.use(store => store.remove({ workspaceId, name: 'config', actor: admin })))
      expect((yield* resolvedLoops()).map(([loopId]) => loopId)).not.toContain('release')
    })
  )

  it.live('refuses the Kits, and Agents naming Kits, that a Kit declared before defineKit', () =>
    Effect.gen(function* () {
      const digest = yield* uploaded

      expect(
        yield* refusal(
          deploy(request('old-kits', digest, { loops: [], agents: {}, kits: { tdd: { source: 'kitman-tdd' } } }))
        )
      ).toBe('kit_declarations_invalid')
      expect(
        yield* refusal(deploy(request('old-kits', digest, { loops: [], agents: { writer: { kits: ['tdd'] } } })))
      ).toBe('kit_declarations_invalid')
    })
  )

  it.live(
    'deploys a Kit only once every setup archive it carries is uploaded and hashes to its digest, and records them on the version',
    () =>
      Effect.gen(function* () {
        const digest = yield* uploaded
        const setup = bundle()
        const forged = bundle()

        const carrying = (archive: string) => ({
          loops: [loop('kit-loop')],
          agents: {},
          carried: [{ name: 'setup-kit', version: '1.2.0', setup: archive, loops: ['kit-loop'], agents: [] }]
        })

        expect(yield* refusal(deploy(request('setup-kit', digest, carrying(setup.digest))))).toBe('kit_setup_missing')

        yield* run(
          KitmanDb.use(db =>
            db
              .insert(kitBundles)
              .values({ digest: forged.digest, bundle: Buffer.from(setup.bundle) })
              .onConflictDoNothing()
          )
        )
        expect(yield* refusal(deploy(request('setup-kit', digest, carrying(forged.digest))))).toBe(
          'kit_setup_digest_mismatch'
        )

        yield* run(KitStore.use(store => store.uploadBundle(setup)))

        expect((yield* run(deploy(request('setup-kit', digest, carrying(setup.digest))))).carried).toEqual([
          { name: 'setup-kit', version: '1.2.0', setup: setup.digest }
        ])
      })
  )

  it.live('refuses a Team deploy whose Kit gives a skill name another deployed Kit on the Team already has', () =>
    Effect.gen(function* () {
      const researching = (kit: string) =>
        Effect.gen(function* () {
          const archive = new TextEncoder().encode(
            encodeJsonStringSync({
              setup: {
                skills: [
                  { name: 'research', policy: 'recommended', source: { kind: 'local_path', path: 'skills/research' } }
                ]
              },
              files: { 'skills/research/SKILL.md': { utf8: `Research the ${kit} way.` } }
            })
          )

          const setup = digestSha256(archive, 'hex')

          yield* run(KitStore.use(store => store.uploadBundle({ bundle: archive, digest: setup })))

          return request(
            kit,
            yield* uploaded,
            { loops: [], agents: {}, carried: [{ name: kit, version: '1.0.0', setup, loops: [], agents: [] }] },
            { teamId }
          )
        })

      yield* run(deploy(yield* researching('alpha-research'), member))

      const refused = yield* run(Effect.flip(deploy(yield* researching('beta-research'), member)))

      expect(refused.message).toBe(
        'Kits alpha-research and beta-research both give this Team the skill research; extend one Kit from the other, or both from one Kit, in the order you want them to win'
      )
    })
  )

  it.live('deletes a bundle or setup archive no version has referenced for a week', () =>
    Effect.gen(function* () {
      const kept = yield* uploaded
      const setup = yield* uploaded
      const stale = yield* uploaded
      const weekAgo = toDate(wallClockMillis() - 8 * 24 * 60 * 60 * 1000)

      yield* run(
        deploy(
          request(
            'keeps',
            kept,
            { loops: [], agents: {}, carried: [{ name: 'keeps', version: '1.0.0', setup, loops: [], agents: [] }] },
            { teamId }
          ),
          member
        )
      )
      yield* run(
        KitmanDb.use(db =>
          db
            .update(kitBundles)
            .set({ referencedAt: weekAgo })
            .where(inArray(kitBundles.digest, [kept, setup, stale]))
        )
      )

      yield* run(KitStore.use(store => store.pruneBundles))

      const left = yield* run(
        KitmanDb.use(db =>
          db
            .select({ digest: kitBundles.digest })
            .from(kitBundles)
            .where(inArray(kitBundles.digest, [kept, setup, stale]))
        )
      )

      expect(left.map(row => row.digest).sort()).toEqual([kept, setup].sort())
    })
  )
})
