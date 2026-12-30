import { isJsonObject, type JsonObject } from '@kitman/core/runtime-type'
import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import { ForgeClient } from './client'
import { refreshChangeRequest } from './refresh'
import { discoverRepositories, readRepository } from './repositories'
import {
  documented,
  recorded,
  recordedDelivery,
  recordedHeader,
  replayedProvider,
  type Exchange
} from './replay.test-support'
import { concerns, ingestDelivery } from './webhooks'

const h3 = { owner: 'h3js', name: 'h3', id: '313641207' }

const fixtures = { owner: 'forges-fixtures', name: 'forges-fixtures', id: '1411702196' }

const api = 'https://api.github.com/repos/forges-fixtures/forges-fixtures'

const head = '7e423f725601d2184b772243d32c0b65c4f5e322'

const base = '6c1cfa7b4e7847ef986e2d1c4038ff2679440f58'

function client(repository: typeof h3, exchanges: readonly Exchange[], installation = true) {
  const replayed = replayedProvider('github', exchanges, installation)

  return { ...replayed, client: new ForgeClient(replayed.provider, repository) }
}

const step = (name: string, index = 0) => {
  const exchange = recorded('github', name)[index]

  if (exchange === undefined) throw new Error(`${name} has no exchange ${index}`)

  return exchange
}

const pullRequest136 = step('pull-update').response.body ?? null

describe('GitHub through the forges gateway', () => {
  it.effect('reads the commit a tag points at, through an annotated tag, and no commit for a missing one', () =>
    Effect.gen(function* () {
      const { client: github, unused } = client(
        fixtures,
        [
          documented('GET', `${api}/git/ref/tags/v1.2.0`, 200, {
            ref: 'refs/tags/v1.2.0',
            object: { sha: 'a'.repeat(40), type: 'tag' }
          }),
          documented('GET', `${api}/git/tags/${'a'.repeat(40)}`, 200, { object: { sha: head, type: 'commit' } }),
          documented('GET', `${api}/git/ref/tags/v1.3.0`, 200, {
            ref: 'refs/tags/v1.3.0',
            object: { sha: base, type: 'commit' }
          }),
          documented('GET', `${api}/git/ref/tags/v9.9.9`, 404, { message: 'Not Found' })
        ],
        false
      )

      expect(yield* github.tagHead('v1.2.0')).toBe(head)
      expect(yield* github.tagHead('v1.3.0')).toBe(base)
      expect(yield* github.tagHead('v9.9.9')).toBeNull()
      expect(unused).toEqual([])
    })
  )

  it.effect("runs a tag's newest workflow run again in full, and nothing for a tag with no run", () =>
    Effect.gen(function* () {
      const { client: github, unused } = client(
        fixtures,
        [
          documented('GET', `${api}/actions/runs?branch=v1.3.2&per_page=1`, 200, {
            total_count: 1,
            workflow_runs: [{ id: 901, head_sha: base, head_branch: 'v1.3.2', status: 'completed' }]
          }),
          documented('POST', `${api}/actions/runs/901/rerun`, 201, {}),
          documented('GET', `${api}/actions/runs?branch=v0.0.1&per_page=1`, 200, { total_count: 0, workflow_runs: [] })
        ],
        false
      )

      expect(yield* github.runAgainAt('v1.3.2')).toEqual({ head: base, pipelines: 1 })
      expect(yield* github.runAgainAt('v0.0.1')).toEqual({ head: '', pipelines: 0 })
      expect(unused).toEqual([])
    })
  )

  it.effect('comments on lines of a pull request in one review', () =>
    Effect.gen(function* () {
      const {
        client: github,
        sent,
        unused
      } = client(
        fixtures,
        [documented('POST', `${api}/pulls/136/reviews`, 200, { id: 1, state: 'COMMENTED', commit_id: head })],
        false
      )

      yield* github.anchorComments('136', [{ path: 'src/refunds.ts', line: 41, body: 'Floating point' }])

      expect(sent.map(request => [request.method, request.body])).toEqual([
        [
          'POST',
          {
            event: 'COMMENT',
            comments: [{ path: 'src/refunds.ts', line: 41, body: 'Floating point', side: 'RIGHT' }]
          }
        ]
      ])
      expect(unused).toEqual([])
    })
  )

  it.effect("lists a bot's open pull requests, each read again for the head the issues listing leaves out", () =>
    Effect.gen(function* () {
      const pull = isJsonObject(pullRequest136) ? pullRequest136 : {}

      // GitHub's issues listing, as it documents a pull request in it: no branches, only a pull_request link.
      const listed = {
        id: pull.id ?? null,
        number: pull.number ?? null,
        title: pull.title ?? null,
        body: pull.body ?? null,
        html_url: pull.html_url ?? null,
        state: 'open',
        user: { login: 'renovate-bot' },
        labels: [],
        created_at: pull.created_at ?? null,
        updated_at: pull.updated_at ?? null,
        pull_request: { url: pull.url ?? null, html_url: pull.html_url ?? null }
      }

      const { client: github, unused } = client(
        fixtures,
        [
          documented('GET', `${api}/issues?state=open&creator=renovate-bot&sort=created&direction=desc`, 200, [listed]),
          documented('GET', `${api}/pulls/136`, 200, pull)
        ],
        false
      )

      expect(yield* github.openChangeRequestsBy('renovate-bot')).toMatchObject([
        { number: '136', author: 'renovate-bot', sourceBranch: expect.any(String), sourceSha: head }
      ])
      expect(unused).toEqual([])
    })
  )

  it.effect('reads a repository', () =>
    Effect.gen(function* () {
      const { client: github } = client(h3, recorded('github', 'repo'))

      expect(yield* github.repository()).toEqual({
        id: '313641207',
        owner: 'h3js',
        name: 'h3',
        defaultBranch: 'main',
        url: 'https://github.com/h3js/h3',
        archived: false,
        writeAccess: false
      })
    })
  )

  it.effect('lists the repositories an installation reaches', () =>
    Effect.gen(function* () {
      const { provider } = replayedProvider('github', recorded('github', 'own-repos'), true)

      expect(yield* discoverRepositories(provider, 'github.com')).toEqual({
        items: [
          {
            providerRepositoryId: '1411702196',
            provider: 'github',
            host: 'github.com',
            owner: 'forges-fixtures',
            name: 'forges-fixtures',
            fullPath: 'forges-fixtures/forges-fixtures',
            repositoryUrl: 'https://github.com/forges-fixtures/forges-fixtures',
            defaultTargetBranch: 'main'
          }
        ]
      })
    })
  )

  it.effect('reads a repository by its full path', () =>
    Effect.gen(function* () {
      const { provider } = replayedProvider('github', recorded('github', 'repo'))

      const read = yield* readRepository(provider, 'github.com', 'h3js/h3')

      expect(read.repository).toMatchObject({ providerRepositoryId: '313641207', fullPath: 'h3js/h3' })
    })
  )

  it.effect('reads a text file at a ref', () =>
    Effect.gen(function* () {
      const readme = step('readme')

      const { client: github } = client(h3, [
        { ...readme, request: { ...readme.request, url: `${readme.request.url}?ref=main` } }
      ])

      expect(yield* github.textFile('README.md', 'main')).toMatch(/^# H3/)
    })
  )

  it.effect('reads the commit a branch points at', () =>
    Effect.gen(function* () {
      const { client: github } = client(h3, [step('branch-rules', 0)])

      expect(yield* github.branch('main')).toBe('f0e17808ac2439b6434bb10609a961067f4d555b')
    })
  )

  it.effect('reads the parents of a commit', () =>
    Effect.gen(function* () {
      const { client: github } = client(h3, recorded('github', 'commit'))

      expect(yield* github.commitParents('adbc974043a83820a5ae388265b5ee1465926561')).toEqual([
        'e5788bb16d62ac64e5fa13b14862ed719f768d04'
      ])
    })
  )

  it.effect('compares commits to prove ancestry', () =>
    Effect.gen(function* () {
      const { client: github } = client(h3, recorded('github', 'compare'))

      expect(yield* github.isAncestor('main', 'adbc974043a83820a5ae388265b5ee1465926561')).toBe(false)
    })
  )

  it.effect('reads a ChangeRequest in Kitman terms', () =>
    Effect.gen(function* () {
      const { client: github } = client(h3, recorded('github', 'pull'))

      expect(yield* github.changeRequest('1000')).toMatchObject({
        number: '1000',
        title: 'chore: include `node_modules` in `.prettierignore`',
        state: 'closed',
        draft: false,
        sourceBranch: 'chore/update-prettierignore',
        targetBranch: 'main',
        sourceSha: 'adbc974043a83820a5ae388265b5ee1465926561',
        targetSha: 'e5788bb16d62ac64e5fa13b14862ed719f768d04',
        sourceRepositoryId: '812599578',
        nodeId: 'PR_kwDOErHI986Qx98s',
        url: 'https://github.com/h3js/h3/pull/1000',
        reviewers: [{ login: 'user-2', team: false }]
      })
    })
  )

  it.effect('opens a ChangeRequest', () =>
    Effect.gen(function* () {
      const { client: github, sent } = client(fixtures, recorded('github', 'create-pull'))

      expect(
        yield* github.openChangeRequest({
          sourceBranch: 'forges-fixtures/20261017151345-1',
          targetBranch: 'main',
          title: 'forges fixture 20261017151345: pull 1',
          body: 'Opened by run 20261017151345.'
        })
      ).toMatchObject({
        number: '136',
        state: 'opened',
        sourceSha: head,
        targetSha: base,
        sourceRepositoryId: '1411702196',
        url: 'https://github.com/forges-fixtures/forges-fixtures/pull/136'
      })
      expect(sent[0]).toMatchObject({
        method: 'POST',
        body: { head: 'forges-fixtures/20261017151345-1', base: 'main' }
      })
    })
  )

  it.effect('updates a ChangeRequest title and description', () =>
    Effect.gen(function* () {
      const { client: github } = client(fixtures, recorded('github', 'pull-update'))

      expect(
        yield* github.updateChangeRequest('136', {
          title: 'forges fixture 20261017151345: pull, edited',
          body: 'Edited by run 20261017151345.'
        })
      ).toMatchObject({
        number: '136',
        title: 'forges fixture 20261017151345: pull, edited',
        body: 'Edited by run 20261017151345.'
      })
    })
  )

  it.effect('closes a ChangeRequest', () =>
    Effect.gen(function* () {
      const { client: github } = client(fixtures, recorded('github', 'pull-close'))

      expect(yield* github.updateChangeRequest('138', { state: 'closed' })).toMatchObject({
        number: '138',
        state: 'closed'
      })
    })
  )

  it.effect('requests review', () =>
    Effect.gen(function* () {
      const { client: github, sent } = client(fixtures, recorded('github', 'request-review'))

      yield* github.requestReview('136', ['user-7'], [])
      expect(sent).toEqual([expect.objectContaining({ method: 'POST', body: { reviewers: ['user-7'] } })])
    })
  )

  it.effect('reads review threads with their comments', () =>
    Effect.gen(function* () {
      const { client: github } = client(fixtures, recorded('github', 'review-threads'))

      expect(yield* github.reviewComments('136')).toContainEqual(
        expect.objectContaining({
          id: '4303196077',
          body: 'A line comment from run 20261017151345.',
          threadId: 'PRRT_kwDOVCTdtM6thYOE'
        })
      )
    })
  )

  it.effect('replies to a review comment', () =>
    Effect.gen(function* () {
      const { client: github, sent } = client(fixtures, recorded('github', 'reply-to-review-comment'))

      expect(
        yield* github.replyToReviewComment(
          '136',
          { id: '4303196077', body: 'A line comment from run 20261017151345.', threadId: 'PRRT_kwDOVCTdtM6thYOE' },
          'A reply from run 20261017151345.'
        )
      ).toMatchObject({ id: '4303196436', body: 'A reply from run 20261017151345.' })
      expect(sent.at(-1)).toMatchObject({ method: 'POST', url: `${api}/pulls/136/comments/4303196077/replies` })
    })
  )

  it.effect('reads the checks on a commit', () =>
    Effect.gen(function* () {
      const { client: github } = client(h3, recorded('github', 'checks'))

      expect(yield* github.checks('adbc974043a83820a5ae388265b5ee1465926561')).toEqual([])
    })
  )

  it.effect('publishes a check run with its marker, title and summary', () =>
    Effect.gen(function* () {
      const { client: github, sent } = client(fixtures, [
        documented('POST', `${api}/check-runs`, 201, {
          id: 4201,
          name: 'Kitman verification',
          head_sha: head,
          external_id: 'marker-1',
          status: 'completed',
          conclusion: 'success'
        })
      ])

      expect(
        yield* github.reportCheck(head, {
          name: 'Kitman verification',
          state: 'success',
          status: 'completed',
          conclusion: 'success',
          title: 'Verification passed',
          summary: 'All declared commands passed.',
          externalId: 'marker-1'
        })
      ).toEqual({
        id: '4201',
        name: 'Kitman verification',
        state: 'success',
        stateRaw: 'completed',
        sha: head,
        externalId: 'marker-1'
      })
      expect(sent[0]?.body).toEqual({
        name: 'Kitman verification',
        head_sha: head,
        external_id: 'marker-1',
        status: 'completed',
        conclusion: 'success',
        output: { title: 'Verification passed', summary: 'All declared commands passed.' }
      })
    })
  )

  it.effect('refreshes a ChangeRequest with its checks, reviews and mergeability', () =>
    Effect.gen(function* () {
      const { client: github } = client(h3, [
        ...recorded('github', 'pull'),
        ...recorded('github', 'pull-reviews'),
        ...recorded('github', 'branch-rules')
      ])

      expect(yield* refreshChangeRequest(github, '1000')).toMatchObject({
        title: 'chore: include `node_modules` in `.prettierignore`',
        sourceBranch: 'chore/update-prettierignore',
        targetBranch: 'main',
        status: 'closed',
        draft: false,
        providerMetadata: {
          headCommitSha: 'adbc974043a83820a5ae388265b5ee1465926561',
          baseCommitSha: 'e5788bb16d62ac64e5fa13b14862ed719f768d04',
          mergeable: true,
          mergeState: 'protection_missing',
          checkState: 'pending',
          reviewState: 'pending'
        }
      })
    })
  )

  it.effect('refreshes a merged ChangeRequest with the commit its merge left on the target, however it merged', () =>
    Effect.gen(function* () {
      const refreshedAs = (pull: JsonObject) => {
        const exchanges = recorded('github', 'pull').map(exchange =>
          exchange.request.url.endsWith('/pulls/1000') && isJsonObject(exchange.response.body)
            ? { ...exchange, response: { ...exchange.response, body: { ...exchange.response.body, ...pull } } }
            : exchange
        )

        const { client: github } = client(h3, [
          ...exchanges,
          ...recorded('github', 'pull-reviews'),
          ...recorded('github', 'branch-rules')
        ])

        return Effect.map(refreshChangeRequest(github, '1000'), refresh => refresh.mergeRevision)
      }

      const recordedHead = 'adbc974043a83820a5ae388265b5ee1465926561'

      // A merge commit, a squash commit and a rebase's last commit are each what GitHub names as its merge commit.
      for (const revision of ['1'.repeat(40), '2'.repeat(40), '3'.repeat(40)])
        expect(yield* refreshedAs({ merged: true, merge_commit_sha: revision })).toBe(revision)
      expect(yield* refreshedAs({ merged: true, merge_commit_sha: recordedHead })).toBe(recordedHead)
      // Its head is not on the target after a squash, so a merge naming no commit is left unknown.
      expect(yield* refreshedAs({ merged: true, merge_commit_sha: null })).toBeUndefined()
      // The recorded pull request closed unmerged, naming only a test merge commit.
      expect(yield* refreshedAs({})).toBeUndefined()
    })
  )

  it.effect('merges a ChangeRequest at its head', () =>
    Effect.gen(function* () {
      const { client: github, sent } = client(fixtures, recorded('github', 'merge'))

      expect(yield* github.merge('136', head)).toMatchObject({
        status: 'merged',
        sha: '87b6aef5115817da4da906181c189e82b94eff92'
      })
      expect(sent[0]).toMatchObject({ method: 'PUT', body: { merge_method: 'merge' } })
    })
  )

  it.effect('comments on a ChangeRequest and lists its comments', () =>
    Effect.gen(function* () {
      const { client: writer } = client(fixtures, recorded('github', 'pull-comment'))

      expect(yield* writer.comment('136', 'A comment from run 20261017151345.')).toEqual({
        id: '6235574286',
        body: 'A comment from run 20261017151345.'
      })

      const { client: reader } = client(h3, recorded('github', 'pull-comments'))

      expect((yield* reader.comments('1000')).map(comment => comment.id)).toEqual([
        '2766307610',
        '2770320484',
        '2774151897'
      ])
    })
  )

  it.effect('publishes a release and reads one by tag', () =>
    Effect.gen(function* () {
      const { client: writer } = client(fixtures, recorded('github', 'create-release'))

      expect(
        yield* writer.publishRelease({
          tag: 'forges-fixture-20261017151345',
          target: 'main',
          name: 'forges fixture 20261017151345: release',
          body: 'Released by run 20261017151345.'
        })
      ).toMatchObject({
        body: 'Released by run 20261017151345.',
        url: 'https://github.com/forges-fixtures/forges-fixtures/releases/tag/forges-fixture-20261017151345'
      })

      const { client: reader } = client(h3, recorded('github', 'release-by-tag'))
      const release = yield* reader.release('v2.0.5')

      expect(release).toMatchObject({ url: 'https://github.com/h3js/h3/releases/tag/v2.0.5' })
    })
  )

  it.effect('registers and removes a webhook', () =>
    Effect.gen(function* () {
      const { client: github, sent } = client(fixtures, [
        ...recorded('github', 'create-webhook'),
        ...recorded('github', 'delete-webhook')
      ])

      const hook = yield* github.createWebhook({
        url: 'https://example.com/hook',
        secret: 'hook-secret',
        nativeEvents: ['issue_comment']
      })

      expect(hook).toBe('699550500')
      yield* github.deleteWebhook(hook)
      expect(sent[0]?.body).toMatchObject({ events: ['issue_comment'], config: { url: 'https://example.com/hook' } })
      expect(sent.map(request => request.method)).toEqual(['POST', 'DELETE'])
    })
  )

  it.effect('reads each reviewer’s latest review', () =>
    Effect.gen(function* () {
      const { client: github } = client(fixtures, recorded('github', 'reply-to-review-comment').slice(0, 3))

      expect(yield* github.approvals('136')).toEqual({
        approvals: [{ reviewerId: '28706372', approved: false, commitSha: head }]
      })
    })
  )

  it.effect('reads the account a token acts as', () =>
    Effect.gen(function* () {
      const { client: github } = client(h3, recorded('github', 'me'), false)

      expect(yield* github.me()).toBe('28706372')
    })
  )

  it.effect('reads a delivery as the repository and thread it concerns', () =>
    Effect.gen(function* () {
      const delivery = recordedDelivery('github')

      const subjects = yield* ingestDelivery(
        'github',
        'github.com',
        {
          eventName: recordedHeader(delivery, 'x-github-event'),
          deliveryId: recordedHeader(delivery, 'x-github-delivery'),
          signatureSha256: recordedHeader(delivery, 'x-hub-signature-256')
        },
        new TextEncoder().encode(delivery.body),
        { kind: 'shared', value: delivery.secret }
      )

      expect(subjects).toEqual([
        { owner: 'forges-fixtures', name: 'forges-fixtures', threadKind: 'issue', number: '140' }
      ])
      expect(concerns(subjects, { owner: 'forges-fixtures', name: 'forges-fixtures', number: '140' })).toBe(false)
    })
  )
})

describe('GitHub raw calls the forges gateway makes', () => {
  it.effect('creates a branch at a commit', () =>
    Effect.gen(function* () {
      const { client: github, sent } = client(fixtures, [step('commit-files-to-a-new-branch', 2)])

      expect(yield* github.createBranch('forges-fixtures/20261017151345-files', base)).toEqual({
        branch: 'forges-fixtures/20261017151345-files',
        sha: base
      })
      expect(sent[0]?.body).toEqual({ ref: 'refs/heads/forges-fixtures/20261017151345-files', sha: base })
    })
  )

  it.effect('finds the ChangeRequests from a branch', () =>
    Effect.gen(function* () {
      const { client: github, sent } = client(fixtures, [
        documented(
          'GET',
          `${api}/pulls?state=all&head=forges-fixtures:forges-fixtures/20261017151345-1&base=main&page=1`,
          200,
          [pullRequest136]
        ),
        ...recorded('github', 'pull-update').map(exchange => ({
          ...exchange,
          request: { method: 'GET', url: `${api}/pulls/136` }
        })),
        documented('GET', `${api}/commits/${head}/check-runs`, 200, { total_count: 0, check_runs: [] }),
        documented('GET', `${api}/commits/${head}/status`, 200, { state: 'pending', statuses: [] })
      ])

      expect(
        (yield* github.changeRequestsFrom('forges-fixtures/20261017151345-1', 'main')).map(found => found.number)
      ).toEqual(['136'])
      expect(new URL(sent[0]?.url ?? '').searchParams.get('head')).toBe(
        'forges-fixtures:forges-fixtures/20261017151345-1'
      )
    })
  )

  it.effect('fails a pipeline read GitHub only half answered, rather than calling its unseen check runs green', () =>
    Effect.gen(function* () {
      const halfAnswered = () => [
        ...recorded('github', 'pull-update').map(exchange => ({
          ...exchange,
          request: { method: 'GET', url: `${api}/pulls/136` }
        })),
        documented('GET', `${api}/commits/${head}/check-runs`, 403, {
          message: 'Resource not accessible by integration'
        }),
        documented('GET', `${api}/commits/${head}/status`, 200, {
          state: 'success',
          statuses: [{ id: 1, context: 'legacy', state: 'success', sha: head }]
        })
      ]

      const { client: github } = client(fixtures, [...halfAnswered(), ...halfAnswered()])

      expect(yield* Effect.flip(github.pipeline('136', head))).toMatchObject({ code: 'GITHUB_CHECKS_INCOMPLETE' })
      expect(yield* Effect.flip(github.rerunFailed('136', head))).toMatchObject({ code: 'GITHUB_CHECKS_INCOMPLETE' })
    })
  )

  it.effect('names the permission GitHub says the connection lacks when it refuses a rerun, and only then', () =>
    Effect.gen(function* () {
      const rerunAnswered = (message: string, headers: Record<string, string> = {}) => {
        const refusal = documented('POST', `${api}/actions/runs/901/rerun-failed-jobs`, 403, { message })

        return client(fixtures, [
          ...recorded('github', 'pull-update').map(exchange => ({
            ...exchange,
            request: { method: 'GET', url: `${api}/pulls/136` }
          })),
          documented('GET', `${api}/commits/${head}/check-runs`, 200, {
            total_count: 1,
            check_runs: [
              {
                id: 12,
                name: 'test',
                head_sha: head,
                status: 'completed',
                conclusion: 'failure',
                html_url: 'https://github.com/forges-fixtures/forges-fixtures/actions/runs/901/job/12'
              }
            ]
          }),
          documented('GET', `${api}/commits/${head}/status`, 200, { state: 'pending', statuses: [] }),
          { ...refusal, response: { ...refusal.response, headers } }
        ]).client.rerunFailed('136', head)
      }

      const needsActions = { 'x-accepted-github-permissions': 'actions=write' }

      expect(yield* Effect.flip(rerunAnswered('Resource not accessible by integration', needsActions))).toMatchObject({
        code: 'GITHUB_HTTP_403',
        message: expect.stringContaining("Kitman's connection lacks the permission actions=write")
      })

      expect(
        yield* Effect.flip(
          rerunAnswered('Must have admin rights', { 'x-accepted-oauth-scopes': 'repo', 'x-oauth-scopes': 'read:user' })
        )
      ).toMatchObject({
        code: 'GITHUB_HTTP_403',
        message: expect.stringContaining("Kitman's connection lacks the scope repo")
      })

      const running = yield* Effect.flip(rerunAnswered('This workflow is already running', needsActions))

      expect(running).toMatchObject({ code: 'GITHUB_RUN_IN_PROGRESS' })
      expect(running.message).not.toContain('permission')

      // GitHub answers a used-up budget with 403 too, which passes on its own.
      expect(
        yield* Effect.flip(
          rerunAnswered('API rate limit exceeded', { 'x-ratelimit-limit': '5000', 'x-ratelimit-remaining': '0' })
        )
      ).toMatchObject({ code: 'GITHUB_HTTP_429' })
    })
  )

  it.effect('fast-forwards a branch without forcing it', () =>
    Effect.gen(function* () {
      const { client: github, sent } = client(fixtures, [
        documented('PATCH', `${api}/git/refs/heads%2Ftask-1`, 200, {
          ref: 'refs/heads/task-1',
          object: { sha: head, type: 'commit' }
        })
      ])

      expect(yield* github.moveBranch('task-1', head)).toEqual({ branch: 'task-1', sha: head })
      expect(sent[0]?.body).toEqual({ sha: head, force: false })
    })
  )

  it.effect('deletes a branch', () =>
    Effect.gen(function* () {
      const { client: github, sent } = client(fixtures, [documented('DELETE', `${api}/git/refs/heads%2Ftask-1`, 204)])

      yield* github.deleteBranch('task-1')
      expect(sent).toEqual([expect.objectContaining({ method: 'DELETE' })])
    })
  )

  it.effect('marks a ChangeRequest draft by its node', () =>
    Effect.gen(function* () {
      const { client: github, sent } = client(fixtures, [
        documented('POST', 'https://api.github.com/graphql', 200, {
          data: { convertPullRequestToDraft: { pullRequest: { id: 'PR_kwDOVCTdtM8AAAABJCMFHg', isDraft: true } } }
        })
      ])

      expect(yield* github.setDraft({ number: '136', nodeId: 'PR_kwDOVCTdtM8AAAABJCMFHg', title: 'Task' }, true)).toBe(
        true
      )
      expect(sent[0]?.body).toMatchObject({ variables: { pullRequestId: 'PR_kwDOVCTdtM8AAAABJCMFHg' } })
    })
  )

  it.effect('retargets a ChangeRequest', () =>
    Effect.gen(function* () {
      const { client: github, sent } = client(fixtures, [step('pull-update')])

      yield* github.retarget('136', 'main')
      expect(sent[0]).toMatchObject({ method: 'PATCH', url: `${api}/pulls/136`, body: { base: 'main' } })
    })
  )

  it.effect('reads whether a branch has a merge queue', () =>
    Effect.gen(function* () {
      const queue = (mergeQueue: { readonly id: string } | null) =>
        documented('POST', 'https://api.github.com/graphql', 200, { data: { repository: { mergeQueue } } })

      const { client: github, sent } = client(fixtures, [queue({ id: 'MQ_1' }), queue(null)])

      expect(yield* github.hasMergeQueue('main')).toBe(true)
      expect(yield* github.hasMergeQueue('release/1.x')).toBe(false)
      expect(sent[0]?.body).toMatchObject({ variables: { branch: 'main' } })
    })
  )

  it.effect('enqueues a ChangeRequest at its head and finds it queued', () =>
    Effect.gen(function* () {
      const target = { number: '136', nodeId: 'PR_kwDOVCTdtM8AAAABJCMFHg', targetBranch: 'main', sourceSha: head }

      const { client: github, sent } = client(fixtures, [
        documented('POST', 'https://api.github.com/graphql', 200, {
          data: { enqueuePullRequest: { mergeQueueEntry: { id: 'MQE_1' } } }
        }),
        documented('POST', 'https://api.github.com/graphql', 200, {
          data: { node: { id: 'PR_kwDOVCTdtM8AAAABJCMFHg', mergeQueueEntry: { id: 'MQE_1' } } }
        })
      ])

      yield* github.enqueueMerge(target)
      expect(yield* github.isQueued(target)).toBe(true)
      expect(sent[0]?.body).toMatchObject({ variables: { expectedHeadOid: head } })
    })
  )

  it.effect('takes a ChangeRequest out of the merge queue and reads the order of what is in it', () =>
    Effect.gen(function* () {
      const target = { number: '136', nodeId: 'PR_kwDOVCTdtM8AAAABJCMFHg', targetBranch: 'main', sourceSha: head }

      const order = (mergeQueue: Exclude<Parameters<typeof documented>[3], undefined>) =>
        documented('POST', 'https://api.github.com/graphql', 200, { data: { repository: { mergeQueue } } })

      const { client: github, sent } = client(fixtures, [
        documented('POST', 'https://api.github.com/graphql', 200, {
          data: { dequeuePullRequest: { mergeQueueEntry: { id: 'MQE_1' } } }
        }),
        order({
          entries: {
            nodes: [
              { position: 2, pullRequest: { number: 136 } },
              { position: 1, pullRequest: { number: 135 } }
            ]
          }
        }),
        order(null)
      ])

      yield* github.dequeueMerge(target)
      expect(sent[0]?.body).toMatchObject({ variables: { pullRequestId: target.nodeId } })
      expect(yield* github.queueOrder('main')).toEqual(['135', '136'])
      expect(yield* github.queueOrder('release/1.x')).toBeUndefined()
    })
  )

  it.effect('reads the rulesets that apply to a repository', () =>
    Effect.gen(function* () {
      const ruleset = {
        id: 7,
        name: 'main',
        target: 'branch',
        enforcement: 'active',
        conditions: { ref_name: { include: ['~DEFAULT_BRANCH'], exclude: [] } },
        rules: [{ type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'ci' }] } }]
      }

      const { client: github, sent } = client(fixtures, [
        documented('GET', `${api}/rulesets?includes_parents=true&page=1`, 200, [ruleset])
      ])

      expect(yield* github.rulesets()).toEqual([
        { ...ruleset, conditions: { ref_name: { include: ['~DEFAULT_BRANCH'] } } }
      ])
      expect(new URL(sent[0]?.url ?? '').searchParams.get('includes_parents')).toBe('true')
    })
  )

  it.effect('approves a ChangeRequest at a commit', () =>
    Effect.gen(function* () {
      const { client: github, sent } = client(fixtures, recorded('github', 'approve'))

      expect(yield* github.approveAt('136', head)).toEqual({ reviewerId: '28706372', approved: true, commitSha: head })
      expect(sent[0]?.body).toEqual({ event: 'APPROVE', commit_id: head })
    })
  )
})
