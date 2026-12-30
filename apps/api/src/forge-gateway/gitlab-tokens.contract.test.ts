import { describe, expect, it } from '@effect/vitest'
import type { JsonObject } from '@kitman/core/runtime-type'
import { toDate } from '@kitman/core/time'
import * as Effect from 'effect/Effect'
import { gitlabProjectTokens, tokenExpiry } from './gitlab-tokens'
import recording from './recorded/gitlab-tokens.json' with { type: 'json' }
import { documented, recordedTokenCall, replayedProvider, type Exchange } from './replay.test-support'

const exchanges = Object.values(recording).flat()

describe('the recorded calls of a GitLab token for one project', () => {
  it('hold no token', () => {
    const text = JSON.stringify(recording)

    expect(text).not.toMatch(/gl[a-z]+-[\w-]{8,}/)
    expect(text).not.toMatch(/[0-9a-f]{40,}/)
    expect(
      exchanges.flatMap(({ response }) => ('body' in response && 'token' in response.body ? [response.body.token] : []))
    ).toEqual(['redacted', 'redacted', 'redacted'])
  })

  it('make each token for one project and revoke it by its id', () => {
    for (const purpose of ['download', 'push', 'forge'] as const) {
      const [made] = recording[`make-${purpose}`]
      const [revoked] = recording[`revoke-${purpose}`]
      const [used] = recording[`${purpose}-used-after-revoke`]

      expect(made?.response.status).toBe(201)
      expect(made?.request.body.granular_scopes.map(scope => scope.project_ids)).toEqual([[1001]])
      expect(revoked?.request.url.endsWith(`/personal_access_tokens/${made?.response.body.id}`)).toBe(true)
      expect(revoked?.response.status).toBe(204)
      expect(used?.response.status).toBe(401)
    }
  })

  it('refuse what a token was not made for', () => {
    const refused = [
      'download-read-project-a',
      'forge-open-merge-request-a',
      'forge-read-project-b',
      'forge-create-issue-b',
      'forge-read-own-user',
      'forge-revoke-itself'
    ] as const

    for (const step of refused)
      expect(recording[step][0]?.response).toMatchObject({
        status: 403,
        body: { error: 'insufficient_granular_scope' }
      })
  })
})

const projectUrl = 'https://gitlab.com/api/v4/projects/octo%2Ftoken-test-a'

const project = documented('GET', projectUrl, 200, { id: 1001 })

const repository = { owner: 'octo', name: 'token-test-a' }

const expiresOn = '2026-12-25'

/** The recorded answer to a POST that makes a token, with `changed` in place of what GitLab said. */
const answered = (changed: JsonObject): Exchange => {
  const made = recording['make-download'][0]

  if (made === undefined) throw new Error('No recording of a made token')

  return { request: made.request, response: { status: 201, body: { ...made.response.body, ...changed } } }
}

describe('a GitLab token for one project', () => {
  for (const { purposes, step, id } of [
    { purposes: ['fetch'], step: 'make-download', id: '2001' },
    { purposes: ['push'], step: 'make-push', id: '2002' },
    { purposes: ['agent'], step: 'make-forge', id: '2003' }
  ] as const)
    it.effect(`is made for ${purposes[0]} with only what that needs`, () =>
      Effect.gen(function* () {
        const recordedCall = recordedTokenCall(step)
        const { provider, sent } = replayedProvider('gitlab', [project, recordedCall])

        const made = yield* gitlabProjectTokens(provider).make({ name: 'kitman', repository, purposes, expiresOn })

        expect(made).toEqual({ id, token: 'redacted' })
        expect(sent[1]).toEqual({
          method: 'POST',
          url: recordedCall.request.url,
          body: { ...recording[step][0]?.request.body, name: 'kitman' }
        })
      })
    )

  it.effect('is revoked by its id, and counts as revoked once GitLab no longer has it', () =>
    Effect.gen(function* () {
      const gone = documented('DELETE', 'https://gitlab.com/api/v4/personal_access_tokens/2002', 404, {
        message: '404 Not found'
      })

      const { provider, sent } = replayedProvider('gitlab', [recordedTokenCall('revoke-download'), gone])
      const tokens = gitlabProjectTokens(provider)

      yield* tokens.revoke('2001')
      yield* tokens.revoke('2002')

      expect(sent.map(({ method, url }) => `${method} ${url}`)).toEqual([
        'DELETE https://gitlab.com/api/v4/personal_access_tokens/2001',
        'DELETE https://gitlab.com/api/v4/personal_access_tokens/2002'
      ])
    })
  )

  it.effect('is active or gone when GitLab says so, and refused when GitLab will not say, as it may still work', () =>
    Effect.gen(function* () {
      const state = (id: string, status: number, body: JsonObject) =>
        documented('GET', `https://gitlab.com/api/v4/personal_access_tokens/${id}`, status, body)

      const { provider } = replayedProvider('gitlab', [
        state('2001', 200, { id: 2001, active: true }),
        state('2001', 200, { id: 2001, active: false }),
        state('2001', 404, { message: '404 Not found' }),
        state('2001', 401, { message: '401 Unauthorized' }),
        state('2001', 403, { message: '403 Forbidden' }),
        state('2001', 429, { message: 'busy' }),
        state('2001', 500, { message: 'down' })
      ])

      const check = gitlabProjectTokens(provider).state('2001')

      expect([yield* check, yield* check, yield* check, yield* check, yield* check]).toEqual([
        'active',
        'gone',
        'gone',
        'refused',
        'refused'
      ])
      expect(yield* Effect.flip(check)).toMatchObject({ status: 503 })
      expect(yield* Effect.flip(check)).toMatchObject({ status: 503 })
    })
  )

  it.effect("fails with GitLab's status when it refuses, and as unavailable when it is down or busy", () =>
    Effect.gen(function* () {
      const failureOf = (status: number) =>
        Effect.flip(
          gitlabProjectTokens(
            replayedProvider('gitlab', [
              project,
              {
                ...recordedTokenCall('make-download'),
                response: { status, body: { message: 'Not permitted to create' } }
              }
            ]).provider
          ).make({ name: 'kitman', repository, purposes: ['fetch'], expiresOn })
        )

      for (const status of [401, 403, 409, 422]) {
        const refused = yield* failureOf(status)

        expect(refused).toMatchObject({ status: 400 })
        expect(refused.message).toContain(String(status))
      }

      for (const status of [429, 500, 503])
        expect(yield* failureOf(status)).toMatchObject({
          status: 503,
          message: expect.stringContaining(String(status))
        })
    })
  )

  it.effect('is revoked and refused when GitLab made it wider than asked', () =>
    Effect.gen(function* () {
      const widened: readonly JsonObject[] = [
        { granular_scopes: [{ project_id: 1002, permissions: ['download_code'] }] },
        { granular_scopes: [{ project_id: 1001, permissions: ['download_code', 'push_code'] }] },
        {
          granular_scopes: [
            { project_id: 1001, permissions: ['download_code'] },
            { project_id: 1002, permissions: ['download_code'] }
          ]
        },
        { granular_scopes: null, scopes: ['api'] }
      ]

      for (const changed of widened) {
        const { provider, sent } = replayedProvider('gitlab', [
          project,
          answered(changed),
          recordedTokenCall('revoke-download')
        ])

        const refused = yield* Effect.flip(
          gitlabProjectTokens(provider).make({ name: 'kitman', repository, purposes: ['fetch'], expiresOn })
        )

        expect(refused).toMatchObject({ status: 400 })
        expect(sent.at(-1)).toMatchObject({ method: 'DELETE' })
      }
    })
  )

  it.effect('is for a GitLab that says it is 19.2 or newer', () =>
    Effect.gen(function* () {
      const versionOf = (version: string) =>
        gitlabProjectTokens(
          replayedProvider('gitlab', [
            documented('GET', 'https://gitlab.com/api/v4/version', 200, { version, revision: 'abc' })
          ]).provider
        ).supported

      expect(yield* Effect.forEach(['19.2.0', '19.2.0-ee', '19.8.0-pre', '19.10.1', '20.0.0'], versionOf)).toEqual([
        true,
        true,
        true,
        true,
        true
      ])

      expect(yield* Effect.forEach(['19.1.9-ee', '19.0.0', '18.11.4', '9.20.0'], versionOf)).toEqual([
        false,
        false,
        false,
        false
      ])

      expect(yield* Effect.flip(versionOf('unknown'))).toBeDefined()
    })
  )
})

describe('the shortest life GitLab allows a token', () => {
  it('ends at the next midnight, or the one after when that is minutes away', () => {
    const expiryAt = (now: string) => tokenExpiry(toDate(now))

    expect(expiryAt('2026-12-24T11:28:38.000Z')).toEqual({
      expiresOn: '2026-12-25',
      expiresAt: toDate('2026-12-25T00:00:00.000Z')
    })
    expect(expiryAt('2026-12-31T23:57:00.000Z').expiresOn).toBe('2027-01-02')
  })
})
