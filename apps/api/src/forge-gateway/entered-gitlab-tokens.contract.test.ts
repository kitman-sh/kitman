import { describe, expect, it } from '@effect/vitest'
import type { RepoTokenPurpose } from '@kitman/core'
import type { JsonObject, JsonValue } from '@kitman/core/runtime-type'
import { toDate } from '@kitman/core/time'
import * as Effect from 'effect/Effect'
import { checkEnteredToken } from './gitlab-tokens'
import { documented, replayedProvider, type Exchange } from './replay.test-support'

const api = 'https://gitlab.com/api/v4'

const repository = { owner: 'octo', name: 'token-test-a' }

const now = toDate('2026-12-24T12:00:00.000Z')

const agentPermissions = ['read_project', 'download_code', 'read_merge_request', 'create_work_item']

const readsItself = { access: 'user', permissions: ['read_personal_access_token'], project_id: null, group_id: null }

const inProject = (permissions: readonly string[], project_id = 1001) => ({
  access: 'selected_memberships',
  permissions: [...permissions],
  project_id,
  group_id: null
})

const itself = (body: JsonValue, status = 200) => documented('GET', `${api}/personal_access_tokens/self`, status, body)

const fineGrained = (scopes: readonly JsonObject[], changed: JsonObject = {}) =>
  itself({
    id: 2001,
    revoked: false,
    active: true,
    scopes: ['granular'],
    granular: true,
    user_id: 1,
    expires_at: '2027-03-01',
    granular_scopes: [readsItself, ...scopes],
    ...changed
  })

const projectAccessToken = (scopes: readonly string[], changed: JsonObject = {}) =>
  itself({
    id: 2002,
    revoked: false,
    active: true,
    scopes: [...scopes],
    user_id: 77,
    expires_at: '2027-03-01',
    ...changed
  })

const user = (username: string, bot = true) => documented('GET', `${api}/users/77`, 200, { id: 77, username, bot })

const projectBot = user('project_1001_bot_4ffca233d8298ea1')

const check = (version: string, purpose: RepoTokenPurpose, self: Exchange, ...connection: readonly Exchange[]) =>
  checkEnteredToken(
    {
      connection: replayedProvider('gitlab', [
        documented('GET', `${api}/version`, 200, { version }),
        documented('GET', `${api}/projects/octo%2Ftoken-test-a`, 200, { id: 1001 }),
        ...connection
      ]).provider,
      entered: replayedProvider('gitlab', [self]).provider
    },
    { repository, purpose, now }
  )

const refusal = (...args: Parameters<typeof check>) =>
  Effect.map(Effect.flip(check(...args)), refused => {
    expect(refused).toMatchObject({ status: 400 })

    return refused.message
  })

const newer = '19.8.0-pre'

const older = '18.11.2-ee'

describe('a GitLab token a person enters', () => {
  it.effect("is taken when it has the purpose's permissions in this project alone, with the day it ends", () =>
    Effect.gen(function* () {
      const expiresAt = toDate('2027-03-01T00:00:00.000Z')

      expect(yield* check(newer, 'fetch', fineGrained([inProject(['download_code'])]))).toEqual({ expiresAt })
      expect(yield* check(newer, 'push', fineGrained([inProject(['push_code'])]))).toEqual({ expiresAt })
      expect(yield* check(newer, 'agent', fineGrained([inProject(agentPermissions)]))).toEqual({ expiresAt })
      expect(yield* check(older, 'fetch', projectAccessToken(['read_repository']), projectBot)).toEqual({ expiresAt })
      expect(yield* check(older, 'push', projectAccessToken(['write_repository']), projectBot)).toEqual({ expiresAt })
      expect(
        yield* check(older, 'fetch', projectAccessToken(['read_repository'], { expires_at: null }), projectBot)
      ).toEqual({ expiresAt: undefined })
    })
  )

  it.effect('is refused once it has ended', () =>
    Effect.gen(function* () {
      const ended = [
        itself({ error: 'invalid_token', error_description: 'Token is expired.' }, 401),
        fineGrained([inProject(['download_code'])], { active: false }),
        fineGrained([inProject(['download_code'])], { revoked: true }),
        fineGrained([inProject(['download_code'])], { expires_at: '2026-12-24' })
      ]

      for (const self of ended) expect(yield* refusal(newer, 'fetch', self)).toContain('has ended or was revoked')
    })
  )

  it.effect('is refused when it reaches more than this project', () =>
    Effect.gen(function* () {
      const elsewhere = [
        fineGrained([inProject(['download_code'], 1002)]),
        fineGrained([inProject(['download_code']), inProject(['download_code'], 1002)]),
        fineGrained([
          { access: 'selected_memberships', permissions: ['download_code'], project_id: null, group_id: 5 }
        ]),
        fineGrained([{ access: 'all_memberships', permissions: ['download_code'], project_id: null, group_id: null }])
      ]

      for (const self of elsewhere)
        expect(yield* refusal(newer, 'fetch', self)).toContain('reaches other projects than octo/token-test-a')

      for (const holder of [
        user('project_1002_bot_4ffca233d8298ea1'),
        user('group_1001_bot_4ffca233d8298ea1'),
        user('octo', false),
        user('project_1001_bot', false)
      ])
        expect(yield* refusal(older, 'fetch', projectAccessToken(['read_repository']), holder)).toContain(
          'not a project access token of octo/token-test-a'
        )
    })
  )

  it.effect("is refused when it also reaches its person's own account, naming what it may do there", () =>
    Effect.gen(function* () {
      const onAccount = {
        access: 'user',
        permissions: ['read_personal_access_token', 'create_personal_access_token'],
        project_id: null,
        group_id: null
      }

      const refused = yield* refusal(newer, 'fetch', fineGrained([onAccount, inProject(['download_code'])]))

      expect(refused).toContain("its person's own account (create_personal_access_token)")
    })
  )

  it.effect('is refused without a permission its purpose needs, which the refusal names', () =>
    Effect.gen(function* () {
      expect(yield* refusal(newer, 'fetch', fineGrained([inProject(['push_code'])]))).toContain('Code: Download')
      expect(yield* refusal(newer, 'push', fineGrained([inProject(['download_code'])]))).toContain('Code: Push')
      expect(yield* refusal(older, 'fetch', projectAccessToken(['read_registry']), projectBot)).toContain(
        'read_repository'
      )
      expect(yield* refusal(older, 'push', projectAccessToken(['read_repository']), projectBot)).toContain(
        'write_repository'
      )

      for (const [permission, label] of [
        ['read_project', 'Project: Read'],
        ['download_code', 'Code: Download'],
        ['read_merge_request', 'Merge Request: Read'],
        ['create_work_item', 'Work Item: Create']
      ] as const) {
        const others = agentPermissions.filter(held => held !== permission)

        expect(yield* refusal(newer, 'agent', fineGrained([inProject(others)]))).toMatch(
          new RegExp(`lacks ${label}\\.`, 'u')
        )
      }
    })
  )

  it.effect('is refused for an agent when it may do anything else there, which the refusal names', () =>
    Effect.gen(function* () {
      for (const more of ['push_code', 'create_merge_request', 'approve_merge_request', 'read_work_item'])
        expect(yield* refusal(newer, 'agent', fineGrained([inProject([...agentPermissions, more])]))).toContain(
          `may do more than an agent may (${more})`
        )

      expect(
        yield* refusal(newer, 'agent', fineGrained([inProject(agentPermissions), inProject(['push_code'])]))
      ).toContain('(push_code)')
    })
  )

  it.effect('is refused when it may not say what it may do, naming the permission for that', () =>
    Effect.gen(function* () {
      const self = itself(
        {
          error: 'insufficient_granular_scope',
          error_description:
            'Access denied: This operation requires a fine-grained personal access token with the following user permissions: [Personal Access Token: Read].'
        },
        403
      )

      expect(yield* refusal(newer, 'fetch', self)).toContain('Personal Access Token: Read')
    })
  )

  it.effect('is of the kind its GitLab limits to one project', () =>
    Effect.gen(function* () {
      expect(yield* refusal(newer, 'fetch', projectAccessToken(['read_repository']))).toContain('fine-grained')
      expect(yield* refusal(older, 'agent', projectAccessToken(['read_repository']))).toContain('19.2')
    })
  )

  it.effect("is read through the connection where GitLab does not say a token's permissions to the token itself", () =>
    Effect.gen(function* () {
      const self = itself({
        id: 2001,
        revoked: false,
        active: true,
        scopes: ['granular'],
        user_id: 1,
        expires_at: null
      })

      const read = (status: number, body: JsonValue) =>
        documented('GET', `${api}/personal_access_tokens/2001`, status, body)

      const details = {
        id: 2001,
        revoked: false,
        active: true,
        scopes: ['granular'],
        user_id: 1,
        expires_at: null,
        granular_scopes: [inProject(['download_code'])]
      }

      expect(yield* check('19.3.1', 'fetch', self, read(200, details))).toEqual({ expiresAt: undefined })
      expect(yield* refusal('19.3.1', 'push', self, read(200, details))).toContain('Code: Push')
      expect(yield* refusal('19.3.1', 'fetch', self, read(401, { message: '401 Unauthorized' }))).toContain('19.5')
    })
  )

  it.effect('is not refused for good when GitLab is down', () =>
    Effect.gen(function* () {
      expect(yield* Effect.flip(check(newer, 'fetch', itself({ message: 'down' }, 503)))).toMatchObject({ status: 503 })
    })
  )
})
