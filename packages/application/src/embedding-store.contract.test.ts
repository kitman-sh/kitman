import type { PgClient } from '@effect/sql-pg'
import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import { createId } from '@kitman/core'
import { currentDate, toDate, wallClockMillis } from '@kitman/core/time'
import {
  contextEmbeddings,
  decisions,
  embedders,
  embeddingSources,
  memories,
  organizations,
  teamMembers,
  teams,
  users
} from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { TaskCommands, TeamCommands } from '@kitman/tasks/application'
import { TaskId, TeamId, TeamKey, UserId, type Actor } from '@kitman/tasks/domain'
import { NotificationsPgLive, TasksLive } from '@kitman/tasks/infrastructure'
import { and, eq, inArray, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import * as Schema from 'effect/Schema'
import { KitmanDb, KitmanDbLive } from './db'
import {
  EmbedderIndex,
  EmbedderIndexLive,
  embedderIndexName,
  isEmbedderIndexName,
  quoteSqlIdentifier,
  quoteSqlLiteral
} from './embedder-index'
import { EmbeddingStore, EmbeddingStoreLive, type EmbeddingCursor } from './embedding-store'
import { ApplicationError } from './errors'
import { Owners, OwnersLive, type OwnerActor } from './owner'
import { secretKeyringFrom } from './secret-keyring'
import { newTestKey } from './secret-keyring.fixture'
import { TaskEventAdmissionLive } from './task-events'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `emb-store-${process.pid}-${wallClockMillis()}-${createId()}`

const workspaceId = `${id}-ws`

const teamA = `${id}-team-a`

const teamB = `${id}-team-b`

const teamHidden = `${id}-team-hidden`

const emb3Id = `${id}-emb-3`

const emb5Id = `${id}-emb-5`

const embIndexId = `${id}-emb-idx`

const embCapId = `${id}-emb-cap`

const adaId = `${id}-ada`

const adaOwner: OwnerActor = { actorType: 'human', actorId: adaId, userId: adaId, workspaceRole: 'admin' }

const systemActor: Actor = { type: 'system', id: 'contract-test' }

contract('EmbeddingStore and EmbedderIndex on real Postgres', () => {
  const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })
  const database = KitmanDbLive.pipe(Layer.provide(client))
  const keyring = secretKeyringFrom(Redacted.make(newTestKey))
  const dbAndKeyring = Layer.merge(database, keyring)
  const notifications = NotificationsPgLive.pipe(Layer.provide(client))
  const admission = TaskEventAdmissionLive.pipe(Layer.provide(Layer.merge(database, notifications)))
  const tasksLayer = TasksLive.pipe(Layer.provide(admission), Layer.provideMerge(client))

  const runtime = ManagedRuntime.make(
    Layer.mergeAll(
      dbAndKeyring,
      client,
      EmbedderIndexLive.pipe(Layer.provide(client)),
      EmbeddingStoreLive.pipe(Layer.provide(database)),
      OwnersLive.pipe(Layer.provide(dbAndKeyring)),
      tasksLayer
    )
  )

  const run = <A, E>(
    effect: Effect.Effect<
      A,
      E,
      KitmanDb | PgClient.PgClient | EmbedderIndex | EmbeddingStore | Owners | TaskCommands | TeamCommands
    >
  ) => Effect.promise(() => runtime.runPromise(effect))

  beforeAll(() =>
    runtime.runPromise(
      Effect.gen(function* () {
        const db = yield* KitmanDb
        const now = toDate(wallClockMillis())

        yield* db.insert(organizations).values({ id: workspaceId, name: 'Embed WS', slug: workspaceId, createdAt: now })
        yield* db.insert(users).values({ id: adaId, name: 'Ada', email: `${adaId}@example.test` })
        yield* db.insert(teams).values([
          { id: teamA, organizationId: workspaceId, name: 'Team A', createdAt: now },
          { id: teamB, organizationId: workspaceId, name: 'Team B', createdAt: now },
          { id: teamHidden, organizationId: workspaceId, name: 'Hidden', visibility: 'private', createdAt: now }
        ])
        yield* db.insert(teamMembers).values([
          { id: `${id}-ada-a`, teamId: teamA, userId: adaId, createdAt: now },
          { id: `${id}-ada-b`, teamId: teamB, userId: adaId, createdAt: now }
        ])
        yield* db.insert(embedders).values([
          {
            id: emb3Id,
            workspaceId,
            spaceKey: '3'.repeat(64),
            model: 'm3',
            revision: 'r1',
            dimensions: 3,
            state: 'active',
            createdBy: adaId,
            createdAt: now,
            updatedAt: now
          },
          {
            id: emb5Id,
            workspaceId,
            spaceKey: '5'.repeat(64),
            model: 'm5',
            revision: 'r1',
            dimensions: 5,
            state: 'active',
            createdBy: adaId,
            createdAt: now,
            updatedAt: now
          },
          {
            id: embIndexId,
            workspaceId,
            spaceKey: '9'.repeat(64),
            model: 'm-idx',
            revision: 'r1',
            dimensions: 3,
            state: 'active',
            createdBy: adaId,
            createdAt: now,
            updatedAt: now
          }
        ])
      })
    )
  )

  afterAll(() =>
    runtime
      .runPromise(
        Effect.gen(function* () {
          const index = yield* EmbedderIndex

          yield* Effect.ignore(index.drop({ embedderId: emb3Id }))
          yield* Effect.ignore(index.drop({ embedderId: emb5Id }))
          yield* Effect.ignore(index.drop({ embedderId: embIndexId }))
          yield* Effect.ignore(index.drop({ embedderId: embCapId }))
        })
      )
      .then(() => runtime.dispose())
  )

  it.live('derives safe SQL identifiers for arbitrary Embedder ids and validates inputs', () =>
    Effect.gen(function* () {
      const nasty = `emb'; DROP TABLE context_embeddings;--${'x'.repeat(80)}`
      const name = embedderIndexName(nasty)

      expect(name.length).toBeLessThanOrEqual(63)
      expect(name).toMatch(/^context_embeddings_hnsw_[a-z0-9_]+$/)
      expect(isEmbedderIndexName(name)).toBe(true)

      const truncated = `${'a'.repeat(21)}-b`
      const truncatedName = embedderIndexName(truncated)

      expect(truncatedName.length).toBe(63)
      expect(truncatedName).toMatch(/^context_embeddings_hnsw_a{21}__[a-f0-9]{16}$/)
      expect(isEmbedderIndexName(truncatedName)).toBe(true)
      expect(isEmbedderIndexName(embedderIndexName('!!!---'))).toBe(true)

      expect(isEmbedderIndexName('context_embeddings_pkey')).toBe(false)
      expect(isEmbedderIndexName('embedding_sources_workspace_source_idx')).toBe(false)
      expect(isEmbedderIndexName('context_embeddings_hnsw_custom_keep')).toBe(false)
      expect(isEmbedderIndexName('context_embeddings_hnsw_UPPER_0123456789abcdef')).toBe(false)
      expect(isEmbedderIndexName('context_embeddings_hnsw_bad_0123456789abcdeg')).toBe(false)
      expect(isEmbedderIndexName(`context_embeddings_hnsw_${'a'.repeat(23)}_0123456789abcdef`)).toBe(false)

      const badDim = yield* run(
        Effect.exit(EmbedderIndex.use(index => index.ensure({ embedderId: emb3Id, dimensions: 4001 })))
      )

      expect(badDim._tag).toBe('Failure')

      const badId = yield* run(
        Effect.exit(EmbedderIndex.use(index => index.ensure({ embedderId: 'bad\0id', dimensions: 3 })))
      )

      expect(badId._tag).toBe('Failure')
    })
  )

  it.live(
    'stores vectors for two Embedders with different dimensions, creates partial indexes, and EXPLAIN selects the queried Embedder index',
    () =>
      run(
        Effect.gen(function* () {
          const store = yield* EmbeddingStore
          const index = yield* EmbedderIndex

          yield* store.replaceSlices(
            { workspaceId, sourceType: 'task', sourceId: 't1', parentType: 'task', parentId: 't1', ownerTeamId: teamA },
            { embedderId: emb3Id, dimensions: 3, slicerVersion: 's1' },
            [{ sliceKind: 'body', sliceId: 's0', contentHash: 'h1', embedding: [1, 0, 0] }]
          )
          yield* store.replaceSlices(
            { workspaceId, sourceType: 'task', sourceId: 't2', parentType: 'task', parentId: 't2', ownerTeamId: teamA },
            { embedderId: emb3Id, dimensions: 3, slicerVersion: 's1' },
            [{ sliceKind: 'body', sliceId: 's0', contentHash: 'h2', embedding: [0.8, 0.6, 0] }]
          )
          yield* store.replaceSlices(
            {
              workspaceId,
              sourceType: 'task',
              sourceId: 't5-only',
              parentType: 'task',
              parentId: 't5-only',
              ownerTeamId: teamA
            },
            { embedderId: emb5Id, dimensions: 5, slicerVersion: 's1' },
            [{ sliceKind: 'body', sliceId: 's0', contentHash: 'h5', embedding: [1, 0, 0, 0, 0] }]
          )

          expect(yield* index.ensure({ embedderId: emb3Id, dimensions: 3 })).toMatchObject({ status: 'created' })
          expect(yield* index.ensure({ embedderId: emb5Id, dimensions: 5 })).toMatchObject({ status: 'created' })

          // Query Embedder 3: must return only Embedder 3 slices in distance order.
          const page3 = yield* store.nearest({
            embedderId: emb3Id,
            dimensions: 3,
            vector: [1, 0, 0],
            workspaceId,
            visibleTeamIds: [teamA],
            kinds: ['task'],
            limit: 10
          })

          expect(page3.slices.map(slice => slice.sourceId)).toEqual(['t1', 't2'])
          expect(page3.exhausted).toBe(true)
          expect(page3.cursor).toBeUndefined()

          // Verify EXPLAIN chooses that Embedder's partial HNSW index (with the real planner after enough rows).
          const db = yield* KitmanDb
          const expectedIndex = embedderIndexName(emb3Id)
          const embedderLiteral = sql.raw(quoteSqlLiteral(emb3Id))

          yield* db.execute(sql`
            INSERT INTO context_embeddings (
              id, workspace_id, owner_team_id, embedder_id, source_type, source_id,
              parent_type, parent_id, slice_kind, slice_id, content_hash, slicer_version,
              embedding, created_at, updated_at
            )
            SELECT
              ${id} || '-bulk-' || g,
              ${workspaceId},
              CASE WHEN g % 5 = 0 THEN ${teamHidden} ELSE ${teamA} END,
              ${emb3Id},
              'task',
              'bulk-' || g,
              'task',
              'bulk-' || g,
              'body',
              's0',
              'hb-' || g,
              's1',
              ('[' || (0.01 + g::float / 5000) || ',' || (0.99 - g::float / 5000) || ',0]')::halfvec,
              now(),
              now()
            FROM generate_series(1, 1500) g
          `)
          yield* db.execute(sql`ANALYZE context_embeddings`)

          const plan = yield* db.transaction(tx =>
            Effect.gen(function* () {
              yield* tx.execute(sql`SET LOCAL hnsw.iterative_scan = relaxed_order`)

              return yield* tx.execute<{ readonly 'QUERY PLAN': string }>(sql`
                EXPLAIN
                WITH relaxed_results AS MATERIALIZED (
                  SELECT
                    source_type, source_id, slice_kind, slice_id,
                    owner_team_id, parent_type, parent_id, content_hash, slicer_version,
                    ((embedding::halfvec(3)) <=> '[1,0,0]'::halfvec(3)) AS distance
                  FROM context_embeddings
                  WHERE embedder_id = ${embedderLiteral}
                    AND workspace_id = ${workspaceId}
                    AND (owner_team_id IS NULL OR owner_team_id IN (${teamA}))
                    AND source_type IN ('task')
                  ORDER BY ((embedding::halfvec(3)) <=> '[1,0,0]'::halfvec(3)) ASC
                  FETCH FIRST 10 ROWS WITH TIES
                )
                SELECT *, distance::text AS distance
                FROM relaxed_results
                ORDER BY distance + 0 ASC, source_type ASC, source_id ASC, slice_id ASC
              `)
            })
          )

          const planText = plan.rows.map(row => row['QUERY PLAN']).join('\n')

          expect(planText).toContain(expectedIndex)
          expect(planText).not.toContain(embedderIndexName(emb5Id))
        })
      )
  )

  it.live('paginates with limit 2 across visible/hidden Teams and tied distances without exposing distance', () =>
    run(
      Effect.gen(function* () {
        const store = yield* EmbeddingStore
        const pageEmbId = `${id}-emb-page`
        const now = toDate(wallClockMillis())
        const db = yield* KitmanDb

        yield* db.insert(embedders).values({
          id: pageEmbId,
          workspaceId,
          spaceKey: '7'.repeat(64),
          model: 'm-page',
          revision: 'r1',
          dimensions: 3,
          state: 'active',
          createdBy: adaId,
          createdAt: now,
          updatedAt: now
        })

        // Closest allowed (Workspace-owned, distance = 0).
        yield* store.replaceSlices(
          {
            workspaceId,
            sourceType: 'decision',
            sourceId: 'd-ws',
            parentType: 'decision',
            parentId: 'd-ws',
            ownerTeamId: null
          },
          { embedderId: pageEmbId, dimensions: 3, slicerVersion: 's1' },
          [{ sliceKind: 'body', sliceId: 's0', contentHash: 'hc1', embedding: [1, 0, 0] }]
        )
        // Very close HIDDEN Team slice — must never appear.
        yield* store.replaceSlices(
          {
            workspaceId,
            sourceType: 'task',
            sourceId: 't-hidden',
            parentType: 'task',
            parentId: 't-hidden',
            ownerTeamId: teamHidden
          },
          { embedderId: pageEmbId, dimensions: 3, slicerVersion: 's1' },
          [{ sliceKind: 'body', sliceId: 's0', contentHash: 'hc2', embedding: [1, 0, 0] }]
        )
        // Three slices at EXACT tied distance (all [0, 1, 0] -> cosine distance 1 from [1, 0, 0]) spanning page boundary.
        yield* store.replaceSlices(
          {
            workspaceId,
            sourceType: 'task',
            sourceId: 't-tie-c',
            parentType: 'task',
            parentId: 't-tie-c',
            ownerTeamId: teamA
          },
          { embedderId: pageEmbId, dimensions: 3, slicerVersion: 's1' },
          [{ sliceKind: 'body', sliceId: 's0', contentHash: 'hc5', embedding: [0, 1, 0] }]
        )
        yield* store.replaceSlices(
          {
            workspaceId,
            sourceType: 'task',
            sourceId: 't-tie-b',
            parentType: 'task',
            parentId: 't-tie-b',
            ownerTeamId: teamA
          },
          { embedderId: pageEmbId, dimensions: 3, slicerVersion: 's1' },
          [{ sliceKind: 'body', sliceId: 's0', contentHash: 'hc3', embedding: [0, 1, 0] }]
        )
        yield* store.replaceSlices(
          {
            workspaceId,
            sourceType: 'task',
            sourceId: 't-tie-a',
            parentType: 'task',
            parentId: 't-tie-a',
            ownerTeamId: teamA
          },
          { embedderId: pageEmbId, dimensions: 3, slicerVersion: 's1' },
          [{ sliceKind: 'body', sliceId: 's0', contentHash: 'hc4', embedding: [0, 1, 0] }]
        )

        const page1 = yield* store.nearest({
          embedderId: pageEmbId,
          dimensions: 3,
          vector: [1, 0, 0],
          workspaceId,
          visibleTeamIds: [teamA],
          kinds: ['decision', 'task'],
          limit: 2
        })

        expect(page1.exhausted).toBe(false)
        expect(page1.cursor).toBeDefined()
        expect(page1.slices.map(slice => `${slice.sourceType}:${slice.sourceId}:${slice.sliceId}`)).toEqual([
          'decision:d-ws:s0',
          'task:t-tie-a:s0'
        ])

        // Verify neither result slices nor cursor expose distance.
        for (const slice of page1.slices) {
          expect('distance' in slice).toBe(false)
          expect('score' in slice).toBe(false)
        }

        expect(Object.keys(page1.cursor ?? {})).toEqual([])
        expect(yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(page1.cursor)).toBe('{}')

        // Page 2 with opaque continuation returns the remaining 2 tied slices; because count === limit, exhausted is false until page 3.
        const page2 = yield* store.nearest({
          embedderId: pageEmbId,
          dimensions: 3,
          vector: [1, 0, 0],
          workspaceId,
          visibleTeamIds: [teamA],
          kinds: ['task', 'decision'],
          limit: 2,
          after: page1.cursor
        })

        expect(page2.exhausted).toBe(false)
        expect(page2.cursor).toBeDefined()
        expect(page2.slices.map(slice => `${slice.sourceType}:${slice.sourceId}:${slice.sliceId}`)).toEqual([
          'task:t-tie-b:s0',
          'task:t-tie-c:s0'
        ])

        const page3 = yield* store.nearest({
          embedderId: pageEmbId,
          dimensions: 3,
          vector: [1, 0, 0],
          workspaceId,
          visibleTeamIds: [teamA],
          kinds: ['task', 'decision'],
          limit: 2,
          after: page2.cursor
        })

        expect(page3.exhausted).toBe(true)
        expect(page3.cursor).toBeUndefined()
        expect(page3.slices).toEqual([])

        // Reusing a cursor with mismatched kinds or dimensions is rejected with invalid_embedding_cursor.
        const wrongKinds = yield* Effect.flip(
          store.nearest({
            embedderId: pageEmbId,
            dimensions: 3,
            vector: [1, 0, 0],
            workspaceId,
            visibleTeamIds: [teamA],
            kinds: ['task'],
            limit: 2,
            after: page1.cursor
          })
        )

        expect(wrongKinds).toBeInstanceOf(ApplicationError)
        expect(wrongKinds).toMatchObject({ code: 'invalid_embedding_cursor' })

        const wrongDims = yield* Effect.flip(
          store.nearest({
            embedderId: pageEmbId,
            dimensions: 5,
            vector: [1, 0, 0, 0, 0],
            workspaceId,
            visibleTeamIds: [teamA],
            kinds: ['decision', 'task'],
            limit: 2,
            after: page1.cursor
          })
        )

        expect(wrongDims).toBeInstanceOf(ApplicationError)
        expect(wrongDims).toMatchObject({ code: 'invalid_embedding_cursor' })

        // Three tied rows spanning the page boundary at limit 2 return [tieA, tieB] then [tieC].
        const tiePage1 = yield* store.nearest({
          embedderId: pageEmbId,
          dimensions: 3,
          vector: [1, 0, 0],
          workspaceId,
          visibleTeamIds: [teamA],
          kinds: ['task'],
          limit: 2
        })

        expect(tiePage1.exhausted).toBe(false)
        expect(tiePage1.cursor).toBeDefined()
        expect(tiePage1.slices.map(slice => slice.sourceId)).toEqual(['t-tie-a', 't-tie-b'])

        const tiePage2 = yield* store.nearest({
          embedderId: pageEmbId,
          dimensions: 3,
          vector: [1, 0, 0],
          workspaceId,
          visibleTeamIds: [teamA],
          kinds: ['task'],
          limit: 2,
          after: tiePage1.cursor
        })

        expect(tiePage2.exhausted).toBe(true)
        expect(tiePage2.cursor).toBeUndefined()
        expect(tiePage2.slices.map(slice => slice.sourceId)).toEqual(['t-tie-c'])

        // Forged cursor is rejected.
        const forged = yield* Effect.exit(
          store.nearest({
            embedderId: pageEmbId,
            dimensions: 3,
            vector: [1, 0, 0],
            workspaceId,
            visibleTeamIds: [teamA],
            kinds: ['task'],
            limit: 2,
            // SAFETY: Intentionally passing an unissued object to confirm forged cursors are rejected.
            after: {} as EmbeddingCursor
          })
        )

        expect(forged._tag).toBe('Failure')

        // sourcePredicate filters inside the scanned query.
        const predicated = yield* store.nearest({
          embedderId: pageEmbId,
          dimensions: 3,
          vector: [1, 0, 0],
          workspaceId,
          visibleTeamIds: [teamA],
          kinds: ['decision', 'task'],
          sourcePredicate: sql`source_id <> 't-tie-a'`,
          limit: 10
        })

        expect(predicated.slices.map(slice => slice.sourceId)).toEqual(['d-ws', 't-tie-b', 't-tie-c'])
      })
    )
  )

  it.live('returns exhausted: true when hnsw.max_scan_tuples stops the scan early, including with after set', () =>
    run(
      Effect.gen(function* () {
        const db = yield* KitmanDb
        const store = yield* EmbeddingStore
        const index = yield* EmbedderIndex
        const now = toDate(wallClockMillis())

        yield* db.insert(embedders).values({
          id: embCapId,
          workspaceId,
          spaceKey: '8'.repeat(64),
          model: 'm-cap',
          revision: 'r1',
          dimensions: 3,
          state: 'active',
          createdBy: adaId,
          createdAt: now,
          updatedAt: now
        })

        // Populate 1500 rows where only every 100th row (15 total) is visible to teamA.
        yield* db.execute(sql`
          INSERT INTO context_embeddings (
            id, workspace_id, owner_team_id, embedder_id, source_type, source_id,
            parent_type, parent_id, slice_kind, slice_id, content_hash, slicer_version,
            embedding, created_at, updated_at
          )
          SELECT
            ${id} || '-cap-' || g,
            ${workspaceId},
            CASE WHEN g % 100 = 0 THEN ${teamA} ELSE ${teamHidden} END,
            ${embCapId},
            'task',
            'cap-' || g,
            'task',
            'cap-' || g,
            'body',
            's0',
            'hcap-' || g,
            's1',
            ('[' || (0.01 + g::float / 5000) || ',' || (0.99 - g::float / 5000) || ',0]')::halfvec,
            now(),
            now()
          FROM generate_series(1, 1500) g
        `)

        expect(yield* index.ensure({ embedderId: embCapId, dimensions: 3 })).toMatchObject({ status: 'created' })
        yield* db.execute(sql`ANALYZE context_embeddings`)

        const firstPage = yield* store.nearest({
          embedderId: embCapId,
          dimensions: 3,
          vector: [1, 0, 0],
          workspaceId,
          visibleTeamIds: [teamA],
          kinds: ['task'],
          limit: 2
        })

        expect(firstPage.exhausted).toBe(false)
        expect(firstPage.cursor).toBeDefined()

        const capped = yield* db.transaction(tx =>
          Effect.gen(function* () {
            yield* tx.execute(sql`SET LOCAL enable_seqscan = off`)
            yield* tx.execute(sql`SET LOCAL enable_bitmapscan = off`)
            yield* tx.execute(sql`SET LOCAL enable_sort = off`)
            yield* tx.execute(sql`SET LOCAL hnsw.ef_search = 4`)
            yield* tx.execute(sql`SET LOCAL hnsw.max_scan_tuples = 10`)

            const initial = yield* store.nearest({
              embedderId: embCapId,
              dimensions: 3,
              vector: [1, 0, 0],
              workspaceId,
              visibleTeamIds: [teamA],
              kinds: ['task'],
              limit: 10
            })

            const afterCursor = yield* store.nearest({
              embedderId: embCapId,
              dimensions: 3,
              vector: [1, 0, 0],
              workspaceId,
              visibleTeamIds: [teamA],
              kinds: ['task'],
              limit: 10,
              after: firstPage.cursor
            })

            return { initial, afterCursor }
          })
        )

        expect(capped.initial.slices.length).toBeLessThan(10)
        expect(capped.initial.exhausted).toBe(true)
        expect(capped.initial.cursor).toBeUndefined()

        expect(capped.afterCursor.slices.length).toBeLessThan(10)
        expect(capped.afterCursor.exhausted).toBe(true)
        expect(capped.afterCursor.cursor).toBeUndefined()
      })
    )
  )

  it.live('replaces an invalid index in ensure() and removes it in drop()', () =>
    run(
      Effect.gen(function* () {
        const index = yield* EmbedderIndex
        const db = yield* KitmanDb
        const indexName = embedderIndexName(embIndexId)

        expect(yield* index.ensure({ embedderId: embIndexId, dimensions: 3 })).toEqual({
          indexName,
          status: 'created'
        })
        expect(yield* index.ensure({ embedderId: embIndexId, dimensions: 3 })).toEqual({
          indexName,
          status: 'existing'
        })

        // Simulate an invalid index left behind by an interrupted CREATE INDEX CONCURRENTLY.
        yield* db.execute(sql`UPDATE pg_index SET indisvalid = false WHERE indexrelid = ${indexName}::regclass`)

        const before = yield* db.execute<{ readonly indisvalid: boolean }>(
          sql`SELECT indisvalid FROM pg_index WHERE indexrelid = ${indexName}::regclass`
        )

        expect(before.rows[0]?.indisvalid).toBe(false)

        expect(yield* index.ensure({ embedderId: embIndexId, dimensions: 3 })).toEqual({
          indexName,
          status: 'rebuilt'
        })

        const after = yield* db.execute<{ readonly indisvalid: boolean }>(
          sql`SELECT indisvalid FROM pg_index WHERE indexrelid = ${indexName}::regclass`
        )

        expect(after.rows[0]?.indisvalid).toBe(true)

        expect(yield* index.drop({ embedderId: embIndexId })).toEqual({ indexName, dropped: true })
        expect(yield* index.drop({ embedderId: embIndexId })).toEqual({ indexName, dropped: false })

        const gone = yield* db.execute<{ readonly exists: boolean }>(
          sql`SELECT to_regclass(${indexName}) IS NOT NULL AS exists`
        )

        expect(gone.rows[0]?.exists).toBe(false)
      })
    )
  )

  it.live('reconcileOrphaned drops only orphaned per-Embedder HNSW indexes', () =>
    run(
      Effect.gen(function* () {
        const index = yield* EmbedderIndex
        const db = yield* KitmanDb
        const now = yield* currentDate

        const liveEmbId = `${id}-reconcile-live`
        const orphanEmbId = `${id}-reconcile-orphan`
        const symbolOrphanEmbId = '!!!---'

        yield* db.insert(embedders).values([
          {
            id: liveEmbId,
            workspaceId,
            spaceKey: 'e'.repeat(64),
            model: 'reconcile-live',
            revision: 'v1',
            dimensions: 3,
            state: 'active',
            createdBy: 'test',
            createdAt: now,
            updatedAt: now
          },
          {
            id: orphanEmbId,
            workspaceId,
            spaceKey: 'f'.repeat(64),
            model: 'reconcile-orphan',
            revision: 'v1',
            dimensions: 3,
            state: 'retired',
            createdBy: 'test',
            createdAt: now,
            updatedAt: now
          },
          {
            id: symbolOrphanEmbId,
            workspaceId,
            spaceKey: '0'.repeat(64),
            model: 'reconcile-symbol',
            revision: 'v1',
            dimensions: 3,
            state: 'retired',
            createdBy: 'test',
            createdAt: now,
            updatedAt: now
          }
        ])

        const liveIndex = (yield* index.ensure({ embedderId: liveEmbId, dimensions: 3 })).indexName
        const orphanIndex = (yield* index.ensure({ embedderId: orphanEmbId, dimensions: 3 })).indexName
        const symbolOrphanIndex = (yield* index.ensure({ embedderId: symbolOrphanEmbId, dimensions: 3 })).indexName

        // Simulate a custom HNSW index with the same prefix that does not match embedderIndexName's pattern.
        const customIndex = 'context_embeddings_hnsw_custom_keep'
        yield* db.execute(
          sql.raw(
            `CREATE INDEX "${customIndex}" ON "context_embeddings" USING hnsw ((("embedding"::halfvec(3))) halfvec_cosine_ops) WHERE "embedder_id" = '${liveEmbId}'`
          )
        )

        // Drop the orphaned Embedder rows without dropping their indexes (simulating erasure or crash mid-activation).
        yield* db.delete(embedders).where(inArray(embedders.id, [orphanEmbId, symbolOrphanEmbId]))

        const result = yield* index.reconcileOrphaned
        expect(result.dropped).toEqual([orphanIndex, symbolOrphanIndex].sort())

        const remaining = yield* db.execute<{ readonly indexname: string }>(
          sql`SELECT indexname FROM pg_indexes WHERE schemaname = current_schema() AND tablename = 'context_embeddings' ORDER BY indexname`
        )

        const names = remaining.rows.map(row => row.indexname)
        expect(names).toContain(liveIndex)
        expect(names).toContain(customIndex)
        expect(names).toContain('context_embeddings_pkey')
        expect(names).toContain('context_embeddings_embedder_source_slice_uidx')
        expect(names).toContain('context_embeddings_workspace_source_idx')
        expect(names).not.toContain(orphanIndex)
        expect(names).not.toContain(symbolOrphanIndex)

        // Cleanup indexes created by this test.
        yield* db.execute(sql.raw(`DROP INDEX IF EXISTS "${customIndex}"`))
        yield* index.drop({ embedderId: liveEmbId })
      })
    )
  )

  it.live('replaceSlices is atomic and deleteSource removes vectors and tracking rows', () =>
    run(
      Effect.gen(function* () {
        const store = yield* EmbeddingStore
        const db = yield* KitmanDb

        const source = {
          workspaceId,
          sourceType: 'memory',
          sourceId: `${id}-mem-atomic`,
          parentType: 'memory',
          parentId: `${id}-mem-atomic`,
          ownerTeamId: teamA
        }

        const embedder = { embedderId: emb3Id, dimensions: 3, slicerVersion: 's1' }

        yield* store.replaceSlices(source, embedder, [
          { sliceKind: 'body', sliceId: 's0', contentHash: 'h1', embedding: [1, 0, 0] }
        ])
        yield* db.insert(embeddingSources).values({
          workspaceId,
          embedderId: emb3Id,
          sourceType: source.sourceType,
          sourceId: source.sourceId,
          parentType: source.parentType,
          parentId: source.parentId,
          ownerTeamId: teamA,
          status: 'active',
          generation: 1n
        })

        // Duplicate sliceId must roll back so previous slice remains intact.
        const failed = yield* Effect.exit(
          store.replaceSlices(source, embedder, [
            { sliceKind: 'body', sliceId: 'dup', contentHash: 'h2', embedding: [0, 1, 0] },
            { sliceKind: 'body', sliceId: 'dup', contentHash: 'h3', embedding: [0, 0, 1] }
          ])
        )

        expect(failed._tag).toBe('Failure')

        const kept = yield* db
          .select({ sliceId: contextEmbeddings.sliceId, contentHash: contextEmbeddings.contentHash })
          .from(contextEmbeddings)
          .where(and(eq(contextEmbeddings.embedderId, emb3Id), eq(contextEmbeddings.sourceId, source.sourceId)))

        expect(kept).toEqual([{ sliceId: 's0', contentHash: 'h1' }])

        yield* store.deleteSource(source)

        const afterDeleteEmb = yield* db
          .select({ id: contextEmbeddings.id })
          .from(contextEmbeddings)
          .where(eq(contextEmbeddings.sourceId, source.sourceId))

        const afterDeleteSrc = yield* db
          .select({ sourceId: embeddingSources.sourceId })
          .from(embeddingSources)
          .where(eq(embeddingSources.sourceId, source.sourceId))

        expect(afterDeleteEmb).toEqual([])
        expect(afterDeleteSrc).toEqual([])
      })
    )
  )

  it.live(
    'retargets owner_team_id in both tables when moving a Memory, Decision, or Task, and leaves both unchanged on failure',
    () =>
      run(
        Effect.gen(function* () {
          const db = yield* KitmanDb
          const store = yield* EmbeddingStore
          const owners = yield* Owners
          const taskCommands = yield* TaskCommands
          const teamCommands = yield* TeamCommands
          const now = toDate(wallClockMillis())

          const memId = `${id}-mem-move`
          const decId = `${id}-dec-move`

          yield* db.insert(memories).values({
            id: memId,
            workspaceId,
            scopeType: 'team',
            scopeId: teamA,
            content: 'Move me',
            status: 'accepted',
            createdByActorType: 'human',
            createdByActorId: adaId
          })
          yield* db.insert(decisions).values({
            id: decId,
            workspaceId,
            scopeType: 'team',
            scopeId: teamA,
            title: 'Move me',
            decision: 'Decided',
            rationale: 'Because',
            approvedByActorType: 'human',
            approvedByActorId: adaId
          })

          // Create two real Task-managed Teams and one Task via TeamCommands / TaskCommands.
          const createdTeamA = yield* teamCommands.create({
            workspaceId,
            name: 'TaskTeamA',
            key: TeamKey.make('TTA'),
            creator: UserId.make(adaId),
            actor: systemActor
          })

          const createdTeamB = yield* teamCommands.create({
            workspaceId,
            name: 'TaskTeamB',
            key: TeamKey.make('TTB'),
            creator: UserId.make(adaId),
            actor: systemActor
          })

          const task = yield* taskCommands.create({
            workspaceId,
            teamId: createdTeamA.id,
            title: 'Task to move',
            origin: { kind: 'manual' },
            actor: systemActor
          })

          const seedBoth = (sourceType: string, sourceId: string, ownerTeamId: string) =>
            Effect.gen(function* () {
              yield* store.replaceSlices(
                { workspaceId, sourceType, sourceId, parentType: sourceType, parentId: sourceId, ownerTeamId },
                { embedderId: emb3Id, dimensions: 3, slicerVersion: 's1' },
                [{ sliceKind: 'body', sliceId: 's0', contentHash: 'hm', embedding: [1, 0, 0] }]
              )
              yield* db
                .insert(embeddingSources)
                .values({
                  workspaceId,
                  embedderId: emb3Id,
                  sourceType,
                  sourceId,
                  parentType: sourceType,
                  parentId: sourceId,
                  ownerTeamId,
                  status: 'active',
                  generation: 1n,
                  enqueuedAt: now
                })
                .onConflictDoUpdate({
                  target: [embeddingSources.embedderId, embeddingSources.sourceType, embeddingSources.sourceId],
                  set: {
                    parentType: sourceType,
                    parentId: sourceId,
                    ownerTeamId,
                    status: 'active'
                  }
                })
            })

          const ownersOf = (sourceType: string, sourceId: string) =>
            Effect.gen(function* () {
              const emb = yield* db
                .select({ ownerTeamId: contextEmbeddings.ownerTeamId })
                .from(contextEmbeddings)
                .where(
                  and(
                    eq(contextEmbeddings.workspaceId, workspaceId),
                    eq(contextEmbeddings.sourceType, sourceType),
                    eq(contextEmbeddings.sourceId, sourceId)
                  )
                )

              const src = yield* db
                .select({ ownerTeamId: embeddingSources.ownerTeamId })
                .from(embeddingSources)
                .where(
                  and(
                    eq(embeddingSources.workspaceId, workspaceId),
                    eq(embeddingSources.embedderId, emb3Id),
                    eq(embeddingSources.sourceType, sourceType),
                    eq(embeddingSources.sourceId, sourceId)
                  )
                )

              return { emb: emb.map(r => r.ownerTeamId), src: src.map(r => r.ownerTeamId) }
            })

          yield* seedBoth('memory', memId, teamA)
          yield* seedBoth('decision', decId, teamA)
          yield* seedBoth('task', task.id, createdTeamA.id)

          // Failing moves leave both tables unchanged.
          expect(
            (yield* Effect.exit(
              owners.move({ workspaceId, ref: { kind: 'memory', id: memId }, team: 'no-such-team', actor: adaOwner })
            ))._tag
          ).toBe('Failure')
          expect(yield* ownersOf('memory', memId)).toEqual({ emb: [teamA], src: [teamA] })

          expect(
            (yield* Effect.exit(
              taskCommands.moveToTeam({
                workspaceId,
                taskId: TaskId.make(task.id),
                teamId: TeamId.make('no-such-team'),
                actor: systemActor
              })
            ))._tag
          ).toBe('Failure')
          expect(yield* ownersOf('task', task.id)).toEqual({ emb: [createdTeamA.id], src: [createdTeamA.id] })

          // Successful moves update both tables in the same transaction.
          yield* owners.move({ workspaceId, ref: { kind: 'memory', id: memId }, team: teamB, actor: adaOwner })
          expect(yield* ownersOf('memory', memId)).toEqual({ emb: [teamB], src: [teamB] })

          yield* owners.move({ workspaceId, ref: { kind: 'decision', id: decId }, team: null, actor: adaOwner })
          expect(yield* ownersOf('decision', decId)).toEqual({ emb: [null], src: [null] })

          yield* taskCommands.moveToTeam({
            workspaceId,
            taskId: TaskId.make(task.id),
            teamId: createdTeamB.id,
            actor: systemActor
          })
          expect(yield* ownersOf('task', task.id)).toEqual({ emb: [createdTeamB.id], src: [createdTeamB.id] })

          // Force a failure inside retargetEmbeddingSourceIn (after the source row update has already run in the tx)
          // to prove the source table and both embedding tables roll back atomically together.
          const triggerSuffix = createId().replaceAll('-', '')
          const triggerFnName = `kit868_fail_retarget_${triggerSuffix}`
          const triggerName = `kit868_fail_retarget_trg_${triggerSuffix}`
          const quotedTriggerFn = quoteSqlIdentifier(triggerFnName)
          const quotedTrigger = quoteSqlIdentifier(triggerName)
          const quotedEmb3Id = quoteSqlLiteral(emb3Id)

          yield* Effect.ensuring(
            Effect.gen(function* () {
              yield* db.execute(
                sql.raw(`
                  CREATE OR REPLACE FUNCTION ${quotedTriggerFn}() RETURNS trigger LANGUAGE plpgsql AS $$
                  BEGIN
                    RAISE EXCEPTION 'simulated retarget failure';
                  END;
                  $$
                `)
              )
              yield* db.execute(
                sql.raw(`
                  CREATE TRIGGER ${quotedTrigger}
                  BEFORE UPDATE ON embedding_sources
                  FOR EACH ROW
                  WHEN (NEW.embedder_id = ${quotedEmb3Id})
                  EXECUTE FUNCTION ${quotedTriggerFn}()
                `)
              )

              const failedMem = yield* Effect.exit(
                owners.move({ workspaceId, ref: { kind: 'memory', id: memId }, team: teamA, actor: adaOwner })
              )

              expect(failedMem._tag).toBe('Failure')

              const [memAfter] = yield* db
                .select({ scopeType: memories.scopeType, scopeId: memories.scopeId })
                .from(memories)
                .where(eq(memories.id, memId))

              expect(memAfter).toEqual({ scopeType: 'team', scopeId: teamB })
              expect(yield* ownersOf('memory', memId)).toEqual({ emb: [teamB], src: [teamB] })

              const failedDec = yield* Effect.exit(
                owners.move({ workspaceId, ref: { kind: 'decision', id: decId }, team: teamA, actor: adaOwner })
              )

              expect(failedDec._tag).toBe('Failure')

              const [decAfter] = yield* db
                .select({ scopeType: decisions.scopeType, scopeId: decisions.scopeId })
                .from(decisions)
                .where(eq(decisions.id, decId))

              expect(decAfter).toEqual({ scopeType: 'workspace', scopeId: workspaceId })
              expect(yield* ownersOf('decision', decId)).toEqual({ emb: [null], src: [null] })

              const failedTask = yield* Effect.exit(
                taskCommands.moveToTeam({
                  workspaceId,
                  taskId: TaskId.make(task.id),
                  teamId: createdTeamA.id,
                  actor: systemActor
                })
              )

              expect(failedTask._tag).toBe('Failure')
              expect(yield* ownersOf('task', task.id)).toEqual({ emb: [createdTeamB.id], src: [createdTeamB.id] })
            }),
            Effect.gen(function* () {
              yield* db.execute(sql.raw(`DROP TRIGGER IF EXISTS ${quotedTrigger} ON embedding_sources`))
              yield* db.execute(sql.raw(`DROP FUNCTION IF EXISTS ${quotedTriggerFn}()`))
            }).pipe(Effect.orDie)
          )
        })
      )
  )
})
