import * as BunServices from '@effect/platform-bun/BunServices'
import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import { createId, type MarketplaceReference } from '@kitman/core'
import { NpmRegistry } from '@kitman/core/npm-registry'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  teams,
  marketplaceAdditions,
  organizations,
  kitBundles,
  kitResources,
  kitVersions,
  kits,
  repoBindings,
  users
} from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { TasksLive } from '@kitman/tasks/infrastructure'
import { and, eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import * as Scope from 'effect/Scope'
import { KitmanDb, KitmanDbLive } from './db'
import { ApplicationError } from './errors'
import { ForgeWrites, type ConfigurationChanges } from './host-effect'
import { fakeNpmRegistry, forgetHeld, type FakeNpmRegistry } from './fake-npm-registry.test-support'
import { addToMarketplace, listMarketplace } from './marketplace'
import { type KitStore, KitStoreLive, type KitActor } from './kit.store'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `marketplace-${process.pid}-${wallClockMillis()}-${createId()}`

const digest = createId().replaceAll('-', '').padEnd(64, '0').slice(0, 64)

const workspaceId = `${id}-workspace`

const teamId = `${id}-team`

const configTeamId = `${id}-config`

const owner: KitActor = {
  actorType: 'human',
  actorId: `${id}-owner`,
  userId: `${id}-owner`,
  workspaceRole: 'owner'
}

const triage: MarketplaceReference = {
  id: 'sentry-triage',
  kind: 'kit',
  name: 'Sentry triage',
  publisher: 'Acme',
  description: 'Turns new Sentry issues into triaged Tasks.',
  category: 'Operations',
  package: '@acme/sentry-triage',
  source: { type: 'git', url: 'https://github.com/acme/sentry-triage' },
  loops: [{ id: `${id}-sentry-triage`, export: 'sentryTriage' }]
}

const research: MarketplaceReference = {
  id: 'research-kit',
  kind: 'kit',
  name: 'Research',
  publisher: 'Acme',
  description: 'Researches before answering.',
  category: 'Engineering',
  package: '@acme/research',
  source: { type: 'npm' },
  loops: [{ id: `${id}-research`, export: 'research' }]
}

type ForgeCalls = { commits: { branch: string; from: string; paths: string[] }[]; opened: number }

type ForgeState = { changeRequest: 'open' | 'merged' | 'closed' }

/** A forge that records what Kitman asked of it. */
const fakeForge = (forge: { readonly label: string; readonly supported: boolean; readonly config?: string }) => {
  const calls: ForgeCalls = { commits: [], opened: 0 }

  const state: ForgeState = { changeRequest: 'open' }

  const changes: ConfigurationChanges = {
    forge: forge.label,
    supported: forge.supported,
    readText: ({ path }) =>
      Effect.succeed(
        path.endsWith('package.json')
          ? '{ "name": "acme-config" }\n'
          : (forge.config ??
              "import { defineKit } from '@kitman-sh/sdk/loop'\n\nexport default defineKit({\n  loops: []\n})\n")
      ),
    commit: input =>
      Effect.sync(() => {
        calls.commits.push({ branch: input.branch, from: input.from, paths: input.changes.map(change => change.path) })
      }),
    open: () =>
      Effect.sync(() => {
        calls.opened += 1

        return { number: '41', url: 'https://gitlab.com/acme/kitman-config/-/merge_requests/41' }
      }),
    state: () => Effect.sync(() => state.changeRequest)
  }

  const unused = () => Effect.die(new Error('not a configuration change'))

  return {
    calls,
    state,
    layer: Layer.succeed(
      ForgeWrites,
      ForgeWrites.of({
        comments: unused,
        changeRequests: unused,
        releases: unused,
        configuration: () => Effect.succeed(changes)
      })
    )
  }
}

contract('The Marketplace against Postgres', () => {
  const database = Layer.merge(KitmanDbLive, TasksLive).pipe(
    Layer.provide(kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') }))
  )

  const runtime = ManagedRuntime.make(Layer.merge(database, KitStoreLive.pipe(Layer.provide(database))))

  const registryScope = Scope.makeUnsafe()
  let npm: FakeNpmRegistry

  const run = <A, E>(effect: Effect.Effect<A, E, KitmanDb | KitStore>) =>
    Effect.promise(() => runtime.runPromise(effect.pipe(Effect.provideService(NpmRegistry, npm.registry))))

  const db = <A, E>(use: (db: KitmanDb['Service']) => Effect.Effect<A, E>) => run(KitmanDb.use(use))

  const withForge = <A, E>(
    forge: ReturnType<typeof fakeForge>,
    effect: Effect.Effect<A, E, KitmanDb | KitStore | ForgeWrites>
  ) => run(Effect.provide(effect, forge.layer))

  beforeAll(
    () =>
      Effect.runPromise(
        Effect.gen(function* () {
          npm = yield* fakeNpmRegistry.pipe(Scope.provide(registryScope), Effect.provide(BunServices.layer))

          yield* run(forgetHeld({ name: research.package, version: '1.0.0' }))
          yield* npm
            .publish({
              name: research.package,
              version: '1.0.0',
              config: `import { defineKit } from '@kitman-sh/sdk/loop'

export default defineKit({
  setup: { skills: [{ name: 'research', policy: 'recommended', source: { kind: 'local_path', path: 'skills/research' } }] }
})
`,
              files: { 'skills/research/SKILL.md': 'Research before answering.' }
            })
            .pipe(Effect.provide(BunServices.layer))
          yield* seeded
        })
      ),
    60_000
  )

  const seeded = db(db =>
    Effect.gen(function* () {
      const now = toDate(wallClockMillis())

      yield* db.insert(organizations).values({ id: workspaceId, name: 'Acme', slug: workspaceId, createdAt: now })
      yield* db.insert(users).values({ id: owner.actorId, name: 'Owner', email: `${owner.actorId}@example.com` })
      yield* db.insert(teams).values([
        {
          id: teamId,
          organizationId: workspaceId,
          name: 'kitman/platform',
          createdAt: now,
          updatedAt: now
        },
        {
          id: configTeamId,
          organizationId: workspaceId,
          name: 'acme/kitman-config',
          createdAt: now,
          updatedAt: now
        }
      ])
    })
  )

  /** The Workspace's configuration Kit, deployed from the config Team's repository. */
  const deployedConfig = db(db =>
    Effect.gen(function* () {
      const now = toDate(wallClockMillis())

      yield* db.insert(repoBindings).values({
        id: `${id}-binding`,
        workspaceId,
        teamId: configTeamId,
        provider: 'gitlab',
        host: 'gitlab.com',
        owner: 'acme',
        name: 'kitman-config',
        defaultTargetBranch: 'main',
        createdAt: now,
        updatedAt: now
      })
      yield* db.insert(kits).values({ id: `${id}-kit`, workspaceId, name: 'acme-config', layer: 'workspace' })
      yield* db.insert(kitBundles).values({ digest, bundle: Buffer.from([1]) })
      yield* db.insert(kitVersions).values({
        id: `${id}-kit-version`,
        kitId: `${id}-kit`,
        number: 1,
        bundleDigest: digest,
        declarationsJson: {},
        protocolVersion: 1,
        repository: 'git@gitlab.com:acme/kitman-config.git',
        clean: true,
        deployedByActorType: 'human',
        deployedByActorId: owner.actorId,
        deployedAt: now,
        status: 'current'
      })
    })
  )

  afterAll(() =>
    runtime.runPromise(
      KitmanDb.use(db =>
        Effect.gen(function* () {
          yield* db.delete(kits).where(eq(kits.workspaceId, workspaceId))
          yield* db.delete(organizations).where(eq(organizations.id, workspaceId))
          yield* db.delete(users).where(eq(users.id, owner.actorId))
        })
      ).pipe(Effect.andThen(runtime.disposeEffect), Effect.andThen(Scope.close(registryScope, Exit.void)))
    )
  )

  it.effect('a git Kit is refused until its layer has a deployed configuration to change', () =>
    Effect.gen(function* () {
      const forge = fakeForge({ label: 'GitLab', supported: true })

      const refused = yield* withForge(
        forge,
        Effect.flip(addToMarketplace({ workspaceId, actor: owner, kind: 'kit', id: triage.id, references: [triage] }))
      )

      expect(refused).toBeInstanceOf(ApplicationError)
      expect(refused.message).toContain('Deploy a Kit to the Workspace first')
      expect(forge.calls.opened).toBe(0)
    })
  )

  it.effect(
    'adding a git Kit opens one merge request to the deployed Kit through the forge, until a deploy holds every Loop it provides, and none where its configuration does not call defineKit',
    () =>
      Effect.gen(function* () {
        yield* deployedConfig

        const elsewhere = fakeForge({
          label: 'GitLab',
          supported: true,
          config: "import { shared } from './shared'\n\nexport default shared\n"
        })

        const refused = yield* withForge(
          elsewhere,
          Effect.flip(addToMarketplace({ workspaceId, actor: owner, kind: 'kit', id: triage.id, references: [triage] }))
        )

        expect(refused.message).toContain(
          "import the default export of '@acme/sentry-triage' and add it to its extends by hand"
        )
        expect(elsewhere.calls).toEqual({ commits: [], opened: 0 })

        const forge = fakeForge({ label: 'GitLab', supported: true })

        const add = withForge(
          forge,
          addToMarketplace({ workspaceId, actor: owner, kind: 'kit', id: triage.id, references: [triage] })
        )

        const open = {
          state: 'merge_request_open',
          forge: 'GitLab',
          number: '41',
          url: 'https://gitlab.com/acme/kitman-config/-/merge_requests/41'
        }

        expect((yield* add).status).toEqual(open)
        expect((yield* add).status).toEqual(open)
        expect(forge.calls.opened).toBe(1)
        expect(forge.calls.commits).toEqual([
          {
            branch: expect.stringMatching(/^kitman\/add-sentry-triage-/),
            from: 'main',
            paths: ['package.json', 'kitman.config.ts']
          }
        ])

        const list = withForge(forge, listMarketplace({ workspaceId, references: [triage] }))

        expect((yield* list).items.find(item => item.id === triage.id)?.status).toEqual(open)

        forge.state.changeRequest = 'merged'
        expect((yield* list).items.find(item => item.id === triage.id)?.status).toEqual(open)

        yield* db(db =>
          db.insert(kitResources).values({
            kitId: `${id}-kit`,
            workspaceId,
            kind: 'loop',
            resourceId: triage.loops[0]?.id ?? ''
          })
        )
        expect((yield* list).items.find(item => item.id === triage.id)?.status).toEqual({ state: 'added' })

        const additions = yield* db(db =>
          db.select().from(marketplaceAdditions).where(eq(marketplaceAdditions.workspaceId, workspaceId))
        )

        expect(additions.map(row => row.status)).toEqual(['added'])
      })
  )

  it.effect('adding goes through the active binding of the configuration repository, not a removed one', () =>
    Effect.gen(function* () {
      const layerTeamId = `${id}-rebound`
      const activeBindingId = `${id}-rebound-active`

      yield* db(db =>
        Effect.gen(function* () {
          const now = toDate(wallClockMillis())

          const repository = {
            workspaceId,
            provider: 'gitlab' as const,
            host: 'gitlab.com',
            owner: 'acme',
            name: 'rebound-config',
            createdAt: now,
            updatedAt: now
          }

          yield* db
            .insert(teams)
            .values({ id: layerTeamId, organizationId: workspaceId, name: 'Rebound', createdAt: now, updatedAt: now })
          yield* db.insert(repoBindings).values({
            ...repository,
            id: `${id}-rebound-removed`,
            status: 'disabled',
            pathPrefix: 'old',
            defaultTargetBranch: 'old-main'
          })
          yield* db
            .insert(repoBindings)
            .values({ ...repository, id: activeBindingId, pathPrefix: 'config', defaultTargetBranch: 'main' })
          yield* db
            .insert(kits)
            .values({ id: `${id}-rebound-kit`, workspaceId, teamId: layerTeamId, name: 'rebound', layer: 'team' })
          yield* db.insert(kitVersions).values({
            id: `${id}-rebound-version`,
            kitId: `${id}-rebound-kit`,
            number: 1,
            bundleDigest: digest,
            declarationsJson: {},
            protocolVersion: 1,
            repository: 'git@gitlab.com:acme/rebound-config.git',
            clean: true,
            deployedByActorType: 'human',
            deployedByActorId: owner.actorId,
            deployedAt: now,
            status: 'current'
          })
        })
      )

      const forge = fakeForge({ label: 'GitLab', supported: true })

      const rebound: MarketplaceReference = {
        ...triage,
        id: 'rebound-triage',
        loops: [{ id: `${id}-rebound-triage`, export: 'reboundTriage' }]
      }

      const add = addToMarketplace({
        workspaceId,
        teamId: layerTeamId,
        actor: owner,
        kind: 'kit',
        id: rebound.id,
        references: [rebound]
      })

      const reboundAdditions = db(db =>
        db.select().from(marketplaceAdditions).where(eq(marketplaceAdditions.teamId, layerTeamId))
      )

      yield* withForge(forge, add)
      expect(forge.calls.commits).toEqual([
        {
          branch: expect.stringMatching(/^kitman\/add-rebound-triage-/),
          from: 'main',
          paths: ['config/package.json', 'config/kitman.config.ts']
        }
      ])
      expect((yield* reboundAdditions).map(row => row.repoBindingId)).toEqual([activeBindingId])

      yield* db(db =>
        Effect.gen(function* () {
          yield* db.delete(marketplaceAdditions).where(eq(marketplaceAdditions.teamId, layerTeamId))
          yield* db.update(repoBindings).set({ status: 'disabled' }).where(eq(repoBindings.id, activeBindingId))
        })
      )

      expect((yield* withForge(forge, Effect.flip(add))).message).toContain('is not connected to this Workspace')
      expect(yield* reboundAdditions).toEqual([])
    })
  )

  it.effect('a merge request closed without merging puts the item back to Add', () =>
    Effect.gen(function* () {
      const forge = fakeForge({ label: 'GitLab', supported: true })

      const other: MarketplaceReference = {
        ...triage,
        id: 'release-train',
        loops: [{ id: `${id}-release-train`, export: 'releaseTrain' }]
      }

      yield* withForge(
        forge,
        addToMarketplace({ workspaceId, actor: owner, kind: 'kit', id: other.id, references: [other] })
      )
      forge.state.changeRequest = 'closed'

      const listed = yield* withForge(forge, listMarketplace({ workspaceId, references: [other] }))

      expect(listed.items.find(item => item.id === other.id)?.status).toEqual({ state: 'add' })
    })
  )

  it.effect("adding to a Team whose forge can't open a merge request is refused with the forge's name", () =>
    Effect.gen(function* () {
      yield* db(db =>
        Effect.gen(function* () {
          const now = toDate(wallClockMillis())

          yield* db.insert(kits).values({ id: `${id}-team-kit`, workspaceId, teamId, name: 'platform', layer: 'team' })
          yield* db.insert(kitVersions).values({
            id: `${id}-team-version`,
            kitId: `${id}-team-kit`,
            number: 1,
            bundleDigest: digest,
            declarationsJson: {},
            protocolVersion: 1,
            repository: 'https://bitbucket.org/acme/platform.git',
            clean: true,
            deployedByActorType: 'human',
            deployedByActorId: owner.actorId,
            deployedAt: now,
            status: 'current'
          })
          yield* db.insert(repoBindings).values({
            id: `${id}-platform-binding`,
            workspaceId,
            teamId,
            provider: 'bitbucket',
            host: 'bitbucket.org',
            owner: 'acme',
            name: 'platform',
            defaultTargetBranch: 'main',
            createdAt: now,
            updatedAt: now
          })
        })
      )

      const forge = fakeForge({ label: 'Bitbucket', supported: false })

      const incident: MarketplaceReference = {
        ...triage,
        id: 'incident-pager',
        loops: [{ id: `${id}-incident-pager`, export: 'incidentPager' }]
      }

      const refused = yield* withForge(
        forge,
        Effect.flip(
          addToMarketplace({
            workspaceId,
            teamId,
            actor: owner,
            kind: 'kit',
            id: incident.id,
            references: [incident]
          })
        )
      )

      expect(refused.message).toContain('Bitbucket')
      expect(forge.calls.opened).toBe(0)

      const additions = yield* db(db =>
        db.select().from(marketplaceAdditions).where(eq(marketplaceAdditions.teamId, teamId))
      )

      expect(additions).toEqual([])
    })
  )
  it.effect('lists an npm Kit that declares no Loops as Add until it is installed', () =>
    Effect.gen(function* () {
      const setupOnly: MarketplaceReference = { ...research, id: 'setup-only', package: '@acme/setup-only', loops: [] }
      const forge = fakeForge({ label: 'GitLab', supported: true })

      const listed = yield* withForge(forge, listMarketplace({ workspaceId, teamId, references: [setupOnly] }))

      expect(listed.items.find(item => item.id === setupOnly.id)?.status).toEqual({ state: 'add' })
    })
  )

  it.effect('adding an npm Kit installs it, and adding it again changes nothing but the check time', () =>
    Effect.gen(function* () {
      const forge = fakeForge({ label: 'GitLab', supported: true })

      const add = withForge(
        forge,
        addToMarketplace({ workspaceId, teamId, actor: owner, kind: 'kit', id: research.id, references: [research] })
      )

      const installed = { state: 'installed', version: '1.0.0', actsFor: owner.userId }

      expect(yield* add).toMatchObject({
        kind: 'kit',
        reference: { type: 'npm', name: research.package },
        status: installed
      })

      const recorded = () =>
        db(db =>
          db
            .select({ kit: kits, version: kitVersions })
            .from(kits)
            .innerJoin(kitVersions, eq(kitVersions.kitId, kits.id))
            .where(and(eq(kits.teamId, teamId), eq(kits.name, research.package)))
        )

      const [first] = yield* recorded()

      yield* add

      const again = yield* recorded()

      expect(again).toEqual([{ ...first, kit: { ...first?.kit, lastCheckedAt: again[0]?.kit.lastCheckedAt } }])
      expect(again[0]?.kit.lastCheckedAt?.getTime()).toBeGreaterThan(first?.kit.lastCheckedAt?.getTime() ?? 0)
      expect(forge.calls.opened).toBe(0)

      const listed = yield* withForge(forge, listMarketplace({ workspaceId, teamId, references: [research] }))

      expect(listed.items.find(item => item.id === research.id)?.status).toEqual(installed)
    })
  )
})
