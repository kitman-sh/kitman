import { PgClient } from '@effect/sql-pg'
import { describe, expect, layer } from '@effect/vitest'
import { createId } from '@kitman/core'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { TeamReader } from '@kitman/db/team-reader'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Redacted from 'effect/Redacted'
import {
  MissionCommands,
  MissionQueries,
  SavedViewCommands,
  SavedViewQueries,
  TaskCommands,
  TaskQueries,
  TeamCommands
} from './application'
import { TaskDeliveryStatus, UserId, type Actor, type Task, type TaskCondition, type TaskQuery } from './domain'
import { TasksLive } from './infrastructure'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `delivery-${createId()}`

const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })

const start = '2026-11-01T00:00:00'

const query = (conditions: readonly TaskCondition[], overrides: Partial<TaskQuery> = {}): TaskQuery => ({
  filter: { match: 'all', conditions },
  grouping: 'none',
  ordering: 'key',
  layout: 'list',
  includeTriage: false,
  ...overrides
})

/** A Workspace with Ada, a Team, and the repositories `acme/platform` and `acme/web`. */
const workspace = (name: string) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    const workspaceId = `${id}-${name}`
    const ada = UserId.make(`${workspaceId}-ada`)
    const actor: Actor = { type: 'human', id: ada }

    yield* sql`INSERT INTO organizations (id, name, slug, created_at) VALUES (${workspaceId}, ${name}, ${workspaceId}, now())`
    yield* sql`INSERT INTO users (id, name, email, email_verified, created_at, updated_at)
      VALUES (${ada}, ${ada}, ${`${ada}@example.com`}, true, now(), now())`
    yield* sql`INSERT INTO members (id, organization_id, user_id, role, created_at)
      VALUES (${`${ada}-member`}, ${workspaceId}, ${ada}, 'member', now())`

    const team = yield* (yield* TeamCommands).createFirstTeam({ workspaceId, name, member: ada, actor })
    const repos = { platform: `${workspaceId}-platform`, web: `${workspaceId}-web` }

    for (const [repo, repoId] of Object.entries(repos))
      yield* sql`INSERT INTO repo_bindings (id, workspace_id, team_id, provider, host, owner, name, default_target_branch)
        VALUES (${repoId}, ${workspaceId}, ${team.id}, 'gitlab', 'gitlab.com', 'acme', ${repo}, 'main')`

    const create = (title: string) =>
      Effect.flatMap(TaskCommands, commands =>
        commands.create({ workspaceId, teamId: team.id, title, origin: { kind: 'manual' }, actor })
      )

    let number = 0

    /** A ChangeRequest of `task` that merged `at` seconds in, into `branch` as `revision`. */
    const merged = (
      task: Task,
      revision: string | null,
      {
        branch = 'main',
        repo = repos.platform,
        status = 'merged',
        at = 0,
        teamId = String(team.id)
      }: {
        readonly branch?: string
        readonly repo?: string
        readonly status?: string
        /** Null where no report said it had not merged. */
        readonly at?: number | null
        readonly teamId?: string
      } = {}
    ) =>
      Effect.gen(function* () {
        const changeRequestId = `${workspaceId}-cr-${++number}`

        yield* sql`INSERT INTO change_requests (id, workspace_id, team_id, repo_binding_id, provider, host, owner, repository_name,
            provider_repository_id, url, external_id, title, source_branch, target_branch, status, merge_revision, merged_after,
            last_observed_at, created_by_actor_type, created_by_actor_id)
          VALUES (${changeRequestId}, ${workspaceId}, ${teamId}, ${repo}, 'gitlab', 'gitlab.com', 'acme', 'platform',
            ${repo}, ${`https://gitlab.com/acme/-/merge_requests/${number}`}, ${String(number)}, ${`${task.title} ${number}`},
            ${`feature/${number}`}, ${branch}, ${status}, ${status === 'merged' ? revision : null}, ${start}::timestamp + make_interval(secs => ${at}::double precision),
            now(), 'agent', 'run:build')`
        yield* sql`INSERT INTO change_request_tasks (change_request_id, task_id, workspace_id, linked_by_actor_type, linked_by_actor_id)
          VALUES (${changeRequestId}, ${task.id}, ${workspaceId}, 'agent', 'run:build')`

        return changeRequestId
      })

    let published = 0

    /** A Release of `tag` whose commits since its previous full version are `commits`, each after the last. */
    const release = (
      tag: string,
      commits: readonly string[],
      {
        repo = repos.platform,
        state = 'read',
        at = ++published,
        teamId = String(team.id),
        previous = null
      }: {
        readonly repo?: string
        readonly state?: string
        readonly at?: number
        readonly teamId?: string
        readonly previous?: string | null
      } = {}
    ) =>
      Effect.gen(function* () {
        const releaseId = `${workspaceId}-release-${tag}-${repo}`
        const prerelease = tag.includes('-')

        // Never due to be read, as other tests sweep the whole database.
        yield* sql`INSERT INTO releases (id, workspace_id, team_id, repo_binding_id, tag, version, prerelease, revision, branch,
            previous_tag, url, source, state, read_asked_at, published_at)
          VALUES (${releaseId}, ${workspaceId}, ${teamId}, ${repo}, ${tag}, ${tag.replace(/^v/u, '')}, ${prerelease},
            ${commits.at(-1) ?? null}, 'main', ${previous}, ${`https://gitlab.com/acme/-/releases/${tag}`}, 'forge', ${state},
            'infinity', ${start}::timestamp + make_interval(secs => ${at}))`

        for (const revision of commits)
          yield* sql`INSERT INTO release_commits (release_id, revision) VALUES (${releaseId}, ${revision})`

        return releaseId
      })

    const get = (task: Task) => Effect.flatMap(TaskQueries, queries => queries.get({ workspaceId, ref: task.id }))

    const keys = (conditions: readonly TaskCondition[], overrides: Partial<TaskQuery> = {}) =>
      Effect.flatMap(TaskQueries, queries =>
        Effect.map(queries.query({ workspaceId, query: query(conditions, overrides), person: ada }), page =>
          page.items.map(item => item.title)
        )
      )

    let deploys = 0

    /** A Deploy of `tag` to `target`, each after the last. */
    const deployed = (
      target: string,
      tag: string,
      {
        repo = repos.platform,
        status = 'deployed',
        teamId = null,
        at = ++deploys,
        id: deployId = `${workspaceId}-deploy-${createId()}`
      }: {
        readonly repo?: string
        readonly status?: string
        readonly teamId?: string | null
        readonly at?: number
        readonly id?: string
      } = {}
    ) =>
      sql`INSERT INTO deploys (id, workspace_id, team_id, repo_binding_id, target, tag, status, source, source_key, deployed_at)
        VALUES (${deployId}, ${workspaceId}, ${teamId}, ${repo}, ${target}, ${tag}, ${status}, 'event', ${deployId},
          ${start}::timestamp + make_interval(secs => ${at}))`

    const reverted = (changeRequestId: string, at: number) =>
      sql`UPDATE change_requests SET reverted_at = ${start}::timestamp + make_interval(secs => ${at}), reverted_by_revision = 'dddddd1' WHERE id = ${changeRequestId}`

    /** Eve, a member of the Workspace, and a private Team only Ada is in. */
    const secret = Effect.gen(function* () {
      const eve = UserId.make(`${workspaceId}-eve`)
      const secretTeamId = `${workspaceId}-secret`

      yield* sql`INSERT INTO users (id, name, email, email_verified, created_at, updated_at)
        VALUES (${eve}, ${eve}, ${`${eve}@example.com`}, true, now(), now())`
      yield* sql`INSERT INTO members (id, organization_id, user_id, role, created_at)
        VALUES (${`${eve}-member`}, ${workspaceId}, ${eve}, 'member', now())`
      yield* sql`INSERT INTO teams (id, name, organization_id, visibility, created_at) VALUES (${secretTeamId}, 'Secret', ${workspaceId}, 'private', now())`
      yield* sql`INSERT INTO team_members (id, team_id, user_id, created_at) VALUES (${`${secretTeamId}-ada`}, ${secretTeamId}, ${ada}, now())`

      return { eve, teamId: secretTeamId }
    })

    return { sql, workspaceId, ada, actor, team, repos, create, merged, reverted, release, deployed, get, keys, secret }
  })

contract('where a Task’s change is, on Postgres', () => {
  layer(Layer.provideMerge(TasksLive, client), { timeout: 60_000 })(it => {
    it.effect('says a change merged to a branch with no Release since is merged there and not released', () =>
      Effect.gen(function* () {
        const { create, merged, release, get } = yield* workspace('Unreleased')
        const task = yield* create('Totals')
        const never = yield* create('Unmerged')

        yield* release('v0.9.0', ['0000001'], { at: -1 })
        yield* merged(task, 'aaaaaa1', { branch: 'feature/KIT-493' })
        yield* merged(never, 'bbbbbb1', { status: 'open' })

        expect((yield* get(task)).delivery).toMatchObject({
          status: 'unreleased',
          changeRequests: [
            { branch: 'feature/KIT-493', status: 'merged', prereleases: [], repository: 'acme/platform' }
          ]
        })
        expect((yield* get(task)).delivery?.changeRequests[0]?.release).toBeUndefined()
        expect((yield* get(never)).delivery).toBeUndefined()
      })
    )

    it.effect('names the prereleases that contain a change, then the first full version, with links', () =>
      Effect.gen(function* () {
        const { create, merged, release, get } = yield* workspace('Released')
        const task = yield* create('Totals')

        yield* merged(task, 'aaaaaa1')
        const rc = yield* release('v1.0.0-rc.1', ['aaaaaa1'])

        expect((yield* get(task)).delivery).toMatchObject({
          status: 'unreleased',
          changeRequests: [
            {
              status: 'prerelease',
              prereleases: [
                {
                  id: rc,
                  tag: 'v1.0.0-rc.1',
                  version: '1.0.0-rc.1',
                  url: 'https://gitlab.com/acme/-/releases/v1.0.0-rc.1'
                }
              ]
            }
          ]
        })

        const full = yield* release('v1.0.0', ['aaaaaa1', 'aaaaaa2'])
        yield* release('v1.0.1', ['aaaaaa1'])

        expect((yield* get(task)).delivery).toMatchObject({
          status: 'released',
          changeRequests: [
            {
              status: 'released',
              prereleases: [{ tag: 'v1.0.0-rc.1' }],
              release: { id: full, tag: 'v1.0.0', version: '1.0.0', url: 'https://gitlab.com/acme/-/releases/v1.0.0' }
            }
          ]
        })
      })
    )

    it.effect('shows each repository’s change, released only in its own repository', () =>
      Effect.gen(function* () {
        const { create, merged, release, get, keys, repos } = yield* workspace('Two repositories')
        const task = yield* create('Totals')

        yield* merged(task, 'aaaaaa1', { repo: repos.platform })
        yield* merged(task, 'cccccc1', { repo: repos.web })
        // The same commit in the other repository is not this change.
        yield* release('v2.0.0', ['cccccc1'], { repo: repos.platform })

        const delivery = (yield* get(task)).delivery

        expect(delivery?.status).toBe('unreleased')
        expect(delivery?.changeRequests.map(change => [change.repository, change.status])).toEqual([
          ['acme/platform', 'merged'],
          ['acme/web', 'merged']
        ])
        expect(yield* keys([{ field: 'delivery', op: 'is', value: 'unreleased' }])).toEqual(['Totals'])

        // The platform's change is in its version, and the web's revision only in the platform's.
        yield* release('v2.1.0', ['aaaaaa1'], { repo: repos.platform })
        expect(yield* keys([{ field: 'delivery', op: 'is', value: 'released' }])).toEqual([])

        yield* release('v0.2.0', ['cccccc1'], { repo: repos.web })

        const released = (yield* get(task)).delivery

        expect(released?.status).toBe('released')
        expect(released?.changeRequests.map(change => [change.repository, change.release?.tag])).toEqual([
          ['acme/platform', 'v2.1.0'],
          ['acme/web', 'v0.2.0']
        ])
      })
    )

    it.effect('shows a reverted change as taken out, naming no Release cut after the revert', () =>
      Effect.gen(function* () {
        const { create, merged, reverted, release, get, keys } = yield* workspace('Reverted')
        const before = yield* create('Before')
        const after = yield* create('After')

        yield* reverted(yield* merged(before, 'aaaaaa1'), 3)
        yield* reverted(yield* merged(after, 'bbbbbb1'), 3)
        // Each Release after the revert still lists the merge, which stays in history.
        yield* release('v1.0.0-rc.1', ['aaaaaa1'], { at: 1 })
        yield* release('v1.0.0', ['aaaaaa1'], { at: 2 })
        yield* release('v1.1.0-rc.1', ['bbbbbb1'], { at: 4 })
        yield* release('v1.1.0', ['bbbbbb1'], { at: 5 })

        expect((yield* get(before)).delivery).toMatchObject({
          status: 'reverted',
          changeRequests: [
            {
              status: 'reverted',
              revertedByRevision: 'dddddd1',
              prereleases: [{ tag: 'v1.0.0-rc.1' }],
              release: { tag: 'v1.0.0' }
            }
          ]
        })

        const delivery = (yield* get(after)).delivery

        expect(delivery).toMatchObject({
          status: 'reverted',
          changeRequests: [{ status: 'reverted', prereleases: [] }]
        })
        expect(delivery?.changeRequests[0]?.release).toBeUndefined()
        expect(yield* keys([{ field: 'delivery', op: 'is', value: 'released' }])).toEqual([])
        expect(yield* keys([{ field: 'delivery', op: 'is', value: 'reverted' }])).toEqual(['Before', 'After'])
      })
    )

    it.effect('names the Deploy Targets that run a Release that contains a change, or one that comes after it', () =>
      Effect.gen(function* () {
        const { sql, create, merged, release, deployed, get, repos } = yield* workspace('Deployed')
        const task = yield* create('Totals')
        const later = yield* create('Later')

        const runs = (of: Task) =>
          Effect.map(get(of), view =>
            view.delivery?.changeRequests[0]?.deployTargets.map(({ target, tag }) => `${target} ${tag}`)
          )

        yield* merged(task, 'aaaaaa1')
        yield* merged(later, 'bbbbbb1')
        yield* release('v0.9.0', ['0000001'])
        yield* release('v1.0.0-rc.1', ['aaaaaa1'], { previous: 'v0.9.0' })
        yield* release('v1.0.0', ['aaaaaa1'], { previous: 'v0.9.0' })
        yield* release('v1.0.1', ['cccccc1'], { previous: 'v1.0.0' })
        yield* release('v1.1.0', ['bbbbbb1'], { previous: 'v1.0.1' })
        // A patch of the version before, published last.
        yield* release('v0.9.1', ['dddddd1'], { previous: 'v0.9.0' })

        yield* deployed('production', 'v0.9.0')
        expect(yield* runs(task)).toEqual([])

        yield* deployed('staging', 'v1.0.0-rc.1')
        yield* deployed('Canary', 'v1.1.0')
        yield* deployed('production', 'v1.1.0', { status: 'failed' })
        // The other repository's tag of the same name.
        yield* deployed('production', 'v1.1.0', { repo: repos.web })
        expect(yield* runs(task)).toEqual(['Canary v1.1.0', 'staging v1.0.0-rc.1'])
        expect(yield* runs(later)).toEqual(['Canary v1.1.0'])

        yield* deployed('production', 'v1.0.1', { at: 100 })
        yield* sql`UPDATE repo_bindings SET deploy_targets_json = '["staging", "production"]' WHERE id = ${repos.platform}`
        expect(yield* runs(task)).toEqual(['staging v1.0.0-rc.1', 'production v1.0.1', 'Canary v1.1.0'])
        expect((yield* get(task)).delivery?.changeRequests[0]?.deployTargets[1]).toEqual({
          target: 'production',
          tag: 'v1.0.1',
          since: '2026-11-01T00:01:40.000Z'
        })

        yield* deployed('Canary', 'v0.9.1', { status: 'rolled_back', at: 101 })
        yield* deployed('staging', 'v9.9.9', { at: 102 })
        expect(yield* runs(task)).toEqual(['production v1.0.1'])
        expect(yield* runs(later)).toEqual([])

        // Kitman has no Release between this and the one that lists the change.
        yield* release('v2.0.0', ['eeeeee1'], { previous: 'v1.9.0' })
        yield* deployed('production', 'v2.0.0', { at: 103 })
        expect(yield* runs(task)).toEqual([])
      })
    )

    it.effect('names each repository’s own Deploy Targets for its change', () =>
      Effect.gen(function* () {
        const { create, merged, release, deployed, get, repos } = yield* workspace('Deployed apart')
        const task = yield* create('Totals')

        for (const [repo, revision, target] of [
          [repos.platform, 'aaaaaa1', 'staging'],
          [repos.web, 'bbbbbb1', 'production']
        ] as const) {
          yield* merged(task, revision, { repo })
          yield* release('v1.0.0', [revision], { repo })
          yield* deployed(target, 'v1.0.0', { repo })
        }

        expect(
          (yield* get(task)).delivery?.changeRequests.map(change => [
            change.repository,
            change.deployTargets.map(({ target }) => target)
          ])
        ).toEqual([
          ['acme/platform', ['staging']],
          ['acme/web', ['production']]
        ])
      })
    )

    it.effect('reads what a target runs from the last Deploy by id of those at one time', () =>
      Effect.gen(function* () {
        const { workspaceId, create, merged, release, deployed, get } = yield* workspace('Deployed at once')
        const task = yield* create('Totals')

        yield* merged(task, 'aaaaaa1')
        yield* release('v1.0.0', ['aaaaaa1'])
        yield* release('v1.0.1', ['bbbbbb1'], { previous: 'v1.0.0' })
        yield* deployed('production', 'v1.0.1', { at: 1, id: `${workspaceId}-deploy-2` })
        yield* deployed('production', 'v1.0.0', { at: 1, id: `${workspaceId}-deploy-1` })
        yield* deployed('staging', 'v1.0.0', { at: 1, id: `${workspaceId}-deploy-3` })
        yield* deployed('staging', 'v1.0.1', { at: 1, id: `${workspaceId}-deploy-4` })

        expect(
          (yield* get(task)).delivery?.changeRequests[0]?.deployTargets.map(({ target, tag }) => [target, tag])
        ).toEqual([
          ['production', 'v1.0.1'],
          ['staging', 'v1.0.1']
        ])
      })
    )

    it.effect('ends where Releases start after one another, or one after itself', () =>
      Effect.gen(function* () {
        const { create, merged, release, deployed, get, keys } = yield* workspace('Circular')
        const task = yield* create('Totals')
        const waiting = yield* create('Waiting')

        yield* merged(task, 'aaaaaa1')
        yield* merged(waiting, 'cccccc1')
        yield* release('v1.0.0', ['aaaaaa1'], { previous: 'v1.0.0' })
        yield* release('v1.1.0', ['bbbbbb1'], { previous: 'v1.2.0' })
        yield* release('v1.2.0', ['cccccc1'], { previous: 'v1.1.0' })
        yield* deployed('production', 'v1.0.0')
        yield* deployed('staging', 'v1.1.0')

        const targets = (of: Task) =>
          Effect.map(get(of), view => view.delivery?.changeRequests[0]?.deployTargets.map(({ target }) => target))

        expect(yield* targets(task)).toEqual(['production'])
        expect(yield* targets(waiting)).toEqual(['staging'])
        expect(yield* keys([{ field: 'delivery', op: 'is', value: 'released' }])).toEqual(['Totals', 'Waiting'])
      })
    )

    it.effect('names the targets that still run a reverted change, none that runs a Release cut after the revert', () =>
      Effect.gen(function* () {
        const { create, merged, reverted, release, deployed, get } = yield* workspace('Deployed reverted')
        const task = yield* create('Totals')

        yield* reverted(yield* merged(task, 'aaaaaa1'), 2)
        yield* release('v1.0.0', ['aaaaaa1'], { at: 1 })
        yield* release('v1.0.1', ['dddddd1'], { at: 3, previous: 'v1.0.0' })
        yield* deployed('staging', 'v1.0.1')
        yield* deployed('production', 'v1.0.0')

        expect((yield* get(task)).delivery).toMatchObject({
          status: 'reverted',
          changeRequests: [{ deployTargets: [{ target: 'production', tag: 'v1.0.0' }] }]
        })
      })
    )

    it.effect('names the targets of a repository the reader may see, whoever’s Deploy or Release it is', () =>
      Effect.gen(function* () {
        const { sql, ada, create, merged, release, deployed, get, repos, secret } = yield* workspace('Deployed private')
        const { eve, teamId } = yield* secret
        const task = yield* create('Totals')
        const hidden = yield* create('Hidden Release')

        yield* merged(task, 'aaaaaa1')
        yield* merged(hidden, 'bbbbbb1')
        yield* release('v1.0.0', ['aaaaaa1'])
        yield* release('v1.1.0', ['bbbbbb1'], { teamId, previous: 'v1.0.0' })
        // The Secret Team's Deploy, of a Release every Team may see.
        yield* deployed('production', 'v1.0.0', { teamId })
        yield* deployed('staging', 'v1.1.0')

        const seenBy = (person: UserId) =>
          Effect.map(Effect.forEach([task, hidden], get), views =>
            views.map(view => view.delivery?.changeRequests[0]?.deployTargets.map(({ target }) => target))
          ).pipe(Effect.provideService(TeamReader, { person }))

        expect(yield* seenBy(ada)).toEqual([['production', 'staging'], ['staging']])
        expect(yield* seenBy(eve)).toEqual([['production'], []])

        yield* sql`UPDATE repo_bindings SET team_id = ${teamId} WHERE id = ${repos.platform}`
        expect(yield* seenBy(ada)).toEqual([['production', 'staging'], ['staging']])
        expect(yield* seenBy(eve)).toEqual([[], []])
      })
    )

    it.effect('says it cannot tell, not that a change is not released, while a full version since is unread', () =>
      Effect.gen(function* () {
        const { sql, create, merged, release, get, keys, repos } = yield* workspace('Unknown')
        const shipped = yield* create('Shipped')
        const later = yield* create('Later')
        const unnamed = yield* create('Unnamed')
        const unseen = yield* create('Unseen')
        const status = (task: Task) => Effect.map(get(task), view => view.delivery?.changeRequests[0]?.status)

        yield* merged(shipped, 'aaaaaa1')
        yield* merged(unnamed, null, { repo: repos.web })
        yield* release('v1.0.0-rc.1', ['aaaaaa1'])
        const unread = yield* release('v1.0.0', [], { state: 'pending' })
        yield* merged(later, 'aaaaaa2', { at: 10 })
        yield* merged(unseen, 'aaaaaa3', { at: null })
        yield* release('v1.1.0-rc.1', [], { state: 'pending', at: 11 })

        expect(yield* status(shipped)).toBe('unknown')
        expect((yield* get(shipped)).delivery?.changeRequests[0]?.prereleases).toMatchObject([{ tag: 'v1.0.0-rc.1' }])
        // Nothing published since can contain it, whatever it merged as.
        expect(yield* status(unnamed)).toBe('merged')
        expect(yield* status(unseen)).toBe('unknown')
        // The unread version is older than its merge, and an unread prerelease is no full version.
        expect(yield* status(later)).toBe('merged')
        expect(yield* keys([{ field: 'delivery', op: 'is', value: 'unreleased' }])).toEqual(['Later', 'Unnamed'])
        expect(yield* keys([{ field: 'delivery', op: 'is', value: 'unknown' }])).toEqual(['Shipped', 'Unseen'])

        yield* release('v0.1.0', ['cccccc1'], { repo: repos.web })
        expect(yield* status(unnamed)).toBe('unknown')
        expect(yield* keys([{ field: 'delivery', op: 'is', value: 'unknown' }])).toEqual([
          'Shipped',
          'Unnamed',
          'Unseen'
        ])

        yield* sql`UPDATE releases SET state = 'unreadable' WHERE id = ${unread}`
        expect(yield* status(shipped)).toBe('unknown')

        yield* sql`UPDATE releases SET state = 'read' WHERE id = ${unread}`
        expect(yield* status(shipped)).toBe('prerelease')

        yield* sql`INSERT INTO release_commits (release_id, revision) VALUES (${unread}, 'aaaaaa1')`
        expect(yield* status(shipped)).toBe('released')
      })
    )

    it.effect('says it cannot tell while a version Kitman never recorded may contain a change', () =>
      Effect.gen(function* () {
        const { create, merged, release, get, keys, repos } = yield* workspace('Unrecorded')
        const shipped = yield* create('Shipped')
        const unseen = yield* create('Unseen')
        const listed = yield* create('Listed')
        const both = yield* create('Both')
        const between = yield* create('Between')
        const status = (task: Task) => Effect.map(get(task), view => view.delivery?.changeRequests[0]?.status)

        /** Each Task's status as its view shows it, then as Task lists file it. */
        const told = (tasks: readonly Task[]) =>
          Effect.gen(function* () {
            const filed = yield* Effect.forEach(TaskDeliveryStatus.literals, value =>
              Effect.map(keys([{ field: 'delivery', op: 'is', value }]), titles =>
                titles.map(title => [title, value] as const)
              )
            )

            const statusOf = new Map(filed.flat())

            return {
              shown: yield* Effect.forEach(tasks, status),
              filed: tasks.map(task => statusOf.get(task.title))
            }
          })

        yield* merged(shipped, 'aaaaaa1')
        yield* merged(unseen, 'aaaaaa2', { at: null })
        yield* merged(listed, 'aaaaaa3')
        yield* merged(both, 'aaaaaa5')
        yield* merged(both, 'cccccc1', { repo: repos.web })
        // Nobody recorded the platform's v1.0.0; what a Release that starts after it lists is not in it.
        yield* release('v1.0.0', ['cccccc2'], { repo: repos.web, at: 3 })
        yield* release('v1.1.0-rc.1', ['aaaaaa3'], { at: 5, previous: 'v1.0.0' })

        expect(yield* told([shipped, unseen, listed])).toEqual({
          shown: ['unknown', 'unknown', 'prerelease'],
          filed: ['unknown', 'unknown', 'unreleased']
        })
        expect((yield* get(both)).delivery?.changeRequests.map(change => change.status)).toEqual(['unknown', 'merged'])
        expect((yield* told([both])).filed).toEqual(['unreleased'])

        // The prerelease shows v1.0.0 was out before this merged, though a later Release starts after it too.
        yield* merged(between, 'aaaaaa4', { at: 6 })
        yield* release('v1.0.1', ['bbbbbb1'], { at: 7, previous: 'v1.0.0' })
        expect(yield* told([shipped, between])).toEqual({
          shown: ['unknown', 'merged'],
          filed: ['unknown', 'unreleased']
        })

        yield* release('v1.0.0', ['aaaaaa1'], { at: 4 })
        expect(yield* told([shipped, unseen, listed])).toEqual({
          shown: ['released', 'merged', 'prerelease'],
          filed: ['released', 'unreleased', 'unreleased']
        })

        // A prerelease of v1.2.0 lists one, but not since the other version it may be in.
        yield* release('v1.3.0', ['bbbbbb2'], { at: 8, previous: 'v1.2.0' })
        expect(yield* told([listed])).toEqual({ shown: ['unknown'], filed: ['unknown'] })
      })
    )

    it.effect('clears an unrecorded version by any Release after it that lists the change, through those between', () =>
      Effect.gen(function* () {
        const { ada, create, merged, release, get, keys, repos, secret } = yield* workspace('Cleared')
        const { eve, teamId } = yield* secret

        const tasks = yield* Effect.forEach(
          ['Through', 'Unlisted', 'Elsewhere', 'Hidden', 'Hidden link', 'Hidden after'],
          create
        )

        for (const [index, task] of tasks.entries()) yield* merged(task, `aaaaaa${index + 1}`)

        const namesake = yield* create('Namesake')

        yield* merged(namesake, 'cccccc1', { repo: repos.web })
        tasks.push(namesake)

        // Nobody recorded v1.0.0 of either repository.
        yield* release('v1.0.1', ['bbbbbb1'], { at: 5, previous: 'v1.0.0' })
        yield* release('v1.1.0-rc.1', ['aaaaaa1'], { at: 6, previous: 'v1.0.1' })
        yield* release('v1.1.0-rc.1', ['aaaaaa3'], { at: 6, previous: 'v1.0.0', repo: repos.web })
        yield* release('v1.1.0-rc.2', ['aaaaaa4'], { at: 7, previous: 'v1.0.0', teamId })
        yield* release('v1.0.2', ['bbbbbb2'], { at: 8, previous: 'v1.0.0', teamId })
        yield* release('v1.1.0-rc.3', ['aaaaaa5'], { at: 9, previous: 'v1.0.2' })
        yield* release('v1.1.0-rc.4', ['aaaaaa6'], { at: 10, previous: 'v1.0.1', teamId })
        // The web's v1.0.1 starts after nothing, though the platform's starts after v1.0.0.
        yield* release('v1.0.1', [], { at: 5, repo: repos.web })
        yield* release('v1.1.0-rc.2', ['cccccc1'], { at: 7, previous: 'v1.0.1', repo: repos.web })

        const seenBy = (person: UserId) =>
          Effect.gen(function* () {
            const views = yield* Effect.forEach(tasks, get)

            return {
              shown: views.map(view => view.delivery?.changeRequests[0]?.status),
              unreleased: yield* keys([{ field: 'delivery', op: 'is', value: 'unreleased' }]),
              unknown: yield* keys([{ field: 'delivery', op: 'is', value: 'unknown' }])
            }
          }).pipe(Effect.provideService(TeamReader, { person }))

        expect(yield* seenBy(ada)).toEqual({
          shown: ['prerelease', 'unknown', 'unknown', 'prerelease', 'prerelease', 'prerelease', 'unknown'],
          unreleased: ['Through', 'Hidden', 'Hidden link', 'Hidden after'],
          unknown: ['Unlisted', 'Elsewhere', 'Namesake']
        })
        expect(yield* seenBy(eve)).toEqual({
          shown: ['prerelease', 'unknown', 'unknown', 'unknown', 'unknown', 'unknown', 'unknown'],
          unreleased: ['Through'],
          unknown: ['Unlisted', 'Elsewhere', 'Hidden', 'Hidden link', 'Hidden after', 'Namesake']
        })
      })
    )

    it.effect('clears only the unrecorded version the Release that lists a change comes after', () =>
      Effect.gen(function* () {
        const { create, merged, release, get, keys } = yield* workspace('Cleared of one')
        const task = yield* create('Totals')
        const filed = (value: TaskDeliveryStatus) => keys([{ field: 'delivery', op: 'is', value }])

        yield* merged(task, 'aaaaaa1')
        yield* release('v1.1.0-rc.1', ['aaaaaa1'], { previous: 'v1.0.0' })
        expect((yield* get(task)).delivery?.status).toBe('unreleased')
        expect(yield* filed('unreleased')).toEqual(['Totals'])

        yield* release('v1.3.0', ['bbbbbb1'], { previous: 'v1.2.0' })
        expect((yield* get(task)).delivery?.status).toBe('unknown')
        expect(yield* filed('unknown')).toEqual(['Totals'])
      })
    )

    it.effect('files a Task under the status its view shows, for each mix of its changes', () =>
      Effect.gen(function* () {
        const { create, merged, reverted, release, get, keys } = yield* workspace('Mixes')

        const change = {
          reverted: 'aaaaaa1',
          released: 'aaaaaa2',
          prerelease: 'aaaaaa3',
          merged: 'aaaaaa4',
          unknown: null
        }

        const expected = {
          reverted: { status: 'reverted', of: ['reverted'] },
          'reverted and released': { status: 'released', of: ['reverted', 'released'] },
          'reverted and merged': { status: 'unreleased', of: ['reverted', 'merged'] },
          'reverted and unknown': { status: 'unknown', of: ['reverted', 'unknown'] },
          released: { status: 'released', of: ['released'] },
          'released and prerelease': { status: 'unreleased', of: ['released', 'prerelease'] },
          'released and unknown': { status: 'unknown', of: ['released', 'unknown'] },
          'unknown and merged': { status: 'unreleased', of: ['unknown', 'merged'] },
          'unknown and prerelease': { status: 'unreleased', of: ['unknown', 'prerelease'] }
        } as const

        const tasks = yield* Effect.forEach(Object.entries(expected), ([title, { of }]) =>
          Effect.tap(create(title), task =>
            Effect.forEach(of, kind =>
              Effect.flatMap(merged(task, change[kind]), changeRequestId =>
                kind === 'reverted' ? Effect.asVoid(reverted(changeRequestId, 0)) : Effect.void
              )
            )
          )
        )

        yield* release('v1.0.0-rc.1', ['aaaaaa3'], { at: 11 })
        yield* release('v1.0.0', ['aaaaaa2'], { at: 12 })

        const views = yield* Effect.forEach(tasks, get)

        expect(Object.fromEntries(views.map(view => [view.title, view.delivery?.status]))).toEqual(
          Object.fromEntries(Object.entries(expected).map(([title, { status }]) => [title, status]))
        )

        const filed = yield* Effect.forEach(TaskDeliveryStatus.literals, value =>
          Effect.map(keys([{ field: 'delivery', op: 'is', value }]), titles => titles.map(title => [title, value]))
        )

        expect(Object.fromEntries(filed.flat())).toEqual(
          Object.fromEntries(Object.entries(expected).map(([title, { status }]) => [title, status]))
        )
      })
    )

    it.effect('shows and finds nothing of a private Team to a reader outside it, nor an unlinked change', () =>
      Effect.gen(function* () {
        const { sql, ada, create, merged, release, get, keys, secret } = yield* workspace('Private')
        const { eve, teamId } = yield* secret
        const hiddenChange = yield* create('Hidden change')
        const hiddenRelease = yield* create('Hidden Release')
        const hiddenUnread = yield* create('Hidden unread')
        const unlinked = yield* create('Unlinked')

        yield* merged(hiddenChange, 'aaaaaa1', { teamId })
        yield* merged(hiddenRelease, 'aaaaaa2')
        yield* release('v1.0.0', ['aaaaaa2'], { teamId })
        yield* merged(hiddenUnread, 'aaaaaa3', { at: 10 })
        yield* release('v1.1.0', [], { teamId, state: 'pending', at: 11 })
        // One starts after a version recorded out of Eve's sight, the other out of it after one never recorded.
        yield* release('v1.2.0-rc.1', [], { at: 12, previous: 'v1.1.0' })
        yield* release('v1.3.0-rc.1', [], { teamId, at: 13, previous: 'v0.5.0' })
        const dropped = yield* merged(unlinked, 'aaaaaa4')
        yield* sql`UPDATE change_request_tasks SET unlinked_at = now() WHERE change_request_id = ${dropped}`

        const seenBy = (person: UserId) =>
          Effect.gen(function* () {
            const views = yield* Effect.forEach([hiddenChange, hiddenRelease, hiddenUnread, unlinked], get)

            const filed = yield* Effect.forEach(TaskDeliveryStatus.literals, value =>
              Effect.map(keys([{ field: 'delivery', op: 'is', value }]), titles => [value, titles] as const)
            )

            return {
              views: views.map(view => view.delivery?.changeRequests.map(change => change.status)),
              versions: views.map(view => view.delivery?.changeRequests[0]?.release?.version),
              filed: Object.fromEntries(filed),
              grouped: yield* keys([], { grouping: 'delivery' })
            }
          }).pipe(Effect.provideService(TeamReader, { person }))

        expect(yield* seenBy(ada)).toEqual({
          views: [['unknown'], ['released'], ['unknown'], undefined],
          versions: [undefined, '1.0.0', undefined, undefined],
          filed: {
            unreleased: [],
            unknown: ['Hidden change', 'Hidden unread'],
            released: ['Hidden Release'],
            reverted: []
          },
          grouped: ['Hidden change', 'Hidden unread', 'Hidden Release', 'Unlinked']
        })

        expect(yield* seenBy(eve)).toEqual({
          views: [undefined, ['merged'], ['merged'], undefined],
          versions: [undefined, undefined, undefined, undefined],
          filed: { unreleased: ['Hidden Release', 'Hidden unread'], unknown: [], released: [], reverted: [] },
          grouped: ['Hidden Release', 'Hidden unread', 'Hidden change', 'Unlinked']
        })
      })
    )

    it.effect('is in every Task a Project, Triage, a board and a paged grouping list', () =>
      Effect.gen(function* () {
        const { sql, workspaceId, ada, actor, team, create, merged, release } = yield* workspace('Listed')
        const queries = yield* TaskQueries
        const first = yield* create('First')
        const second = yield* create('Second')
        const third = yield* create('Third')

        yield* merged(first, 'aaaaaa1')
        yield* merged(second, 'aaaaaa2')
        yield* merged(third, 'aaaaaa3')
        yield* release('v1.0.0', ['aaaaaa1', 'aaaaaa3'])

        const project = yield* (yield* MissionCommands).create({
          workspaceId,
          name: '1.0.0 - Totals',
          actor
        })

        yield* sql`UPDATE tasks SET mission_id = ${project.id} WHERE id = ${first.id}`

        const listed = yield* (yield* MissionQueries).tasks({ workspaceId, projectId: project.id })

        expect(listed.items.map(item => item.delivery?.status)).toEqual(['released'])

        const byDelivery = query([], { grouping: 'delivery' })
        const page = yield* queries.query({ workspaceId, query: byDelivery, person: ada, limit: 2 })

        const next = yield* queries.query({
          workspaceId,
          query: byDelivery,
          person: ada,
          limit: 2,
          ...(page.nextCursor === undefined ? undefined : { cursor: page.nextCursor })
        })

        expect([...page.items, ...next.items].map(item => [item.title, item.delivery?.status])).toEqual([
          ['Second', 'unreleased'],
          ['First', 'released'],
          ['Third', 'released']
        ])

        const board = yield* queries.board({
          workspaceId,
          teamId: team.id,
          query: query([{ field: 'delivery', op: 'is', value: 'released' }], { layout: 'board' }),
          person: ada
        })

        expect(board.columns.flatMap(column => column.items.map(item => [item.title, item.delivery?.status]))).toEqual([
          ['First', 'released'],
          ['Third', 'released']
        ])

        yield* sql`UPDATE tasks SET state_category = 'triage', state_id = (SELECT id FROM workflow_states WHERE team_id = ${team.id} AND category = 'triage') WHERE id = ${third.id}`

        const triage = yield* queries.triage({ workspaceId, teamId: team.id, person: ada })

        expect(triage.items.map(item => item.delivery?.status)).toEqual(['released'])
      })
    )

    it.effect('filters and groups Tasks by released and by merged but not released, and a Saved View keeps it', () =>
      Effect.gen(function* () {
        const { workspaceId, ada, create, merged, release, keys } = yield* workspace('Filtered')
        const shipped = yield* create('Shipped')
        const waiting = yield* create('Waiting')
        const half = yield* create('Half')
        yield* create('Untouched')

        yield* merged(shipped, 'aaaaaa1')
        yield* merged(waiting, 'aaaaaa2')
        yield* merged(half, 'aaaaaa3')
        yield* merged(half, 'aaaaaa4')
        yield* release('v1.0.0-rc.1', ['aaaaaa2'])
        yield* release('v1.0.0', ['aaaaaa1', 'aaaaaa3'])

        expect(yield* keys([{ field: 'delivery', op: 'is', value: 'released' }])).toEqual(['Shipped'])
        expect(yield* keys([{ field: 'delivery', op: 'is', value: 'unreleased' }])).toEqual(['Waiting', 'Half'])
        expect(yield* keys([{ field: 'delivery', op: 'is', value: 'released', negate: true }])).toEqual([
          'Waiting',
          'Half',
          'Untouched'
        ])
        expect(yield* keys([], { grouping: 'delivery' })).toEqual(['Waiting', 'Half', 'Shipped', 'Untouched'])

        const unreleased = query([{ field: 'delivery', op: 'is', value: 'unreleased' }])

        const view = yield* (yield* SavedViewCommands).create({
          workspaceId,
          person: ada,
          name: 'Merged, not released',
          scope: 'workspace',
          query: unreleased
        })

        expect(view.query).toEqual(unreleased)

        const run = yield* (yield* SavedViewQueries).run({ workspaceId, viewId: view.id, person: ada })

        expect(run.items.map(item => item.title).toSorted()).toEqual(['Half', 'Waiting'])
        expect(run.items.map(item => item.delivery?.status)).toEqual(['unreleased', 'unreleased'])
      })
    )

    it.effect('reports hasReleases and latestFailedRelease per repository, respecting visibility and superseding', () =>
      Effect.gen(function* () {
        const { sql, workspaceId, ada, team, repos, create, merged, release, get, secret } =
          yield* workspace('Failed release')

        const { eve, teamId: secretTeamId } = yield* secret
        const task = yield* create('Totals')
        const noReleaseTask = yield* create('No releases')
        const prereleased = yield* create('Prereleased')
        const released = yield* create('Released')

        yield* merged(task, 'aaaaaa1', { repo: repos.platform, at: 1 })
        yield* merged(prereleased, 'bbbbbb1', { repo: repos.platform, at: 1 })
        yield* merged(released, 'cccccc1', { repo: repos.platform, at: 1 })
        yield* merged(noReleaseTask, 'dddddd1', { repo: repos.web, at: 1 })

        const insertReleaseRun = (
          runId: string,
          opts: {
            readonly repo?: string
            readonly teamId?: string
            readonly loopId?: string
            readonly role?: string | null
            readonly status?: string
            readonly output?: { readonly status: string; readonly tag?: string } | null
            readonly at: number
            readonly completedAt?: number | null
            readonly missionId?: string
          }
        ) => {
          const contextJson = opts.missionId === undefined ? '{}' : JSON.stringify({ mission: { id: opts.missionId } })

          const completed = opts.completedAt === null ? null : `${start}`

          const completedInterval = opts.completedAt === undefined ? opts.at : (opts.completedAt ?? 0)

          return sql`INSERT INTO runs (
              id, workspace_id, team_id, repo_binding_id, loop_id, role, status, resource_version, claimable,
              trigger_json, state_json, output_json, context_json, created_at, completed_at
            ) VALUES (
              ${runId}, ${workspaceId}, ${opts.teamId ?? String(team.id)}, ${opts.repo ?? repos.platform},
              ${opts.loopId ?? 'release'}, ${opts.role === undefined ? 'release' : opts.role},
              ${opts.status ?? 'failed'}, 1, false, '{}'::jsonb, '{}'::jsonb,
              ${opts.output === undefined || opts.output === null ? null : JSON.stringify(opts.output)}::jsonb,
              ${contextJson}::jsonb,
              ${start}::timestamp + make_interval(secs => ${opts.at}::double precision),
              ${completed === null ? null : sql`${start}::timestamp + make_interval(secs => ${completedInterval}::double precision)`}
            )`
        }

        // AC 3: repository without Releases or Release Runs reports hasReleases: false and no latestFailedRelease.
        expect((yield* get(noReleaseTask)).delivery?.changeRequests[0]).toMatchObject({
          hasReleases: false
        })
        expect((yield* get(noReleaseTask)).delivery?.changeRequests[0]?.latestFailedRelease).toBeUndefined()
        expect((yield* get(task)).delivery?.changeRequests[0]?.hasReleases).toBe(false)

        // First Release Run fails (deploy_failed with tag) even before any Release row exists.
        const firstFailed = `${workspaceId}-rel-fail-1`

        yield* insertReleaseRun(firstFailed, {
          status: 'completed',
          output: { status: 'deploy_failed', tag: 'v1.0.0' },
          at: 10,
          completedAt: 12
        })
        yield* release('v1.0.0-rc.1', ['bbbbbb1'], { repo: repos.platform, at: 11 })

        expect((yield* get(task)).delivery?.changeRequests[0]).toMatchObject({
          status: 'merged',
          hasReleases: true,
          latestFailedRelease: {
            runId: firstFailed,
            status: 'completed',
            outcome: 'deploy_failed',
            tag: 'v1.0.0'
          }
        })
        expect((yield* get(prereleased)).delivery?.changeRequests[0]).toMatchObject({
          status: 'prerelease',
          hasReleases: true,
          latestFailedRelease: { runId: firstFailed, status: 'completed', outcome: 'deploy_failed', tag: 'v1.0.0' }
        })

        // A private Release Run newer than the public one is hidden from Eve but visible to Ada.
        const privateFailed = `${workspaceId}-rel-fail-secret`

        yield* insertReleaseRun(privateFailed, {
          teamId: secretTeamId,
          loopId: 'release-set',
          role: null,
          status: 'failed',
          at: 20,
          completedAt: 21
        })
        // Publish a tag linked to that private failed run (readable by Ada only).
        yield* sql`INSERT INTO releases (id, workspace_id, team_id, repo_binding_id, tag, version, prerelease, revision, branch,
            url, run_id, source, state, read_asked_at, published_at)
          VALUES (${`${workspaceId}-rel-secret-tag`}, ${workspaceId}, ${secretTeamId}, ${repos.platform},
            'v1.0.1', '1.0.1', false, 'eeeeee1', 'main', 'https://gitlab.com/acme/-/releases/v1.0.1',
            ${privateFailed}, 'run', 'read', 'infinity', ${start}::timestamp + make_interval(secs => 20))`

        const seenByAda = (yield* get(task).pipe(Effect.provideService(TeamReader, { person: ada }))).delivery
          ?.changeRequests[0]

        const seenByEve = (yield* get(task).pipe(Effect.provideService(TeamReader, { person: eve }))).delivery
          ?.changeRequests[0]

        expect(seenByAda?.latestFailedRelease).toEqual({
          runId: privateFailed,
          status: 'failed',
          tag: 'v1.0.1'
        })
        expect(seenByEve?.latestFailedRelease).toEqual({
          runId: firstFailed,
          status: 'completed',
          outcome: 'deploy_failed',
          tag: 'v1.0.0'
        })

        // A full Release containing `released` clears its note/link even while the latest Release Run failed (AC 2).
        yield* release('v1.0.2', ['cccccc1'], { repo: repos.platform, at: 22 })
        expect((yield* get(released)).delivery?.changeRequests[0]).toMatchObject({
          status: 'released',
          hasReleases: true,
          release: { tag: 'v1.0.2' }
        })
        expect((yield* get(released)).delivery?.changeRequests[0]?.latestFailedRelease).toBeUndefined()

        // That newer full Release (not from privateFailed) supersedes earlier failed runs for unreleased changes too.
        expect((yield* get(task)).delivery?.changeRequests[0]).toMatchObject({
          status: 'merged',
          hasReleases: true
        })
        expect((yield* get(task)).delivery?.changeRequests[0]?.latestFailedRelease).toBeUndefined()

        // A later failed Release Run followed by a later successful Release Run clears latestFailedRelease.
        yield* insertReleaseRun(`${workspaceId}-rel-fail-3`, { status: 'failed', at: 30, completedAt: 31 })
        expect((yield* get(task)).delivery?.changeRequests[0]?.latestFailedRelease?.runId).toBe(
          `${workspaceId}-rel-fail-3`
        )

        yield* insertReleaseRun(`${workspaceId}-rel-ok`, {
          status: 'completed',
          output: { status: 'nothing_to_release' },
          at: 40,
          completedAt: 41
        })
        expect((yield* get(task)).delivery?.changeRequests[0]?.hasReleases).toBe(true)
        expect((yield* get(task)).delivery?.changeRequests[0]?.latestFailedRelease).toBeUndefined()

        // Unrelated repository (`acme/web`) still reports hasReleases: false.
        expect((yield* get(noReleaseTask)).delivery?.changeRequests[0]?.hasReleases).toBe(false)
        expect((yield* get(noReleaseTask)).delivery?.changeRequests[0]?.latestFailedRelease).toBeUndefined()

        // Still-running Release Run does not hide the last settled failure.
        yield* insertReleaseRun(`${workspaceId}-rel-fail-4`, { status: 'failed', at: 50, completedAt: 51 })
        yield* insertReleaseRun(`${workspaceId}-rel-running`, { status: 'running', at: 60, completedAt: null })
        expect((yield* get(task)).delivery?.changeRequests[0]?.latestFailedRelease?.runId).toBe(
          `${workspaceId}-rel-fail-4`
        )
      })
    )
  })
})
