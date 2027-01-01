import { ForgeLostResponseError, type MergeQueueState } from '@kitman/application'
import { GitHubDeliveryCertificationFixtures, canonicalSha256 } from '@kitman/core'
import { encodeJsonStringSync, decodeJsonStringSync } from '@kitman/core/json'
import { isJsonObject, isString, type JsonObject, type JsonValue } from '@kitman/core/runtime-type'
import { withCommentMarker } from 'forges/helpers'
import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import {
  behindOn,
  checksOn,
  checksRequiredOn,
  dequeueOn,
  enqueueOn,
  mergeOn,
  mergeQueueOn,
  pipelineOn,
  requiredChecksOn
} from '../services/forge-writes.service'
import { ForgeClient } from './client'
import { DeliveryForge } from './forge'
import { forgeProvider } from './provider'
import { recordedRefusal } from './replay.test-support'

const A = 'a'.repeat(40)

const B = 'b'.repeat(40)

const C = 'c'.repeat(40)

const D = 'd'.repeat(40)

interface Sent {
  readonly method: string
  readonly url: URL
  readonly headers: Headers
  readonly redirect: RequestRedirect | undefined
  readonly body: JsonObject
}

/** What the fake GitHub answers: a value is sent as JSON, a `Response` as is, and `undefined` falls through. */
type Answer = JsonValue | Response | undefined

function response(body: JsonValue, status = 200, headers: Record<string, string> = {}) {
  return new Response(encodeJsonStringSync(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers }
  })
}

function pullRequest(overrides: JsonObject = {}) {
  return {
    number: 7,
    state: 'open',
    title: '[kitman-effect:marker-1] Task',
    head: { ref: 'task-1', sha: B, repo: { id: 42, full_name: 'group/kitman' } },
    base: { ref: 'main', sha: A, repo: { id: 42, full_name: 'group/kitman' } },
    ...overrides
  }
}

const text = (value: JsonValue | undefined) => (isString(value) ? value : '')

const pinned = {
  number: '7',
  sourceBranch: 'task-1',
  targetBranch: 'main',
  sourceSha: B,
  targetSha: A,
  effectMarker: 'marker-1'
}

/**
 * A `DeliveryForge` over a fake GitHub Enterprise Server. The checks `forges` reads with every pull request
 * answer empty unless `answer` says otherwise.
 */
function github(
  answer: (request: Sent) => Answer,
  options: {
    readonly installation?: boolean
    readonly host?: string
    readonly id?: string
    readonly owner?: string
    readonly name?: string
  } = {}
) {
  const sent: Sent[] = []

  const fetch = (url: string, init?: RequestInit) =>
    Promise.try(() => {
      const text = isString(init?.body) ? init.body : ''
      const parsed = text.length === 0 ? undefined : decodeJsonStringSync(text)

      const request: Sent = {
        method: (init?.method ?? 'GET').toUpperCase(),
        url: new URL(url),
        headers: new Headers(init?.headers),
        redirect: init?.redirect,
        body: isJsonObject(parsed) ? parsed : {}
      }

      sent.push(request)
      const answered = answer(request)

      if (answered instanceof Response) return answered

      if (answered !== undefined) return response(answered)

      if (request.url.pathname.endsWith('/check-runs')) return response({ total_count: 0, check_runs: [] })

      if (request.url.pathname.endsWith('/status')) return response({ state: 'pending', statuses: [] })

      return response({ message: `Unexpected ${request.method} ${request.url.pathname}` }, 501)
    })

  const provider = forgeProvider(
    {
      forge: 'github',
      host: options.host ?? 'github.example.test',
      token: 'secret',
      installation: options.installation ?? true
    },
    fetch
  )

  const client = new ForgeClient(provider, {
    owner: options.owner ?? 'group',
    name: options.name ?? 'kitman',
    id: options.id ?? '42'
  })

  return { forge: new DeliveryForge(client, '9'), client, sent }
}

const ends = (request: Sent, suffix: string) => request.url.pathname.endsWith(suffix)

describe('DeliveryForge on GitHub', () => {
  it.effect('reads each run of a check on a commit with its app, and a cancelled one apart from a failed one', () =>
    Effect.gen(function* () {
      const checkRun = (id: number, status: string, conclusion: string | null) => ({
        id,
        name: 'platform',
        head_sha: B,
        app: { slug: 'github-actions' },
        status,
        conclusion
      })

      const { client } = github(request =>
        ends(request, '/check-runs')
          ? {
              total_count: 4,
              check_runs: [
                checkRun(4, 'in_progress', null),
                checkRun(3, 'completed', 'cancelled'),
                checkRun(2, 'completed', 'failure'),
                checkRun(1, 'completed', 'success')
              ]
            }
          : ends(request, '/status')
            ? { state: 'success', statuses: [{ id: 5, context: 'legacy', state: 'success' }] }
            : undefined
      )

      const platform = { name: 'platform', app: 'github-actions' }

      expect(yield* checksOn(client, B)).toEqual([
        { ...platform, status: 'running' },
        { ...platform, status: 'canceled' },
        { ...platform, status: 'failed' },
        { ...platform, status: 'success' },
        { name: 'legacy', status: 'success' }
      ])
    })
  )

  it.effect("reads the repository's own id when Kitman only knows its path", () =>
    Effect.gen(function* () {
      const { forge } = github(() => ({ id: 1296269, default_branch: 'main', full_name: 'acme/kitman' }), {
        owner: 'acme',
        name: 'kitman'
      })

      expect(yield* forge.repositoryId()).toBe('1296269')
    })
  )

  it.effect('uses declared GitHub.com and GHES API bases independently', () =>
    Effect.gen(function* () {
      for (const fixture of GitHubDeliveryCertificationFixtures) {
        const { forge, sent } = github(
          () => ({
            id: fixture.repositoryId,
            default_branch: 'main',
            full_name: `${fixture.owner}/${fixture.repositoryName}`
          }),
          {
            host: fixture.host,
            id: fixture.repositoryId,
            owner: fixture.owner,
            name: fixture.repositoryName
          }
        )

        expect(yield* forge.readRepository()).toEqual({ repositoryId: fixture.repositoryId, defaultBranch: 'main' })
        const request = sent[0]
        expect(request?.url.origin).toBe(new URL(fixture.apiBaseUrl).origin)
        expect(request?.headers.get('authorization')).toBe('Bearer secret')
        expect(request?.headers.get('x-github-api-version')).toBe(fixture.apiVersion)
        expect(request?.redirect).toBe('error')
      }
    })
  )

  it.effect('pins branch creation to the exact base SHA and converts a lost response to unknown', () =>
    Effect.gen(function* () {
      const { forge, sent } = github(() => {
        throw new TypeError('socket closed after write')
      })

      expect(yield* Effect.flip(forge.createBranch('kitman/epic-1/task-1', A))).toBeInstanceOf(ForgeLostResponseError)
      expect(sent[0]).toMatchObject({ method: 'POST', body: { ref: 'refs/heads/kitman/epic-1/task-1', sha: A } })
    })
  )

  it.effect('rejects a branch response that does not land on the pinned base SHA', () =>
    Effect.gen(function* () {
      const { forge } = github(() => ({ ref: 'refs/heads/task-1', object: { sha: C } }))

      expect(yield* Effect.flip(forge.createBranch('task-1', A))).toMatchObject({ code: 'TARGET_SHA_MISMATCH' })
    })
  )

  it.effect('updates a branch only from its exact expected head', () =>
    Effect.gen(function* () {
      let updated = false

      const { forge, sent } = github(request => {
        if (request.method === 'PATCH') {
          updated = true

          return { ref: 'refs/heads/kitman/epic-1', object: { sha: B } }
        }

        if (ends(request, '/branches/kitman%2Fepic-1')) return { commit: { sha: updated ? B : A } }

        if (ends(request, `/commits/${B}`)) return { sha: B, commit: { message: 'Commit' }, parents: [{ sha: A }] }

        return undefined
      })

      expect(yield* forge.moveBranch('kitman/epic-1', A, B)).toBe(B)
      expect(sent.find(request => request.method === 'PATCH')?.body).toEqual({ sha: B, force: false })
    })
  )

  it.effect('requires a post-write parent proof for branch updates', () =>
    Effect.gen(function* () {
      let updated = false

      const { forge } = github(request => {
        if (request.method === 'PATCH') {
          updated = true

          return { ref: 'refs/heads/kitman/epic-1', object: { sha: B } }
        }

        if (ends(request, '/branches/kitman%2Fepic-1')) return { commit: { sha: updated ? B : A } }

        if (ends(request, `/commits/${B}`)) return { sha: B, commit: { message: 'Commit' }, parents: [{ sha: C }] }

        if (ends(request, `/commits/${C}`)) return { sha: C, commit: { message: 'Commit' }, parents: [] }

        return undefined
      })

      expect(yield* Effect.flip(forge.moveBranch('kitman/epic-1', A, B))).toMatchObject({ code: 'MERGE_CONFLICT' })
    })
  )

  it.effect('treats lost post-write branch confirmation as an unknown effect', () =>
    Effect.gen(function* () {
      let updated = false

      const { forge } = github(request => {
        if (request.method === 'PATCH') {
          updated = true

          return { ref: 'refs/heads/kitman/epic-1', object: { sha: B } }
        }

        if (updated) throw new TypeError('connection reset during confirmation')

        return { commit: { sha: A } }
      })

      expect(yield* Effect.flip(forge.moveBranch('kitman/epic-1', A, B))).toBeInstanceOf(ForgeLostResponseError)
    })
  )

  it.effect('rejects a moved target before creating a PR', () =>
    Effect.gen(function* () {
      const { forge, sent } = github(request => {
        if (ends(request, '/branches/task-1')) return { commit: { sha: B } }

        if (ends(request, '/branches/main')) return { commit: { sha: C } }

        return undefined
      })

      expect(
        yield* Effect.flip(
          forge.createChangeRequest({
            sourceBranch: 'task-1',
            targetBranch: 'main',
            sourceSha: B,
            targetSha: A,
            title: 'Task delivery',
            effectMarker: 'marker-1'
          })
        )
      ).toMatchObject({ code: 'TARGET_SHA_MISMATCH' })
      expect(sent.map(request => request.method)).toEqual(['GET', 'GET'])
    })
  )

  it.effect('accepts a multi-commit fast-forward when the expected head is an ancestor', () =>
    Effect.gen(function* () {
      let updated = false

      const { forge } = github(request => {
        if (request.method === 'PATCH') {
          updated = true

          return { ref: 'refs/heads/kitman/epic-1', object: { sha: D } }
        }

        if (ends(request, '/branches/kitman%2Fepic-1')) return { commit: { sha: updated ? D : A } }

        if (ends(request, `/commits/${D}`)) return { sha: D, commit: { message: 'Commit' }, parents: [{ sha: C }] }

        if (ends(request, `/commits/${C}`)) return { sha: C, commit: { message: 'Commit' }, parents: [{ sha: A }] }

        return undefined
      })

      expect(yield* forge.moveBranch('kitman/epic-1', A, D)).toBe(D)
    })
  )

  it.effect('rejects a branch write that returns another ref', () =>
    Effect.gen(function* () {
      const { forge } = github(() => ({ ref: 'refs/heads/other', object: { sha: A } }))

      expect(yield* Effect.flip(forge.createBranch('task-1', A))).toMatchObject({ code: 'TARGET_REF_MISMATCH' })
    })
  )

  /** A GHES merge: no asynchronous merge endpoint, then the merge itself. */
  const merging = (merge: () => Answer, parents: readonly string[], merged: { value: boolean }) => (request: Sent) => {
    if (ends(request, '/merge-async')) return response({ message: 'Not Found' }, 404)

    if (request.method === 'PUT' && ends(request, '/merge')) {
      merged.value = true

      return merge()
    }

    if (ends(request, '/branches/main')) return { commit: { sha: merged.value ? D : A } }

    if (ends(request, `/commits/${D}`))
      return { sha: D, commit: { message: 'Commit' }, parents: parents.map(sha => ({ sha })) }

    if (ends(request, '/pulls/7')) return pullRequest()

    return undefined
  }

  it.effect('guards merge with the exact source and target SHA and confirms the resulting target head', () =>
    Effect.gen(function* () {
      const { forge, sent } = github(merging(() => ({ merged: true, sha: D }), [A, B], { value: false }))

      expect(yield* forge.merge(pinned)).toBe(D)
      expect(sent.find(request => request.method === 'PUT' && ends(request, '/merge'))?.body).toEqual({
        sha: B,
        merge_method: 'merge'
      })
    })
  )

  it.effect(
    'hands a pull request behind its target back as a conflict when asked to rebase it, since GitHub cannot',
    () =>
      Effect.gen(function* () {
        const { forge, sent } = github(request => {
          if (ends(request, '/branches/main')) return { commit: { sha: D } }

          if (ends(request, '/pulls/7')) return pullRequest({ mergeable: true, mergeable_state: 'behind' })

          return undefined
        })

        expect(yield* mergeOn(forge, '7', B, true)).toEqual({ status: 'conflict', reason: 'behind' })
        expect(sent.filter(request => request.method === 'PUT')).toEqual([])
      })
  )

  it.effect("refuses a pull request as behind when its base is the target's head but its branch lacks it", () =>
    Effect.gen(function* () {
      const { forge, sent } = github(request => {
        if (ends(request, '/branches/main')) return { commit: { sha: A } }

        if (request.url.pathname.includes('/compare/'))
          return { behind_by: 1, ahead_by: 1, merge_base_commit: { sha: C }, commits: [], files: [] }

        if (ends(request, '/pulls/7')) return pullRequest({ title: 'Task', mergeable: true, mergeable_state: 'clean' })

        return undefined
      })

      expect(yield* mergeOn(forge, '7', B, false)).toEqual({ status: 'conflict', reason: 'behind' })
      expect(sent.filter(request => request.method === 'PUT')).toEqual([])
    })
  )

  it.effect('reads a pull request as behind only when its branch lacks the head of its target', () =>
    Effect.gen(function* () {
      const on = (main: string, behindBy: number, mergeBase: string) =>
        github(request => {
          if (request.url.pathname.endsWith('/branches/main')) return { commit: { sha: main } }

          if (request.url.pathname.includes('/compare/'))
            return { behind_by: behindBy, ahead_by: 1, merge_base_commit: { sha: mergeBase }, commits: [], files: [] }

          return undefined
        }).client

      const record = { targetBranch: 'main', targetSha: A }

      expect(yield* behindOn(on(C, 0, C), record, B)).toBe(false)
      expect(yield* behindOn(on(C, 1, A), record, B)).toBe(true)
      expect(yield* behindOn(on(B, 0, B), record, B)).toBe(false)
    })
  )

  it.effect('hands a pull request whose target moves between the look and the merge back as a conflict', () =>
    Effect.gen(function* () {
      let looks = 0

      const { forge, sent } = github(request => {
        if (ends(request, '/branches/main')) return { commit: { sha: A } }

        if (request.url.pathname.includes('/compare/'))
          return { behind_by: 0, ahead_by: 1, merge_base_commit: { sha: A }, commits: [], files: [] }

        if (ends(request, '/pulls/7')) {
          looks += 1

          const base = { ref: 'main', sha: looks === 1 ? A : C, repo: { id: 42, full_name: 'group/kitman' } }

          return pullRequest({ title: 'Task', base })
        }

        return undefined
      })

      expect(yield* mergeOn(forge, '7', B, true)).toEqual({ status: 'conflict', reason: 'behind' })
      expect(sent.filter(request => request.method === 'PUT')).toEqual([])
    })
  )

  it.effect('treats a merge without the pinned target as a conflict even when the provider returns success', () =>
    Effect.gen(function* () {
      const { forge } = github(merging(() => ({ merged: true, sha: D }), [A, C], { value: false }))

      expect(yield* Effect.flip(forge.merge(pinned))).toMatchObject({ code: 'MERGE_CONFLICT' })
    })
  )

  it.effect('reconciles merge completion only from merged state, target head, and parent proof', () =>
    Effect.gen(function* () {
      const { forge } = github(request => {
        if (ends(request, '/branches/main')) return { commit: { sha: D } }

        if (ends(request, `/commits/${D}`))
          return { sha: D, commit: { message: 'Commit' }, parents: [{ sha: A }, { sha: B }] }

        if (ends(request, '/pulls/7')) return pullRequest({ state: 'closed', merged: true })

        return undefined
      })

      expect(yield* forge.findMerge(pinned)).toMatchObject({ resultingSha: D })
    })
  )

  it.effect('rejects a fork pull request outside the declared certification row', () =>
    Effect.gen(function* () {
      const { forge } = github(request =>
        ends(request, '/pulls/7')
          ? pullRequest({ head: { ref: 'task-1', sha: B, repo: { id: 99, full_name: 'fork/kitman' } } })
          : undefined
      )

      expect(yield* Effect.flip(forge.readChangeRequest('7'))).toMatchObject({ code: 'FORK_TOPOLOGY_UNSUPPORTED' })
    })
  )

  it.effect('reconciles pull request creation by marker and immutable refs and SHAs', () =>
    Effect.gen(function* () {
      const { forge, sent } = github(request => {
        if (ends(request, '/pulls')) return [pullRequest()]

        if (ends(request, '/pulls/7')) return pullRequest()

        return undefined
      })

      expect(
        yield* forge.findChangeRequest({
          sourceBranch: 'task-1',
          targetBranch: 'main',
          sourceSha: B,
          targetSha: A,
          title: 'Task',
          effectMarker: 'marker-1'
        })
      ).toMatchObject({ number: '7', effectMarker: 'marker-1' })
      expect(sent[0]?.url.searchParams.get('head')).toBe('group:task-1')
    })
  )

  it.effect('rejects a pull request whose effect marker does not match the requested effect', () =>
    Effect.gen(function* () {
      const { forge, sent } = github(request =>
        ends(request, '/pulls/7') ? pullRequest({ title: '[kitman-effect:another-effect] Task' }) : undefined
      )

      expect(yield* Effect.flip(forge.merge(pinned))).toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' })
      expect(sent.some(request => request.method === 'PUT')).toBe(false)
    })
  )

  it.effect('rejects a retargeted pull request even when its target SHA is unchanged', () =>
    Effect.gen(function* () {
      const { forge } = github(request => {
        if (ends(request, '/branches/main')) return { commit: { sha: A } }

        if (ends(request, '/pulls/7'))
          return pullRequest({ base: { ref: 'release', sha: A, repo: { id: 42, full_name: 'group/kitman' } } })

        return undefined
      })

      expect(yield* Effect.flip(forge.merge(pinned))).toMatchObject({ code: 'TARGET_REF_MISMATCH' })
    })
  )

  it.effect('requires an exact resulting SHA after merge confirmation', () =>
    Effect.gen(function* () {
      const { forge } = github(merging(() => ({ merged: true }), [A, B], { value: false }))

      expect(yield* Effect.flip(forge.merge(pinned))).toBeInstanceOf(ForgeLostResponseError)
    })
  )

  const retargetInput = {
    number: '7',
    sourceBranch: 'task-1',
    sourceSha: B,
    currentTargetBranch: 'kitman/epic-1',
    currentTargetSha: A,
    targetBranch: 'main',
    targetSha: C,
    effectMarker: 'marker-1'
  }

  it.effect('treats an old-target movement observed after retargeting as a conflict', () =>
    Effect.gen(function* () {
      let retargeted = false

      const { forge } = github(request => {
        if (request.method === 'PATCH') {
          retargeted = true

          return pullRequest({ base: { ref: 'main', sha: C, repo: { id: 42, full_name: 'group/kitman' } } })
        }

        if (ends(request, '/branches/kitman%2Fepic-1')) return { commit: { sha: retargeted ? B : A } }

        if (ends(request, '/branches/main')) return { commit: { sha: C } }

        if (ends(request, '/pulls/7'))
          return pullRequest({
            base: retargeted
              ? { ref: 'main', sha: C, repo: { id: 42, full_name: 'group/kitman' } }
              : { ref: 'kitman/epic-1', sha: A, repo: { id: 42, full_name: 'group/kitman' } }
          })

        return undefined
      })

      expect(yield* Effect.flip(forge.retarget(retargetInput))).toMatchObject({ code: 'MERGE_CONFLICT' })
    })
  )

  it.effect('updates a pull request target only after pinning its old and new target SHAs', () =>
    Effect.gen(function* () {
      let retargeted = false

      const { forge, sent } = github(request => {
        if (ends(request, '/branches/kitman%2Fepic-1')) return { commit: { sha: A } }

        if (ends(request, '/branches/main')) return { commit: { sha: C } }

        if (request.method === 'PATCH') retargeted = true

        if (ends(request, '/pulls/7'))
          return pullRequest({
            base: retargeted
              ? { ref: 'main', sha: C, repo: { id: 42, full_name: 'group/kitman' } }
              : { ref: 'kitman/epic-1', sha: A, repo: { id: 42, full_name: 'group/kitman' } }
          })

        return undefined
      })

      expect(yield* forge.retarget(retargetInput)).toMatchObject({ targetBranch: 'main', targetSha: C })
      expect(sent.find(request => request.method === 'PATCH')?.body).toEqual({ base: 'main' })
    })
  )

  it.effect('requests reviewers only for a pinned pull request', () =>
    Effect.gen(function* () {
      const { forge, sent } = github(request => {
        if (ends(request, '/branches/main')) return { commit: { sha: A } }

        if (ends(request, '/pulls/7') || ends(request, '/requested_reviewers')) return pullRequest()

        return undefined
      })

      expect(
        yield* forge.requestReview({ ...pinned, reviewers: ['reviewer-1'], teamReviewers: ['platform-reviewers'] })
      ).toMatchObject({ number: '7', sourceSha: B, targetSha: A })
      expect(sent.find(request => request.method === 'POST')?.body).toEqual({
        reviewers: ['reviewer-1'],
        team_reviewers: ['platform-reviewers']
      })
    })
  )

  it.effect('reconciles reviewers and merge queue state from authoritative provider reads', () =>
    Effect.gen(function* () {
      const { forge } = github(request => {
        if (ends(request, '/branches/main')) return { commit: { sha: A } }

        if (ends(request, '/graphql')) return { data: { node: { id: 'PR_node_7', mergeQueueEntry: { id: 'MQ_1' } } } }

        if (ends(request, '/pulls/7'))
          return pullRequest({
            node_id: 'PR_node_7',
            requested_reviewers: [{ login: 'reviewer-one', id: 3 }],
            requested_teams: [{ slug: 'platform', id: 4 }]
          })

        return undefined
      })

      expect(
        yield* forge.hasRequestedReviewers({ ...pinned, reviewers: ['reviewer-one'], teamReviewers: ['platform'] })
      ).toBe(true)
      expect(yield* forge.isQueued(pinned)).toBe(true)
    })
  )

  /** A repository whose `main` lands through a merge queue unless `queue` is null; `enqueue` answers the mutation. */
  const queueing = (state: {
    queue: { readonly id: string } | null
    entry: { readonly id: string } | null
    readonly enqueue?: () => Answer
  }) =>
    github(request => {
      if (ends(request, '/pulls/7')) return pullRequest({ node_id: 'PR_node_7' })

      if (!ends(request, '/graphql')) return undefined
      const query = text(request.body.query)

      if (query.includes('enqueuePullRequest')) {
        const answered = state.enqueue?.()

        if (answered !== undefined) return answered
        state.entry = { id: 'MQE_1' }

        return { data: { enqueuePullRequest: { mergeQueueEntry: state.entry } } }
      }

      if (query.includes('mergeQueue(branch')) return { data: { repository: { mergeQueue: state.queue } } }

      return { data: { node: { id: 'PR_node_7', mergeQueueEntry: state.entry, timelineItems: { nodes: [] } } } }
    })

  const enqueues = (sent: readonly Sent[]) =>
    sent.filter(request => text(request.body.query).includes('enqueuePullRequest')).length

  it.effect('puts a pull request in the merge queue of its target once, at the head that was checked', () =>
    Effect.gen(function* () {
      const { forge, sent } = queueing({ queue: { id: 'MQ_1' }, entry: null })

      expect(yield* mergeQueueOn(forge, '7')).toEqual({ available: true, queued: false, draft: false })
      expect(yield* enqueueOn(forge, '7', B)).toEqual({ status: 'queued' })
      expect(yield* enqueueOn(forge, '7', B)).toEqual({ status: 'queued' })
      expect(enqueues(sent)).toBe(1)
      expect(yield* mergeQueueOn(forge, '7')).toEqual({ available: true, queued: true, draft: false })
    })
  )

  /** Thrown out after `checks` on the queue's commit, built on `A`, whose own checks are `ahead`; each job printed `log`. */
  const thrownOut = (checks: Answer, ahead?: Answer, log?: string) => {
    const queueCommit = 'c'.repeat(40)

    return github(request => {
      if (ends(request, '/pulls/7')) return pullRequest({ node_id: 'PR_node_7' })

      if (request.url.pathname.endsWith(`/commits/${queueCommit}/check-runs`)) return checks

      if (request.url.pathname.endsWith(`/commits/${A}/check-runs`)) return ahead

      if (log !== undefined && /\/actions\/jobs\/\d+\/logs$/u.test(request.url.pathname)) return new Response(log)

      if (ends(request, `/commits/${queueCommit}`))
        return { sha: queueCommit, commit: { message: 'Merge' }, parents: [{ sha: A }, { sha: B }] }

      if (!ends(request, '/graphql')) return undefined
      const query = text(request.body.query)

      if (query.includes('mergeQueue(branch')) return { data: { repository: { mergeQueue: { id: 'MQ_1' } } } }

      return {
        data: {
          node: {
            id: 'PR_node_7',
            mergeQueueEntry: null,
            timelineItems: {
              nodes: [
                { createdAt: '2026-12-25T16:10:41Z', reason: 'failed_checks', beforeCommit: { oid: queueCommit } }
              ]
            }
          }
        }
      }
    })
  }

  it.effect('says why the queue took a pull request out, and which checks failed on the commit it tested', () =>
    Effect.gen(function* () {
      const run = (id: number, name: string, conclusion: string) => ({
        id,
        name,
        status: 'completed',
        conclusion,
        head_sha: 'c'.repeat(40)
      })

      const { forge } = thrownOut({
        total_count: 5,
        check_runs: [
          run(1, 'platform', 'failure'),
          run(2, 'desktop', 'success'),
          run(3, 'platform', 'failure'),
          run(4, 'private-terms', 'skipped'),
          run(5, 'images', 'cancelled')
        ]
      })

      expect(yield* mergeQueueOn(forge, '7')).toEqual({
        available: true,
        queued: false,
        draft: false,
        removed: { reason: 'failed_checks', at: '2026-12-25T16:10:41Z', failedChecks: ['platform'] }
      })
    })
  )

  const checkRun = (id: number, name: string, conclusion: string, sha: string) => ({
    id,
    name,
    status: 'completed',
    conclusion,
    head_sha: sha,
    html_url: `https://github.example.test/group/kitman/actions/runs/70/job/${id}`,
    app: { slug: 'github-actions' }
  })

  it.effect(
    'gives the failed jobs of the queue, and which of them fail on the commit it built on too, when asked',
    () =>
      Effect.gen(function* () {
        const queueCommit = 'c'.repeat(40)

        const { forge } = thrownOut(
          {
            total_count: 3,
            check_runs: [
              checkRun(1, 'tests (3)', 'failure', queueCommit),
              checkRun(2, 'lint', 'failure', queueCommit),
              checkRun(3, 'images', 'cancelled', queueCommit)
            ]
          },
          {
            total_count: 2,
            check_runs: [checkRun(4, 'tests (3)', 'success', A), checkRun(5, 'lint', 'failure', A)]
          },
          `${'x'.repeat(20_000)}\nFAIL src/a.test.ts\n##[error]Process completed with exit code 1.\nPost job cleanup.`
        )

        const queueRead: MergeQueueState = yield* mergeQueueOn(forge, '7', true)
        const removed = queueRead.removed

        const logTail = expect.stringMatching(
          /^x+\nFAIL src\/a\.test\.ts\n##\[error\]Process completed with exit code 1\.$/u
        )

        expect(removed).toMatchObject({
          failedChecks: ['tests (3)', 'lint'],
          failedJobs: [
            { name: 'tests (3)', status: 'failed', logTail },
            { name: 'lint', status: 'failed', logTail }
          ],
          failedAhead: ['lint']
        })
        expect(removed?.failedJobs?.map(job => job.logTail?.length)).toEqual([12_000, 12_000])
      })
  )

  it.effect('names no check as failing ahead when the commit the queue built on cannot be read', () =>
    Effect.gen(function* () {
      const { forge } = thrownOut(
        { total_count: 1, check_runs: [checkRun(1, 'tests (3)', 'failure', 'c'.repeat(40))] },
        new Response('{"message":"No commit found"}', { status: 422 })
      )

      const queueRead: MergeQueueState = yield* mergeQueueOn(forge, '7', true)
      const removed = queueRead.removed

      expect(removed).toMatchObject({ failedJobs: [{ name: 'tests (3)' }], failedAhead: [] })
    })
  )

  /** The pull request in the merge queue in `state`, second of three, on a commit whose checks are `checks`. */
  const heldAs = (state: string, checks?: Answer) => {
    let queued = true
    const queueCommit = 'c'.repeat(40)

    return github(request => {
      if (ends(request, '/pulls/7')) return pullRequest({ node_id: 'PR_node_7' })

      if (request.url.pathname.endsWith(`/commits/${queueCommit}/check-runs`)) return checks

      if (!ends(request, '/graphql')) return undefined
      const query = text(request.body.query)

      if (query.includes('dequeuePullRequest')) {
        queued = false

        return { data: { dequeuePullRequest: { mergeQueueEntry: { id: 'MQE_1' } } } }
      }

      if (query.includes('entries(')) {
        const nodes = [
          { position: 3, pullRequest: { number: 9 } },
          { position: 1, pullRequest: { number: 5 } },
          ...(queued ? [{ position: 2, pullRequest: { number: 7 } }] : [])
        ]

        return { data: { repository: { mergeQueue: { entries: { nodes } } } } }
      }

      if (query.includes('mergeQueue(branch')) return { data: { repository: { mergeQueue: { id: 'MQ_1' } } } }

      const headCommit = checks === undefined ? null : { oid: queueCommit }
      const mergeQueueEntry = queued ? { id: 'MQE_1', state, headCommit } : null

      return { data: { node: { id: 'PR_node_7', mergeQueueEntry, timelineItems: { nodes: [] } } } }
    })
  }

  const inQueue = { available: true, queued: true, draft: false }

  const checked = (conclusion: string) => ({
    total_count: 1,
    check_runs: [{ id: 1, name: 'platform', status: 'completed', conclusion, head_sha: 'c'.repeat(40) }]
  })

  it.effect('says a queued pull request cannot merge as soon as GitHub does, and what is ahead of it', () =>
    Effect.gen(function* () {
      const conflicting = { ...inQueue, unmergeable: true, ahead: ['5'] }

      expect(yield* mergeQueueOn(heldAs('UNMERGEABLE').forge, '7')).toEqual(conflicting)
      expect(yield* mergeQueueOn(heldAs('UNMERGEABLE', checked('success')).forge, '7')).toEqual(conflicting)

      for (const state of ['QUEUED', 'AWAITING_CHECKS', 'MERGEABLE', 'LOCKED'])
        expect(yield* mergeQueueOn(heldAs(state).forge, '7')).toEqual(inQueue)
    })
  )

  it.effect('leaves an entry whose checks failed in the queue, or cannot be read, for the queue to take out', () =>
    Effect.gen(function* () {
      const unread = new Response('{"message":"Server Error"}', { status: 500 })

      for (const conclusion of ['failure', 'timed_out', 'cancelled'])
        expect(yield* mergeQueueOn(heldAs('UNMERGEABLE', checked(conclusion)).forge, '7')).toEqual(inQueue)

      expect(yield* mergeQueueOn(heldAs('UNMERGEABLE', unread).forge, '7')).toEqual(inQueue)
    })
  )

  it.effect('says for certain that it took nothing out when it cannot read the pull request first', () =>
    Effect.gen(function* () {
      const { forge, sent } = github(() => new Response('{"message":"Server Error"}', { status: 500 }))

      expect(yield* Effect.flip(dequeueOn(forge, '7'))).toMatchObject({ code: 'step_refused' })
      expect(sent.filter(request => text(request.body.query).includes('dequeuePullRequest'))).toEqual([])
    })
  )

  it.effect('takes a pull request out of the merge queue once, then says what is in it', () =>
    Effect.gen(function* () {
      const { forge, sent } = heldAs('UNMERGEABLE')

      expect(yield* dequeueOn(forge, '7')).toEqual({ status: 'dequeued' })
      expect(yield* dequeueOn(forge, '7')).toEqual({ status: 'left' })
      expect(yield* mergeQueueOn(forge, '7')).toEqual({ ...inQueue, queued: false, ahead: ['5', '9'] })

      const dequeues = sent.filter(request => text(request.body.query).includes('dequeuePullRequest'))
      expect(dequeues.map(request => request.body.variables)).toEqual([{ pullRequestId: 'PR_node_7' }])
    })
  )

  it.effect('still says why the queue took it out when its checks cannot be read', () =>
    Effect.gen(function* () {
      const { forge } = thrownOut(new Response('{"message":"Not Found"}', { status: 404 }))

      expect(yield* mergeQueueOn(forge, '7')).toEqual({
        available: true,
        queued: false,
        draft: false,
        removed: { reason: 'failed_checks', at: '2026-12-25T16:10:41Z' }
      })
    })
  )

  it.effect('queues no head but the checked one, and reads a target without a merge queue as having none', () =>
    Effect.gen(function* () {
      const { forge, sent } = queueing({ queue: null, entry: null })

      expect(yield* mergeQueueOn(forge, '7')).toEqual({ available: false, queued: false, draft: false })
      expect(yield* enqueueOn(forge, '7', 'f'.repeat(40))).toEqual({ status: 'moved', head: B })
      expect(enqueues(sent)).toBe(0)
    })
  )

  it.effect('says a pull request is a draft, with its merge queue and its pipeline, until it is closed', () =>
    Effect.gen(function* () {
      const draftIn = (state: string) =>
        github(request => {
          if (ends(request, '/pulls/7')) return pullRequest({ node_id: 'PR_node_7', draft: true, state })

          return ends(request, '/graphql') ? { data: { repository: { mergeQueue: null } } } : undefined
        })

      expect(yield* mergeQueueOn(draftIn('open').forge, '7')).toMatchObject({ draft: true })
      expect(yield* pipelineOn(draftIn('open').forge.client, { number: '7' })).toMatchObject({ draft: true })
      expect(yield* mergeQueueOn(draftIn('closed').forge, '7')).toMatchObject({ draft: false })
    })
  )

  it.effect("gives GitHub's own words for a pull request its merge queue would not take", () =>
    Effect.gen(function* () {
      const { forge } = queueing({
        queue: { id: 'MQ_1' },
        entry: null,
        enqueue: () => recordedRefusal('enqueue-refused').response.body
      })

      expect(yield* enqueueOn(forge, '7', B)).toEqual({
        status: 'refused',
        reason:
          "GITHUB_HTTP_200: GitHub rejected the delivery operation (200): Could not resolve to a node with the global id of 'PR_doesnotexist'"
      })
    })
  )

  it.effect('gives every reason GitHub lists, without a credential in it, cut to a bounded length', () =>
    Effect.gen(function* () {
      const refusedFor = (...messages: readonly string[]) =>
        enqueueOn(
          queueing({
            queue: { id: 'MQ_1' },
            entry: null,
            enqueue: () => ({ data: null, errors: messages.map(message => ({ type: 'UNPROCESSABLE', message })) })
          }).forge,
          '7',
          B
        ).pipe(Effect.map(outcome => (outcome.status === 'refused' ? outcome.reason : outcome.status)))

      const token = 'ghs_16C7e42F292c6912E7710c838347Ae178B4a'
      const listed = yield* refusedFor('Required checks are pending', `Not accessible by ${token} at present`)

      expect(listed).toContain('Required checks are pending; Not accessible by')
      expect(listed).toContain('[REDACTED:credential] at present')
      expect(listed).not.toContain(token)
      expect((yield* refusedFor('long '.repeat(1000))).length).toBeLessThan(600)
    })
  )

  /** A pull request read by a person's token, whose reviews `reviews` answers. */
  const reviewing = (reviews: (request: Sent) => Answer, approval?: JsonObject) => (request: Sent) => {
    if (ends(request, '/user')) return { id: 9, login: 'kitman' }

    if (ends(request, '/branches/main')) return { commit: { sha: A } }

    if (ends(request, '/pulls/7')) return pullRequest()

    if (ends(request, '/pulls/7/comments')) return []

    if (ends(request, '/graphql')) return { data: { repository: { pullRequest: { reviewThreads: { nodes: [] } } } } }

    if (ends(request, '/pulls/7/reviews')) return request.method === 'POST' ? approval : reviews(request)

    return undefined
  }

  const review = (id: number, state: string, submittedAt: string, user: JsonObject = { id: 9, login: 'kitman' }) => ({
    id,
    user,
    state,
    commit_id: B,
    submitted_at: submittedAt
  })

  it.effect('fails closed when a review has no provider identity', () =>
    Effect.gen(function* () {
      const { forge } = github(
        reviewing(() => [{ user: {}, state: 'APPROVED', commit_id: B, submitted_at: '2026-07-12T00:00:00.000Z' }]),
        { installation: false }
      )

      expect(yield* Effect.flip(forge.findRecordedReview(pinned))).toMatchObject({
        code: 'MALFORMED_PROVIDER_RESPONSE'
      })
    })
  )

  it.effect('records a review only for the configured principal and exact revision', () =>
    Effect.gen(function* () {
      const { forge, sent } = github(
        reviewing(() => [review(1, 'APPROVED', '2026-07-12T00:00:00.000Z')], {
          id: 1,
          state: 'APPROVED',
          user: { id: 9 },
          commit_id: B
        }),
        { installation: false }
      )

      expect(yield* forge.recordReview(pinned)).toBe('9')
      expect(sent.find(request => request.method === 'POST' && ends(request, '/reviews'))?.body).toEqual({
        event: 'APPROVE',
        commit_id: B
      })
    })
  )

  it.effect('does not classify provider validation errors as merge conflicts', () =>
    Effect.gen(function* () {
      const { forge } = github(() => response({ message: 'Reference already exists' }, 422))

      expect(yield* Effect.flip(forge.createBranch('task-1', A))).toMatchObject({ code: 'GITHUB_HTTP_422' })
    })
  )

  it.effect('paginates reviews and uses the true latest state for each reviewer', () =>
    Effect.gen(function* () {
      const pages = new Map<number, number>()

      const { forge } = github(
        reviewing(request => {
          const page = Number(request.url.searchParams.get('page') ?? '1')
          pages.set(page, (pages.get(page) ?? 0) + 1)

          if (page === 1) {
            const next = new URL(request.url)
            next.searchParams.set('page', '2')

            return response(
              Array.from({ length: 100 }, (_, index) => review(index + 1, 'APPROVED', '2026-07-12T00:00:00.000Z')),
              200,
              { link: `<${next}>; rel="next"` }
            )
          }

          return [review(101, 'CHANGES_REQUESTED', '2026-07-12T00:01:00.000Z')]
        }),
        { installation: false }
      )

      expect(yield* forge.findRecordedReview(pinned)).toBeNull()
      expect(pages.get(1)).toBe(1)
      expect(pages.get(2)).toBe(1)
    })
  )

  it.effect('does not retain an approval superseded by a later review from the same reviewer', () =>
    Effect.gen(function* () {
      const { forge } = github(
        reviewing(() => [
          review(9, 'APPROVED', '2026-07-12T00:00:00.000Z'),
          review(10, 'CHANGES_REQUESTED', '2026-07-12T00:01:00.000Z')
        ]),
        { installation: false }
      )

      expect(yield* forge.findRecordedReview(pinned)).toBeNull()
    })
  )

  it.effect('normalizes checks', () =>
    Effect.gen(function* () {
      const { forge } = github(request =>
        ends(request, '/check-runs')
          ? {
              total_count: 1,
              check_runs: [{ id: 1, name: 'checks', status: 'completed', conclusion: 'success', head_sha: B }]
            }
          : undefined
      )

      expect(yield* forge.readChecks(B)).toEqual({
        sourceSha: B,
        status: 'passed',
        checkCount: 1,
        checkContexts: ['checks']
      })
    })
  )

  it.effect(
    'reads whether a branch requires checks from its rulesets and classic protection, unless it hides some',
    () =>
      Effect.gen(function* () {
        const requires = (branch: JsonObject, rules: readonly JsonValue[]) =>
          checksRequiredOn(
            github(request =>
              ends(request, '/rules/branches/main')
                ? rules
                : ends(request, '/branches/main')
                  ? { name: 'main', commit: { sha: A }, ...branch }
                  : ends(request, '/branches/main/protection')
                    ? new Response('{"message":"Resource not accessible by integration"}', { status: 403 })
                    : undefined
            ).client,
            'main'
          )

        const platform = { required_status_checks: [{ context: 'platform' }] }

        const classic = (contexts: readonly string[]) => ({
          protected: true,
          protection: { enabled: true, required_status_checks: { enforcement_level: 'everyone', contexts, checks: [] } }
        })

        expect(yield* requires({}, [{ type: 'required_status_checks', parameters: platform }])).toBe(true)
        expect(yield* requires(classic(['platform']), [])).toBe(true)
        expect(yield* requires({}, [{ type: 'deletion' }])).toBe(false)
        expect(yield* requires(classic([]), [])).toBeUndefined()
      })
  )

  it.effect('names the checks a branch requires, though its classic protection hides its approvals', () =>
    Effect.gen(function* () {
      const required = (contexts: readonly string[], rules: readonly JsonValue[] = []) =>
        requiredChecksOn(
          github(request =>
            ends(request, '/rules/branches/main')
              ? rules
              : ends(request, '/branches/main')
                ? {
                    name: 'main',
                    commit: { sha: A },
                    protected: true,
                    protection: {
                      enabled: true,
                      required_status_checks: { enforcement_level: 'everyone', contexts, checks: [] }
                    }
                  }
                : ends(request, '/branches/main/protection')
                  ? new Response('{"message":"Resource not accessible by integration"}', { status: 403 })
                  : undefined
          ).client,
          'main'
        )

      expect(yield* required(['platform', 'desktop'])).toEqual(['platform', 'desktop'])
      expect(yield* required([])).toBeUndefined()
      expect(yield* required(['platform'], [{ type: 'deletion' }, { type: 'pull_request' }])).toEqual(['platform'])

      for (const type of ['workflows', 'code_scanning', 'code_quality', 'required_deployments'])
        expect(yield* required(['platform'], [{ type }])).toBeUndefined()
    })
  )

  it.effect('finds the commits without a sign-off by their author or committer, leaving merges out', () =>
    Effect.gen(function* () {
      const ada = { name: 'Ada', email: 'ada@example.test' }
      const kitman = { name: 'Kitman', email: 'runner@kitman.invalid' }

      const commit = (sha: string, message: string, parents: readonly string[] = [D], committer = ada) => ({
        sha,
        commit: { message, author: ada, committer },
        parents: parents.map(parent => ({ sha: parent }))
      })

      const unsigned = '1'.repeat(40)
      const bySomeoneElse = '2'.repeat(40)

      const { client } = github(request =>
        request.url.pathname.includes('/compare/')
          ? {
              behind_by: 0,
              ahead_by: 6,
              merge_base_commit: { sha: A },
              files: [],
              commits: [
                commit(unsigned, 'Fix the cache\n\nSays Signed-off-by in passing'),
                commit('3'.repeat(40), 'Fix it\n\nSigned-off-by: Ada <ADA@example.test>'),
                commit(bySomeoneElse, 'Fix it again\n\nSigned-off-by: Bob <bob@example.test>'),
                commit('4'.repeat(40), 'Step\n\nsigned-off-by: Kitman <runner@kitman.invalid>\r\n', [D], kitman),
                commit('5'.repeat(40), 'Merge main', [C, D])
              ]
            }
          : undefined
      )

      expect(yield* client.unsignedCommits('main', B)).toEqual([unsigned, bySomeoneElse])
    })
  )

  it.effect('reads past the first page for a sign-off, and tells none missing only from every commit', () =>
    Effect.gen(function* () {
      const ada = { name: 'Ada', email: 'ada@example.test' }
      const sha = (index: number) => `${index}`.padStart(40, '0')

      /** `total` commits, oldest first, signed off but for the one at `unsigned`. */
      const unsignedOf = (total: number, unsigned: number) =>
        github(request => {
          if (!request.url.pathname.includes('/compare/')) return undefined
          const perPage = Number(request.url.searchParams.get('per_page') ?? 250)
          const start = (Number(request.url.searchParams.get('page') ?? 1) - 1) * perPage

          return {
            behind_by: 0,
            ahead_by: total,
            total_commits: total,
            merge_base_commit: { sha: A },
            files: [],
            commits: Array.from({ length: Math.max(0, Math.min(perPage, total - start)) }, (_, index) => ({
              sha: sha(start + index),
              commit: {
                message: start + index === unsigned ? 'Fix it' : 'Fix it\n\nSigned-off-by: Ada <ada@example.test>',
                author: ada,
                committer: ada
              },
              parents: [{ sha: D }]
            }))
          }
        }).client.unsignedCommits('main', B)

      expect(yield* unsignedOf(300, 299)).toEqual([sha(299)])
      expect(yield* unsignedOf(300, -1)).toEqual([])
      expect(yield* unsignedOf(1200, 1199)).toEqual([sha(1199)])
      expect(yield* unsignedOf(1200, 0)).toBeUndefined()
    })
  )

  const rulesets = (body: readonly JsonValue[]) => (request: Sent) => (ends(request, '/rulesets') ? body : undefined)

  it.effect('normalizes ruleset facts without provider bodies', () =>
    Effect.gen(function* () {
      const { forge, sent } = github(
        rulesets([
          {
            id: 12,
            name: 'default',
            target: 'branch',
            enforcement: 'active',
            conditions: { ref_name: { include: ['~DEFAULT_BRANCH'] } },
            rules: [
              { type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'checks' }] } },
              { type: 'required_pull_request_reviews', parameters: { required_approving_review_count: 1 } }
            ]
          }
        ])
      )

      expect((yield* forge.readRulesetEvidence('main')).rulesets).toEqual([
        {
          id: '12',
          name: 'default',
          target: 'branch',
          enforcement: 'active',
          branchPatterns: ['~DEFAULT_BRANCH'],
          requiredChecks: ['checks'],
          requiredApprovingReviewCount: 1
        }
      ])
      expect(sent[0]?.url.searchParams.get('includes_parents')).toBe('true')
    })
  )

  it.effect('rejects rulesets without applicability evidence and preserves explicit all-branch scope', () =>
    Effect.gen(function* () {
      const missing = github(rulesets([{ id: 1, name: 'missing', target: 'branch', enforcement: 'active', rules: [] }]))

      expect(yield* Effect.flip(missing.forge.readRulesetEvidence('main'))).toMatchObject({
        code: 'MALFORMED_PROVIDER_RESPONSE'
      })

      const all = github(
        rulesets([
          {
            id: 2,
            name: 'all',
            target: 'branch',
            enforcement: 'active',
            conditions: { ref_name: { include: [] } },
            rules: []
          }
        ])
      )

      expect((yield* all.forge.readRulesetEvidence('main')).rulesets).toMatchObject([{ branchPatterns: ['~ALL'] }])
    })
  )

  it.effect('updates only its managed description block and rejects concurrent bodies', () =>
    Effect.gen(function* () {
      const original =
        'Provider-authored introduction.\n\n<!-- kitman-managed:marker-1:start -->\nold\n<!-- kitman-managed:marker-1:end -->\n\nProvider footer.'

      const expected =
        'Provider-authored introduction.\n\n<!-- kitman-managed:marker-1:start -->\nnew safe summary\n<!-- kitman-managed:marker-1:end -->\n\nProvider footer.'

      const { forge, sent } = github(request => {
        if (ends(request, '/branches/main')) return { commit: { sha: A } }

        if (ends(request, '/pulls/7')) return pullRequest({ body: request.method === 'PATCH' ? expected : original })

        return undefined
      })

      expect(
        yield* forge.updateDescription({
          ...pinned,
          expectedBodyDigest: canonicalSha256({ body: original }),
          managedContent: 'new safe summary'
        })
      ).toMatchObject({ number: '7' })
      expect(sent.find(request => request.method === 'PATCH')?.body).toEqual({ body: expected })
      expect(
        yield* Effect.flip(
          forge.updateDescription({ ...pinned, expectedBodyDigest: '0'.repeat(64), managedContent: 'new safe summary' })
        )
      ).toMatchObject({ code: 'MERGE_CONFLICT' })
    })
  )

  it.effect('changes draft state and enqueues only the pinned pull request node and head', () =>
    Effect.gen(function* () {
      const { forge, sent } = github(request => {
        if (ends(request, '/branches/main')) return { commit: { sha: A } }

        if (ends(request, '/graphql')) {
          const query = text(request.body.query)

          if (query.includes('markPullRequestReadyForReview'))
            return { data: { markPullRequestReadyForReview: { pullRequest: { id: 'PR_node_7', isDraft: false } } } }

          if (query.includes('enqueuePullRequest'))
            return {
              data: { enqueuePullRequest: { mergeQueueEntry: { id: 'MQ_1', pullRequest: { id: 'PR_node_7' } } } }
            }

          return { data: { node: { id: 'PR_node_7', mergeQueueEntry: { id: 'MQ_1' } } } }
        }

        if (ends(request, '/pulls/7')) return pullRequest({ node_id: 'PR_node_7' })

        return undefined
      })

      expect(yield* forge.setDraft({ ...pinned, draft: false })).toMatchObject({ number: '7' })
      yield* forge.enqueue(pinned)
      expect(sent.filter(request => ends(request, '/graphql')).map(request => request.body)).toEqual([
        expect.objectContaining({ variables: { pullRequestId: 'PR_node_7' } }),
        expect.objectContaining({ variables: { pullRequestId: 'PR_node_7', expectedHeadOid: B } }),
        expect.objectContaining({ variables: { pullRequestId: 'PR_node_7' } })
      ])
    })
  )

  it.effect('reads only safe delivery state for description and draft reconciliation', () =>
    Effect.gen(function* () {
      const { forge } = github(request => {
        if (ends(request, '/branches/main')) return { commit: { sha: A } }

        if (ends(request, '/pulls/7')) return pullRequest({ body: 'Provider text.', draft: true })

        return undefined
      })

      expect(yield* forge.readDeliveryState(pinned)).toMatchObject({
        draft: true,
        bodyDigest: canonicalSha256({ body: 'Provider text.' })
      })
    })
  )

  const check = {
    sourceSha: B,
    effectMarker: 'marker-1',
    name: 'Kitman verification',
    status: 'completed' as const,
    conclusion: 'success' as const,
    title: 'Verification passed',
    summary: 'All declared commands passed.',
    requiredChecks: ['build']
  }

  it.effect('publishes safe SHA-pinned checks and rejects circular readiness gates', () =>
    Effect.gen(function* () {
      const { forge, sent } = github(() => ({
        id: 12,
        name: 'Kitman verification',
        head_sha: B,
        external_id: 'marker-1'
      }))

      expect(yield* forge.publishCheck(check)).toBe('12')
      expect(sent[0]).toMatchObject({
        method: 'POST',
        body: {
          name: 'Kitman verification',
          head_sha: B,
          external_id: 'marker-1',
          status: 'completed',
          conclusion: 'success',
          output: { title: 'Verification passed', summary: 'All declared commands passed.' }
        }
      })
      expect(sent[0]?.url.pathname).toBe('/api/v3/repos/group/kitman/check-runs')
      expect(
        yield* Effect.flip(forge.publishCheck({ ...check, name: 'build', title: 'Passed', summary: 'Passed.' }))
      ).toMatchObject({ code: 'CIRCULAR_CHECK_GATE' })
    })
  )

  it.effect('reconciles a check run by its provider-visible effect marker and exact SHA', () =>
    Effect.gen(function* () {
      const { forge } = github(request =>
        ends(request, '/check-runs')
          ? {
              total_count: 1,
              check_runs: [
                {
                  id: 12,
                  name: 'Kitman verification',
                  status: 'completed',
                  conclusion: 'success',
                  head_sha: B,
                  external_id: 'marker-1'
                }
              ]
            }
          : undefined
      )

      expect(yield* forge.findCheck({ sourceSha: B, effectMarker: 'marker-1' })).toBe('12')
    })
  )

  it.effect('closes and reopens only the exact pinned pull request', () =>
    Effect.gen(function* () {
      const { forge, sent } = github(request => {
        if (ends(request, '/branches/main')) return { commit: { sha: A } }

        if (ends(request, '/pulls/7')) return pullRequest({ state: request.method === 'PATCH' ? 'closed' : 'open' })

        return undefined
      })

      expect(yield* forge.setState({ ...pinned, state: 'closed' })).toMatchObject({ state: 'closed' })
      expect(sent.find(request => request.method === 'PATCH')?.body).toEqual({ state: 'closed' })
    })
  )

  const marked = 'Addressed in the current head.\n\n<!-- kitman-effect:marker-1 -->'

  const reviewThread = (comments: readonly JsonObject[]) => ({
    data: {
      repository: {
        pullRequest: {
          reviewThreads: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [
              {
                id: 'PRRT_1',
                isResolved: false,
                isOutdated: false,
                path: 'README.md',
                line: 1,
                comments: { nodes: comments }
              }
            ]
          }
        }
      }
    }
  })

  const threadComment = (databaseId: number, body: string, replyTo?: number) => ({
    databaseId,
    body,
    path: 'README.md',
    line: 1,
    createdAt: '2026-07-12T00:00:00Z',
    replyTo: replyTo === undefined ? null : { databaseId: replyTo },
    author: { __typename: 'User', login: 'reviewer', databaseId: 3 }
  })

  it.effect('replies to review threads only after exact revision validation', () =>
    Effect.gen(function* () {
      const { forge, sent } = github(request => {
        if (ends(request, '/branches/main')) return { commit: { sha: A } }

        if (ends(request, '/graphql')) return reviewThread([threadComment(123, 'Please fix.')])

        if (ends(request, '/comments/123/replies')) return { id: 456, in_reply_to_id: 123, body: marked }

        if (ends(request, '/pulls/7')) return pullRequest()

        return undefined
      })

      expect(
        yield* forge.replyToReviewThread({ ...pinned, commentId: '123', body: 'Addressed in the current head.' })
      ).toBe('456')
      expect(sent.find(request => ends(request, '/comments/123/replies'))).toMatchObject({
        method: 'POST',
        body: { body: marked }
      })
    })
  )

  it.effect('keeps one comment per key, editing it on a later post instead of adding another', () =>
    Effect.gen(function* () {
      const keyed = (body: string) => withCommentMarker(body, 'kitman-review')

      const issueComment = (id: number, body: string) => ({
        id,
        body,
        user: { login: 'kitman' },
        created_at: '2026-11-02T10:00:00Z',
        updated_at: '2026-11-02T10:00:00Z',
        html_url: `https://github.example.test/group/kitman/pull/7#issuecomment-${id}`
      })

      const first = github(request => {
        if (request.method === 'GET' && ends(request, '/issues/7/comments')) return []

        if (request.method === 'POST' && ends(request, '/issues/7/comments'))
          return issueComment(501, keyed('Two findings.'))

        return undefined
      })

      expect(yield* first.forge.upsertComment({ number: '7', key: 'kitman-review', body: 'Two findings.' })).toEqual({
        id: '501'
      })

      const later = github(request => {
        if (request.method === 'GET' && ends(request, '/issues/7/comments'))
          return [issueComment(501, keyed('Two findings.'))]

        if (request.method === 'PATCH' && ends(request, '/issues/comments/501'))
          return issueComment(501, keyed('One finding left.'))

        return undefined
      })

      expect(
        yield* later.forge.upsertComment({ number: '7', key: 'kitman-review', body: 'One finding left.' })
      ).toEqual({ id: '501' })
      expect(later.sent.filter(request => request.method === 'POST')).toEqual([])
      expect(
        yield* later.forge.findUpsertedComment({ number: '7', key: 'kitman-review', body: 'Two findings.' })
      ).toEqual({ id: '501' })
      expect(
        yield* later.forge.findUpsertedComment({ number: '7', key: 'kitman-review', body: 'Something else.' })
      ).toBeNull()
    })
  )

  it.effect('replies on an open review thread under its latest comment, and finds the reply by its marker', () =>
    Effect.gen(function* () {
      const { forge, sent } = github(request => {
        if (ends(request, '/graphql'))
          return reviewThread([threadComment(123, 'Please fix.'), threadComment(124, 'And the test.', 123)])

        // GitHub takes a reply on the thread's first comment, whichever comment it answers.
        if (ends(request, '/comments/123/replies')) return { id: 456, in_reply_to_id: 123, body: marked }

        return undefined
      })

      expect(
        yield* forge.replyOnThread({
          number: '7',
          threadId: 'PRRT_1',
          body: 'Addressed in the current head.',
          effectMarker: 'marker-1'
        })
      ).toEqual({ id: '456' })
      expect(sent.find(request => ends(request, '/comments/123/replies'))).toMatchObject({ method: 'POST' })

      const replied = github(request =>
        ends(request, '/graphql')
          ? reviewThread([threadComment(123, 'Please fix.'), threadComment(456, marked, 123)])
          : undefined
      )

      expect(
        yield* replied.forge.findThreadReply({ number: '7', threadId: 'PRRT_1', effectMarker: 'marker-1' })
      ).toEqual({ id: '456' })
    })
  )

  it.effect('reconciles a review reply by its provider-visible marker and parent thread', () =>
    Effect.gen(function* () {
      const { forge } = github(request => {
        if (ends(request, '/branches/main')) return { commit: { sha: A } }

        if (ends(request, '/graphql'))
          return reviewThread([
            threadComment(123, 'Please fix.'),
            threadComment(456, 'Addressed.\n\n<!-- kitman-effect:marker-1 -->', 123)
          ])

        if (ends(request, '/pulls/7')) return pullRequest()

        return undefined
      })

      expect(yield* forge.findReviewReply({ ...pinned, commentId: '123' })).toBe('456')
    })
  )

  it.effect('deletes only a confirmed merged source branch at the pinned SHA', () =>
    Effect.gen(function* () {
      let deleted = false

      const { forge, sent } = github(request => {
        if (ends(request, '/pulls/7')) return pullRequest({ state: 'closed', merged: true })

        if (ends(request, '/branches/main')) return { commit: { sha: A } }

        if (ends(request, '/branches/task-1'))
          return deleted ? response({ message: 'Not Found' }, 404) : { commit: { sha: B } }

        if (request.method === 'DELETE') {
          deleted = true

          return new Response(null, { status: 204 })
        }

        return undefined
      })

      yield* forge.deleteMergedBranch(pinned)
      expect(sent.find(request => request.method === 'DELETE')?.url.pathname).toMatch(
        /\/git\/refs\/heads(%2F|\/)task-1$/
      )
    })
  )

  it.effect('comments on a pull request with its marker, and finds the comment again by the marker alone', () =>
    Effect.gen(function* () {
      const comments: { readonly id: number; readonly body: string }[] = [{ id: 1, body: 'Looks good' }]

      const { forge } = github(request => {
        expect(request.url.pathname).toBe('/api/v3/repos/group/kitman/issues/7/comments')

        if (request.method !== 'POST') return comments
        const body = text(request.body.body)
        const comment = { id: comments.length + 1, body }
        comments.push(comment)

        return response(comment, 201)
      })

      expect(yield* forge.findComment({ number: '7', effectMarker: 'marker-1' })).toBeNull()
      expect(yield* forge.postComment({ number: '7', body: 'Kitman review', effectMarker: 'marker-1' })).toEqual({
        id: '2'
      })
      expect(comments[1]?.body).toBe('Kitman review\n\n<!-- kitman-effect:marker-1 -->')
      expect(yield* forge.findComment({ number: '7', effectMarker: 'marker-1' })).toEqual({ id: '2' })
    })
  )

  it.effect('publishes a release at a revision with its marker, and refuses one released outside the Run', () =>
    Effect.gen(function* () {
      const releases = new Map<string, JsonObject>()

      const { forge } = github(request => {
        if (request.method !== 'POST') {
          const found = releases.get(
            decodeURIComponent(request.url.pathname.replace('/api/v3/repos/group/kitman/releases/tags/', ''))
          )

          return found ?? response({ message: 'Not Found' }, 404)
        }

        expect(request.url.pathname).toBe('/api/v3/repos/group/kitman/releases')
        const posted = request.body

        const release = {
          id: releases.size + 1,
          tag_name: posted.tag_name ?? null,
          name: posted.name ?? null,
          body: posted.body ?? null,
          target_commitish: posted.target_commitish ?? null,
          html_url: `https://github.example/group/kitman/releases/tag/${text(posted.tag_name)}`
        }

        releases.set(text(posted.tag_name), release)

        return response(release, 201)
      })

      expect(yield* forge.findRelease({ tag: 'v1.4.0', effectMarker: 'marker-1' })).toBeNull()

      const published = yield* forge.publishRelease({
        tag: 'v1.4.0',
        sha: A,
        title: 'Release 1.4.0',
        notes: '- Faster totals',
        effectMarker: 'marker-1'
      })

      expect(published).toEqual({
        tag: 'v1.4.0',
        revision: A,
        url: 'https://github.example/group/kitman/releases/tag/v1.4.0'
      })
      expect(yield* forge.findRelease({ tag: 'v1.4.0', effectMarker: 'marker-1' })).toEqual(published)
      expect((yield* Effect.flip(forge.findRelease({ tag: 'v1.4.0', effectMarker: 'marker-2' }))).code).toBe(
        'RELEASE_CONFLICT'
      )
    })
  )

  it.effect(
    'reads a GitHub tag made outside Kitman, carrying its release title, notes and prerelease mark regardless of tag name',
    () =>
      Effect.gen(function* () {
        const { forge, sent } = github(request => {
          if (request.method === 'GET' && ends(request, '/git/ref/tags/v1.4.0'))
            return { ref: 'refs/tags/v1.4.0', object: { type: 'commit', sha: A } }

          if (request.method === 'GET' && ends(request, '/git/ref/tags/v1.3.0'))
            return { ref: 'refs/tags/v1.3.0', object: { type: 'tag', sha: 'c'.repeat(40) } }

          if (request.method === 'GET' && ends(request, `/git/tags/${'c'.repeat(40)}`))
            return { sha: 'c'.repeat(40), object: { type: 'commit', sha: B } }

          if (request.method === 'GET' && ends(request, '/releases/tags/v1.4.0'))
            return {
              id: 77,
              tag_name: 'v1.4.0',
              name: 'Preview 1.4.0',
              body: '- Preview notes',
              draft: false,
              prerelease: true,
              target_commitish: 'main',
              html_url: 'https://github.example/group/kitman/releases/tag/v1.4.0'
            }

          return response({ message: 'Not Found' }, 404)
        })

        expect(yield* forge.readTagged({ tag: 'v1.4.0' })).toEqual({
          revision: A,
          url: 'https://github.example/group/kitman/releases/tag/v1.4.0',
          title: 'Preview 1.4.0',
          notes: '- Preview notes',
          prerelease: true
        })
        expect(yield* forge.readTagged({ tag: 'v1.3.0' })).toEqual({ revision: B })
        expect(yield* forge.readTagged({ tag: 'v9.9.9' })).toBeNull()
        expect(sent.filter(request => request.method !== 'GET')).toEqual([])
      })
  )

  it.effect('opens a Run’s pull request with its marker, finds it by the marker, and rewrites it', () =>
    Effect.gen(function* () {
      const pulls: JsonObject[] = []

      const pull = (fields: JsonObject) =>
        pullRequest({
          ...fields,
          title: text(fields.title),
          head: { ref: 'kitman/run/run-1', sha: B, repo: { id: 42, full_name: 'group/kitman' } },
          html_url: 'https://github.example/group/kitman/pull/7'
        })

      const { forge } = github(request => {
        if (request.method === 'GET' && ends(request, '/pulls')) {
          expect(request.url.searchParams.get('head')).toBe('group:kitman/run/run-1')

          return pulls
        }

        if (request.method === 'GET' && ends(request, '/pulls/7')) return pulls[0]

        if (request.method === 'POST' && ends(request, '/pulls')) {
          expect(request.body.base).toBe('main')
          pulls.push(pull(request.body))

          return response(pulls[0] ?? null, 201)
        }

        if (request.method === 'PATCH' && ends(request, '/pulls/7')) {
          pulls[0] = pull({ ...pulls[0], ...request.body })

          return pulls[0]
        }

        return undefined
      })

      const lookup = { sourceBranch: 'kitman/run/run-1', effectMarker: 'marker-1' }
      const opened = { number: '7', url: 'https://github.example/group/kitman/pull/7' }

      expect(yield* forge.findRunChangeRequest(lookup)).toBeNull()
      expect(
        yield* forge.openRunChangeRequest({ ...lookup, targetBranch: 'main', title: 'Build it', body: 'Evidence' })
      ).toEqual(opened)
      expect(pulls[0]?.body).toBe('Evidence\n\n<!-- kitman-effect:marker-1 -->')
      expect(yield* forge.findRunChangeRequest(lookup)).toEqual(opened)
      expect(
        yield* forge.rewriteRunChangeRequest({
          number: '7',
          title: 'Build it',
          body: 'More evidence',
          effectMarker: 'marker-1'
        })
      ).toEqual(opened)
      expect(pulls[0]?.body).toBe('More evidence\n\n<!-- kitman-effect:marker-1 -->')
    })
  )

  it.effect('lists lightweight and annotated tags mapped to their peeled commit SHAs across pages', () =>
    Effect.gen(function* () {
      const page1 = Array.from({ length: 100 }, (_, index) => ({
        name: `v0.${index}.0`,
        commit: { sha: index.toString(16).padStart(40, '0') }
      }))

      const { forge, sent } = github(request => {
        if (request.method === 'GET' && ends(request, '/tags')) {
          const page = request.url.searchParams.get('page')

          return page === '1' ? page1 : [{ name: 'v1.0.0', commit: { sha: B } }]
        }

        return undefined
      })

      const listed = yield* forge.listTags()

      expect(Object.keys(listed)).toHaveLength(101)
      expect(listed['v0.0.0']).toBe('0'.repeat(40))
      expect(listed['v1.0.0']).toBe(B)
      expect(
        sent.filter(request => ends(request, '/tags')).map(request => request.url.searchParams.get('page'))
      ).toEqual(['1', '2'])
    })
  )

  it.effect('peels nested annotated tags when reading a GitHub tag', () =>
    Effect.gen(function* () {
      const { forge } = github(request => {
        if (request.method === 'GET' && ends(request, '/git/ref/tags/v2.0.0'))
          return { ref: 'refs/tags/v2.0.0', object: { type: 'tag', sha: C } }

        if (request.method === 'GET' && ends(request, `/git/tags/${C}`))
          return { sha: C, object: { type: 'tag', sha: D } }

        if (request.method === 'GET' && ends(request, `/git/tags/${D}`))
          return { sha: D, object: { type: 'commit', sha: B } }

        return response({ message: 'Not Found' }, 404)
      })

      expect(yield* forge.readTagged({ tag: 'v2.0.0' })).toEqual({ revision: B })
    })
  )

  it.effect('rejects a GitHub tag listing containing a malformed commit SHA', () =>
    Effect.gen(function* () {
      const { forge } = github(request =>
        request.method === 'GET' && ends(request, '/tags') ? [{ name: 'bad', commit: { sha: 'not-a-sha' } }] : undefined
      )

      expect(yield* Effect.flip(forge.listTags())).toMatchObject({ code: 'MALFORMED_PROVIDER_RESPONSE' })
    })
  )

  it.effect('fails closed with TAG_LIST_INCOMPLETE when tag pagination exceeds 1000 full pages', () =>
    Effect.gen(function* () {
      const { forge } = github(request => {
        if (request.method === 'GET' && ends(request, '/tags')) {
          const page = Number(request.url.searchParams.get('page') ?? '1')

          return Array.from({ length: 100 }, (_, index) => ({
            name: `v${page}.${index}.0`,
            commit: { sha: B }
          }))
        }

        return undefined
      })

      expect(yield* Effect.flip(forge.listTags())).toMatchObject({ code: 'TAG_LIST_INCOMPLETE' })
    })
  )

  it.effect('fails closed with TAG_UNREADABLE when nested tag indirection exceeds 5 hops', () =>
    Effect.gen(function* () {
      const { forge } = github(request => {
        if (request.method === 'GET' && ends(request, '/git/ref/tags/loop'))
          return { ref: 'refs/tags/loop', object: { type: 'tag', sha: C } }

        if (request.method === 'GET' && request.url.pathname.includes('/git/tags/'))
          return { sha: C, object: { type: 'tag', sha: C } }

        return response({ message: 'Not Found' }, 404)
      })

      expect(yield* Effect.flip(forge.readTagged({ tag: 'loop' }))).toMatchObject({ code: 'TAG_UNREADABLE' })
    })
  )

  it.effect('fails closed with TAG_UNREADABLE when an annotated tag points at an unsupported object type', () =>
    Effect.gen(function* () {
      const { forge } = github(request => {
        if (request.method === 'GET' && ends(request, '/git/ref/tags/blob-tag'))
          return { ref: 'refs/tags/blob-tag', object: { type: 'tag', sha: C } }

        if (request.method === 'GET' && ends(request, `/git/tags/${C}`))
          return { sha: C, object: { type: 'blob', sha: D } }

        return response({ message: 'Not Found' }, 404)
      })

      expect(yield* Effect.flip(forge.readTagged({ tag: 'blob-tag' }))).toMatchObject({ code: 'TAG_UNREADABLE' })
    })
  )
})
