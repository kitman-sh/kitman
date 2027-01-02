import { toDate } from '@kitman/core/time'
import * as Cause from 'effect/Cause'
import { repoBindings, type integrations } from '@kitman/db'
import { decodeJsonStringSync } from '@kitman/core/json'
import { isString, type JsonValue } from '@kitman/core/runtime-type'
import { sql, type SQL } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { describe, expect, test, it } from '@effect/vitest'
import { AppConfig } from '../infra/config'
import { Db } from '../infra/db'
import { withFakeFetch } from '../test/fake-fetch'
import { ForgeConnectionService } from './forge-connection.service'
import { CredentialEncryptionService } from './credential-encryption.service'
import { RepoBindingService, RepoBindingServiceLive } from './repo-binding.service'
import { requireTeamDeliveryRevision } from './repo-binding.service'
import { ConflictError } from '../http-error'

const row = (overrides: Partial<typeof repoBindings.$inferSelect> = {}): typeof repoBindings.$inferSelect => ({
  id: 'repo-1',
  workspaceId: 'ws_1',
  teamId: 'team-1',
  provider: 'github',
  host: 'github.com',
  owner: 'acme',
  name: 'acme',
  repositoryUrl: 'https://github.com/acme/acme.git',
  pathPrefix: null,
  defaultTargetBranch: 'main',
  expectedBranch: null,
  expectedCommitSha: null,
  credentialRefsJson: [{ kind: 'none' }],
  status: 'active',
  webhookJson: null,
  encryptedWebhookSecretJson: null,
  runnerFetchTokenRefusedAt: null,
  runnerPushTokenRefusedAt: null,
  deployTargetsJson: [],
  deployTargetRunnersJson: {},
  deployNeedsSshAgent: false,
  subscriptionsBlocked: null,
  projectPlatform: null,
  surfaceOfferJson: null,
  readinessReadingJson: null,
  createdAt: toDate(0),
  updatedAt: toDate(0),
  ...overrides
})

/** What the fake credential encryption was given, by ciphertext. */
const secrets = new Map<string, JsonValue>()

function createService<DbType>(db: DbType, gitlab: { readonly token?: string } = {}) {
  return Effect.runPromise(
    RepoBindingService.pipe(
      Effect.provide(RepoBindingServiceLive),
      // SAFETY: test double; only the members this test exercises are provided.
      Effect.provide(
        Context.empty().pipe(
          Context.add(Db, db as never),
          Context.add(AppConfig, { betterAuthUrl: 'https://api.kitman.test/' } as never),
          Context.add(ForgeConnectionService, {
            access: () => Effect.succeed({ token: gitlab.token ?? 'gitlab-token', scopes: undefined })
          } as never),
          Context.add(CredentialEncryptionService, {
            encryptJson: (value: JsonValue) => {
              const ciphertext = `secret-${secrets.size}`
              secrets.set(ciphertext, value)

              return Effect.succeed({ version: 1, algorithm: 'AES-256-GCM', iv: 'iv', ciphertext })
            },
            decryptJson: (payload: { readonly ciphertext: string }) => Effect.succeed(secrets.get(payload.ciphertext))
          } as never)
        )
      )
    )
  )
}

const gitlabConnection = {
  id: 'connection-1',
  workspaceId: 'ws_1',
  provider: 'gitlab',
  status: 'connected',
  settingsJson: { host: 'gitlab.com', authKind: 'gitlab_oauth' },
  makesRunnerTokens: null
}

type Table = typeof repoBindings | typeof integrations

const listed = <A>(items: readonly A[]) => {
  const limit = () => Effect.succeed(items)

  return Object.assign(Effect.succeed(items), { limit, orderBy: () => Object.assign(Effect.succeed(items), { limit }) })
}

/** The repo_bindings table and the Workspace's GitLab connection, in memory. */
function gitlabDb() {
  const bindings: (typeof repoBindings.$inferSelect)[] = []
  const rows = (table: Table): readonly unknown[] => (table === repoBindings ? bindings : [gitlabConnection])

  const tables = {
    bindings,
    delete: () => ({ where: () => Effect.void }),
    insert: () => ({
      values: (values: typeof repoBindings.$inferInsert) => {
        const returning = () =>
          Effect.sync(() => {
            const { id, workspaceId, teamId, provider, host, owner, name } = values
            const inserted = row({ id, workspaceId, teamId: teamId ?? null, provider, host, owner, name })
            bindings.push(inserted)

            return [inserted]
          })

        return { onConflictDoUpdate: () => ({ returning }) }
      }
    }),
    select: () => ({ from: (table: Table) => ({ where: () => listed(rows(table)) }) }),
    update: () => ({
      set: (values: Partial<typeof repoBindings.$inferSelect>) => ({
        where: () => {
          const updated = Effect.sync(() => {
            Object.assign(bindings[0] ?? {}, values)

            return bindings.slice(0, 1)
          })

          return Object.assign(updated, { returning: () => updated })
        }
      })
    })
  }

  return {
    ...tables,
    transaction: <A, E>(body: (tx: typeof tables) => Effect.Effect<A, E>) => body(tables)
  }
}

/** What a bind reads of a repository that was never bound. */
const neverBound = {
  select: () => ({
    from: () => ({ where: () => ({ limit: () => Effect.succeed([]), orderBy: () => ({ limit: () => sql`` }) }) })
  }),
  update: () => ({ set: () => ({ where: () => ({ returning: () => Effect.succeed([]) }) }) })
}

const gitlabProject = {
  provider: 'gitlab' as const,
  host: 'gitlab.com',
  owner: 'ada/tools',
  name: 'app',
  defaultTargetBranch: 'main'
}

describe('RepoBindingServiceLive', () => {
  test('rejects stale Team delivery settings revisions', () => {
    expect(() => requireTeamDeliveryRevision(4, 3)).toThrowError(ConflictError)
    expect(requireTeamDeliveryRevision(4, 4)).toBeUndefined()
  })
  it.effect('lists RepoBindings as non-secret runtime binding metadata', () =>
    Effect.gen(function* () {
      const db = {
        select: () => ({
          from: <TableType>(table: TableType) => {
            expect(table).toBe(repoBindings)

            return {
              where: () => ({ orderBy: () => Effect.succeed([row({ pathPrefix: 'platform' })]) })
            }
          }
        })
      }

      const service = yield* Effect.promise(() => createService(db))

      const result = yield* service.list('ws_1')

      expect(result.items).toEqual([
        {
          id: 'repo-1',
          workspaceId: 'ws_1',
          teamId: 'team-1',
          provider: 'github',
          host: 'github.com',
          owner: 'acme',
          name: 'acme',
          repositoryUrl: 'https://github.com/acme/acme.git',
          pathPrefix: 'platform',
          defaultTargetBranch: 'main',
          credentialRefs: [{ kind: 'none' }],
          status: 'active',
          createdAt: '1970-01-01T00:00:00.000Z',
          updatedAt: '1970-01-01T00:00:00.000Z'
        }
      ])
    })
  )

  it.effect('creates a Workspace RepoBinding with no raw secrets and defaults credentials to none', () =>
    Effect.gen(function* () {
      type RepoBindingInsertValues = typeof repoBindings.$inferInsert

      let insertedValues: RepoBindingInsertValues | undefined

      const db = {
        ...neverBound,
        insert: <TableType>(table: TableType) => {
          expect(table).toBe(repoBindings)

          return {
            values: (values: RepoBindingInsertValues) => {
              insertedValues = values

              const returning = () =>
                Effect.succeed([
                  row({
                    id: values.id,
                    workspaceId: values.workspaceId,
                    teamId: values.teamId ?? null,
                    provider: values.provider,
                    host: values.host,
                    owner: values.owner,
                    name: values.name,
                    // SAFETY: test double; only the members this test exercises are provided.
                    repositoryUrl: values.repositoryUrl as string,
                    // SAFETY: test double; only the members this test exercises are provided.
                    pathPrefix: values.pathPrefix as string,
                    defaultTargetBranch: values.defaultTargetBranch,
                    credentialRefsJson:
                      // SAFETY: test double; only the members this test exercises are provided.
                      values.credentialRefsJson as typeof repoBindings.$inferSelect.credentialRefsJson,
                    // SAFETY: test double; only the members this test exercises are provided.
                    createdAt: values.createdAt as Date,
                    // SAFETY: test double; only the members this test exercises are provided.
                    updatedAt: values.updatedAt as Date
                  })
                ])

              return { onConflictDoUpdate: () => ({ returning }) }
            }
          }
        }
      }

      const service = yield* Effect.promise(() => createService(db))

      const result = yield* service.create(
        'ws_1',
        {
          provider: 'github',
          host: 'github.com',
          owner: 'acme',
          name: 'acme',
          repositoryUrl: 'https://github.com/acme/acme.git',
          pathPrefix: 'platform',
          defaultTargetBranch: 'main'
        },
        { changeSettings: true }
      )

      expect(insertedValues).toMatchObject({ pathPrefix: 'platform', credentialRefsJson: [{ kind: 'none' }] })
      expect(result).toMatchObject({ workspaceId: 'ws_1', pathPrefix: 'platform', credentialRefs: [{ kind: 'none' }] })
      expect(result).not.toHaveProperty('teamId')
    })
  )

  it.effect('rejects RepoBinding input containing raw credentials', () =>
    Effect.gen(function* () {
      const db = {
        insert: () => {
          throw new Error('insert should not be called')
        }
      }

      const service = yield* Effect.promise(() => createService(db))

      expect(
        Cause.squash(
          yield* Effect.flip(
            Effect.sandbox(
              service.create(
                'ws_1',
                {
                  provider: 'github',
                  host: 'github.com',
                  owner: 'acme',
                  name: 'acme',
                  repositoryUrl: 'https://user:ghp_secret@github.com/acme/acme.git',
                  defaultTargetBranch: 'main'
                },
                { changeSettings: true }
              )
            )
          )
        )
      ).toMatchObject({ message: expect.stringContaining('RepoBinding must not contain raw secrets') })
    })
  )

  it.effect('rejects non-canonical repository path prefixes', () =>
    Effect.gen(function* () {
      const db = {
        insert: () => {
          throw new Error('insert should not be called')
        }
      }

      const service = yield* Effect.promise(() => createService(db))

      const input = {
        provider: 'github' as const,
        host: 'github.com',
        owner: 'acme',
        name: 'acme',
        defaultTargetBranch: 'main'
      }

      for (const pathPrefix of [
        '/platform',
        '../platform',
        'packages/../platform',
        'packages\\platform',
        '',
        '   ',
        ' platform',
        'platform '
      ]) {
        expect(
          Cause.squash(
            yield* Effect.flip(
              Effect.sandbox(service.create('ws_1', { ...input, pathPrefix }, { changeSettings: true }))
            )
          )
        ).toMatchObject({
          message: expect.stringContaining('RepoBinding pathPrefix must be a repository-relative path')
        })
      }
    })
  )
})

describe('RepoBindingServiceLive GitLab webhooks', () => {
  const hooks = 'https://gitlab.com/api/v4/projects/ada%2Ftools%2Fapp/hooks'

  it.effect('creates the project webhook with a generated secret on bind and deletes it on unbind', () =>
    Effect.gen(function* () {
      const db = gitlabDb()

      const gitlab = withFakeFetch((url, init) =>
        init?.method === 'DELETE' ? new Response(null, { status: 204 }) : Response.json({ id: 31 }, { status: 201 })
      )

      const service = yield* Effect.promise(() => createService(db))
      const bound = yield* service.create('ws_1', gitlabProject, { changeSettings: true }).pipe(gitlab.provide)
      const [created] = gitlab.calls

      const sent = created?.init?.body
      const hook = decodeJsonStringSync(isString(sent) ? sent : '')

      const { token } = yield* Schema.decodeUnknownEffect(Schema.Struct({ token: Schema.String }))(hook)

      expect(created?.url).toBe(hooks)
      expect(new Headers(created?.init?.headers).get('authorization')).toBe('Bearer gitlab-token')
      expect(hook).toMatchObject({
        url: `https://api.kitman.test/v1/repo-bindings/${bound.id}/gitlab-events`,
        merge_requests_events: true,
        pipeline_events: true,
        note_events: true,
        releases_events: true,
        push_events: false
      })
      expect(token).toMatch(/^[\w-]{43}$/u)
      expect(bound.webhook).toEqual({ status: 'active' })
      expect(db.bindings[0]?.webhookJson).toEqual({
        connectionId: 'connection-1',
        status: 'active',
        hookId: '31',
        nativeEvents: ['merge_requests_events', 'pipeline_events', 'note_events', 'releases_events']
      })
      expect(yield* service.webhook(bound.id)).toEqual({
        workspaceId: 'ws_1',
        provider: 'gitlab',
        host: 'gitlab.com',
        connectionId: 'connection-1',
        secret: token
      })

      const removed = yield* service.remove('team-1', bound.id).pipe(gitlab.provide)

      expect(gitlab.calls[1]).toMatchObject({ url: `${hooks}/31`, init: { method: 'DELETE' } })
      expect(removed).toMatchObject({ status: 'disabled' })
      expect(removed.webhook).toBeUndefined()
      expect(db.bindings[0]).toMatchObject({ webhookJson: null, encryptedWebhookSecretJson: null })
    })
  )

  it.effect('turns Release events on for a hook made before Kitman sent them, once', () =>
    Effect.gen(function* () {
      const db = gitlabDb()

      db.bindings.push(
        row({
          provider: 'gitlab',
          host: 'gitlab.com',
          owner: 'ada/tools',
          name: 'app',
          webhookJson: { connectionId: 'connection-1', status: 'active', hookId: '31' }
        })
      )

      const madeAt = 'https://old.kitman.test/v1/repo-bindings/repo-1/gitlab-events'
      const gitlab = withFakeFetch(() => Response.json({ id: 31, url: madeAt }, { status: 200 }))
      const service = yield* Effect.promise(() => createService(db))

      expect(yield* service.subscribeWebhooks.pipe(gitlab.provide)).toEqual({ subscribed: 1, failed: 0 })
      expect(gitlab.calls).toHaveLength(2)
      expect(gitlab.calls[1]).toMatchObject({ url: `${hooks}/31`, init: { method: 'PUT' } })

      const sent = gitlab.calls[1]?.init?.body

      expect(decodeJsonStringSync(isString(sent) ? sent : '')).toEqual({
        url: madeAt,
        merge_requests_events: true,
        pipeline_events: true,
        note_events: true,
        releases_events: true
      })
      expect(db.bindings[0]?.webhookJson?.nativeEvents).toContain('releases_events')

      expect(yield* service.subscribeWebhooks.pipe(gitlab.provide)).toEqual({ subscribed: 0, failed: 0 })
      expect(gitlab.calls).toHaveLength(2)
    })
  )

  it.effect('keeps the binding and reports the missing webhook when GitLab refuses to create it', () =>
    Effect.gen(function* () {
      const db = gitlabDb()
      const gitlab = withFakeFetch(() => Response.json({ message: '403 Forbidden' }, { status: 403 }))
      const service = yield* Effect.promise(() => createService(db))
      const bound = yield* service.create('ws_1', gitlabProject, { changeSettings: true }).pipe(gitlab.provide)

      expect(bound).toMatchObject({
        status: 'active',
        webhook: { status: 'missing', message: 'GitLab refused to create the project webhook with status 403' }
      })
      expect(db.bindings[0]?.encryptedWebhookSecretJson).toBeNull()
      expect(Cause.squash(yield* Effect.flip(Effect.sandbox(service.webhook(bound.id))))).toMatchObject({
        message: 'RepoBinding webhook not found'
      })
    })
  )
})

describe('RepoBindingServiceLive on a forge that makes no webhooks', () => {
  const azureConnection = {
    id: 'connection-azure',
    workspaceId: 'ws_1',
    provider: 'azure-devops',
    status: 'connected',
    settingsJson: {
      host: 'dev.azure.com',
      baseUrl: 'https://dev.azure.com/acme',
      authKind: 'access_token',
      capabilities: ['repository_read', 'change_request_read'],
      eventIngress: 'off'
    }
  }

  it.effect('binds the repository with no webhook and nothing scheduled, and says Task automation is unavailable', () =>
    Effect.gen(function* () {
      const bindings: (typeof repoBindings.$inferSelect)[] = []
      const inserted: Table[] = []

      const db = {
        insert: (table: Table) => ({
          values: (values: typeof repoBindings.$inferInsert) => {
            const returning = () =>
              Effect.sync(() => {
                inserted.push(table)
                const { id, workspaceId, teamId, provider, host, owner, name } = values
                const created = row({ id, workspaceId, teamId: teamId ?? null, provider, host, owner, name })
                bindings.push(created)

                return [created]
              })

            return { onConflictDoUpdate: () => ({ returning }) }
          }
        }),
        select: () => ({
          from: (table: Table) => ({
            where: () => listed<unknown>(table === repoBindings ? bindings : [azureConnection])
          })
        }),
        update: () => ({
          set: (values: Partial<typeof repoBindings.$inferSelect>) => ({
            where: () => ({
              returning: () =>
                Effect.sync(() => {
                  Object.assign(bindings[0] ?? {}, values)

                  return bindings.slice(0, 1)
                })
            })
          })
        })
      }

      const azure = withFakeFetch(() => Response.json({ message: 'not expected' }, { status: 500 }))
      const service = yield* Effect.promise(() => createService(db))

      const bound = yield* service
        .create(
          'ws_1',
          {
            provider: 'azure-devops',
            host: 'dev.azure.com',
            owner: 'acme/platform',
            name: 'web',
            defaultTargetBranch: 'main'
          },
          { changeSettings: true }
        )
        .pipe(azure.provide)

      expect(azure.calls).toEqual([])
      expect(inserted).toEqual([repoBindings])
      expect(bound).toMatchObject({ status: 'active', webhook: { status: 'unavailable' } })
      expect(bound.webhook?.message).toContain('Task automation from its events is unavailable')
      expect(bindings[0]?.encryptedWebhookSecretJson).toBeNull()
    })
  )
})

describe('RepoBindingServiceLive Surface offer', () => {
  it.effect.each(['declineSurfaceOffer', 'reofferSurface'] as const)(
    '%s writes only to the binding in its own Workspace',
    change =>
      Effect.gen(function* () {
        const conditions: SQL[] = []

        const tables = {
          select: () => ({ from: (table: Table) => ({ where: () => listed(table === repoBindings ? [row()] : []) }) }),
          update: () => ({
            set: () => ({
              where: (condition: SQL) => {
                conditions.push(condition)

                return { returning: () => Effect.succeed([]) }
              }
            })
          })
        }

        const db = {
          ...tables,
          transaction: <A, E>(body: (tx: typeof tables) => Effect.Effect<A, E>) => body(tables)
        }

        const service = yield* Effect.promise(() => createService(db))

        yield* service[change]('ws_1', 'repo-1', { personId: 'user-1' })

        const [written, ...others] = conditions.map(condition => new PgDialect().sqlToQuery(condition))

        expect(others).toEqual([])
        expect(written?.sql).toContain('("repo_bindings"."id" = $1) and ("repo_bindings"."workspace_id" = $2) and ')
        expect(written?.params).toEqual(['repo-1', 'ws_1'])
      })
  )
})
