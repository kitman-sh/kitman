import { describe, expect, it } from '@effect/vitest'
import {
  DeployBindingStore,
  KitStore,
  type DeployBindingCandidate,
  type DeployBindingStoreValue,
  type KitActor
} from '@kitman/application'
import type { DeployBinding, KitVersionSummary } from '@kitman/core'
import { encodeUnknownJsonStringSync } from '@kitman/core/json'
import { TestFailure } from '@kitman/core/test-failure'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, type JWTPayload } from 'jose'
import { createApp } from '../app'
import type { AppConfigValue } from '../infra/config'
import { CiTokens, ciTokens } from '../services/ci-tokens'
import { WorkspaceAccessService } from '../services/workspace-access.service'

const testConfig: AppConfigValue = {
  // SAFETY: test double; only the members this test exercises are provided.
  postgresUrl: '<redacted>' as never,
  // SAFETY: test double; only the members this test exercises are provided.
  betterAuthSecret: '<redacted>' as never,
  betterAuthUrl: 'http://localhost:3000',
  cliOauthClientId: 'kitman-cli',
  corsOrigins: [],
  port: 3000
}

const gitlab = 'https://gitlab.com'

const keyPair = await generateKeyPair('RS256')

const jwks = createLocalJWKSet({ keys: [{ ...(await exportJWK(keyPair.publicKey)), kid: 'ci', alg: 'RS256' }] })

const ciToken = (claims: JWTPayload, options: { readonly audience?: string; readonly expiresAt?: number } = {}) =>
  new SignJWT(claims)
    .setProtectedHeader({ alg: 'RS256', kid: 'ci' })
    .setIssuer(gitlab)
    .setAudience(options.audience ?? 'http://localhost:3000')
    .setIssuedAt()
    .setExpirationTime(options.expiresAt ?? '5m')
    .sign(keyPair.privateKey)

const fromBranch = (ref: string, projectPath = 'acme/platform') => ({
  project_path: projectPath,
  ref,
  ref_type: 'branch'
})

const binding: DeployBindingCandidate = {
  id: 'binding-1',
  repoBindingId: 'repo-1',
  repository: 'acme/platform',
  branch: 'main',
  kitName: 'relay',
  layer: 'workspace',
  createdByUserId: 'user_admin',
  createdAt: '2026-10-13T00:00:00.000Z',
  provider: 'gitlab',
  host: 'gitlab.com',
  owner: 'acme',
  name: 'platform'
}

const build = {
  name: 'relay',
  digest: 'a'.repeat(64),
  declarations: { loops: [], agents: {} },
  protocolVersion: 1,
  provenance: { clean: true, commit: 'abc' }
}

const versionFor = (actor: KitActor): KitVersionSummary => ({
  number: 1,
  digest: build.digest,
  protocolVersion: 1,
  provenance: build.provenance,
  deployedByActorType: actor.actorType,
  deployedByActorId: actor.actorId,
  ...(actor.deployBindingId === undefined ? undefined : { deployBindingId: actor.deployBindingId }),
  deployedAt: '2026-10-13T00:00:00.000Z',
  status: 'current'
})

const notUsed = () => Effect.fail(new TestFailure({ message: 'not used' }))

const appWith = (input: {
  readonly roles: Readonly<Record<string, string>>
  readonly signedIn?: string
  readonly bindings?: Partial<DeployBindingStoreValue>
  readonly deployed?: KitActor[]
}) =>
  createApp({
    context: Context.empty().pipe(
      Context.add(
        DeployBindingStore,
        DeployBindingStore.of({
          create: notUsed,
          list: notUsed,
          remove: notUsed,
          candidates: () => Effect.succeed([binding]),
          ...input.bindings
        })
      ),
      Context.add(
        KitStore,
        KitStore.of({
          uploadBundle: () => Effect.void,
          plan: request =>
            Effect.succeed({
              name: request.name,
              layer: request.teamId === undefined ? 'workspace' : 'team',
              currentVersion: null,
              loops: { created: [], changed: [], removed: [] },
              agents: { created: [], changed: [], removed: [] },
              schedules: { created: [], changed: [], removed: [], adopted: [] },
              kits: { created: [], changed: [], removed: [], adopted: [] },
              kitInstallations: { created: [], changed: [], removed: [], adopted: [] },
              kitAssignments: { created: [], changed: [], removed: [], adopted: [] },
              drift: [],
              conflicts: [],
              warnings: [],
              secretsWithoutValue: []
            }),
          deploy: request =>
            Effect.sync(() => {
              input.deployed?.push(request.actor)

              return versionFor(request.actor)
            }),
          list: notUsed,
          show: notUsed,
          remove: notUsed,
          createDev: notUsed,
          storeShippedKits: notUsed,
          installDefault: notUsed,
          pruneBundles: notUsed(),
          install: notUsed,
          preview: notUsed,
          pin: notUsed,
          unpin: notUsed,
          installs: notUsed,
          followReleases: notUsed,
          chain: notUsed,
          chainSetup: notUsed,
          ownerKits: notUsed
        })
      ),
      Context.add(CiTokens, ciTokens({ audience: 'http://localhost:3000', keys: () => Effect.succeed(jwks) })),
      Context.add(
        WorkspaceAccessService,
        WorkspaceAccessService.of({
          requireWorkspaceMember: actor => {
            const workspaceRole = input.roles[actor.actorId]

            return workspaceRole === undefined
              ? Effect.fail(new TestFailure({ message: 'not a member' }))
              : Effect.succeed({ workspaceRole })
          }
        })
      )
    ),
    config: testConfig,
    // SAFETY: test double; only the members this test exercises are provided.
    auth: {
      handler: () => new Response('auth'),
      api: {
        getSession: () =>
          Promise.resolve(
            input.signedIn === undefined
              ? null
              : { user: { id: input.signedIn }, session: { activeOrganizationId: 'ws_1' } }
          ),
        getAgentSession: () => Promise.resolve(null)
      }
    } as never
  })

/** All a helper needs of the app; naming the app's own type makes checking each call instantiate every route's. */
type HandlesRequests = { readonly handle: (request: Request) => Promise<Response> }

const call = (
  app: HandlesRequests,
  path: string,
  init: { readonly method: string; readonly token?: string; readonly body?: unknown }
) =>
  Effect.promise(() =>
    app.handle(
      new Request(`http://localhost/v1/workspaces/ws_1${path}`, {
        method: init.method,
        headers: {
          'content-type': 'application/json',
          ...(init.token === undefined ? undefined : { authorization: `Bearer ${init.token}` })
        },
        ...(init.body === undefined ? undefined : { body: encodeUnknownJsonStringSync(init.body) })
      })
    )
  )

const deploy = (app: HandlesRequests, token: string) =>
  call(app, '/kits/deploy', { method: 'POST', token, body: { ...build, expectedVersion: null } })

const plan = (app: HandlesRequests, token: string) => call(app, '/kits/plan', { method: 'POST', token, body: build })

describe('a CI pipeline through a Deploy Binding', () => {
  it.effect('deploys from the bound branch for its maker, and the version records the binding', () =>
    Effect.gen(function* () {
      const deployed: KitActor[] = []
      const app = yield* appWith({ roles: { user_admin: 'admin' }, deployed })
      const response = yield* deploy(app, yield* Effect.promise(() => ciToken(fromBranch('main'))))

      expect(response.status).toBe(200)
      expect(yield* Effect.promise(() => response.json())).toMatchObject({ deployBindingId: 'binding-1' })
      expect(deployed).toEqual([
        {
          actorType: 'human',
          actorId: 'user_admin',
          userId: 'user_admin',
          workspaceRole: 'admin',
          deployBindingId: 'binding-1'
        }
      ])
    })
  )

  it.effect('uploads and plans from any branch of the bound repository', () =>
    Effect.gen(function* () {
      const app = yield* appWith({ roles: { user_admin: 'admin' } })
      const token = yield* Effect.promise(() => ciToken(fromBranch('feature/x')))

      const upload = yield* call(app, `/kit-bundles/${build.digest}`, {
        method: 'PUT',
        token,
        body: { bundle: 'YQ==' }
      })

      expect(upload.status).toBe(200)
      expect((yield* plan(app, token)).status).toBe(200)
    })
  )

  it.effect('refuses a deploy from another branch', () =>
    Effect.gen(function* () {
      const deployed: KitActor[] = []
      const app = yield* appWith({ roles: { user_admin: 'admin' }, deployed })
      const response = yield* deploy(app, yield* Effect.promise(() => ciToken(fromBranch('feature/x'))))

      expect(response.status).toBe(403)
      expect(deployed).toEqual([])
    })
  )

  it.effect('refuses another repository, a wrong audience and an expired token', () =>
    Effect.gen(function* () {
      const app = yield* appWith({ roles: { user_admin: 'admin' } })

      const tokens = yield* Effect.promise(() =>
        Promise.all([
          ciToken(fromBranch('main', 'acme/other')),
          ciToken(fromBranch('main'), { audience: 'https://elsewhere.example' }),
          ciToken(fromBranch('main'), { expiresAt: 1_700_000_000 })
        ])
      )

      for (const token of tokens) {
        expect((yield* deploy(app, token)).status).toBe(401)
        expect((yield* plan(app, token)).status).toBe(401)
      }
    })
  )

  it.effect('refuses a binding whose maker is no longer a Workspace owner or admin', () =>
    Effect.gen(function* () {
      const app = yield* appWith({ roles: { user_admin: 'member' } })
      const response = yield* deploy(app, yield* Effect.promise(() => ciToken(fromBranch('main'))))

      expect(response.status).toBe(403)
    })
  )

  it.effect('refuses a CI token on any other route', () =>
    Effect.gen(function* () {
      const app = yield* appWith({ roles: { user_admin: 'admin' } })
      const token = yield* Effect.promise(() => ciToken(fromBranch('main')))

      expect((yield* call(app, '/kits', { method: 'GET', token })).status).toBe(401)
    })
  )
})

describe('Deploy Binding routes', () => {
  const made: DeployBinding = {
    id: 'binding-1',
    repoBindingId: 'repo-1',
    repository: 'acme/platform',
    branch: 'main',
    kitName: 'relay',
    layer: 'workspace',
    createdByUserId: 'user_admin',
    createdAt: '2026-10-13T00:00:00.000Z'
  }

  it.effect('an owner or admin binds a branch, acting for themselves', () =>
    Effect.gen(function* () {
      const created: unknown[] = []

      const app = yield* appWith({
        roles: { user_admin: 'admin' },
        signedIn: 'user_admin',
        bindings: { create: input => Effect.sync(() => (created.push(input), made)) }
      })

      const response = yield* call(app, '/deploy-bindings', {
        method: 'POST',
        body: { repoBindingId: 'repo-1', branch: 'main', kitName: 'relay' }
      })

      expect(response.status).toBe(200)
      expect(created).toEqual([
        {
          repoBindingId: 'repo-1',
          branch: 'main',
          kitName: 'relay',
          workspaceId: 'ws_1',
          createdByUserId: 'user_admin'
        }
      ])
    })
  )

  it.effect('a member lists bindings but may not make or remove one', () =>
    Effect.gen(function* () {
      const app = yield* appWith({
        roles: { user_member: 'member' },
        signedIn: 'user_member',
        bindings: { list: () => Effect.succeed([made]) }
      })

      const listed = yield* call(app, '/deploy-bindings', { method: 'GET' })

      expect(listed.status).toBe(200)
      expect(yield* Effect.promise(() => listed.json())).toEqual({ items: [made] })

      const create = yield* call(app, '/deploy-bindings', {
        method: 'POST',
        body: { repoBindingId: 'repo-1', branch: 'main', kitName: 'relay' }
      })

      expect(create.status).toBe(403)
      expect((yield* call(app, '/deploy-bindings/binding-1', { method: 'DELETE' })).status).toBe(403)
    })
  )

  it.effect('an admin removes a binding', () =>
    Effect.gen(function* () {
      const removed: string[] = []

      const app = yield* appWith({
        roles: { user_admin: 'owner' },
        signedIn: 'user_admin',
        bindings: { remove: input => Effect.sync(() => void removed.push(input.id)) }
      })

      const response = yield* call(app, '/deploy-bindings/binding-1', { method: 'DELETE' })

      expect(response.status).toBe(200)
      expect(removed).toEqual(['binding-1'])
    })
  )
})
