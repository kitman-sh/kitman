import { afterAll, describe, expect, it } from '@effect/vitest'
import { createId, embedderSpaceKey } from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import type { KitDeclarations } from '@kitman/core/kit-declarations'
import type { SetupArchive } from '@kitman/core/kit-setup'
import { currentDate, toDate, wallClockMillis } from '@kitman/core/time'
import {
  agentHosts,
  agents,
  contextEmbeddings,
  docSections,
  embedders,
  embeddingSources,
  embeddingUsage,
  kitBundles,
  kits,
  kitVersions,
  members,
  organizations,
  runnerReplicas,
  runners,
  taskTeams,
  teamMembers,
  teams,
  users,
  workspaceEmbedderSelection
} from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { TeamReader } from '@kitman/db/team-reader'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { and, eq, isNull } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import { KitmanDb, KitmanDbLive } from './db'
import {
  DOC_PARENT_TYPE_KIT,
  DOC_SOURCE_TYPE,
  guideDocSectionId,
  makeDocEmbeddingSource,
  syncGuideDocsForEmbedderWorkspaces,
  syncWorkspaceGuideDocsIn,
  type GuideDocInput
} from './doc-embedding-source'
import { EmbeddingStore, EmbeddingStoreLive } from './embedding-store'
import { claimEmbeddingIn, completeEmbeddingIn, makeEmbeddingSourceRegistry } from './embedding-work-units'
import { KitStore, KitStoreLive } from './kit.store'
import { makeSimilarKindRegistry, makeSimilarService } from './similar'
import { makeDocSimilarHandler } from './similar-doc'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const prefix = `doc893-${process.pid}-${wallClockMillis().toString(36)}-${createId().slice(0, 6)}`

const space3 = embedderSpaceKey({ model: 'doc-fixture-3', revision: 'v1', dimensions: 3 })

const protocolVersion = 6

const makeSetupArchive = (input: {
  readonly instructions?: string
  readonly skillName?: string
  readonly skillBody?: string
}) => {
  const files: Record<string, { readonly utf8: string }> = {}

  if (input.instructions !== undefined) {
    files['instructions.md'] = { utf8: input.instructions }
  }

  const skills =
    input.skillName !== undefined && input.skillBody !== undefined
      ? [
          {
            name: input.skillName,
            policy: 'recommended' as const,
            source: { kind: 'local_path' as const, path: `skills/${input.skillName}` }
          }
        ]
      : undefined

  if (input.skillName !== undefined && input.skillBody !== undefined) {
    files[`skills/${input.skillName}/SKILL.md`] = { utf8: input.skillBody }
  }

  const archive: SetupArchive = {
    setup: {
      ...(input.instructions === undefined ? undefined : { instructions: 'instructions.md' }),
      ...(skills === undefined ? undefined : { skills })
    },
    files
  }

  const bytes = new TextEncoder().encode(JSON.stringify(archive))
  const digest = digestSha256(bytes, 'hex')

  return { digest, bytes }
}

const makeBundle = (tag: string) => {
  const bytes = new TextEncoder().encode(`// bundle ${tag}\nexport default {}\n`)
  const digest = digestSha256(bytes, 'hex')

  return { digest, bytes }
}

const makeKitDeclarations = (input: {
  readonly name: string
  readonly version: string
  readonly setupDigest: string
  readonly loopId: string
  readonly loopTitle: string
  readonly loopDescription: string
  readonly agentInstructions: string
}): KitDeclarations => ({
  loops: [
    {
      id: input.loopId,
      title: input.loopTitle,
      description: input.loopDescription,
      input: {},
      output: {},
      agents: { main: 'main' },
      checkout: 'none',
      when: [],
      offers: [],
      capabilities: []
    }
  ],
  agents: {
    main: {
      instructions: input.agentInstructions
    }
  },
  carried: [
    {
      name: input.name,
      version: input.version,
      setup: input.setupDigest,
      loops: [input.loopId],
      agents: ['main']
    }
  ]
})

const testGuidesV1: readonly GuideDocInput[] = [
  {
    path: 'getting-started',
    title: 'Getting Started',
    link: 'https://kitman.sh/docs/getting-started',
    text: 'Guide alpha unchanging overview text about workspaces and teams.'
  },
  {
    path: 'finding-work',
    title: 'Finding Work',
    link: 'https://kitman.sh/docs/finding-work',
    text: 'Guide beta original phrase cobalt-lantern-111 for search.'
  },
  {
    path: 'retired-guide',
    title: 'Retired Guide',
    link: 'https://kitman.sh/docs/retired-guide',
    text: 'Guide gamma temporary phrase silver-compass-222.'
  }
]

const testGuidesV2: readonly GuideDocInput[] = [
  {
    path: 'getting-started',
    title: 'Getting Started',
    link: 'https://kitman.sh/docs/getting-started',
    text: 'Guide alpha unchanging overview text about workspaces and teams.'
  },
  {
    path: 'finding-work',
    title: 'Finding Work',
    link: 'https://kitman.sh/docs/finding-work',
    text: 'Guide beta updated phrase amber-beacon-333 for search.'
  },
  {
    path: 'new-guide',
    title: 'New Guide',
    link: 'https://kitman.sh/docs/new-guide',
    text: 'Guide delta newly added phrase emerald-anchor-444.'
  }
]

contract('doc embedding source and similar() reader on real Postgres', () => {
  const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })
  const database = KitmanDbLive.pipe(Layer.provide(client))
  const kitStoreLayer = KitStoreLive.pipe(Layer.provide(database))
  const embeddingStoreLayer = EmbeddingStoreLive.pipe(Layer.provide(database))
  const runtime = ManagedRuntime.make(Layer.mergeAll(database, client, kitStoreLayer, embeddingStoreLayer))

  const run = <A, E>(effect: Effect.Effect<A, E, KitmanDb | KitStore | EmbeddingStore>) => runtime.runPromise(effect)

  afterAll(() => runtime.dispose())

  const setupWorkspace = (label: string) =>
    Effect.gen(function* () {
      const db = yield* KitmanDb
      const now = toDate(wallClockMillis())
      const workspaceId = `${prefix}-ws-${label}-${createId().slice(0, 5)}`
      const ownerId = `${workspaceId}-owner`
      const memberId = `${workspaceId}-member`
      const privateTeamId = `${workspaceId}-team-priv`
      const otherTeamId = `${workspaceId}-team-other`
      const embedderId = `${workspaceId}-emb`
      const runnerAllId = `${workspaceId}-runner-all`
      const runnerOtherId = `${workspaceId}-runner-other`

      yield* db.insert(organizations).values({
        id: workspaceId,
        name: `WS ${label}`,
        slug: workspaceId,
        createdAt: now
      })

      yield* db.insert(users).values([
        {
          id: ownerId,
          name: `Owner ${label}`,
          email: `${ownerId}@example.test`,
          emailVerified: true,
          createdAt: now,
          updatedAt: now
        },
        {
          id: memberId,
          name: `Member ${label}`,
          email: `${memberId}@example.test`,
          emailVerified: true,
          createdAt: now,
          updatedAt: now
        }
      ])

      yield* db.insert(members).values([
        {
          id: `${workspaceId}-mem-owner`,
          organizationId: workspaceId,
          userId: ownerId,
          role: 'owner',
          createdAt: now
        },
        {
          id: `${workspaceId}-mem-member`,
          organizationId: workspaceId,
          userId: memberId,
          role: 'member',
          createdAt: now
        }
      ])

      yield* db.insert(teams).values([
        {
          id: privateTeamId,
          organizationId: workspaceId,
          name: 'Private Team',
          visibility: 'private',
          createdAt: now,
          updatedAt: now
        },
        {
          id: otherTeamId,
          organizationId: workspaceId,
          name: 'Other Team',
          visibility: 'workspace',
          createdAt: now,
          updatedAt: now
        }
      ])

      yield* db.insert(teamMembers).values({
        id: `${workspaceId}-tm-owner`,
        teamId: privateTeamId,
        userId: ownerId,
        createdAt: now
      })

      yield* db.insert(embedders).values({
        id: embedderId,
        workspaceId,
        spaceKey: space3,
        model: 'doc-fixture-3',
        revision: 'v1',
        dimensions: 3,
        state: 'active',
        createdBy: ownerId,
        createdAt: now,
        updatedAt: now
      })

      yield* db.insert(workspaceEmbedderSelection).values({
        workspaceId,
        embedderId,
        savedBy: ownerId,
        savedAt: now
      })

      for (const [runnerId, name] of [
        [runnerAllId, 'Runner All'],
        [runnerOtherId, 'Runner Other']
      ] as const) {
        const hostId = `${runnerId}-host`
        const agentId = `${runnerId}-agent`
        const replicaId = `${runnerId}-replica`

        yield* db.insert(agentHosts).values({
          id: hostId,
          name,
          status: 'active',
          createdAt: now,
          updatedAt: now
        })

        yield* db.insert(agents).values({
          id: agentId,
          name,
          hostId,
          status: 'active',
          mode: 'autonomous',
          publicKey: '{}',
          createdAt: now,
          updatedAt: now
        })

        yield* db.insert(runners).values({
          id: runnerId,
          workspaceId,
          agentIdentityId: agentId,
          name,
          scopeKind: 'workspace',
          teamAccessMode: 'all',
          status: 'active',
          capabilitiesJson: {
            harnesses: [],
            configWriters: [],
            sandboxBackends: [],
            deliveryTools: [],
            bun: { available: true },
            secretProviderTypes: []
          },
          createdAt: now,
          updatedAt: now
        })

        yield* db.insert(runnerReplicas).values({
          id: replicaId,
          workspaceId,
          runnerId,
          name: 'primary',
          status: 'active',
          healthStatus: 'healthy',
          capacityJson: { ioConcurrency: 1, computeConcurrency: 1 },
          lastHeartbeatAt: now,
          createdAt: now,
          updatedAt: now
        })
      }

      return {
        workspaceId,
        ownerId,
        memberId,
        ownerActor: {
          actorType: 'human' as const,
          actorId: ownerId,
          userId: ownerId,
          workspaceRole: 'owner' as const
        },
        privateTeamId,
        otherTeamId,
        embedderId,
        runnerAllId,
        runnerAllReplicaId: `${runnerAllId}-replica`,
        runnerOtherId,
        runnerOtherReplicaId: `${runnerOtherId}-replica`
      }
    })

  const drainAndEmbedAll = (
    registry: ReturnType<typeof makeEmbeddingSourceRegistry>,
    claimParams: {
      readonly workspaceId: string
      readonly runnerId: string
      readonly runnerReplicaId: string
      readonly teamIds: readonly string[]
      readonly wholeWorkspace: boolean
    },
    tokensPerUnit = 10
  ) =>
    Effect.gen(function* () {
      const db = yield* KitmanDb
      const claimedSourceIds: string[] = []

      for (;;) {
        const claim = yield* db.transaction(tx =>
          claimEmbeddingIn(
            tx,
            {
              ...claimParams,
              spaceKeys: [space3],
              maxInputs: 50
            },
            registry
          )
        )

        const unit = claim.workUnit

        if (unit === undefined) break

        const results = (unit.sources ?? []).flatMap(source => {
          claimedSourceIds.push(source.sourceId)

          return source.slices.map(slice => ({
            sourceType: source.sourceType,
            sourceId: source.sourceId,
            sliceId: slice.sliceId,
            vector: [1, 0, 0]
          }))
        })

        yield* db.transaction(tx =>
          completeEmbeddingIn(
            tx,
            {
              unitId: unit.id,
              fencingToken: unit.fencingToken,
              results,
              refused: [],
              usage: { inputTokens: tokensPerUnit }
            },
            registry
          )
        )
      }

      return claimedSourceIds
    })

  it('AC1: gives two Workspaces with the same Kit version separate doc rows with non-null workspace_id', () =>
    run(
      Effect.gen(function* () {
        const db = yield* KitmanDb
        const kitStore = yield* KitStore
        const ws1 = yield* setupWorkspace('ac1-a')
        const ws2 = yield* setupWorkspace('ac1-b')

        const bundle = makeBundle('shared-kit-v1')

        const setup = makeSetupArchive({
          instructions: '## Workspace setup\nShared instructions body.',
          skillName: 'triage',
          skillBody: '# Triage\n## Steps\nCheck issue priority.'
        })

        yield* kitStore.uploadBundle({ digest: bundle.digest, bundle: bundle.bytes })
        yield* kitStore.uploadBundle({ digest: setup.digest, bundle: setup.bytes })

        const declarations = makeKitDeclarations({
          name: '@kitman/shared-docs-kit',
          version: '1.0.0',
          setupDigest: setup.digest,
          loopId: 'shared-loop',
          loopTitle: 'Shared Loop',
          loopDescription: 'Describes the shared workflow.',
          agentInstructions: 'Follow the shared engineering standards.'
        })

        for (const ws of [ws1, ws2]) {
          yield* kitStore.deploy({
            workspaceId: ws.workspaceId,
            name: '@kitman/shared-docs-kit',
            digest: bundle.digest,
            declarations,
            protocolVersion,
            provenance: { clean: true },
            expectedVersion: null,
            actor: ws.ownerActor
          })

          yield* db.transaction(tx =>
            syncWorkspaceGuideDocsIn(tx, {
              workspaceId: ws.workspaceId,
              guides: testGuidesV1,
              kitmanVersion: '1.0.0'
            })
          )
        }

        const ws1Docs = yield* db.select().from(docSections).where(eq(docSections.workspaceId, ws1.workspaceId))
        const ws2Docs = yield* db.select().from(docSections).where(eq(docSections.workspaceId, ws2.workspaceId))

        expect(ws1Docs.length).toBeGreaterThan(0)
        expect(ws2Docs.length).toBe(ws1Docs.length)

        const ws1Ids = new Set(ws1Docs.map(d => d.id))
        const ws2Ids = new Set(ws2Docs.map(d => d.id))

        for (const id of ws1Ids) {
          expect(ws2Ids.has(id)).toBe(false)
        }

        const nullWorkspaceDocs = yield* db.select().from(docSections).where(isNull(docSections.workspaceId))

        const nullWorkspaceSources = yield* db
          .select()
          .from(embeddingSources)
          .where(isNull(embeddingSources.workspaceId))

        const nullWorkspaceVectors = yield* db
          .select()
          .from(contextEmbeddings)
          .where(isNull(contextEmbeddings.workspaceId))

        expect(nullWorkspaceDocs).toHaveLength(0)
        expect(nullWorkspaceSources).toHaveLength(0)
        expect(nullWorkspaceVectors).toHaveLength(0)

        // Removing the Kit from ws1 leaves ws2 untouched.
        yield* kitStore.remove({
          workspaceId: ws1.workspaceId,
          name: '@kitman/shared-docs-kit',
          actor: ws1.ownerActor
        })

        const ws1KitDocsAfter = yield* db
          .select()
          .from(docSections)
          .where(and(eq(docSections.workspaceId, ws1.workspaceId), eq(docSections.sourceKind, 'kit')))

        const ws2KitDocsAfter = yield* db
          .select()
          .from(docSections)
          .where(and(eq(docSections.workspaceId, ws2.workspaceId), eq(docSections.sourceKind, 'kit')))

        expect(ws1KitDocsAfter).toHaveLength(0)
        expect(ws2KitDocsAfter.length).toBeGreaterThan(0)
      })
    ))

  it('AC2: isolates Team-layer Kit docs from unauthorized Runners and non-member readers', () =>
    run(
      Effect.gen(function* () {
        const db = yield* KitmanDb
        const kitStore = yield* KitStore
        const ws = yield* setupWorkspace('ac2')

        const registry = makeEmbeddingSourceRegistry([
          makeDocEmbeddingSource({ guides: testGuidesV1, kitmanVersion: '1.0.0' })
        ])

        const bundle = makeBundle('team-private-v1')

        const setup = makeSetupArchive({
          instructions: 'Secret quartz-falcon-999 team instructions.',
          skillName: 'private-skill',
          skillBody: '# Private Skill\nUnique sapphire-otter-888 guidance.'
        })

        yield* kitStore.uploadBundle({ digest: bundle.digest, bundle: bundle.bytes })
        yield* kitStore.uploadBundle({ digest: setup.digest, bundle: setup.bytes })

        yield* kitStore.deploy({
          workspaceId: ws.workspaceId,
          teamId: ws.privateTeamId,
          name: '@kitman/private-team-kit',
          digest: bundle.digest,
          declarations: makeKitDeclarations({
            name: '@kitman/private-team-kit',
            version: '1.0.0',
            setupDigest: setup.digest,
            loopId: 'private-loop',
            loopTitle: 'Private Loop',
            loopDescription: 'Secret obsidian-lynx-777 workflow.',
            agentInstructions: 'Use confidential steps.'
          }),
          protocolVersion,
          provenance: { clean: true },
          expectedVersion: null,
          actor: ws.ownerActor
        })

        // Runner allowed ONLY for otherTeamId (not privateTeamId) must NEVER receive the private Team's docs.
        const unauthorizedClaim = yield* db.transaction(tx =>
          claimEmbeddingIn(
            tx,
            {
              runnerId: ws.runnerOtherId,
              runnerReplicaId: ws.runnerOtherReplicaId,
              workspaceId: ws.workspaceId,
              teamIds: [ws.otherTeamId],
              everyTeam: false,
              wholeWorkspace: false,
              spaceKeys: [space3],
              maxInputs: 50
            },
            registry
          )
        )

        expect(unauthorizedClaim.workUnit).toBeUndefined()

        // Runner allowed for privateTeamId receives ALL 4 doc kinds (loop, agent, setup instructions, skill).
        const authorizedIds = yield* drainAndEmbedAll(registry, {
          workspaceId: ws.workspaceId,
          runnerId: ws.runnerAllId,
          runnerReplicaId: ws.runnerAllReplicaId,
          teamIds: [ws.privateTeamId],
          wholeWorkspace: false
        })

        expect(authorizedIds.length).toBe(4)

        // Sync guides so non-members can still read Workspace-wide guides.
        yield* db.transaction(tx =>
          syncWorkspaceGuideDocsIn(tx, {
            workspaceId: ws.workspaceId,
            guides: testGuidesV1,
            kitmanVersion: '1.0.0'
          })
        )

        // Build similar() with doc kind handler and real EmbeddingStore.
        const docHandler = makeDocSimilarHandler({ db })
        const similarRegistry = makeSimilarKindRegistry([docHandler])
        const embeddingStore = yield* EmbeddingStore

        const queryEmbedding = {
          embed: () => Effect.succeed({ ok: false as const, reason: 'no_runner' as const })
        }

        const similar = makeSimilarService({
          db,
          registry: similarRegistry,
          embeddingStore,
          queryEmbedding,
          cursorSecret: 'test-secret'
        })

        // Non-member Bob searching for unique private Team Kit term gets NO results.
        const bobPrivate = yield* similar
          .find({
            workspaceId: ws.workspaceId,
            actor: { actorType: 'human', actorId: ws.memberId },
            scope: 'workspace',
            to: { text: 'sapphire-otter-888' },
            kinds: ['doc']
          })
          .pipe(Effect.provideService(TeamReader, { person: ws.memberId }))

        expect(bobPrivate.items).toHaveLength(0)

        // Non-member Bob CAN read Workspace guides.
        const bobGuide = yield* similar
          .find({
            workspaceId: ws.workspaceId,
            actor: { actorType: 'human', actorId: ws.memberId },
            scope: 'workspace',
            to: { text: 'cobalt-lantern-111' },
            kinds: ['doc']
          })
          .pipe(Effect.provideService(TeamReader, { person: ws.memberId }))

        expect(bobGuide.items.length).toBeGreaterThan(0)
        expect(bobGuide.items[0]?.owner).toEqual({ kind: 'workspace' })

        // Member Owner CAN read private Team Kit docs. Without a task_teams key, link falls back to /work/teams.
        const ownerPrivateNoKey = yield* similar
          .find({
            workspaceId: ws.workspaceId,
            actor: { actorType: 'human', actorId: ws.ownerId },
            scope: 'workspace',
            to: { text: 'sapphire-otter-888' },
            kinds: ['doc']
          })
          .pipe(Effect.provideService(TeamReader, { person: ws.ownerId }))

        expect(ownerPrivateNoKey.items.length).toBeGreaterThan(0)
        expect(ownerPrivateNoKey.items[0]?.owner).toEqual({ kind: 'team', teamId: ws.privateTeamId })
        expect(ownerPrivateNoKey.items[0]?.link).toBe('/work/teams')
        expect(ownerPrivateNoKey.items[0]?.link).not.toContain(ws.privateTeamId)

        // With a task_teams key, the link resolves to /work/teams/<key>, not the Team UUID.
        yield* db.insert(taskTeams).values({
          teamId: ws.privateTeamId,
          workspaceId: ws.workspaceId,
          key: 'PRIV',
          defaultStateId: `${ws.privateTeamId}-todo`
        })

        const ownerPrivate = yield* similar
          .find({
            workspaceId: ws.workspaceId,
            actor: { actorType: 'human', actorId: ws.ownerId },
            scope: 'workspace',
            to: { text: 'sapphire-otter-888' },
            kinds: ['doc']
          })
          .pipe(Effect.provideService(TeamReader, { person: ws.ownerId }))

        expect(ownerPrivate.items.length).toBeGreaterThan(0)
        expect(ownerPrivate.items[0]?.owner).toEqual({ kind: 'team', teamId: ws.privateTeamId })
        expect(ownerPrivate.items[0]?.link).toBe('/work/teams/PRIV')
        expect(ownerPrivate.items[0]?.link).not.toContain(ws.privateTeamId)

        // Renaming the Team key immediately updates the returned link.
        yield* db.update(taskTeams).set({ key: 'PRV2' }).where(eq(taskTeams.teamId, ws.privateTeamId))

        const ownerPrivateRenamed = yield* similar
          .find({
            workspaceId: ws.workspaceId,
            actor: { actorType: 'human', actorId: ws.ownerId },
            scope: 'workspace',
            to: { text: 'sapphire-otter-888' },
            kinds: ['doc']
          })
          .pipe(Effect.provideService(TeamReader, { person: ws.ownerId }))

        expect(ownerPrivateRenamed.items[0]?.link).toBe('/work/teams/PRV2')
        expect(ownerPrivateRenamed.items[0]?.link).not.toContain(ws.privateTeamId)
      })
    ))

  it('AC3: personal-layer Kit install creates no doc_sections and enqueues nothing', () =>
    run(
      Effect.gen(function* () {
        const db = yield* KitmanDb
        const ws = yield* setupWorkspace('ac3')
        const now = yield* currentDate
        const bundle = makeBundle('personal-v1')

        const setup = makeSetupArchive({
          instructions: 'Personal instructions that must not be indexed.',
          skillName: 'personal-skill',
          skillBody: '# Personal\nNever indexed.'
        })

        yield* db.insert(kitBundles).values([
          { digest: bundle.digest, bundle: Buffer.from(bundle.bytes), uploadedAt: now, referencedAt: now },
          { digest: setup.digest, bundle: Buffer.from(setup.bytes), uploadedAt: now, referencedAt: now }
        ])

        const personalKitId = `${ws.workspaceId}-personal-kit`
        const personalVersionId = `${ws.workspaceId}-personal-ver`

        yield* db.insert(kits).values({
          id: personalKitId,
          workspaceId: ws.workspaceId,
          teamId: null,
          userId: ws.ownerId,
          name: '@kitman/personal-kit',
          layer: 'personal',
          source: 'npm',
          createdAt: now
        })

        yield* db.insert(kitVersions).values({
          id: personalVersionId,
          kitId: personalKitId,
          number: 1,
          bundleDigest: bundle.digest,
          declarationsJson: makeKitDeclarations({
            name: '@kitman/personal-kit',
            version: '1.0.0',
            setupDigest: setup.digest,
            loopId: 'personal-loop',
            loopTitle: 'Personal Loop',
            loopDescription: 'Must never be indexed.',
            agentInstructions: 'Must never be indexed.'
          }),
          setupDigests: [setup.digest],
          protocolVersion,
          clean: true,
          npmName: '@kitman/personal-kit',
          npmVersion: '1.0.0',
          deployedByActorType: 'human',
          deployedByActorId: ws.ownerId,
          deployedForUserId: ws.ownerId,
          deployedAt: now,
          status: 'current'
        })

        const docHandler = makeDocEmbeddingSource({ guides: [], kitmanVersion: '1.0.0' })
        const enumerate = docHandler.enumerate

        expect(enumerate).toBeDefined()

        const page = enumerate === undefined ? { ids: [] } : yield* db.transaction(tx => enumerate(tx, ws.workspaceId))

        expect(page.ids).toHaveLength(0)

        const docs = yield* db.select().from(docSections).where(eq(docSections.kitId, personalKitId))

        const sources = yield* db
          .select()
          .from(embeddingSources)
          .where(and(eq(embeddingSources.workspaceId, ws.workspaceId), eq(embeddingSources.parentId, personalKitId)))

        expect(docs).toHaveLength(0)
        expect(sources).toHaveLength(0)
      })
    ))

  it('AC4: upgrading replaces old version sources in the same tx; uninstalling deletes via parent trigger', () =>
    run(
      Effect.gen(function* () {
        const db = yield* KitmanDb
        const kitStore = yield* KitStore
        const ws = yield* setupWorkspace('ac4')
        const registry = makeEmbeddingSourceRegistry([makeDocEmbeddingSource({ guides: [], kitmanVersion: '1.0.0' })])

        const bundle1 = makeBundle('upg-v1')

        const setup1 = makeSetupArchive({
          instructions: 'Version one instructions.',
          skillName: 'upg-skill',
          skillBody: '# Skill v1\nOld skill content.'
        })

        const bundle2 = makeBundle('upg-v2')

        const setup2 = makeSetupArchive({
          instructions: 'Version two instructions.',
          skillName: 'upg-skill',
          skillBody: '# Skill v2\nNew skill content.'
        })

        for (const item of [bundle1, setup1, bundle2, setup2]) {
          yield* kitStore.uploadBundle({ digest: item.digest, bundle: item.bytes })
        }

        const v1 = yield* kitStore.deploy({
          workspaceId: ws.workspaceId,
          name: '@kitman/upgrade-kit',
          digest: bundle1.digest,
          declarations: makeKitDeclarations({
            name: '@kitman/upgrade-kit',
            version: '1.0.0',
            setupDigest: setup1.digest,
            loopId: 'upg-loop',
            loopTitle: 'Upgrade Loop',
            loopDescription: 'Old description v1.',
            agentInstructions: 'Old agent v1.'
          }),
          protocolVersion,
          provenance: { clean: true },
          expectedVersion: null,
          actor: ws.ownerActor
        })

        const [v1KitVersion] = yield* db
          .select({ id: kitVersions.id })
          .from(kitVersions)
          .innerJoin(kits, eq(kits.id, kitVersions.kitId))
          .where(
            and(
              eq(kits.workspaceId, ws.workspaceId),
              eq(kits.name, '@kitman/upgrade-kit'),
              eq(kitVersions.number, v1.number)
            )
          )

        expect(v1KitVersion).toBeDefined()

        const v1EmbeddedIds = yield* drainAndEmbedAll(registry, {
          workspaceId: ws.workspaceId,
          runnerId: ws.runnerAllId,
          runnerReplicaId: ws.runnerAllReplicaId,
          teamIds: [],
          wholeWorkspace: true
        })

        expect(v1EmbeddedIds.length).toBeGreaterThan(0)

        // Upgrade to v2.
        yield* kitStore.deploy({
          workspaceId: ws.workspaceId,
          name: '@kitman/upgrade-kit',
          digest: bundle2.digest,
          declarations: makeKitDeclarations({
            name: '@kitman/upgrade-kit',
            version: '2.0.0',
            setupDigest: setup2.digest,
            loopId: 'upg-loop',
            loopTitle: 'Upgrade Loop',
            loopDescription: 'New description v2.',
            agentInstructions: 'New agent v2.'
          }),
          protocolVersion,
          provenance: { clean: true },
          expectedVersion: v1.number,
          actor: ws.ownerActor
        })

        const v1DocsAfter = yield* db
          .select()
          .from(docSections)
          .where(and(eq(docSections.workspaceId, ws.workspaceId), eq(docSections.kitVersionId, v1KitVersion?.id ?? '')))

        const v1VectorsAfter = yield* db
          .select()
          .from(contextEmbeddings)
          .where(
            and(eq(contextEmbeddings.workspaceId, ws.workspaceId), eq(contextEmbeddings.sourceType, DOC_SOURCE_TYPE))
          )

        expect(v1DocsAfter).toHaveLength(0)
        expect(v1VectorsAfter).toHaveLength(0)

        const v2Sources = yield* db
          .select()
          .from(embeddingSources)
          .where(
            and(eq(embeddingSources.workspaceId, ws.workspaceId), eq(embeddingSources.sourceType, DOC_SOURCE_TYPE))
          )

        expect(v2Sources.length).toBeGreaterThan(0)
        expect(v2Sources.every(row => row.status === 'pending' && row.parentType === DOC_PARENT_TYPE_KIT)).toBe(true)
        expect(v2Sources.some(row => v1EmbeddedIds.includes(row.sourceId))).toBe(false)

        // Uninstall deletes doc_sections, embedding_sources, and context_embeddings.
        yield* drainAndEmbedAll(registry, {
          workspaceId: ws.workspaceId,
          runnerId: ws.runnerAllId,
          runnerReplicaId: ws.runnerAllReplicaId,
          teamIds: [],
          wholeWorkspace: true
        })

        yield* kitStore.remove({
          workspaceId: ws.workspaceId,
          name: '@kitman/upgrade-kit',
          actor: ws.ownerActor
        })

        const remainingDocs = yield* db.select().from(docSections).where(eq(docSections.workspaceId, ws.workspaceId))

        const remainingSources = yield* db
          .select()
          .from(embeddingSources)
          .where(eq(embeddingSources.workspaceId, ws.workspaceId))

        const remainingVectors = yield* db
          .select()
          .from(contextEmbeddings)
          .where(eq(contextEmbeddings.workspaceId, ws.workspaceId))

        expect(remainingDocs).toHaveLength(0)
        expect(remainingSources).toHaveLength(0)
        expect(remainingVectors).toHaveLength(0)
      })
    ))

  it('re-enqueues guides on Kitman version change, skips unchanged by content_hash, and counts doc tokens in usage (AC5)', () =>
    run(
      Effect.gen(function* () {
        const db = yield* KitmanDb
        const ws = yield* setupWorkspace('guides-usage')

        const sync1 = yield* syncGuideDocsForEmbedderWorkspaces(db, {
          workspaceId: ws.workspaceId,
          guides: testGuidesV1,
          kitmanVersion: '1.0.0'
        })

        expect(sync1.enqueued).toBe(3)

        const registryV1 = makeEmbeddingSourceRegistry([
          makeDocEmbeddingSource({ guides: testGuidesV1, kitmanVersion: '1.0.0' })
        ])

        const firstClaimed = yield* drainAndEmbedAll(
          registryV1,
          {
            workspaceId: ws.workspaceId,
            runnerId: ws.runnerAllId,
            runnerReplicaId: ws.runnerAllReplicaId,
            teamIds: [],
            wholeWorkspace: true
          },
          42
        )

        expect(firstClaimed).toHaveLength(3)

        // AC5: tokens recorded in embedding_usage for this Workspace.
        const usageRows = yield* db
          .select()
          .from(embeddingUsage)
          .where(
            and(
              eq(embeddingUsage.workspaceId, ws.workspaceId),
              eq(embeddingUsage.embedderId, ws.embedderId),
              eq(embeddingUsage.purpose, 'index')
            )
          )

        expect(usageRows).toHaveLength(1)
        expect(usageRows[0]?.inputTokens).toBe(42)
        expect(usageRows[0]?.requests).toBe(1)

        // Upgrade Kitman version from 1.0.0 -> 1.1.0.
        const sync2 = yield* syncGuideDocsForEmbedderWorkspaces(db, {
          workspaceId: ws.workspaceId,
          guides: testGuidesV2,
          kitmanVersion: '1.1.0'
        })

        expect(sync2.workspacesChecked).toBe(1)
        expect(sync2.enqueued).toBe(3)
        expect(sync2.deleted).toBe(1)

        const unchangedId = guideDocSectionId(ws.workspaceId, 'getting-started')
        const changedId = guideDocSectionId(ws.workspaceId, 'finding-work')
        const removedId = guideDocSectionId(ws.workspaceId, 'retired-guide')
        const addedId = guideDocSectionId(ws.workspaceId, 'new-guide')

        const removedSourceRows = yield* db
          .select()
          .from(embeddingSources)
          .where(and(eq(embeddingSources.embedderId, ws.embedderId), eq(embeddingSources.sourceId, removedId)))

        expect(removedSourceRows).toHaveLength(0)

        const [unchangedQueued] = yield* db
          .select()
          .from(embeddingSources)
          .where(and(eq(embeddingSources.embedderId, ws.embedderId), eq(embeddingSources.sourceId, unchangedId)))

        expect(unchangedQueued?.status).toBe('stale')
        expect(unchangedQueued?.generation).toBe(2n)

        const registryV2 = makeEmbeddingSourceRegistry([
          makeDocEmbeddingSource({ guides: testGuidesV2, kitmanVersion: '1.1.0' })
        ])

        const secondClaimed = yield* drainAndEmbedAll(
          registryV2,
          {
            workspaceId: ws.workspaceId,
            runnerId: ws.runnerAllId,
            runnerReplicaId: ws.runnerAllReplicaId,
            teamIds: [],
            wholeWorkspace: true
          },
          15
        )

        // Unchanged guide skipped by content_hash; only changed and new guides are sent to the Runner.
        expect(secondClaimed.sort()).toEqual([changedId, addedId].sort())

        const [unchangedAfter] = yield* db
          .select()
          .from(embeddingSources)
          .where(and(eq(embeddingSources.embedderId, ws.embedderId), eq(embeddingSources.sourceId, unchangedId)))

        expect(unchangedAfter?.status).toBe('active')

        const usageAfter = yield* db
          .select()
          .from(embeddingUsage)
          .where(
            and(
              eq(embeddingUsage.workspaceId, ws.workspaceId),
              eq(embeddingUsage.embedderId, ws.embedderId),
              eq(embeddingUsage.purpose, 'index')
            )
          )

        expect(usageAfter[0]?.inputTokens).toBe(57)
      })
    ))

  it('directly triggers parent deletion on DELETE FROM kits', () =>
    run(
      Effect.gen(function* () {
        const db = yield* KitmanDb
        const ws = yield* setupWorkspace('trigger-check')
        const now = yield* currentDate
        const kitId = `${ws.workspaceId}-trigger-kit`

        yield* db.insert(kits).values({
          id: kitId,
          workspaceId: ws.workspaceId,
          teamId: null,
          userId: null,
          name: '@kitman/trigger-kit',
          layer: 'workspace',
          source: 'deploy',
          createdAt: now
        })

        yield* db.insert(embeddingSources).values({
          workspaceId: ws.workspaceId,
          embedderId: ws.embedderId,
          sourceType: DOC_SOURCE_TYPE,
          sourceId: `${kitId}-src`,
          parentType: DOC_PARENT_TYPE_KIT,
          parentId: kitId,
          ownerTeamId: null,
          status: 'active',
          generation: 1n,
          enqueuedAt: now
        })

        yield* db.insert(contextEmbeddings).values({
          id: `${kitId}-vec`,
          workspaceId: ws.workspaceId,
          ownerTeamId: null,
          embedderId: ws.embedderId,
          sourceType: DOC_SOURCE_TYPE,
          sourceId: `${kitId}-src`,
          parentType: DOC_PARENT_TYPE_KIT,
          parentId: kitId,
          sliceKind: 'section',
          sliceId: 'section',
          contentHash: 'abc',
          slicerVersion: 'doc-v1',
          embedding: [1, 0, 0]
        })

        yield* db.delete(kits).where(eq(kits.id, kitId))

        const sourcesAfter = yield* db
          .select()
          .from(embeddingSources)
          .where(and(eq(embeddingSources.parentType, DOC_PARENT_TYPE_KIT), eq(embeddingSources.parentId, kitId)))

        const vectorsAfter = yield* db
          .select()
          .from(contextEmbeddings)
          .where(and(eq(contextEmbeddings.parentType, DOC_PARENT_TYPE_KIT), eq(contextEmbeddings.parentId, kitId)))

        expect(sourcesAfter).toHaveLength(0)
        expect(vectorsAfter).toHaveLength(0)
      })
    ))
})
