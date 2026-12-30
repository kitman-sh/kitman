import { ForgeConflictError, ForgeLostResponseError, ForgeProviderError } from '@kitman/application'
import { GitLabDeliveryCertificationFixtures, canonicalSha256, getProcessTelemetry } from '@kitman/core'
import { encodeJsonStringSync, decodeJsonStringSync } from '@kitman/core/json'
import { isJsonObject, isString, type JsonObject, type JsonValue } from '@kitman/core/runtime-type'
import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import { withFakeFetch } from '../test/fake-fetch'
import { forgeFetch } from '../services/forge-http'
import {
  behindOn,
  checksOn,
  checksRequiredOn,
  findMergeOn,
  mergeOn,
  pipelineOn,
  requiredChecksOn
} from '../services/forge-writes.service'
import { ForgeClient } from './client'
import { DeliveryForge } from './forge'
import { forgeProvider } from './provider'

const A = 'a'.repeat(40)

const B = 'b'.repeat(40)

const C = 'c'.repeat(40)

const D = 'd'.repeat(40)

const E = 'e'.repeat(40)

interface Sent {
  readonly method: string
  readonly url: URL
  readonly headers: Headers
  readonly body: JsonObject
}

/** What the fake GitLab answers: a value is sent as JSON, a `Response` as is, and `undefined` is a 501. */
type Answer = JsonValue | Response | undefined

function response(body: JsonValue, status = 200, headers: Record<string, string> = {}) {
  return new Response(encodeJsonStringSync(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers }
  })
}

function mergeRequest(overrides: JsonObject = {}) {
  return {
    iid: 7,
    source_branch: 'task-1',
    target_branch: 'main',
    source_project_id: 42,
    target_project_id: 42,
    sha: B,
    diff_refs: { base_sha: A, head_sha: B },
    state: 'opened',
    squash: false,
    title: '[kitman-effect:marker-1] Task',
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

const project = '/api/v4/projects/group%2Fkitman'

/** A `DeliveryForge` over a fake self-managed GitLab. */
function gitlab(
  answer: (request: Sent) => Answer,
  options: { readonly host?: string; readonly id?: string; readonly owner?: string; readonly name?: string } = {}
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
        body: isJsonObject(parsed) ? parsed : {}
      }

      sent.push(request)
      const answered = answer(request)

      if (answered instanceof Response) return answered

      return answered === undefined
        ? response({ message: `Unexpected ${request.method} ${request.url.pathname}` }, 501)
        : response(answered)
    })

  const provider = forgeProvider(
    { forge: 'gitlab', host: options.host ?? 'gitlab.example.test', token: 'glpat-test-secret' },
    fetch
  )

  const client = new ForgeClient(provider, {
    owner: options.owner ?? 'group',
    name: options.name ?? 'kitman',
    id: options.id ?? '42'
  })

  return { forge: new DeliveryForge(client, '9'), client, sent }
}

const at = (request: Sent, path: string) => request.url.pathname === `${project}${path}`

const branches = (heads: Record<string, string | undefined>) => (request: Sent) => {
  const prefix = `${project}/repository/branches/`

  if (!request.url.pathname.startsWith(prefix)) return undefined
  const name = decodeURIComponent(request.url.pathname.slice(prefix.length))
  const head = heads[name]

  return head === undefined ? response({ message: '404 Branch Not Found' }, 404) : { name, commit: { id: head } }
}

describe('DeliveryForge on GitLab', () => {
  it.effect('uses the declared self-managed API base and never exposes credentials in evidence', () =>
    Effect.gen(function* () {
      const { forge, sent } = gitlab(() => ({ id: 42, path_with_namespace: 'group/kitman', default_branch: 'main' }))

      const result = yield* forge.readRepository()

      expect(result).toEqual({ repositoryId: '42', defaultBranch: 'main' })
      expect(sent[0]?.url.origin).toBe('https://gitlab.example.test')
      expect(sent[0]?.headers.get('authorization')).toBe('Bearer glpat-test-secret')
      expect(encodeJsonStringSync(result)).not.toContain('glpat-test-secret')
    })
  )

  it.effect('counts and times provider requests without recording the token', () => {
    const fetcher = withFakeFetch(() =>
      Response.json({ id: 42, path_with_namespace: 'group/kitman', default_branch: 'main' })
    )

    return Effect.gen(function* () {
      const telemetry = getProcessTelemetry('kitman-provider')
      const before = telemetry.snapshot().spans.filter(span => span.name === 'provider.http').length

      const provider = forgeProvider(
        { forge: 'gitlab', host: 'gitlab.example.test', token: 'secret-token' },
        yield* forgeFetch('gitlab', undefined)
      )

      yield* new DeliveryForge(
        new ForgeClient(provider, { owner: 'group', name: 'kitman', id: '42' }),
        '9'
      ).readRepository()

      const spans = telemetry.snapshot().spans.filter(span => span.name === 'provider.http')
      expect(fetcher.calls).toHaveLength(1)
      expect(spans.length).toBeGreaterThan(before)
      expect(spans.at(-1)?.attributes).toMatchObject({ provider_path: 'gitlab' })
      expect(telemetry.prometheus()).toContain('provider_delivery_total')
      expect(encodeJsonStringSync(telemetry.snapshot())).not.toContain('secret-token')
    }).pipe(fetcher.provide)
  })

  it.effect("reads the project's own id when Kitman only knows its path", () =>
    Effect.gen(function* () {
      const { forge } = gitlab(() => ({ id: 82188766, path_with_namespace: 'group/kitman', default_branch: 'main' }), {
        id: 'group/kitman'
      })

      expect(yield* forge.repositoryId()).toBe('82188766')
    })
  )

  it.effect('executes both independent GitLab certification rows', () =>
    Effect.gen(function* () {
      for (const fixture of GitLabDeliveryCertificationFixtures) {
        const { forge, sent } = gitlab(
          () => ({
            id: fixture.projectId,
            path_with_namespace: `${fixture.owner}/${fixture.repositoryName}`,
            default_branch: 'main'
          }),
          { host: fixture.host, id: fixture.projectId, owner: fixture.owner, name: fixture.repositoryName }
        )

        expect(yield* forge.readRepository()).toEqual({ repositoryId: fixture.projectId, defaultBranch: 'main' })
        expect(sent[0]?.url.origin).toBe(new URL(fixture.apiBaseUrl).origin)
      }
    })
  )

  it.effect('rejects a branch response that does not land on the pinned base SHA', () =>
    Effect.gen(function* () {
      const { forge } = gitlab(() => ({ name: 'task-1', commit: { id: C } }))

      expect(yield* Effect.flip(forge.createBranch('task-1', A))).toMatchObject({ code: 'TARGET_SHA_MISMATCH' })
    })
  )

  it.effect('pins branch creation to the exact base SHA and converts a lost response to unknown', () =>
    Effect.gen(function* () {
      const { forge, sent } = gitlab(() => {
        throw new TypeError('socket closed after write')
      })

      expect(yield* Effect.flip(forge.createBranch('kitman/epic-1/task-1', A))).toBeInstanceOf(ForgeLostResponseError)
      expect(sent[0]?.method).toBe('POST')
      expect(sent[0]?.url.searchParams.get('ref')).toBe(A)
      expect(sent[0]?.url.searchParams.get('branch')).toBe('kitman/epic-1/task-1')
    })
  )

  it.effect('rejects a moved target before creating an MR', () =>
    Effect.gen(function* () {
      const { forge, sent } = gitlab(branches({ 'task-1': B, main: C }))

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

  /** A merge request that merges, answering the merge itself with `merged`. */
  const merging = (
    merged: (request: Sent) => Answer,
    read: Parameters<typeof mergeRequest>[0] = {},
    settings: { readonly merge_method: string; readonly squash_option: string } = {
      merge_method: 'merge',
      squash_option: 'never'
    }
  ) => {
    let done = false

    return (request: Sent) => {
      if (at(request, '/merge_requests/7/merge')) {
        done = true

        return merged(request)
      }

      if (at(request, '')) return { id: 42, path_with_namespace: 'group/kitman', ...settings }

      return (
        branches({ main: done ? D : A })(request) ?? (at(request, '/merge_requests/7') ? mergeRequest(read) : undefined)
      )
    }
  }

  it.effect('guards merge with the exact source SHA and target SHA', () =>
    Effect.gen(function* () {
      const { forge, sent } = gitlab(merging(() => mergeRequest({ state: 'merged', merge_commit_sha: D })))

      expect(yield* forge.merge(pinned)).toBe(D)
      const merge = sent.find(request => request.method === 'PUT')
      expect(merge?.body).toMatchObject({ sha: B })
      expect(merge?.body).not.toHaveProperty('target_sha')
    })
  )

  it.effect('rejects a merge request whose effect marker does not match the requested effect', () =>
    Effect.gen(function* () {
      const { forge, sent } = gitlab(
        request =>
          branches({ main: A })(request) ??
          (at(request, '/merge_requests/7')
            ? mergeRequest({ title: '[kitman-effect:another-effect] Task' })
            : undefined)
      )

      expect(yield* Effect.flip(forge.merge(pinned))).toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' })
      expect(sent.some(request => request.method === 'PUT')).toBe(false)
    })
  )

  it.effect("merges a Run's merge request, whose marker is in its description, pinned to its branches and SHAs", () =>
    Effect.gen(function* () {
      const { effectMarker: _, ...run } = pinned
      const asRun = { title: 'Task', description: 'Evidence\n\n<!-- kitman-effect:build-1 -->' }

      const { forge } = gitlab(merging(() => mergeRequest({ ...asRun, state: 'merged', merge_commit_sha: D }), asRun))

      expect(yield* forge.merge(run)).toBe(D)
    })
  )

  it.effect('merges with the method the project allows, as a squash in a rebase-and-squash project', () =>
    Effect.gen(function* () {
      const { forge, sent } = gitlab(
        merging(
          () => mergeRequest({ state: 'merged', merge_commit_sha: D }),
          {},
          {
            merge_method: 'rebase_merge',
            squash_option: 'always'
          }
        )
      )

      expect(yield* forge.merge(pinned)).toBe(D)
      expect(sent.find(request => request.method === 'PUT')?.body).toMatchObject({ sha: B, squash: true })
    })
  )

  it.effect('requires an exact resulting SHA after merge confirmation', () =>
    Effect.gen(function* () {
      const { forge } = gitlab(merging(() => mergeRequest({ state: 'merged' })))

      expect(yield* Effect.flip(forge.merge(pinned))).toBeInstanceOf(ForgeLostResponseError)
    })
  )

  /** A merge request read by its approver, whose approvals `approvals` answers. */
  const approving = (approvals: () => Answer, approve?: () => Answer) => (request: Sent) => {
    if (request.url.pathname === '/api/v4/user') return { id: 9, username: 'kitman' }

    if (at(request, '/merge_requests/7/approve')) return approve?.()

    if (at(request, '/merge_requests/7/approvals')) return approvals()

    return branches({ main: A })(request) ?? (at(request, '/merge_requests/7') ? mergeRequest() : undefined)
  }

  it.effect('records a review only for the configured provider principal and exact revision', () =>
    Effect.gen(function* () {
      const { forge, sent } = gitlab(
        approving(
          () => ({ approved: true, approvals_left: 0, approved_by: [{ user: { id: 9 } }] }),
          () => ({ approved: true })
        )
      )

      expect(yield* forge.recordReview(pinned)).toBe('9')
      expect(sent.find(request => request.method === 'POST')?.body).toEqual({ sha: B })
    })
  )

  it.effect('reconciles an exact revert head and treats a 409 as a conflict', () =>
    Effect.gen(function* () {
      let reverted = false

      const { forge } = gitlab(request => {
        if (at(request, '/merge_requests/7/revert')) {
          reverted = true

          return { merge_commit_sha: D }
        }

        return (
          branches({ main: reverted ? D : A })(request) ??
          (at(request, '/merge_requests/7') ? mergeRequest({ state: 'merged' }) : undefined)
        )
      })

      expect(yield* forge.revert(pinned)).toBe(D)

      const conflicting = gitlab(merging(() => response({ message: 'conflict' }, 409)))

      expect(yield* Effect.flip(conflicting.forge.merge(pinned))).toMatchObject({ code: 'MERGE_CONFLICT' })
    })
  )

  // KIT-369: a rebase_merge project refuses a merge request behind its target with a 422, not a 405 or 409.
  it.effect('classifies the 422 GitLab refuses a merge request that needs a rebase with', () =>
    Effect.gen(function* () {
      const { forge } = gitlab(
        merging(
          () => response({ message: 'Branch cannot be merged' }, 422),
          { detailed_merge_status: 'need_rebase', merge_status: 'cannot_be_merged' },
          { merge_method: 'rebase_merge', squash_option: 'never' }
        )
      )

      const refused = yield* Effect.flip(forge.merge(pinned))

      expect(refused).toBeInstanceOf(ForgeProviderError)
      expect(refused).not.toMatchObject({ code: 'GITLAB_HTTP_422' })
    })
  )

  /**
   * A rebase_merge project whose merge request, opened from A at B, is behind `main` at `main` until GitLab rebases it
   * onto `main`'s head. `moves` sibling merges land on `main` right after each rebase; `rewritten` rebases a head
   * someone else pushed in the meantime, and `amended` one with other changes under the same message and author.
   * `lag` is how many looks GitLab is still rebasing for, and `stuck` the merge status it keeps once rebased.
   * `rebased` has it rebased onto `main` already, as a person or an earlier attempt left it. `fails` has GitLab give up
   * each rebase, finding a conflict with `main` too or none, and `synced` has its head merge its target in. `collapsed`
   * leaves the lines out of the comparison, as GitLab does for a large file, so only the patch ids tell `amended`.
   * `also` is the diff of a second file, the same at both heads.
   */
  const behind = (
    options: {
      readonly main?: string
      readonly conflicts?: boolean
      readonly checks?: number
      readonly moves?: number
      readonly rewritten?: boolean
      readonly amended?: boolean
      readonly lag?: number
      readonly stuck?: string
      readonly title?: string
      readonly rebased?: boolean
      readonly fails?: 'conflicting' | 'clean'
      readonly synced?: boolean
      readonly collapsed?: boolean
      readonly also?: JsonObject
    } = {}
  ) => {
    let failed = false

    const opened = (fields: JsonObject) =>
      mergeRequest({
        ...fields,
        ...(options.title === undefined ? undefined : { title: options.title }),
        ...(failed
          ? { merge_error: 'Rebase failed: Rebase locally, resolve all conflicts, then push the branch.' }
          : undefined)
      })

    const sha = (prefix: string, n: number) => `${prefix}${n}`.padEnd(40, '0')

    let main = options.main ?? D
    let rebases = options.rebased === true ? 1 : 0
    let head = rebases > 0 ? sha('c', rebases) : B
    let base = rebases > 0 ? main : A
    let checks = options.checks ?? 0
    let moves = options.moves ?? 0
    let lag = 0

    const commit = (id: string, parent: string) => ({
      id,
      parent_ids: options.synced === true && id === B ? [parent, D] : [parent],
      message: id === head && options.rewritten === true && rebases > 0 ? 'Someone else' : 'Task change',
      author_name: 'Kitman',
      author_email: 'kitman@example.test',
      authored_date: '2026-11-14T10:00:00Z'
    })

    return (request: Sent) => {
      if (at(request, '/merge_requests/7/rebase')) {
        if (options.fails !== undefined) {
          failed = true

          return { rebase_in_progress: true }
        }

        rebases++
        head = sha('c', rebases)
        base = main
        checks = options.checks ?? 0
        lag = options.lag ?? 0

        if (moves > 0) {
          moves--
          main = sha('d', rebases)
        }

        return { rebase_in_progress: true }
      }

      if (at(request, '/merge_requests/7') && request.url.searchParams.get('include_rebase_in_progress') === 'true') {
        const rebasing = lag > 0
        lag = Math.max(0, lag - 1)

        return opened({ sha: head, diff_refs: { base_sha: base, head_sha: head }, rebase_in_progress: rebasing })
      }

      if (at(request, '/repository/compare')) {
        const from = request.url.searchParams.get('from') ?? ''
        const to = request.url.searchParams.get('to') ?? ''

        const added = to !== B && options.amended === true ? '+other' : '+new'
        // The rebased change sits lower in the file, so only its hunk position differs.
        const hunk = to === B ? '@@ -1 +1 @@' : '@@ -3 +3 @@'

        return {
          commits: [commit(to, to === B ? A : from)],
          diffs: [
            {
              old_path: 'a.ts',
              new_path: 'a.ts',
              ...(options.collapsed === true
                ? { diff: '', collapsed: true, too_large: false }
                : { diff: `${hunk}\n context\n-old\n${added}\n`, collapsed: false, too_large: false })
            },
            ...(options.also === undefined ? [] : [options.also])
          ]
        }
      }

      if (at(request, '/merge_requests/7/versions'))
        return [
          ...(rebases > 0
            ? [{ head_commit_sha: head, patch_id_sha: options.amended === true ? '2'.repeat(40) : '1'.repeat(40) }]
            : []),
          { head_commit_sha: B, patch_id_sha: '1'.repeat(40) }
        ]

      if (at(request, '/merge_requests/7/merge')) {
        if (request.body.sha !== head) return response({ message: 'SHA does not match HEAD of source branch' }, 409)

        if (rebases === 0 || base !== main || checks > 0 || options.conflicts === true || options.stuck !== undefined)
          return response({ message: 'Branch cannot be merged' }, 422)
        main = E

        return opened({
          sha: head,
          diff_refs: { base_sha: base, head_sha: head },
          state: 'merged',
          merge_commit_sha: E
        })
      }

      if (at(request, ''))
        return { id: 42, path_with_namespace: 'group/kitman', merge_method: 'rebase_merge', squash_option: 'never' }

      if (at(request, '/merge_requests/7') && lag > 0)
        return opened({ sha: B, diff_refs: { base_sha: A, head_sha: B }, detailed_merge_status: 'need_rebase' })

      if (at(request, '/merge_requests/7') && checks > 0 && rebases > 0) {
        checks--

        return opened({
          sha: head,
          diff_refs: { base_sha: base, head_sha: head },
          detailed_merge_status: 'checking'
        })
      }

      return (
        branches({ main })(request) ??
        (at(request, '/merge_requests/7')
          ? opened({
              sha: head,
              diff_refs: { base_sha: base, head_sha: head },
              detailed_merge_status:
                options.conflicts === true
                  ? 'conflict'
                  : base === main && rebases > 0
                    ? (options.stuck ?? 'mergeable')
                    : 'need_rebase',
              has_conflicts: options.conflicts === true || (failed && options.fails === 'conflicting')
            })
          : undefined)
      )
    }
  }

  /** A merge request GitLab never finds mergeable, still checking it; `pushed` is a head pushed after the first look. */
  const checking = (pushed?: string) => {
    let looks = 0

    return (request: Sent) => {
      if (at(request, '/merge_requests/7/merge')) return response({ message: 'Branch cannot be merged' }, 422)

      if (at(request, ''))
        return { id: 42, path_with_namespace: 'group/kitman', merge_method: 'merge', squash_option: 'never' }

      if (!at(request, '/merge_requests/7')) return branches({ main: A })(request)
      looks++
      const head = pushed !== undefined && looks > 2 ? pushed : B

      return mergeRequest({ detailed_merge_status: 'checking', sha: head, diff_refs: { base_sha: A, head_sha: head } })
    }
  }

  const puts = (sent: readonly Sent[]) =>
    sent.flatMap(request => (request.method === 'PUT' ? [request.url.pathname.slice(project.length)] : []))

  /** What Kitman pins: the merge request's head and `main`'s head now. */
  const behindMain = { ...pinned, targetSha: D }

  it.effect('reads a merge request as behind while its merge base is not the head of its target', () =>
    Effect.gen(function* () {
      const { client, sent } = gitlab(branches({ main: C }))

      expect(yield* behindOn(client, { targetBranch: 'main', targetSha: A }, B)).toBe(true)
      expect(yield* behindOn(client, { targetBranch: 'main', targetSha: C }, B)).toBe(false)
      expect(yield* behindOn(client, { targetBranch: 'gone', targetSha: C }, B)).toBeUndefined()
      expect(sent.some(request => at(request, '/repository/compare'))).toBe(false)
    })
  )

  it.effect('reads the jobs of every pipeline on a commit, and a canceled one apart from a failed one', () =>
    Effect.gen(function* () {
      const job = (id: number, name: string, status: string) => ({ id, sha: B, name, status })

      const { client } = gitlab(request =>
        at(request, `/repository/commits/${B}/statuses`)
          ? [job(1, 'unit', 'success'), job(2, 'e2e', 'failed'), job(3, 'unit', 'running'), job(4, 'e2e', 'canceled')]
          : undefined
      )

      expect(yield* checksOn(client, B)).toEqual([
        { name: 'unit', status: 'success' },
        { name: 'e2e', status: 'failed' },
        { name: 'unit', status: 'running' },
        { name: 'e2e', status: 'canceled' }
      ])
    })
  )

  it.effect('reads whether a merge waits for the pipeline to succeed from the project', () =>
    Effect.gen(function* () {
      const requires = (only_allow_merge_if_pipeline_succeeds: boolean) =>
        checksRequiredOn(
          gitlab(request =>
            request.url.pathname === project
              ? { id: 42, path_with_namespace: 'group/kitman', only_allow_merge_if_pipeline_succeeds }
              : at(request, '/approval_rules')
                ? []
                : branches({ main: C })(request)
          ).client,
          'main'
        )

      expect(yield* requires(true)).toBe(true)
      expect(yield* requires(false)).toBe(false)
    })
  )

  it.effect('names no required checks, as a project asks for its whole pipeline or none of it', () =>
    Effect.gen(function* () {
      const { client } = gitlab(request =>
        request.url.pathname === project
          ? { id: 42, path_with_namespace: 'group/kitman', only_allow_merge_if_pipeline_succeeds: true }
          : at(request, '/approval_rules')
            ? []
            : branches({ main: C })(request)
      )

      expect(yield* requiredChecksOn(client, 'main')).toBeUndefined()
    })
  )

  it.effect("reads whether a pipeline's merge request is behind only when asked, with no branch read otherwise", () =>
    Effect.gen(function* () {
      const answer = (request: Sent) =>
        at(request, '/merge_requests/7')
          ? mergeRequest()
          : at(request, '/merge_requests/7/pipelines')
            ? []
            : branches({ main: C })(request)

      const asked = gitlab(answer)
      const unasked = gitlab(answer)

      expect(yield* pipelineOn(asked.client, { number: '7', behind: true })).toMatchObject({
        head: B,
        jobs: [],
        behind: true
      })
      expect(yield* pipelineOn(unasked.client, { number: '7' })).not.toHaveProperty('behind')
      expect(unasked.sent.some(request => request.url.pathname.includes('/repository/branches/'))).toBe(false)
    })
  )

  it.effect('classifies a refused merge by the merge status GitLab reports', () =>
    Effect.gen(function* () {
      expect(yield* Effect.flip(gitlab(behind({ main: A })).forge.merge(pinned))).toMatchObject({
        code: 'MERGE_NEEDS_REBASE'
      })
      expect(yield* Effect.flip(gitlab(behind({ main: A, conflicts: true })).forge.merge(pinned))).toMatchObject({
        code: 'MERGE_CONFLICT'
      })
      expect(yield* Effect.flip(gitlab(checking()).forge.merge(pinned))).toMatchObject({ code: 'MERGE_NOT_READY' })
    })
  )

  it.live('rebases a merge request behind its target when asked to, waits for a fresh status, and merges it', () =>
    Effect.gen(function* () {
      const { forge, sent } = gitlab(behind({ checks: 2 }))

      expect(yield* forge.mergeWhenReady(behindMain, { rebase: true, pause: 0 })).toEqual({
        revision: E,
        head: 'c1'.padEnd(40, '0')
      })
      expect(puts(sent)).toEqual(['/merge_requests/7/rebase', '/merge_requests/7/merge'])
      expect(sent.findLast(request => at(request, '/merge_requests/7/merge'))?.body).toMatchObject({
        sha: 'c1'.padEnd(40, '0')
      })
    })
  )

  it.live('rebases again when a sibling merge moves the target after the rebase', () =>
    Effect.gen(function* () {
      const { forge, sent } = gitlab(behind({ moves: 1 }))

      expect(yield* forge.mergeWhenReady(behindMain, { rebase: true, pause: 0 })).toEqual({
        revision: E,
        head: 'c2'.padEnd(40, '0')
      })
      expect(puts(sent)).toEqual(['/merge_requests/7/rebase', '/merge_requests/7/rebase', '/merge_requests/7/merge'])
    })
  )

  it.live('never rebases a merge request it was not asked to, so only the head that was checked merges', () =>
    Effect.gen(function* () {
      const { forge, sent } = gitlab(behind({ main: A }))

      expect(yield* Effect.flip(forge.mergeWhenReady(pinned, { pause: 0 }))).toMatchObject({
        code: 'MERGE_NEEDS_REBASE'
      })
      expect(puts(sent)).toEqual(['/merge_requests/7/merge'])
    })
  )

  it.live('merges a rebase GitLab finishes only after Kitman stopped waiting for it', () =>
    Effect.gen(function* () {
      const { forge, sent } = gitlab(behind({ lag: 7 }))

      expect(yield* forge.mergeWhenReady(behindMain, { rebase: true, pause: 0 })).toEqual({
        revision: E,
        head: 'c1'.padEnd(40, '0')
      })
      expect(puts(sent).filter(path => path.endsWith('/rebase'))).toHaveLength(1)
    })
  )

  it.live('refuses a rebased head that is not the pinned commits on the target', () =>
    Effect.gen(function* () {
      const { forge, sent } = gitlab(behind({ rewritten: true }))

      expect(yield* Effect.flip(forge.mergeWhenReady(behindMain, { rebase: true, pause: 0 }))).toMatchObject({
        code: 'SOURCE_REWRITTEN'
      })
      expect(puts(sent)).toEqual(['/merge_requests/7/rebase'])
    })
  )

  it.live('refuses a rebased head whose changes differ from the pinned ones under the same messages', () =>
    Effect.gen(function* () {
      const { forge, sent } = gitlab(behind({ amended: true }))

      expect(yield* Effect.flip(forge.mergeWhenReady(behindMain, { rebase: true, pause: 0 }))).toMatchObject({
        code: 'SOURCE_REWRITTEN'
      })
      expect(puts(sent)).toEqual(['/merge_requests/7/rebase'])
    })
  )

  it.live('proves a rebase by the patch ids where GitLab leaves out the lines of a large file', () =>
    Effect.gen(function* () {
      const same = gitlab(behind({ collapsed: true }))
      const amended = gitlab(behind({ collapsed: true, amended: true }))

      expect(yield* same.forge.mergeWhenReady(behindMain, { rebase: true, pause: 0 })).toEqual({
        revision: E,
        head: 'c1'.padEnd(40, '0')
      })
      expect(yield* Effect.flip(amended.forge.mergeWhenReady(behindMain, { rebase: true, pause: 0 }))).toMatchObject({
        code: 'SOURCE_REWRITTEN'
      })
      expect(puts(amended.sent)).toEqual(['/merge_requests/7/rebase'])
    })
  )

  /**
   * `behind`, whose rebase also moved the context of a hunk, so GitLab gives the two heads different patch ids, and
   * whose second file has `diff`. `blobs` are the hashes of `docs/logo.png` at the built and the rebased head.
   */
  const drifted = (diff: JsonObject, blobs: readonly [built: string, rebased: string] = ['5', '5']) => {
    const rebasing = behind({ also: diff })

    return (request: Sent) => {
      if (at(request, '/merge_requests/7/versions'))
        return [
          { head_commit_sha: 'c1'.padEnd(40, '0'), patch_id_sha: '2'.repeat(40) },
          { head_commit_sha: B, patch_id_sha: '1'.repeat(40) }
        ]

      if (at(request, '/repository/tree') && request.url.searchParams.get('path') === 'docs') {
        const blob = request.url.searchParams.get('ref') === B ? blobs[0] : blobs[1]

        return [{ id: blob.repeat(40), name: 'logo.png', type: 'blob', path: 'docs/logo.png', mode: '100644' }]
      }

      return rebasing(request)
    }
  }

  const whole = { collapsed: false, too_large: false }

  const logo = {
    ...whole,
    old_path: 'docs/logo.png',
    new_path: 'docs/logo.png',
    diff: 'Binary files a/docs/logo.png and b/docs/logo.png differ\n'
  }

  it.live.each([
    ['a pure rename', { ...whole, old_path: 'b.ts', new_path: 'c.ts', renamed_file: true, diff: '' }],
    ['a mode change', { ...whole, old_path: 'run', new_path: 'run', a_mode: '100644', b_mode: '100755', diff: '' }],
    ['an empty new file', { ...whole, old_path: '.keep', new_path: '.keep', new_file: true, diff: '' }],
    ['an unchanged binary file', logo],
    ['a removed binary file', { ...logo, old_path: 'old.png', new_path: 'old.png', deleted_file: true }]
  ] as const)('merges a rebase with %s, though the context of another change moved', ([, diff]) =>
    Effect.gen(function* () {
      const { forge } = gitlab(drifted(diff))

      expect(yield* forge.mergeWhenReady(behindMain, { rebase: true, pause: 0 })).toEqual({
        revision: E,
        head: 'c1'.padEnd(40, '0')
      })
    })
  )

  it.live.each([
    ['a binary file differs', logo, ['5', '6']],
    ['GitLab leaves out a file too large to show', { ...logo, diff: '', too_large: true }, ['5', '5']],
    [
      'a GitLab before 18.4 does not say why a diff is empty',
      { old_path: 'b.ts', new_path: 'b.ts', diff: '' },
      ['5', '5']
    ]
  ] as const)('refuses a rebase with another patch id when %s', ([, diff, blobs]) =>
    Effect.gen(function* () {
      const { forge, sent } = gitlab(drifted(diff, blobs))

      expect(yield* Effect.flip(forge.mergeWhenReady(behindMain, { rebase: true, pause: 0 }))).toMatchObject({
        code: 'SOURCE_REWRITTEN'
      })
      expect(puts(sent)).toEqual(['/merge_requests/7/rebase'])
    })
  )

  it.live('refuses a rebase of a large file GitLab gives no patch id for', () =>
    Effect.gen(function* () {
      const collapsed = behind({ collapsed: true })

      const { forge } = gitlab(request =>
        at(request, '/merge_requests/7/versions')
          ? [{ head_commit_sha: 'c1'.padEnd(40, '0'), patch_id_sha: null }, { head_commit_sha: B }]
          : collapsed(request)
      )

      expect(yield* Effect.flip(forge.mergeWhenReady(behindMain, { rebase: true, pause: 0 }))).toMatchObject({
        code: 'SOURCE_REWRITTEN'
      })
    })
  )

  it.live('asks GitLab whether it is still rebasing, since a plain read leaves that out', () =>
    Effect.gen(function* () {
      const { forge, sent } = gitlab(behind({ lag: 3 }))

      expect(yield* forge.mergeWhenReady(behindMain, { rebase: true, pause: 0 })).toEqual({
        revision: E,
        head: 'c1'.padEnd(40, '0')
      })
      expect(
        sent.filter(request => request.url.searchParams.get('include_rebase_in_progress') === 'true')
      ).not.toHaveLength(0)
      expect(puts(sent)).toEqual(['/merge_requests/7/rebase', '/merge_requests/7/merge'])
    })
  )

  it.live('leaves a merge request that conflicts with its target unrebased', () =>
    Effect.gen(function* () {
      const { forge, sent } = gitlab(behind({ main: A, conflicts: true }))

      expect(yield* Effect.flip(forge.mergeWhenReady({ ...pinned }, { rebase: true, pause: 0 }))).toMatchObject({
        code: 'MERGE_CONFLICT'
      })
      expect(puts(sent)).toEqual(['/merge_requests/7/merge'])
    })
  )

  it.live('gives up on a merge request GitLab never finds mergeable after its attempts', () =>
    Effect.gen(function* () {
      const { forge, sent } = gitlab(checking())

      expect(yield* Effect.flip(forge.mergeWhenReady(pinned, { pause: 0, attempts: 3 }))).toMatchObject({
        code: 'MERGE_NOT_READY'
      })
      expect(sent.filter(request => at(request, '/merge_requests/7/merge'))).toHaveLength(3)
    })
  )

  it.live('does not merge a head pushed while it waits for GitLab to find the merge request mergeable', () =>
    Effect.gen(function* () {
      const { forge, sent } = gitlab(checking(D))

      expect(yield* Effect.flip(forge.mergeWhenReady(pinned, { pause: 0, attempts: 3 }))).toMatchObject({
        code: 'SOURCE_REWRITTEN'
      })
      expect(sent.filter(request => at(request, '/merge_requests/7/merge'))).toHaveLength(1)
    })
  )

  describe('merging a ChangeRequest for a Loop', () => {
    const unmarked = { title: 'Task' }

    /** A merge request already merged as `merged`, on a target another merge has moved to `D` since. */
    const mergedEarlier = (merged: JsonObject) => (request: Sent) =>
      branches({ main: D })(request) ??
      (at(request, '/merge_requests/7') ? mergeRequest({ ...unmarked, state: 'merged', ...merged }) : undefined)

    it.effect('gives the revision a merged ChangeRequest merged as, not where its target is after a later merge', () =>
      Effect.gen(function* () {
        const mergeCommit = gitlab(mergedEarlier({ merge_commit_sha: C }))
        const fastForwarded = gitlab(mergedEarlier({ merge_commit_sha: null }))

        expect(yield* mergeOn(mergeCommit.forge, '7', B, false)).toEqual({ status: 'merged', revision: C })
        expect(yield* findMergeOn(mergeCommit.forge, '7')).toEqual({ revision: C })
        expect(yield* mergeOn(fastForwarded.forge, '7', B, false)).toEqual({ status: 'merged', revision: B })
        expect(yield* findMergeOn(fastForwarded.forge, '7')).toEqual({ revision: B })
        expect(yield* findMergeOn(gitlab(mergedEarlier({ state: 'opened' })).forge, '7')).toBeNull()
      })
    )

    it.effect(
      'refuses to name a revision for a squash GitLab names no commit for, as its head is not on the target',
      () =>
        Effect.gen(function* () {
          const squashed = gitlab(mergedEarlier({ merge_commit_sha: null, squash_commit_sha: null, squash: true }))

          expect(yield* Effect.flip(mergeOn(squashed.forge, '7', B, false))).toMatchObject({ code: 'step_refused' })
          expect(yield* Effect.flip(findMergeOn(squashed.forge, '7'))).toMatchObject({ code: 'step_refused' })
        })
    )

    it.effect('finds a fast-forward merge of the pinned head, as merging it confirms one', () =>
      Effect.gen(function* () {
        const merged = (main: string) =>
          gitlab(
            request =>
              branches({ main })(request) ??
              (at(request, '/merge_requests/7') ? mergeRequest({ state: 'merged', merge_commit_sha: null }) : undefined)
          ).forge

        expect(yield* merged(B).findMerge(pinned)).toMatchObject({ resultingSha: B })
        expect(yield* merged(D).findMerge(pinned)).toBeNull()
      })
    )

    it.effect('gives the head a fast-forward project lands as is, where GitLab names no merge commit', () =>
      Effect.gen(function* () {
        let done = false

        const { forge } = gitlab(request => {
          if (at(request, '/merge_requests/7/merge')) {
            done = true

            return mergeRequest({ ...unmarked, state: 'merged', merge_commit_sha: null })
          }

          if (at(request, ''))
            return { id: 42, path_with_namespace: 'group/kitman', merge_method: 'ff', squash_option: 'never' }

          return (
            branches({ main: done ? B : A })(request) ??
            (at(request, '/merge_requests/7') ? mergeRequest(unmarked) : undefined)
          )
        })

        expect(yield* mergeOn(forge, '7', B, false)).toEqual({ status: 'merged', revision: B })
      })
    )

    it.live('rebases and merges a ticket behind its integration branch', () =>
      Effect.gen(function* () {
        expect(
          yield* mergeOn(gitlab(behind(unmarked)).forge, '7', B, true, {
            pause: 0
          })
        ).toEqual({
          status: 'merged',
          revision: E,
          rebasedTo: 'c1'.padEnd(40, '0')
        })
      })
    )

    it.live(
      'hands a ChangeRequest GitLab refuses back as a conflict that says whether it is behind, conflicting or held',
      () =>
        Effect.gen(function* () {
          const behindOnly = { status: 'conflict', reason: 'behind' }

          expect(yield* mergeOn(gitlab(behind(unmarked)).forge, '7', B, false, { pause: 0 })).toEqual(behindOnly)
          expect(yield* mergeOn(gitlab(behind({ ...unmarked, main: A })).forge, '7', B, false, { pause: 0 })).toEqual(
            behindOnly
          )
          expect(
            yield* mergeOn(gitlab(behind({ ...unmarked, main: A, conflicts: true })).forge, '7', B, true, { pause: 0 })
          ).toEqual({ status: 'conflict', reason: 'conflicts' })
          expect(
            yield* mergeOn(gitlab(behind({ ...unmarked, moves: 9 })).forge, '7', B, true, { pause: 0, attempts: 3 })
          ).toEqual(behindOnly)
          expect(
            yield* mergeOn(gitlab(behind({ ...unmarked, stuck: 'ci_must_pass' })).forge, '7', B, true, {
              pause: 0,
              attempts: 3
            })
          ).toEqual({ status: 'conflict', reason: 'not_ready' })
        })
    )

    /**
     * A merge request level with `main` that GitLab merges as `C` and still answers the merge call with `status`, as it
     * did for two ticket merges into one integration branch at once; `lands` false refuses without merging.
     */
    const landedThenRefused = (status: number, lands = true) => {
      let merged = false

      return (request: Sent) => {
        if (at(request, '/merge_requests/7/merge') || at(request, '/merge_requests/7/rebase')) {
          merged ||= lands && request.url.pathname.endsWith('/merge')

          return response({ message: `${status} Refused` }, status)
        }

        if (at(request, ''))
          return { id: 42, path_with_namespace: 'group/kitman', merge_method: 'merge', squash_option: 'never' }

        return (
          branches({ main: merged ? C : A })(request) ??
          (at(request, '/merge_requests/7')
            ? mergeRequest(
                merged
                  ? { ...unmarked, state: 'merged', merge_commit_sha: C, detailed_merge_status: 'not_open' }
                  : { ...unmarked, detailed_merge_status: lands ? 'mergeable' : 'conflict', has_conflicts: !lands }
              )
            : undefined)
        )
      }
    }

    // KIT-1060
    it.live('takes a merge GitLab made and then refused with 403 or 405 as merged, rebasing or not', () =>
      Effect.gen(function* () {
        for (const status of [403, 405])
          for (const rebase of [false, true]) {
            const { forge, sent } = gitlab(landedThenRefused(status))

            expect(yield* mergeOn(forge, '7', B, rebase, { pause: 0, attempts: 3 })).toEqual({
              status: 'merged',
              revision: C
            })
            expect(puts(sent).filter(path => path.endsWith('/merge'))).toHaveLength(1)
          }
      })
    )

    it.live('still hands a merge GitLab refused with 405 and did not make back as a conflict', () =>
      Effect.gen(function* () {
        expect(yield* mergeOn(gitlab(landedThenRefused(405, false)).forge, '7', B, false, { pause: 0 })).toEqual({
          status: 'conflict',
          reason: 'conflicts'
        })
      })
    )

    it.live('merges a ticket a person rebased before the Run resumed, once it is the checked head replayed', () =>
      Effect.gen(function* () {
        const { forge, sent } = gitlab(behind({ ...unmarked, rebased: true }))

        expect(yield* mergeOn(forge, '7', B, true, { pause: 0 })).toEqual({
          status: 'merged',
          revision: E,
          rebasedTo: 'c1'.padEnd(40, '0')
        })
        expect(puts(sent)).toEqual(['/merge_requests/7/merge'])
      })
    )

    const rebasedHead = 'c1'.padEnd(40, '0')

    /**
     * A ticket whose Build committed, fixed its Review's findings and then merged an older `main` in as its head `B`,
     * before a rebase onto `main` dropped that merge; `pushed` adds a commit on top of the rebased ones.
     */
    const rebasedPastItsMerge = (
      options: { readonly amended?: boolean; readonly pushed?: boolean; readonly collapsed?: boolean } = {}
    ) => {
      const rebased = behind({
        ...unmarked,
        rebased: true,
        checks: 2,
        amended: options.amended === true,
        collapsed: options.collapsed === true
      })

      const work = {
        id: 'f'.repeat(40),
        parent_ids: [A],
        message: 'Task change',
        author_name: 'Kitman',
        author_email: 'kitman@example.test',
        authored_date: '2026-11-14T10:00:00Z'
      }

      const fix = {
        ...work,
        id: '9'.repeat(40),
        parent_ids: [work.id],
        message: 'Review fixes',
        authored_date: '2026-11-14T10:30:00Z'
      }

      const baseSync = {
        ...work,
        id: B,
        parent_ids: [fix.id, C],
        message: "Merge remote-tracking branch 'origin/main'",
        authored_date: '2026-11-14T11:00:00Z'
      }

      const replayedWork = { ...work, id: '1'.repeat(40), parent_ids: [D] }

      const replayedFix = {
        ...fix,
        id: options.pushed === true ? '2'.repeat(40) : rebasedHead,
        parent_ids: [replayedWork.id]
      }

      const pushed = { ...work, id: rebasedHead, parent_ids: [replayedFix.id], message: 'Another change' }
      const replayed = [replayedWork, replayedFix, ...(options.pushed === true ? [pushed] : [])]

      return (request: Sent) => {
        const answer = rebased(request)

        if (!at(request, '/repository/compare') || answer instanceof Response || !isJsonObject(answer)) return answer

        return { ...answer, commits: request.url.searchParams.get('to') === B ? [work, fix, baseSync] : replayed }
      }
    }

    // KIT-1221
    it.live('merges a ticket whose built head merged its target in, once a rebase dropped only that merge', () =>
      Effect.gen(function* () {
        const { forge, sent } = gitlab(rebasedPastItsMerge())

        expect(yield* mergeOn(forge, '7', B, true, { pause: 0 })).toEqual({
          status: 'merged',
          revision: E,
          rebasedTo: rebasedHead
        })
        expect(puts(sent).at(-1)).toBe('/merge_requests/7/merge')
      })
    )

    it.live.each([
      ['a commit was pushed after the rebase', { pushed: true }],
      ['the rebased changes differ from the built ones', { amended: true }],
      ['a large file differs, whose lines GitLab leaves out', { amended: true, collapsed: true }]
    ] as const)('hands a ticket whose merge a rebase dropped back as moved when %s', ([, options]) =>
      Effect.gen(function* () {
        const { forge, sent } = gitlab(rebasedPastItsMerge(options))

        expect(yield* mergeOn(forge, '7', B, true, { pause: 0 })).toEqual({ status: 'moved', head: rebasedHead })
        expect(puts(sent)).toEqual([])
      })
    )

    it.live('hands a ticket someone changed after it was built back as moved, even where GitLab rebases', () =>
      Effect.gen(function* () {
        expect(
          yield* mergeOn(gitlab(behind({ ...unmarked, rebased: true, amended: true })).forge, '7', B, true, {
            pause: 0
          })
        ).toEqual({ status: 'moved', head: 'c1'.padEnd(40, '0') })
      })
    )

    it.live('reads a ChangeRequest GitLab answered incompletely again, and merges it', () =>
      Effect.gen(function* () {
        let looks = 0
        let merged = false

        const { forge, sent } = gitlab(request => {
          if (at(request, '/merge_requests/7/merge')) {
            merged = true

            return mergeRequest({ ...unmarked, state: 'merged', merge_commit_sha: C })
          }

          if (at(request, ''))
            return { id: 42, path_with_namespace: 'group/kitman', merge_method: 'merge', squash_option: 'never' }

          if (at(request, '/merge_requests/7') && !merged && looks++ < 2)
            return mergeRequest({ ...unmarked, diff_refs: null })

          return (
            branches({ main: merged ? C : A })(request) ??
            (at(request, '/merge_requests/7')
              ? mergeRequest({ ...unmarked, detailed_merge_status: 'mergeable' })
              : undefined)
          )
        })

        expect(yield* mergeOn(forge, '7', B, true, { pause: 0 })).toEqual({ status: 'merged', revision: C })
        expect(sent.filter(request => at(request, '/merge_requests/7/merge'))).toHaveLength(1)
      })
    )

    it.live('reports a refusal GitLab gives once it answers a ChangeRequest completely', () =>
      Effect.gen(function* () {
        let looks = 0
        const conflicting = behind({ ...unmarked, main: A, conflicts: true })

        const { forge } = gitlab(request =>
          at(request, '/merge_requests/7') && looks++ < 2
            ? mergeRequest({ ...unmarked, diff_refs: null })
            : conflicting(request)
        )

        expect(yield* mergeOn(forge, '7', B, true, { pause: 0 })).toEqual({ status: 'conflict', reason: 'conflicts' })
      })
    )

    it.live('stops at a rebase GitLab gives up, and says whether the ChangeRequest conflicts or is only behind', () =>
      Effect.gen(function* () {
        for (const [fails, reason] of [
          ['clean', 'behind'],
          ['conflicting', 'conflicts']
        ] as const) {
          const { forge, sent } = gitlab(behind({ ...unmarked, fails }))

          expect(yield* mergeOn(forge, '7', B, true, { pause: 0 })).toEqual({ status: 'conflict', reason })
          expect(puts(sent)).toEqual(['/merge_requests/7/rebase'])
        }
      })
    )

    it.live(
      'leaves a ChangeRequest that merged its target in unrebased, as a rebase drops what that merge settled',
      () =>
        Effect.gen(function* () {
          const { forge, sent } = gitlab(behind({ ...unmarked, synced: true }))

          expect(yield* mergeOn(forge, '7', B, true, { pause: 0 })).toEqual({ status: 'conflict', reason: 'behind' })
          expect(puts(sent)).toEqual([])
        })
    )

    it.live('fails a merge GitLab never answers completely, without merging it', () =>
      Effect.gen(function* () {
        const { forge, sent } = gitlab(request =>
          at(request, '/merge_requests/7')
            ? mergeRequest({ ...unmarked, diff_refs: null })
            : branches({ main: A })(request)
        )

        expect(yield* Effect.flip(mergeOn(forge, '7', B, true, { pause: 0 }))).toMatchObject({
          code: 'MALFORMED_PROVIDER_RESPONSE'
        })
        expect(sent.filter(request => at(request, '/merge_requests/7/merge'))).toHaveLength(0)
      })
    )

    it.live('hands a rebased head that is not the checked one back as moved', () =>
      Effect.gen(function* () {
        expect(
          yield* mergeOn(gitlab(behind({ ...unmarked, rewritten: true })).forge, '7', B, true, { pause: 0 })
        ).toEqual({ status: 'moved', head: 'c1'.padEnd(40, '0') })
      })
    )
  })

  it.effect('fails closed when approval state is incomplete', () =>
    Effect.gen(function* () {
      const { forge } = gitlab(approving(() => ({ approved: true })))

      expect(yield* Effect.flip(forge.findRecordedReview(pinned))).toMatchObject({
        code: 'MALFORMED_PROVIDER_RESPONSE'
      })
    })
  )

  it.effect('normalizes checks and approvals without returning provider bodies', () =>
    Effect.gen(function* () {
      const { forge } = gitlab(request =>
        at(request, `/repository/commits/${B}/statuses`)
          ? [{ id: 1, sha: B, name: 'build', status: 'success' }]
          : approving(() => ({ approved: true, approvals_left: 0, approved_by: [{ user: { id: 9 } }] }))(request)
      )

      expect(yield* forge.readChecks(B)).toEqual({
        sourceSha: B,
        status: 'passed',
        checkCount: 1,
        checkContexts: ['build']
      })
      expect(yield* forge.findRecordedReview(pinned)).toBe('9')
    })
  )

  it.effect('preserves provider description text and transitions draft and MR state through pinned updates', () =>
    Effect.gen(function* () {
      let description = 'Provider introduction.'
      let title = '[kitman-effect:marker-1] Task'
      let state = 'opened'

      const current = () => mergeRequest({ state, title, description, draft: /^(?:Draft|WIP):/i.test(title) })

      const { forge } = gitlab(request => {
        const answered = branches({ main: A })(request)

        if (answered !== undefined) return answered

        if (!at(request, '/merge_requests/7')) return undefined

        if (request.method !== 'PUT') return current()
        const fields = request.body
        description = isString(fields.description) ? fields.description : description
        title = isString(fields.title) ? fields.title : title

        if (fields.state_event !== undefined) state = fields.state_event === 'close' ? 'closed' : 'opened'

        return current()
      })

      yield* forge.updateDescription({
        ...pinned,
        expectedBodyDigest: canonicalSha256({ body: description }),
        managedContent: 'Verified by Kitman.'
      })
      expect(description).toContain('Provider introduction.')
      expect(description).toContain('Verified by Kitman.')
      expect(yield* forge.setDraft({ ...pinned, draft: true })).toMatchObject({ draft: true })
      expect(title.startsWith('Draft: ')).toBe(true)
      expect(yield* forge.setState({ ...pinned, state: 'closed' })).toMatchObject({ state: 'closed' })
    })
  )

  it.effect('publishes marked commit status and confirms provider-owned merge-train state', () =>
    Effect.gen(function* () {
      const { forge, sent } = gitlab(request => {
        if (at(request, `/statuses/${B}`)) return { id: 11, sha: B, name: 'checks:marker-1', status: 'success' }

        if (at(request, '/merge_trains/main'))
          return [{ merge_request: { iid: 7 }, target_branch: 'main', status: 'idle' }]

        if (at(request, '/merge_trains/merge_requests/7')) return response({ id: 12 }, 201)

        return branches({ main: A })(request) ?? (at(request, '/merge_requests/7') ? mergeRequest() : undefined)
      })

      expect(
        yield* forge.publishCheck({
          sourceSha: B,
          effectMarker: 'marker-1',
          name: 'checks',
          status: 'completed',
          conclusion: 'success',
          title: 'checks',
          summary: 'All checks passed',
          requiredChecks: []
        })
      ).toBe('11')
      expect(sent[0]?.body).toMatchObject({
        state: 'success',
        name: 'checks:marker-1',
        description: 'All checks passed'
      })
      yield* forge.enqueue(pinned)
      expect(sent.find(request => at(request, '/merge_trains/merge_requests/7'))).toMatchObject({
        method: 'POST',
        body: { sha: B }
      })
    })
  )

  it.effect('accepts GitLab 204 branch deletion and proves the branch absent afterward', () =>
    Effect.gen(function* () {
      let deleted = false

      const { forge, sent } = gitlab(request => {
        if (request.method === 'DELETE') {
          deleted = true

          return new Response(null, { status: 204 })
        }

        return (
          branches({ main: A, 'task-1': deleted ? undefined : B })(request) ??
          (at(request, '/merge_requests/7') ? mergeRequest({ state: 'merged', merge_commit_sha: C }) : undefined)
        )
      })

      yield* forge.deleteMergedBranch(pinned)
      expect(sent.find(request => request.method === 'DELETE')?.url.pathname).toBe(
        `${project}/repository/branches/task-1`
      )
      expect(deleted).toBe(true)
    })
  )

  it.effect('paginates effect reconciliation instead of falsely proving an older status absent', () =>
    Effect.gen(function* () {
      const { forge } = gitlab(request => {
        const page = request.url.searchParams.get('page') ?? '1'

        if (page === '1') {
          const next = new URL(request.url)
          next.searchParams.set('page', '2')

          return response(
            Array.from({ length: 100 }, (_, index) => ({
              id: index + 1,
              sha: B,
              name: `unrelated-${index}`,
              status: 'success'
            })),
            200,
            { link: `<${next}>; rel="next"` }
          )
        }

        return [{ id: 101, sha: B, name: 'checks:marker-1', status: 'success' }]
      })

      expect(yield* forge.findCheck({ sourceSha: B, effectMarker: 'marker-1' })).toBe('101')
    })
  )

  it.effect('refuses to release a bare tag that points elsewhere, and releases one at the revision', () =>
    Effect.gen(function* () {
      const tags = new Map([
        ['v1.3.0', B],
        ['v1.4.0', A]
      ])

      const posted: JsonObject[] = []

      const { forge } = gitlab(request => {
        const tag = decodeURIComponent(request.url.pathname.split('/').at(-1) ?? '')

        if (request.method === 'GET' && at(request, `/repository/tags/${encodeURIComponent(tag)}`)) {
          const sha = tags.get(tag)

          return sha === undefined
            ? response({ message: '404 Tag Not Found' }, 404)
            : { name: tag, commit: { id: sha } }
        }

        if (request.method === 'GET') return response({ message: '404 Not Found' }, 404)
        posted.push(request.body)

        return response(
          {
            tag_name: request.body.tag_name ?? null,
            description: request.body.description ?? null,
            commit: { id: A },
            _links: { self: 'https://gitlab.example/group/kitman/-/releases/v1.4.0' }
          },
          201
        )
      })

      const release = { title: 'Release', notes: '- Faster totals', effectMarker: 'marker-1' }

      expect((yield* Effect.flip(forge.publishRelease({ ...release, tag: 'v1.3.0', sha: A }))).code).toBe(
        'TAG_ELSEWHERE'
      )
      expect(posted).toEqual([])
      expect(yield* forge.publishRelease({ ...release, tag: 'v1.4.0', sha: A })).toMatchObject({ revision: A })
    })
  )

  it.effect('reads where a tag made by hand points, with the release a person published of it, writing nothing', () =>
    Effect.gen(function* () {
      const tags = new Map([
        ['v1.3.0', B],
        ['v1.4.0', A]
      ])

      const { forge, sent } = gitlab(request => {
        const tag = decodeURIComponent(request.url.pathname.split('/').at(-1) ?? '')

        if (request.method === 'GET' && at(request, `/repository/tags/${encodeURIComponent(tag)}`)) {
          const sha = tags.get(tag)

          return sha === undefined
            ? response({ message: '404 Tag Not Found' }, 404)
            : { name: tag, commit: { id: sha } }
        }

        if (request.method === 'GET' && at(request, '/releases/v1.4.0'))
          return {
            tag_name: 'v1.4.0',
            name: 'Release 1.4.0',
            description: '- Shipped by hand',
            commit: { id: A },
            _links: { self: 'https://gitlab.example/group/kitman/-/releases/v1.4.0' }
          }

        return response({ message: '404 Not Found' }, 404)
      })

      expect(yield* forge.readTagged({ tag: 'v1.3.0' })).toEqual({ revision: B })
      expect(yield* forge.readTagged({ tag: 'v1.4.0' })).toEqual({
        revision: A,
        url: 'https://gitlab.example/group/kitman/-/releases/v1.4.0',
        title: 'Release 1.4.0',
        notes: '- Shipped by hand'
      })
      expect(yield* forge.readTagged({ tag: 'v9.9.9' })).toBeNull()
      expect(sent.filter(request => request.method !== 'GET')).toEqual([])
    })
  )

  it.effect('publishes a release at a revision with its marker, and refuses one released outside the Run', () =>
    Effect.gen(function* () {
      const releases = new Map<string, JsonObject>()

      const { forge } = gitlab(request => {
        if (request.method !== 'POST') {
          const found = releases.get(decodeURIComponent(request.url.pathname.replace(`${project}/releases/`, '')))

          return found ?? response({ message: '404 Not Found' }, 404)
        }

        expect(request.url.pathname).toBe(`${project}/releases`)
        const posted = request.body
        const tag = text(posted.tag_name)

        const release = {
          tag_name: tag,
          name: posted.name ?? null,
          description: posted.description ?? null,
          commit: { id: posted.ref ?? null },
          _links: { self: `https://gitlab.example/group/kitman/-/releases/${tag}` }
        }

        releases.set(tag, release)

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
        url: 'https://gitlab.example/group/kitman/-/releases/v1.4.0'
      })
      expect(yield* forge.findRelease({ tag: 'v1.4.0', effectMarker: 'marker-1' })).toEqual(published)
      expect((yield* Effect.flip(forge.findRelease({ tag: 'v1.4.0', effectMarker: 'marker-2' }))).code).toBe(
        'RELEASE_CONFLICT'
      )

      // Released already at this revision under its marker: done. Under another's: taken. At another: never moved.
      const again = { tag: 'v1.4.0', title: 'Release 1.4.0', notes: '- Faster totals', effectMarker: 'marker-2' }

      expect(yield* forge.publishRelease({ ...again, effectMarker: 'marker-1', sha: A })).toEqual(published)
      expect((yield* Effect.flip(forge.publishRelease({ ...again, sha: A }))).code).toBe('TAG_RELEASED')
      expect((yield* Effect.flip(forge.publishRelease({ ...again, sha: B }))).code).toBe('TAG_ELSEWHERE')
    })
  )

  it.effect('comments on lines once each, posting only the lines a lost answer left out', () =>
    Effect.gen(function* () {
      const marked = (body: string, index: number) => `${body}\n\n<!-- kitman-effect:marker-1:${index} -->`
      // The first line landed before the answer was lost.
      const notes = [{ id: 1, body: marked('Floating point', 0), system: false, resolvable: true }]
      const refs = { base_sha: A, start_sha: A, head_sha: B }

      const { forge, sent } = gitlab(request => {
        if (request.method === 'GET' && at(request, '/merge_requests/7')) return mergeRequest({ diff_refs: refs })

        if (request.method === 'GET' && at(request, '/merge_requests/7/diffs'))
          return [{ old_path: 'src/cart.ts', new_path: 'src/cart.ts' }]

        if (request.method === 'GET' && at(request, '/merge_requests/7/discussions'))
          return notes.map(note => ({ id: `discussion-${note.id}`, notes: [note] }))

        if (request.method === 'POST' && at(request, '/merge_requests/7/discussions')) {
          const note = { id: notes.length + 1, body: text(request.body.body), system: false, resolvable: true }
          notes.push(note)

          return response({ id: `discussion-${note.id}`, notes: [note] }, 201)
        }

        return undefined
      })

      const anchors = [
        { file: 'src/refunds.ts', line: 41, body: 'Floating point' },
        { file: 'src/cart.ts', line: 7, body: 'Locale dropped' }
      ]

      expect(yield* forge.findAnchored({ number: '7', count: 2, effectMarker: 'marker-1' })).toBeNull()
      expect(yield* forge.postAnchored({ number: '7', anchors, effectMarker: 'marker-1' })).toEqual({ id: '1' })
      expect(
        sent.filter(request => request.method === 'POST').map(request => [request.body.body, request.body.position])
      ).toEqual([
        [
          marked('Locale dropped', 1),
          { position_type: 'text', ...refs, old_path: 'src/cart.ts', new_path: 'src/cart.ts', new_line: 7 }
        ]
      ])
      expect(yield* forge.findAnchored({ number: '7', count: 2, effectMarker: 'marker-1' })).toEqual({ id: '1' })
    })
  )

  it.effect('posts a merge request note with its marker, and finds it again by the marker alone', () =>
    Effect.gen(function* () {
      const notes: { readonly id: number; readonly body: string; readonly system: boolean }[] = [
        { id: 1, body: 'Looks good', system: false }
      ]

      const { forge } = gitlab(request => {
        if (request.method !== 'POST') {
          expect(request.url.pathname).toBe(`${project}/merge_requests/7/discussions`)

          return notes.map(note => ({ id: `discussion-${note.id}`, notes: [note] }))
        }

        expect(request.url.pathname).toBe(`${project}/merge_requests/7/notes`)
        const note = { id: notes.length + 1, body: text(request.body.body), system: false }
        notes.push(note)

        return response(note, 201)
      })

      expect(yield* forge.findComment({ number: '7', effectMarker: 'marker-1' })).toBeNull()
      expect(yield* forge.postComment({ number: '7', body: 'Kitman review', effectMarker: 'marker-1' })).toEqual({
        id: '2'
      })
      expect(notes[1]?.body).toBe('Kitman review\n\n<!-- kitman-effect:marker-1 -->')
      expect(yield* forge.findComment({ number: '7', effectMarker: 'marker-1' })).toEqual({ id: '2' })
    })
  )

  it.effect('finds the one open merge request between two branches, with its title and end-anchored marker', () =>
    Effect.gen(function* () {
      const url = (iid: number) => `https://gitlab.example/group/kitman/-/merge_requests/${iid}`

      let listed: JsonObject[] = [
        mergeRequest({ iid: 7, source_branch: 'release/1.0', state: 'merged', web_url: url(7) }),
        mergeRequest({ iid: 8, source_branch: 'release/1.0', target_branch: 'develop', web_url: url(8) }),
        mergeRequest({
          iid: 9,
          source_branch: 'release/1.0',
          title: 'Release 1.0',
          description: 'Notes\n\n<!-- kitman-effect:team-1 -->',
          web_url: url(9)
        })
      ]

      const { forge } = gitlab(request => {
        if (request.method !== 'GET') return undefined

        if (at(request, '/merge_requests')) return listed

        return listed.find(entry => at(request, `/merge_requests/${JSON.stringify(entry.iid)}`))
      })

      const between = { sourceBranch: 'release/1.0', targetBranch: 'main' }

      expect(yield* forge.openRunChangeRequestBetween(between)).toEqual({
        number: '9',
        url: url(9),
        title: 'Release 1.0',
        effectMarker: 'team-1'
      })

      listed = [
        mergeRequest({
          iid: 9,
          source_branch: 'release/1.0',
          description: '<!-- kitman-effect:team-1 --> Notes',
          web_url: url(9)
        })
      ]

      expect(yield* forge.openRunChangeRequestBetween(between)).toMatchObject({ effectMarker: null })

      listed = [mergeRequest({ iid: 9, source_branch: 'release/1.0', description: '' })]

      expect(yield* Effect.flip(forge.openRunChangeRequestBetween(between))).toBeInstanceOf(ForgeLostResponseError)

      listed = [
        mergeRequest({ iid: 9, source_branch: 'release/1.0', description: '', web_url: url(9) }),
        mergeRequest({ iid: 10, source_branch: 'release/1.0', description: '', web_url: url(10) })
      ]

      expect(yield* Effect.flip(forge.openRunChangeRequestBetween(between))).toBeInstanceOf(ForgeConflictError)

      listed = [mergeRequest({ iid: 7, source_branch: 'release/1.0', state: 'closed', web_url: url(7) })]

      expect(yield* forge.openRunChangeRequestBetween(between)).toBeNull()
    })
  )

  it.effect('opens a Run’s merge request with its marker, finds it by the marker, and rewrites it', () =>
    Effect.gen(function* () {
      const opened: JsonObject[] = []

      const record = (fields: JsonObject) =>
        mergeRequest({
          source_branch: 'kitman/run/run-1',
          title: fields.title ?? null,
          description: fields.description ?? null,
          web_url: 'https://gitlab.example/group/kitman/-/merge_requests/7'
        })

      const { forge } = gitlab(request => {
        if (request.method === 'GET' && at(request, '/merge_requests')) {
          expect(request.url.searchParams.get('source_branch')).toBe('kitman/run/run-1')

          return opened
        }

        if (request.method === 'GET' && at(request, '/merge_requests/7')) return opened[0]

        if (request.method === 'POST' && at(request, '/merge_requests')) {
          expect(request.body.target_branch).toBe('main')
          opened.push(record(request.body))

          return response(opened[0] ?? null, 201)
        }

        if (request.method === 'PUT' && at(request, '/merge_requests/7')) {
          opened[0] = record({ ...opened[0], ...request.body })

          return opened[0]
        }

        return undefined
      })

      const lookup = { sourceBranch: 'kitman/run/run-1', effectMarker: 'marker-1' }
      const result = { number: '7', url: 'https://gitlab.example/group/kitman/-/merge_requests/7' }

      expect(yield* forge.findRunChangeRequest(lookup)).toBeNull()
      expect(
        yield* forge.openRunChangeRequest({ ...lookup, targetBranch: 'main', title: 'Build it', body: 'Evidence' })
      ).toEqual(result)
      expect(opened[0]?.description).toBe('Evidence\n\n<!-- kitman-effect:marker-1 -->')
      expect(yield* forge.findRunChangeRequest(lookup)).toEqual(result)
      expect(
        yield* forge.rewriteRunChangeRequest({
          number: '7',
          title: 'Build it',
          body: 'More evidence',
          effectMarker: 'marker-1'
        })
      ).toEqual(result)
      expect(opened[0]?.description).toBe('More evidence\n\n<!-- kitman-effect:marker-1 -->')
    })
  )

  it.effect('lists GitLab tags using peeled commit.id rather than annotated tag target across pages', () =>
    Effect.gen(function* () {
      const page1 = Array.from({ length: 100 }, (_, index) => ({
        name: `v0.${index}.0`,
        target: C,
        commit: { id: index.toString(16).padStart(40, '0') }
      }))

      const { forge, sent } = gitlab(request => {
        if (request.method === 'GET' && at(request, '/repository/tags')) {
          const page = request.url.searchParams.get('page')

          return page === '1'
            ? page1
            : [
                { name: 'v1.0.0', target: A, commit: { id: A } },
                { name: 'v1.1.0', target: C, commit: { id: B }, message: 'Annotated release' }
              ]
        }

        return undefined
      })

      const listed = yield* forge.listTags()

      expect(Object.keys(listed)).toHaveLength(102)
      expect(listed['v1.0.0']).toBe(A)
      expect(listed['v1.1.0']).toBe(B)
      expect(
        sent.filter(request => at(request, '/repository/tags')).map(request => request.url.searchParams.get('page'))
      ).toEqual(['1', '2'])
    })
  )

  it.effect('fails closed when a GitLab tag listing omits commit.id', () =>
    Effect.gen(function* () {
      const { forge } = gitlab(request =>
        request.method === 'GET' && at(request, '/repository/tags') ? [{ name: 'v1.0.0', target: C }] : undefined
      )

      expect(yield* Effect.flip(forge.listTags())).toMatchObject({ code: 'MALFORMED_PROVIDER_RESPONSE' })
    })
  )
})
