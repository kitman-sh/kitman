import { evaluateChangeRequestReadiness } from '@kitman/core'
import { isJsonObject, type JsonObject } from '@kitman/core/runtime-type'
import { toDate } from '@kitman/core/time'
import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import { ForgeClient } from './client'
import { refreshChangeRequest, type ChangeRequestRefresh } from './refresh'
import { discoverGroups, discoverRepositories, groupRepositories, readRepository } from './repositories'
import {
  documented,
  recorded,
  recordedDelivery,
  recordedHeader,
  replayedProvider,
  type Exchange
} from './replay.test-support'
import { ingestDelivery } from './webhooks'

const cli = { owner: 'gitlab-org', name: 'cli', id: '34675721' }

const fixtures = { owner: 'forges-fixtures', name: 'forges-fixtures', id: '87428720' }

const api = 'https://gitlab.com/api/v4/projects/forges-fixtures%2Fforges-fixtures'

const head = 'bcf5125e5517f81ed19836d85297a5cb89415813'

function client(repository: typeof cli, exchanges: readonly Exchange[]) {
  const replayed = replayedProvider('gitlab', exchanges)

  return { ...replayed, client: new ForgeClient(replayed.provider, repository) }
}

const step = (name: string, index = 0) => {
  const exchange = recorded('gitlab', name)[index]

  if (exchange === undefined) throw new Error(`${name} has no exchange ${index}`)

  return exchange
}

const recordedMergeRequest = step('pull-update').response.body

const mergeRequest36 = isJsonObject(recordedMergeRequest) ? recordedMergeRequest : {}

describe('GitLab through the forges gateway', () => {
  it.effect('reads a project', () =>
    Effect.gen(function* () {
      const { client: gitlab } = client(cli, recorded('gitlab', 'repo'))

      expect(yield* gitlab.repository()).toMatchObject({
        id: '34675721',
        owner: 'gitlab-org',
        name: 'cli',
        defaultBranch: 'main',
        url: 'https://gitlab.com/gitlab-org/cli',
        archived: false
      })
    })
  )

  it.effect('lists the projects a token is a member of', () =>
    Effect.gen(function* () {
      const { provider } = replayedProvider('gitlab', recorded('gitlab', 'own-repos'))

      expect((yield* discoverRepositories(provider, 'gitlab.com')).items.map(item => item.fullPath)).toEqual([
        'forges-fixtures/forges-fixtures-transfer',
        'forges-fixtures/forges-fixtures',
        'user-7/eu-os.gitlab.io'
      ])
    })
  )

  it.effect('lists the projects of a group and its subgroups', () =>
    Effect.gen(function* () {
      const listing = step('owner-repos')

      const { provider } = replayedProvider('gitlab', [
        {
          ...listing,
          request: {
            ...listing.request,
            url: 'https://gitlab.com/api/v4/groups/gitlab-org/projects?include_subgroups=true&with_shared=false'
          }
        }
      ])

      expect(yield* groupRepositories(provider, 'gitlab.com', 'gitlab-org', 10)).toEqual([
        expect.objectContaining({
          providerRepositoryId: '51970333',
          fullPath: 'gitlab-org/technical-writing/docs-gitlab-com'
        }),
        expect.objectContaining({
          providerRepositoryId: '64468833',
          owner: 'gitlab-org/analytics-section/platform-insights'
        }),
        expect.objectContaining({ providerRepositoryId: '13083', defaultTargetBranch: 'master' })
      ])
    })
  )

  it.effect('reads a project by its full path', () =>
    Effect.gen(function* () {
      const { provider } = replayedProvider('gitlab', recorded('gitlab', 'repo'))

      expect(yield* readRepository(provider, 'gitlab.com', 'gitlab-org/cli')).toEqual({
        repository: expect.objectContaining({ providerRepositoryId: '34675721', fullPath: 'gitlab-org/cli' })
      })
    })
  )

  it.effect('reads a text file at a ref', () =>
    Effect.gen(function* () {
      const { client: gitlab } = client(cli, [step('readme', 1)])

      expect(yield* gitlab.textFile('README.md', 'main')).toMatch(/^# GLab/)
    })
  )

  it.effect('reads the commit a branch points at', () =>
    Effect.gen(function* () {
      const { client: gitlab } = client(cli, [step('branch-rules', 2)])

      expect(yield* gitlab.branch('main')).toBe('503d977285cf4cbf48f5d0f5f9b192b2225d9d9c')
    })
  )

  it.effect('reads the parents of a commit', () =>
    Effect.gen(function* () {
      const { client: gitlab } = client(cli, recorded('gitlab', 'commit'))

      expect(yield* gitlab.commitParents('37ea25e1cf97b7e40c6d862c45ab32cec0f10b99')).toEqual([
        '5a38b3968afe46c133029595f4fcad920909a6fe'
      ])
    })
  )

  it.effect('reads a merge request in Kitman terms', () =>
    Effect.gen(function* () {
      const { client: gitlab } = client(cli, recorded('gitlab', 'pull'))

      expect(yield* gitlab.changeRequest('3988')).toMatchObject({
        number: '3988',
        title: 'chore(deps): bump golangci-lint to v2.14.0',
        state: 'merged',
        draft: false,
        sourceBranch: 'renovate/golangci-lint-version',
        targetBranch: 'main',
        sourceSha: '37ea25e1cf97b7e40c6d862c45ab32cec0f10b99',
        targetSha: '5a38b3968afe46c133029595f4fcad920909a6fe',
        mergeSha: '59ae78caddfe91cef7808d7fb7c41d04d5b80c77',
        url: 'https://gitlab.com/gitlab-org/cli/-/merge_requests/3988',
        reviewers: [{ login: 'user-10', team: false }],
        checkState: 'success'
      })
    })
  )

  it.effect('opens a merge request, whose base GitLab has not computed yet', () =>
    Effect.gen(function* () {
      const { client: gitlab, sent } = client(fixtures, recorded('gitlab', 'create-pull'))

      const created = yield* gitlab.openChangeRequest({
        sourceBranch: 'forges-fixtures/20261012113957-1',
        targetBranch: 'main',
        title: 'forges fixture 20261012113957: pull 1',
        body: 'Opened by run 20261012113957.'
      })

      expect(created).toMatchObject({ number: '36', state: 'opened', sourceSha: head })
      expect(created.targetSha).toBeUndefined()
      expect(sent[0]).toMatchObject({
        method: 'POST',
        body: { source_branch: 'forges-fixtures/20261012113957-1', target_branch: 'main' }
      })
    })
  )

  it.effect('updates a merge request title and description', () =>
    Effect.gen(function* () {
      const { client: gitlab } = client(fixtures, recorded('gitlab', 'pull-update'))

      expect(
        yield* gitlab.updateChangeRequest('36', {
          title: 'forges fixture 20261012113957: pull, edited',
          body: 'Edited by run 20261012113957.'
        })
      ).toMatchObject({ number: '36', body: 'Edited by run 20261012113957.' })
    })
  )

  it.effect("comments on lines of a merge request as diff discussions naming each file's path on both sides", () =>
    Effect.gen(function* () {
      const diffRefs = { base_sha: 'b'.repeat(40), start_sha: 's'.repeat(40), head_sha: head }
      const discussion = { id: 'd1', individual_note: false, notes: [] }

      const {
        client: gitlab,
        sent,
        unused
      } = client(fixtures, [
        documented('GET', `${api}/merge_requests/36`, 200, { ...mergeRequest36, diff_refs: diffRefs }),
        documented('GET', `${api}/merge_requests/36/diffs?per_page=100&page=1`, 200, [
          { old_path: 'src/refunds.ts', new_path: 'src/refunds.ts', diff: '@@ -40 +41 @@' },
          { old_path: 'src/basket.ts', new_path: 'src/cart.ts', renamed_file: true, diff: '@@ -6 +7 @@' }
        ]),
        documented('POST', `${api}/merge_requests/36/discussions`, 201, discussion),
        documented('POST', `${api}/merge_requests/36/discussions`, 201, { ...discussion, id: 'd2' })
      ])

      yield* gitlab.anchorComments('36', [
        { path: 'src/refunds.ts', line: 41, body: 'Floating point' },
        { path: 'src/cart.ts', line: 7, body: 'Locale dropped' }
      ])

      expect(sent.filter(request => request.method === 'POST').map(request => request.body)).toEqual([
        {
          body: 'Floating point',
          position: {
            position_type: 'text',
            ...diffRefs,
            old_path: 'src/refunds.ts',
            new_path: 'src/refunds.ts',
            new_line: 41
          }
        },
        {
          body: 'Locale dropped',
          position: {
            position_type: 'text',
            ...diffRefs,
            old_path: 'src/basket.ts',
            new_path: 'src/cart.ts',
            new_line: 7
          }
        }
      ])
      expect(unused).toEqual([])
    })
  )

  it.effect("lists a bot's open merge requests with their heads", () =>
    Effect.gen(function* () {
      const bot = { ...mergeRequest36, author: { id: 1, username: 'renovate-bot', name: 'Renovate Bot' } }

      const { client: gitlab, unused } = client(fixtures, [
        documented(
          'GET',
          `${api}/merge_requests?state=opened&author_username=renovate-bot&order_by=created_at&sort=desc`,
          200,
          [bot]
        )
      ])

      expect(yield* gitlab.openChangeRequestsBy('renovate-bot')).toMatchObject([
        {
          number: '36',
          author: 'renovate-bot',
          sourceBranch: mergeRequest36.source_branch,
          sourceSha: mergeRequest36.sha
        }
      ])
      expect(unused).toEqual([])
    })
  )

  it.effect('closes a merge request', () =>
    Effect.gen(function* () {
      const { client: gitlab, sent } = client(fixtures, recorded('gitlab', 'pull-close'))

      expect(yield* gitlab.updateChangeRequest('38', { state: 'closed' })).toMatchObject({
        number: '38',
        state: 'closed'
      })
      expect(sent[0]?.body).toMatchObject({ state_event: 'close' })
    })
  )

  it.effect('requests review by the reviewer’s user id', () =>
    Effect.gen(function* () {
      const { client: gitlab, sent } = client(fixtures, [
        ...recorded('gitlab', 'request-review'),
        documented('GET', 'https://gitlab.com/api/v4/users?username=user-7', 200, [{ id: 2179675, username: 'user-7' }])
      ])

      yield* gitlab.requestReview('36', ['user-7'], [])
      expect(sent.find(request => request.method === 'PUT')?.body).toEqual({ reviewer_ids: [2179675] })
    })
  )

  it.effect('reads review threads with their notes', () =>
    Effect.gen(function* () {
      const { client: gitlab } = client(fixtures, recorded('gitlab', 'review-threads'))

      expect(yield* gitlab.reviewComments('36')).toContainEqual(
        expect.objectContaining({
          id: '4035114680',
          body: 'A review comment from run 20261012113957.',
          threadId: 'a96f9c3a4bda6427d7a0503f742a56d3c16d8ff9'
        })
      )
    })
  )

  it.effect('reads only the unresolved review threads, with each note’s author', () =>
    Effect.gen(function* () {
      const [exchange] = recorded('gitlab', 'review-threads')
      const discussions = Array.isArray(exchange?.response.body) ? exchange.response.body : []
      const resolved = discussions.find(entry => isJsonObject(entry) && entry.resolved === true)

      if (exchange === undefined || !isJsonObject(resolved)) return yield* Effect.die('the recording has no thread')

      // The recorded thread, reopened: the same discussion once someone unresolved it.
      const reopened = {
        ...resolved,
        id: 'reopened',
        resolved: false,
        notes: (Array.isArray(resolved.notes) ? resolved.notes : []).map(note =>
          isJsonObject(note) ? { ...note, resolved: false } : note
        )
      }

      const { client: gitlab } = client(fixtures, [
        { ...exchange, response: { ...exchange.response, body: [...discussions, reopened] } }
      ])

      expect(yield* gitlab.openReviewThreads('36')).toEqual([
        {
          id: 'reopened',
          comments: [
            { author: 'user-7', body: 'A review comment from run 20261012113957.' },
            { author: 'user-21', body: 'A reply from run 20261012113957.' }
          ]
        }
      ])
    })
  )

  it.effect("reads the head pipeline's jobs with a bounded, redacted tail of a failed job's log", () =>
    Effect.gen(function* () {
      const head = { id: 'b9d1c3a' }
      const log = `${'compiling\n'.repeat(1_000)}token glpat-abcdefghijklmnopqrst\nFAIL src/a.test.ts`

      const { client: gitlab } = client(fixtures, [
        documented('GET', `${api}/merge_requests/36`, 200, {
          ...mergeRequest36,
          head_pipeline: { id: 77, project_id: 87428720 },
          target_project_id: 87428720
        }),
        documented('GET', `${api}/pipelines/77/jobs`, 200, [
          { id: 1, name: 'unit', stage: 'test', status: 'failed', web_url: 'https://gitlab.com/j/1', commit: head },
          { id: 2, name: 'compile', stage: 'build', status: 'success', web_url: 'https://gitlab.com/j/2', commit: head }
        ]),
        documented('GET', `${api}/jobs/1/trace`, 200, log)
      ])

      const [failed, passed] = yield* gitlab.pipeline('36', head.id)

      expect(passed).toEqual({ name: 'build: compile', state: 'success', url: 'https://gitlab.com/j/2' })
      expect(failed).toMatchObject({ name: 'test: unit', state: 'failure', url: 'https://gitlab.com/j/1' })
      expect(failed?.logTail).toContain('FAIL src/a.test.ts')
      expect(failed?.logTail).not.toContain('glpat-abcdefghijklmnopqrst')
      expect(failed?.logTail?.length).toBeLessThanOrEqual(4_000)
    })
  )

  it.effect("retries the head pipeline's failed jobs once, however many failed", () =>
    Effect.gen(function* () {
      const head = { id: 'b9d1c3a' }

      const { client: gitlab, unused } = client(fixtures, [
        documented('GET', `${api}/merge_requests/36`, 200, {
          ...mergeRequest36,
          head_pipeline: { id: 77, project_id: 87428720 },
          target_project_id: 87428720
        }),
        documented('GET', `${api}/pipelines/77/jobs`, 200, [
          { id: 1, name: 'unit', stage: 'test', status: 'failed', web_url: 'https://gitlab.com/j/1', commit: head },
          { id: 3, name: 'e2e', stage: 'test', status: 'failed', web_url: 'https://gitlab.com/j/3', commit: head },
          { id: 2, name: 'compile', stage: 'build', status: 'success', web_url: 'https://gitlab.com/j/2', commit: head }
        ]),
        documented('POST', `${api}/pipelines/77/retry`, 201, { id: 77 })
      ])

      expect(yield* gitlab.rerunFailed('36', head.id)).toBe(1)
      expect(unused).toEqual([])
    })
  )

  it.effect("retries the failed pipelines at a tag's newest commit, not an older commit's", () =>
    Effect.gen(function* () {
      const pipeline = (id: number, sha: string, status: string) => ({
        id,
        iid: id,
        project_id: 87428720,
        sha,
        ref: 'v1.4.0',
        status,
        source: 'push',
        web_url: `https://gitlab.com/p/${id}`
      })

      const { client: gitlab, unused } = client(fixtures, [
        documented('GET', `${api}/pipelines?ref=v1.4.0&per_page=20`, 200, [
          pipeline(81, 'c0ffee1', 'failed'),
          pipeline(80, 'c0ffee1', 'success'),
          pipeline(79, 'bead123', 'failed')
        ]),
        documented('POST', `${api}/pipelines/81/retry`, 201, { id: 81 })
      ])

      expect(yield* gitlab.rerunAt('v1.4.0')).toEqual({ head: 'c0ffee1', pipelines: 1 })
      expect(unused).toEqual([])
    })
  )

  it.effect('starts a new pipeline for a tag, as a rollback redeploys it', () =>
    Effect.gen(function* () {
      const { client: gitlab, unused } = client(fixtures, [
        documented('POST', `${api}/pipeline`, 201, { id: 90, sha: 'c0ffee1', ref: 'v1.3.2', status: 'created' })
      ])

      expect(yield* gitlab.runAgainAt('v1.3.2')).toEqual({ head: 'c0ffee1', pipelines: 1 })
      expect(unused).toEqual([])
    })
  )

  it.effect("reads no jobs while the merge request still names the previous commit's pipeline", () =>
    Effect.gen(function* () {
      const { client: gitlab } = client(fixtures, [
        documented('GET', `${api}/merge_requests/36`, 200, {
          ...mergeRequest36,
          head_pipeline: { id: 76, project_id: 87428720 },
          target_project_id: 87428720
        }),
        documented('GET', `${api}/pipelines/76/jobs`, 200, [
          {
            id: 1,
            name: 'unit',
            stage: 'test',
            status: 'failed',
            web_url: 'https://gitlab.com/j/1',
            commit: { id: 'a0e2f11' }
          }
        ])
      ])

      expect(yield* gitlab.pipeline('36', 'b9d1c3a')).toEqual([])
    })
  )

  it.effect('replies to a review thread', () =>
    Effect.gen(function* () {
      const { client: gitlab, sent } = client(fixtures, recorded('gitlab', 'reply-to-review-comment'))

      expect(
        yield* gitlab.replyToReviewComment(
          '36',
          {
            id: '4035114680',
            body: 'A review comment from run 20261012113957.',
            threadId: 'a96f9c3a4bda6427d7a0503f742a56d3c16d8ff9'
          },
          'A reply from run 20261012113957.'
        )
      ).toMatchObject({ id: '4000855936', body: 'A reply from run 20261012113957.' })
      expect(sent.at(-1)).toMatchObject({
        method: 'POST',
        url: `${api}/merge_requests/36/discussions/a96f9c3a4bda6427d7a0503f742a56d3c16d8ff9/notes`
      })
    })
  )

  it.effect('reads the statuses on a commit', () =>
    Effect.gen(function* () {
      const { client: gitlab } = client(cli, recorded('gitlab', 'checks'))

      expect(yield* gitlab.checks('37ea25e1cf97b7e40c6d862c45ab32cec0f10b99')).toEqual([])
    })
  )

  it.effect('reports a commit status', () =>
    Effect.gen(function* () {
      const { client: gitlab, sent } = client(fixtures, recorded('gitlab', 'report-check'))

      expect(
        yield* gitlab.reportCheck(head, {
          name: 'forges fixture',
          state: 'success',
          status: 'completed',
          conclusion: 'success',
          title: 'forges fixture',
          summary: 'Reported by run 20261012113957',
          externalId: 'marker-1'
        })
      ).toMatchObject({ id: '17111274000', name: 'forges fixture', state: 'success', sha: head })
      expect(sent[0]).toMatchObject({ method: 'POST', url: `${api}/statuses/${head}` })
    })
  )

  it.effect('refreshes a merge request with its pipeline, approvals and mergeability', () =>
    Effect.gen(function* () {
      const { client: gitlab } = client(cli, [
        ...recorded('gitlab', 'pull'),
        step('pull-reviews'),
        step('branch-rules', 2)
      ])

      expect(yield* refreshChangeRequest(gitlab, '3988')).toMatchObject({
        status: 'merged',
        providerMetadata: {
          headCommitSha: '37ea25e1cf97b7e40c6d862c45ab32cec0f10b99',
          baseCommitSha: '503d977285cf4cbf48f5d0f5f9b192b2225d9d9c',
          mergeable: true,
          mergeState: 'not_open',
          checkState: 'success',
          reviewState: 'approved'
        }
      })
    })
  )

  it.effect('refreshes a merged merge request with the commit its merge left on the target, however it merged', () =>
    Effect.gen(function* () {
      const [pull, ...rest] = recorded('gitlab', 'pull')
      const recordedPull = pull?.response.body
      const recordedHead = '37ea25e1cf97b7e40c6d862c45ab32cec0f10b99'

      const refreshedAs = (mergeRequest: JsonObject) => {
        if (pull === undefined || !isJsonObject(recordedPull)) throw new Error('No recorded merge request')
        const body = { ...recordedPull, ...mergeRequest }

        const { client: gitlab } = client(cli, [
          { ...pull, response: { ...pull.response, body } },
          ...rest,
          step('pull-reviews'),
          step('branch-rules', 2)
        ])

        return Effect.map(refreshChangeRequest(gitlab, '3988'), refresh => refresh.mergeRevision)
      }

      expect(yield* refreshedAs({})).toBe('59ae78caddfe91cef7808d7fb7c41d04d5b80c77')
      expect(yield* refreshedAs({ merge_commit_sha: null, squash_commit_sha: '2'.repeat(40), squash: true })).toBe(
        '2'.repeat(40)
      )
      // A rebase and a fast-forward leave its head on the target.
      expect(
        yield* refreshedAs({
          merge_commit_sha: null,
          sha: '3'.repeat(40),
          diff_refs: { base_sha: '5a38b3968afe46c133029595f4fcad920909a6fe', head_sha: '3'.repeat(40) }
        })
      ).toBe('3'.repeat(40))
      expect(yield* refreshedAs({ merge_commit_sha: null })).toBe(recordedHead)
      expect(yield* refreshedAs({ merge_commit_sha: null, squash_commit_sha: null, squash: true })).toBeUndefined()
      // A project that always squashes squashes a merge request that did not ask to.
      expect(
        yield* refreshedAs({ merge_commit_sha: null, squash_commit_sha: null, squash: false, squash_on_merge: true })
      ).toBeUndefined()
      expect(yield* refreshedAs({ state: 'opened' })).toBeUndefined()
    })
  )

  it.effect('reaches readiness for an open merge request whose pipeline ran off the forge and was reported', () =>
    Effect.gen(function* () {
      const [pull] = recorded('gitlab', 'pull')
      const recordedPull = pull?.response.body
      const sha = '37ea25e1cf97b7e40c6d862c45ab32cec0f10b99'

      const refreshed = (mergeRequest: JsonObject) => {
        if (pull === undefined || !isJsonObject(recordedPull)) throw new Error('No recorded merge request')
        const body = { ...recordedPull, state: 'opened', has_conflicts: false, ...mergeRequest }

        const { client: gitlab } = client(cli, [
          { ...pull, response: { ...pull.response, body } },
          ...recorded('gitlab', 'checks'),
          step('pull-reviews'),
          step('branch-rules', 2)
        ])

        return refreshChangeRequest(gitlab, '3988')
      }

      const readiness = (refresh: ChangeRequestRefresh, reported?: 'success' | 'failed') =>
        evaluateChangeRequestReadiness({
          changeRequest: {
            status: refresh.status,
            draft: refresh.draft,
            url: 'https://gitlab.com/gitlab-org/cli/-/merge_requests/3988',
            lastObservedAt: refresh.observedAt,
            createdByActorType: 'agent',
            createdByActorId: 'agent-1',
            providerMetadata: refresh.providerMetadata
          },
          taskAcceptanceCriteria: [['It works']],
          verificationCommands: ['bun run test'],
          reviews: [{ outcome: 'approved', reviewerActorType: 'human', reviewerActorId: 'user-1', headCommitSha: sha }],
          connection: { connected: true, credentialConfigured: true, capabilities: ['change_request_read'] },
          ...(reported === undefined
            ? undefined
            : {
                reportedPipeline: {
                  head: sha,
                  status: reported,
                  reportedBy: { actorType: 'human', actorId: 'operator-1' }
                }
              }),
          now: toDate(refresh.observedAt)
        })

      const noPipeline = yield* refreshed({ detailed_merge_status: 'mergeable', head_pipeline: null, pipeline: null })

      expect(noPipeline.providerMetadata).toMatchObject({ mergeState: 'mergeable', checkState: 'none' })
      expect(readiness(noPipeline, 'success')).toMatchObject({ state: 'ready', reasons: [] })
      expect(readiness(noPipeline).gates.providerChecks.ready).toBe(false)
      expect(readiness(noPipeline, 'failed').gates.providerChecks.ready).toBe(false)

      const mustPass = yield* refreshed({ detailed_merge_status: 'ci_must_pass', head_pipeline: null, pipeline: null })

      expect(readiness(mustPass, 'success').gates.providerProtection.ready).toBe(false)

      // GitLab still says `can_be_merged` for a branch behind its target in a semi-linear project.
      const behind = yield* refreshed({ detailed_merge_status: 'need_rebase', merge_status: 'can_be_merged' })

      expect(behind.providerMetadata).toMatchObject({ mergeable: false, mergeState: 'need_rebase' })

      const running = yield* refreshed({
        detailed_merge_status: 'mergeable',
        head_pipeline:
          isJsonObject(recordedPull) && isJsonObject(recordedPull.head_pipeline)
            ? { ...recordedPull.head_pipeline, sha, status: 'running' }
            : null
      })

      expect(running.providerMetadata.checkState).toBe('pending')
      expect(readiness(running, 'success').gates.providerChecks.ready).toBe(false)
    })
  )

  it.effect('merges a merge request at its head', () =>
    Effect.gen(function* () {
      const { client: gitlab, sent } = client(fixtures, recorded('gitlab', 'merge'))

      expect(yield* gitlab.merge('36', head)).toMatchObject({
        status: 'merged',
        sha: '48902bf6682aaec6f7fc073c35bee3a2d62c0322'
      })
      expect(sent.find(request => request.method === 'PUT')?.body).toMatchObject({ sha: head })
    })
  )

  it.effect('comments on a merge request and lists its notes', () =>
    Effect.gen(function* () {
      const { client: writer } = client(fixtures, recorded('gitlab', 'pull-comment'))

      expect(yield* writer.comment('36', 'A comment from run 20261012113957.')).toEqual({
        id: '3997719690',
        body: 'A comment from run 20261012113957.'
      })

      const { client: reader } = client(cli, recorded('gitlab', 'pull-comments'))

      // GitLab's own notes of a review request and an assignment are not comments.
      expect((yield* reader.comments('3988')).map(comment => comment.id)).toEqual(['3937819667'])
    })
  )

  it.effect('publishes a release and reads one by tag', () =>
    Effect.gen(function* () {
      const { client: writer } = client(fixtures, recorded('gitlab', 'create-release'))

      expect(
        yield* writer.publishRelease({
          tag: 'forges-fixture-20261012113957',
          target: 'main',
          name: 'forges fixture 20261012113957: release',
          body: 'Released by run 20261012113957.'
        })
      ).toMatchObject({ body: 'Released by run 20261012113957.' })

      const { client: reader } = client(cli, recorded('gitlab', 'release-by-tag'))
      const release = yield* reader.release('v1.123.0')

      expect(release?.url).toBe('https://gitlab.com/gitlab-org/cli/-/releases/v1.123.0')
    })
  )

  it.effect('registers a webhook with only the events it names, and removes it', () =>
    Effect.gen(function* () {
      const { client: gitlab, sent } = client(fixtures, [
        ...recorded('gitlab', 'create-webhook'),
        ...recorded('gitlab', 'delete-webhook')
      ])

      const hook = yield* gitlab.createWebhook({
        url: 'https://example.com/hook',
        secret: 'hook-secret',
        nativeEvents: ['merge_requests_events']
      })

      expect(hook).toBe('91332390')
      yield* gitlab.deleteWebhook(hook)
      expect(sent[0]?.body).toEqual({
        url: 'https://example.com/hook',
        token: 'hook-secret',
        push_events: false,
        enable_ssl_verification: true,
        merge_requests_events: true
      })
      expect(sent.map(request => request.method)).toEqual(['POST', 'DELETE'])
    })
  )

  it.effect('turns events on for an existing webhook, leaving its url, its others and its secret as they are', () =>
    Effect.gen(function* () {
      const { client: gitlab, sent } = client(fixtures, [
        documented('GET', `${api}/hooks/91332390`, 200, { id: 91332390, url: 'https://old.example.com/hook' }),
        documented('PUT', `${api}/hooks/91332390`, 200, { id: 91332390 })
      ])

      yield* gitlab.subscribeWebhook('91332390', ['releases_events'])

      expect(sent).toEqual([
        { method: 'GET', url: `${api}/hooks/91332390`, body: undefined },
        {
          method: 'PUT',
          url: `${api}/hooks/91332390`,
          body: { url: 'https://old.example.com/hook', releases_events: true }
        }
      ])
    })
  )

  it.effect('reads the account a token acts as', () =>
    Effect.gen(function* () {
      const { client: gitlab } = client(cli, recorded('gitlab', 'me'))

      expect(yield* gitlab.me()).toBe('2179675')
    })
  )

  it.effect('reads a delivery as the project and thread it concerns', () =>
    Effect.gen(function* () {
      const delivery = recordedDelivery('gitlab')

      expect(
        yield* ingestDelivery(
          'gitlab',
          'gitlab.com',
          {
            eventName: recordedHeader(delivery, 'x-gitlab-event'),
            gitlabSecretToken: recordedHeader(delivery, 'x-gitlab-token')
          },
          new TextEncoder().encode(delivery.body),
          { kind: 'shared', value: delivery.secret }
        )
      ).toEqual([{ owner: 'forges-fixtures', name: 'forges-fixtures', threadKind: 'issue', number: '11' }])
    })
  )
})

describe('GitLab raw calls the forges gateway makes', () => {
  it.effect('finds the merge requests from a branch', () =>
    Effect.gen(function* () {
      const { client: gitlab, sent } = client(fixtures, [
        documented(
          'GET',
          `${api}/merge_requests?state=all&source_branch=forges-fixtures/20261012113957-1&target_branch=main&page=1`,
          200,
          [mergeRequest36]
        ),
        { ...step('pull-update'), request: { method: 'GET', url: `${api}/merge_requests/36` } }
      ])

      expect(
        (yield* gitlab.changeRequestsFrom('forges-fixtures/20261012113957-1', 'main')).map(found => found.number)
      ).toEqual(['36'])
      expect(new URL(sent[0]?.url ?? '').searchParams.get('state')).toBe('all')
    })
  )

  it.effect('creates a branch at a commit', () =>
    Effect.gen(function* () {
      const { client: gitlab, sent } = client(fixtures, [
        documented('POST', `${api}/repository/branches?branch=task-1&ref=${head}`, 201, {
          name: 'task-1',
          commit: { id: head }
        })
      ])

      expect(yield* gitlab.createBranch('task-1', head)).toEqual({ branch: 'task-1', sha: head })
      expect(new URL(sent[0]?.url ?? '').searchParams.get('ref')).toBe(head)
    })
  )

  it.effect('deletes a branch', () =>
    Effect.gen(function* () {
      const { client: gitlab, sent } = client(fixtures, [
        documented('DELETE', `${api}/repository/branches/task-1`, 204)
      ])

      yield* gitlab.deleteBranch('task-1')
      expect(sent).toEqual([expect.objectContaining({ method: 'DELETE' })])
    })
  )

  it.effect('marks a merge request draft by its title', () =>
    Effect.gen(function* () {
      const { client: gitlab, sent } = client(fixtures, [
        {
          ...step('pull-update'),
          response: { status: 200, body: { ...mergeRequest36, title: 'Draft: Task', draft: true } }
        }
      ])

      expect(yield* gitlab.setDraft({ number: '36', title: 'Task' }, true)).toBe(true)
      expect(sent[0]?.body).toMatchObject({ title: 'Draft: Task' })
    })
  )

  it.effect('reads whether the project lands merge requests through merge trains', () =>
    Effect.gen(function* () {
      const { client: gitlab } = client(fixtures, [
        documented('GET', api, 200, { id: 1, merge_trains_enabled: true }),
        // A tier without merge trains leaves the field out.
        documented('GET', api, 200, { id: 1 })
      ])

      expect(yield* gitlab.hasMergeQueue('main')).toBe(true)
      expect(yield* gitlab.hasMergeQueue('main')).toBe(false)
    })
  )

  it.effect('adds a merge request to its target’s merge train at its head and finds it there', () =>
    Effect.gen(function* () {
      const target = { number: '36', targetBranch: 'main', sourceSha: head }

      const { client: gitlab, sent } = client(fixtures, [
        documented('POST', `${api}/merge_trains/merge_requests/36`, 201, [{ id: 1, merge_request: { iid: 36 } }]),
        documented('GET', `${api}/merge_trains/main`, 200, [{ id: 1, merge_request: { iid: 36 } }])
      ])

      yield* gitlab.enqueueMerge(target)
      expect(yield* gitlab.isQueued(target)).toBe(true)
      expect(sent[0]?.body).toEqual({ sha: head })
    })
  )

  it.effect('reverts a merged merge request', () =>
    Effect.gen(function* () {
      const { client: gitlab, sent } = client(fixtures, [
        documented('POST', `${api}/merge_requests/36/revert?sha=${head}`, 201, {
          iid: 36,
          merge_commit_sha: '9'.repeat(40)
        })
      ])

      expect(yield* gitlab.revert('36', head)).toBe('9'.repeat(40))
      expect(new URL(sent[0]?.url ?? '').searchParams.get('sha')).toBe(head)
    })
  )

  it.effect('approves a merge request at a commit', () =>
    Effect.gen(function* () {
      const { client: gitlab, sent } = client(fixtures, recorded('gitlab', 'approve'))

      expect(yield* gitlab.approveAt('36', head)).toBeUndefined()
      expect(sent[0]?.body).toEqual({ sha: head })
    })
  )

  it.effect('reads who approved a merge request and whether its rules are met', () =>
    Effect.gen(function* () {
      const { client: gitlab } = client(cli, recorded('gitlab', 'pull-reviews'))

      expect(yield* gitlab.approvals('3988')).toEqual({
        approvals: [{ reviewerId: '11809982', approved: true }],
        rulesMet: true
      })
    })
  )

  it.effect('lists the groups a token is a member of', () =>
    Effect.gen(function* () {
      const { provider, sent } = replayedProvider('gitlab', [
        documented('GET', 'https://gitlab.com/api/v4/groups?min_access_level=10&page=1', 200, [
          { id: 1, full_path: 'forges-fixtures', full_name: 'forges-fixtures' }
        ])
      ])

      expect(yield* discoverGroups(provider)).toEqual([{ fullPath: 'forges-fixtures', name: 'forges-fixtures' }])
      expect(sent).toHaveLength(1)
    })
  )
})
