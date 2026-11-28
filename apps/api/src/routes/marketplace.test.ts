import { ForgeWrites, KitmanDb, KitStore } from '@kitman/application'
import { describe, expect, it } from '@effect/vitest'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import { createApp } from '../app'
import { ForbiddenError } from '../http-error'
import { MarketplaceCatalog, MarketplaceService, MarketplaceServiceLive } from '../services/marketplace.service'
import { WorkspaceAccessService } from '../services/workspace-access.service'

type Membership = { readonly role?: 'owner' | 'member' }

const membership = (member: Membership | undefined) =>
  WorkspaceAccessService.of({
    requireWorkspaceMember: () =>
      member === undefined
        ? Effect.fail(new ForbiddenError('Workspace membership required'))
        : Effect.succeed({ workspaceRole: member.role ?? 'member' })
  })

/** The real service over `member`; reaching the database or a forge fails the request. */
const service = (member: Membership | undefined) =>
  Layer.build(MarketplaceServiceLive).pipe(
    Effect.provideService(WorkspaceAccessService, membership(member)),
    // SAFETY: test double; any use of it throws, which the test reads as having reached the data.
    Effect.provideService(
      KitmanDb,
      new Proxy(
        {},
        {
          get: () => {
            throw new Error('reached the database')
          }
        }
      ) as never
    ),
    // SAFETY: test double; any use of it throws, which the test reads as having reached a forge.
    Effect.provideService(
      ForgeWrites,
      new Proxy(
        {},
        {
          get: () => {
            throw new Error('reached a forge')
          }
        }
      ) as never
    ),
    // SAFETY: test double; any use of it throws, which the test reads as having reached the data.
    Effect.provideService(
      KitStore,
      new Proxy(
        {},
        {
          get: () => {
            throw new Error('reached the Kit store')
          }
        }
      ) as never
    ),
    Effect.provideService(MarketplaceCatalog, []),
    Effect.map(context => Context.get(context, MarketplaceService)),
    Effect.scoped
  )

const request = (path: string, options: { readonly member?: Membership; readonly body?: string } = {}) =>
  Effect.gen(function* () {
    const app = yield* createApp({
      context: Context.empty().pipe(
        Context.add(WorkspaceAccessService, membership(options.member)),
        Context.add(MarketplaceService, yield* service(options.member))
      ),
      config: {
        // SAFETY: test double; only the members this test exercises are provided.
        postgresUrl: '<redacted>' as never,
        // SAFETY: test double; only the members this test exercises are provided.
        betterAuthSecret: '<redacted>' as never,
        betterAuthUrl: 'http://localhost:3000',
        cliOauthClientId: 'kitman-cli',
        corsOrigins: [],
        port: 3000
      },
      // SAFETY: test double; only the members this test exercises are provided.
      auth: {
        handler: () => new Response('auth'),
        api: {
          getSession: () =>
            Promise.resolve({ user: { id: 'user-1' }, session: { activeOrganizationId: 'workspace-1' } }),
          getAgentSession: () => Promise.resolve(null)
        }
      } as never
    })

    const response = yield* Effect.promise(() =>
      app.handle(
        new Request(
          `http://localhost/v1${path}`,
          options.body === undefined
            ? undefined
            : { method: 'POST', headers: { 'content-type': 'application/json' }, body: options.body }
        )
      )
    )

    const body: unknown = yield* Effect.promise(() => response.json())

    return { status: response.status, body }
  })

describe('Marketplace access', () => {
  it.effect('a non-member neither lists the Marketplace nor adds from it', () =>
    Effect.gen(function* () {
      expect((yield* request('/workspaces/workspace-1/marketplace')).status).toBe(403)
      expect(
        (yield* request('/workspaces/workspace-1/marketplace/add', { body: '{"kind":"kit","id":"sentry-triage"}' }))
          .status
      ).toBe(403)
    })
  )

  it.effect('finds no old catalog Kit to add, since the Marketplace lists only references', () =>
    Effect.gen(function* () {
      const added = yield* request('/workspaces/workspace-1/marketplace/add', {
        member: {},
        body: '{"kind":"kit","id":"frontend"}'
      })

      expect(added).toMatchObject({ status: 404, body: { error: { message: 'Marketplace item not found' } } })
    })
  )

  it.effect('refuses an item kind the Marketplace does not have', () =>
    Effect.gen(function* () {
      expect(
        (yield* request('/workspaces/workspace-1/marketplace/add', { member: {}, body: '{"kind":"agent","id":"x"}' }))
          .status
      ).toBe(400)
    })
  )
})
