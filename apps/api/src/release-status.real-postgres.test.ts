import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import { canonicalSha256, type DeployStatus } from '@kitman/core'
import { encodeJsonStringSync } from '@kitman/core/json'
import { toIso, wallClockMillis } from '@kitman/core/time'
import { scratchDatabaseUrl } from '@kitman/db/migration-test-support'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { RunnerHeaders, RunnerRpcProtocolVersion } from '@kitman/live/rpc/runner'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Scope from 'effect/Scope'
import pg from 'pg'
import { appFor, baseUrl, clientOf, login, seeded, signIn } from './qa-seed.test-support'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const minutesAgo = (minutes: number) => toIso(wallClockMillis() - minutes * 60_000)

/** The seeded QA Workspace, its API as its owner reads it, and its database. */
const seededWorkspace = Effect.gen(function* () {
  const url = yield* scratchDatabaseUrl('release_status')
  yield* seeded(url)
  const app = yield* appFor(url)
  const owner = yield* login(app, 'qa@kitman.test')
  const cookie = yield* signIn(app, 'qa@kitman.test')
  const workspaceId = (yield* owner.listWorkspaces()).items[0]?.id ?? ''

  const database = yield* Effect.acquireRelease(
    Effect.gen(function* () {
      const client = new pg.Client({ connectionString: url })
      yield* Effect.promise(() => client.connect())

      return client
    }),
    client => Effect.promise(() => client.end())
  )

  const repositories = new Map(
    (yield* owner.listRepoBindings(workspaceId)).items.map(repository => [repository.name, repository.id])
  )

  const missions = new Map((yield* owner.listMissions(workspaceId)).items.map(mission => [mission.name, mission.id]))

  const query = (statement: string, values: readonly string[] = []) =>
    Effect.promise(() => database.query<{ id: string }>(statement, [...values]))

  /** Posts the `deploy` Event a repository's CI posts. */
  const deploy = (tag: string, target: string, status: DeployStatus, occurredAt: string) =>
    Effect.gen(function* () {
      const id = `deploy-${tag}-${target}-${status}`
      const data = { tag, target, status, repository: 'kitman-qa/search' }
      const me = yield* query('select id from users where email = $1', ['qa@kitman.test'])
      const actor = { actorType: 'human', actorId: me.rows[0]?.id ?? '' }

      const response = yield* Effect.promise(() =>
        app.handle(
          new Request(`${baseUrl}/v1/events`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'idempotency-key': id, origin: baseUrl, cookie },
            body: encodeJsonStringSync({
              event: {
                contractVersion: 'run.v1',
                id,
                workspaceId,
                sourceKind: 'manual',
                eventType: 'deploy',
                source: { kind: 'manual', actor, requestId: id, requestIdempotencyKey: id },
                auth: { mode: 'actor', actor },
                correlation: {},
                occurredAt,
                receivedAt: occurredAt,
                ordering: { key: id, guarantee: 'arrival', gapPolicy: 'process_arrival' },
                payload: {
                  schema: { kind: 'typebox_ref', name: 'deploy', version: '1', sha256: canonicalSha256('deploy') },
                  data,
                  digest: canonicalSha256(data)
                },
                deduplication: { scope: 'deploys', keyDigest: canonicalSha256(id), basis: 'actor_idempotency' },
                createdAt: occurredAt
              }
            })
          })
        )
      )

      if (!response.ok) return yield* Effect.die(new Error(yield* Effect.promise(() => response.text())))
    })

  return {
    url,
    app,
    owner,
    workspaceId,
    query,
    deploy,
    repositoryId: (name: string) => repositories.get(name) ?? '',
    missionId: (name: string) => missions.get(name) ?? ''
  }
})

contract('Release status of the seeded Workspace', () => {
  const scope = Scope.makeUnsafe()
  let qa: Effect.Success<typeof seededWorkspace>

  beforeAll(
    () =>
      Effect.runPromise(
        Effect.map(Scope.provide(seededWorkspace, scope), workspace => {
          qa = workspace
        })
      ),
    300_000
  )

  afterAll(() => Effect.runPromise(Scope.close(scope, Exit.void)))

  const releaseTagged = (tag: string) =>
    Effect.gen(function* () {
      const { items } = yield* qa.owner.listReleases(qa.workspaceId, { repoBindingId: qa.repositoryId('search'), tag })
      const [release] = items

      if (release === undefined) return yield* Effect.die(new Error(`search has no Release ${tag}`))

      return release
    })

  const statuses = Effect.gen(function* () {
    const { items } = yield* qa.owner.listReleaseStatuses(qa.workspaceId)

    return new Map(items.map(item => [item.repository, item]))
  })

  it.effect('gives each repository its release row, by whether it was released and whether merges wait', () =>
    Effect.gen(function* () {
      const rows = yield* statuses

      expect([...rows.keys()]).toEqual(
        ['docs', 'empty', 'imports', 'search', 'storefront'].map(name => `kitman-qa/${name}`)
      )

      const docs = yield* qa.owner.listReleases(qa.workspaceId, { repoBindingId: qa.repositoryId('docs') })

      expect(rows.get('kitman-qa/docs')).toEqual({
        repoBindingId: qa.repositoryId('docs'),
        repository: 'kitman-qa/docs',
        latestRelease: {
          id: docs.items[0]?.id,
          tag: '1.0.0',
          version: '1.0.0',
          publishedAt: docs.items[0]?.publishedAt
        },
        latestReleaseHidden: false,
        changeRequests: [],
        truncated: false,
        missions: [],
        projectedStatus: {
          entity: 'repository',
          kind: 'up-to-date',
          role: 'success',
          word: 'Up to date',
          since: docs.items[0]?.createdAt,
          facts: { changesWaiting: 0 }
        }
      })

      const merged = yield* qa.query(
        'select to_char(merged_at, \'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"\') as id from change_requests where external_id = \'1041\''
      )

      expect(rows.get('kitman-qa/search')).toMatchObject({
        latestRelease: { version: '1.1.0' },
        // Not the one merged into another branch before the latest Release.
        changeRequests: [{ title: 'Merge the search changes' }, { title: 'Publish the index' }],
        projectedStatus: {
          kind: 'changes-waiting',
          role: 'warning',
          word: '2 changes waiting',
          since: merged.rows[0]?.id,
          action: { kind: 'release-now', repoBindingId: qa.repositoryId('search') },
          facts: { changesWaiting: 2 }
        }
      })

      const imports = rows.get('kitman-qa/imports')
      const waiting = [{ id: qa.missionId('Pause imports'), name: 'Pause imports' }]

      expect(imports).not.toHaveProperty('latestRelease')
      expect(imports).toMatchObject({
        missions: waiting,
        projectedStatus: {
          kind: 'never-released',
          role: 'stopped',
          word: 'Never released',
          reason: '1 change waiting',
          since: null,
          action: { kind: 'release-now', repoBindingId: qa.repositoryId('imports'), missions: waiting },
          facts: { changesWaiting: 1 }
        }
      })

      expect(rows.get('kitman-qa/empty')?.projectedStatus).toEqual({
        entity: 'repository',
        kind: 'never-released',
        role: 'stopped',
        word: 'Never released',
        since: null,
        facts: { changesWaiting: 0 }
      })

      expect(rows.get('kitman-qa/storefront')?.projectedStatus).toEqual({
        entity: 'repository',
        kind: 'never-released',
        role: 'stopped',
        word: 'Never released',
        since: null,
        facts: { changesWaiting: 0 }
      })
    })
  )

  it.effect('offers Release now for both Missions whose work waits in one repository', () =>
    Effect.gen(function* () {
      const search = (yield* statuses).get('kitman-qa/search')

      const both = ['Finish indexing', 'Release search'].map(name => ({ id: qa.missionId(name), name }))

      expect(search?.missions).toEqual(both)
      expect(search?.projectedStatus.action).toEqual({
        kind: 'release-now',
        repoBindingId: qa.repositoryId('search'),
        missions: both
      })
    })
  )

  it.effect('plans a first Release for the Mission a never-released repository offers', () =>
    Effect.gen(function* () {
      const action = (yield* statuses).get('kitman-qa/imports')?.projectedStatus.action

      if (action?.kind !== 'release-now') return yield* Effect.die(new Error('imports offers no Release'))

      const result = yield* qa.owner.releaseMission(qa.workspaceId, action.missions[0]?.id ?? '', {
        repoBindingId: action.repoBindingId,
        preview: true
      })

      expect(result).toMatchObject({
        preview: true,
        plan: expect.any(String),
        repositories: [{ repository: 'kitman-qa/imports', branch: 'main', tasks: [{ key: 'PLAT-1044' }] }]
      })
      expect(result.repositories[0]?.blocked).toBeUndefined()
      expect(result.repositories[0]?.continues).toBeUndefined()
    })
  )

  it.effect('offers no Release now to an autonomous agent, which may not release', () =>
    Effect.gen(function* () {
      const paired = yield* qa.query(
        "update runners set credential_provisioned_at = now() where name = 'online' returning agent_identity_id as id"
      )

      const app = yield* appFor(qa.url, undefined, paired.rows[0]?.id)

      const agent = clientOf(app, {
        authorization: 'Bearer agent',
        [RunnerHeaders.protocolVersion]: String(RunnerRpcProtocolVersion)
      })

      const { items } = yield* agent.listReleaseStatuses(qa.workspaceId)

      expect(items.map(item => [item.repository, item.projectedStatus.kind, item.missions.length])).toEqual([
        ['kitman-qa/docs', 'up-to-date', 0],
        ['kitman-qa/empty', 'never-released', 0],
        ['kitman-qa/imports', 'never-released', 1],
        ['kitman-qa/search', 'changes-waiting', 2],
        ['kitman-qa/storefront', 'never-released', 0]
      ])
      expect(items.filter(item => item.projectedStatus.action !== undefined)).toEqual([])
    })
  )

  it.effect('follows the latest Release through a failed Deploy and the one that clears it', () =>
    Effect.gen(function* () {
      const status = Effect.map(releaseTagged('1.1.0'), release => release.projectedStatus)
      const [failedAt, deployedAt] = [minutesAgo(20), minutesAgo(10)]

      expect(yield* status).toMatchObject({ kind: 'latest', since: (yield* releaseTagged('1.1.0')).createdAt })

      yield* qa.deploy('1.1.0', 'production', 'failed', failedAt)
      expect(yield* status).toEqual({
        entity: 'release',
        kind: 'deploy-failed',
        role: 'error',
        word: 'Deploy failed',
        reason: 'The deploy to production failed',
        since: failedAt,
        facts: { failedDeploys: 1 }
      })

      yield* qa.deploy('1.1.0', 'production', 'deployed', deployedAt)
      expect(yield* status).toEqual({
        entity: 'release',
        kind: 'latest',
        role: 'success',
        word: 'Latest',
        since: deployedAt,
        facts: { failedDeploys: 0 }
      })
    })
  )

  it.effect('reads the older Release as superseded, alike in every read', () =>
    Effect.gen(function* () {
      const { owner, workspaceId } = qa
      const search = qa.repositoryId('search')
      const [older, newer] = [yield* releaseTagged('1.0.0'), yield* releaseTagged('1.1.0')]

      // The older Release ships work of a Mission, so the Mission lists it.
      yield* qa.query(`
insert into change_requests select (jsonb_populate_record(c, '{"id":"in-the-older","external_id":"1040","merge_revision":"in-the-older","merged_at":"2026-01-01","created_at":"2026-01-01"}')).*
from change_requests c where external_id = '1041'`)
      yield* qa.query(`
insert into change_request_tasks select (jsonb_populate_record(l, '{"change_request_id":"in-the-older"}')).*
from change_request_tasks l join change_requests c on c.id = l.change_request_id where c.external_id = '1041'`)
      yield* qa.query("insert into release_commits (release_id, revision) values ($1, 'in-the-older')", [older.id])

      yield* owner.setDeployTargets(workspaceId, search, ['staging', 'eu'])
      yield* qa.deploy('1.0.0', 'staging', 'deployed', minutesAgo(5))

      const detail = yield* owner.getRelease(workspaceId, older.id)
      const mission = yield* owner.getMission(workspaceId, qa.missionId('Finish indexing'))
      const comparison = yield* owner.compareReleases(workspaceId, newer.id, older.id)
      const { targets } = yield* owner.getDeployTargetsView(workspaceId, search)

      const reads = {
        list: older,
        detail,
        mission: mission.repositories[0]?.releases.find(release => release.id === older.id),
        comparison: comparison.from,
        running: targets.find(target => target.target === 'staging')?.runningRelease,
        waiting: targets.find(target => target.target === 'eu')?.waiting.find(release => release.id === older.id)
      }

      for (const [read, release] of Object.entries(reads))
        expect([read, release?.projectedStatus]).toEqual([
          read,
          {
            entity: 'release',
            kind: 'superseded',
            role: 'stopped',
            word: 'Superseded',
            since: newer.createdAt,
            facts: { failedDeploys: 0 }
          }
        ])

      expect(comparison.to.projectedStatus).toEqual(newer.projectedStatus)
    })
  )
})
