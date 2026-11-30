import * as BunServices from '@effect/platform-bun/BunServices'
import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import { KitmanDb } from '@kitman/application'
import { fakeNpmRegistry, forgetHeld, type FakeNpmRegistry } from '@kitman/application/fake-npm-registry'
import { createId } from '@kitman/core'
import { decodeJsonString, encodeJsonStringSync } from '@kitman/core/json'
import { NpmRegistry } from '@kitman/core/npm-registry'
import type { JsonValue } from '@kitman/core/runtime-type'
import * as RuntimeType from '@kitman/core/runtime-type'
import { toDate, wallClockMillis } from '@kitman/core/time'
import { kits, members, organizations, teamMembers, teams, users } from '@kitman/db'
import { testBetterAuthSecret, testPostgresUrl } from '@kitman/db/test-postgres'
import { createKitmanMcpHttpHandler, createSdkOperationDispatcher, McpPlatformLive } from '@kitman/mcp'
import { KitmanClient } from '@kitman-sh/sdk'
import { KitmanEffectClient } from '@kitman-sh/sdk/effect'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Scope from 'effect/Scope'
import { tmpdir } from 'node:os'
import { createApp } from './app'
import { AppConfig, AppConfigLive } from './infra/config'
import { AppLayer } from './layer'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `kit-installs-${process.pid}-${wallClockMillis()}-${createId()}`.toLowerCase()

const workspaceId = `${id}-workspace`

const teamId = `${id}-team`

const ada = `${id}-ada`

/** A private Team in Ada's Workspace that Ada is not a member of. */
const hiddenTeamId = `${id}-hidden-team`

const kitName = '@fixture/triage'

const notAKit = '@fixture/left-pad'

const runtime = ManagedRuntime.make(
  Layer.merge(AppLayer, AppConfigLive).pipe(
    Layer.provide(
      ConfigProvider.layer(
        ConfigProvider.fromUnknown({
          POSTGRES_URL: testPostgresUrl ?? 'postgres://unused',
          BETTER_AUTH_SECRET: testBetterAuthSecret,
          BETTER_AUTH_URL: 'http://localhost:3000',
          KITMAN_CREDENTIAL_ENCRYPTION_KEY: `${id}-credential-key`,
          KITMAN_ASSET_LOCAL_DIR: `${tmpdir()}/${id}-assets`
        })
      )
    )
  )
)

/** Sign-in stubbed: the bearer token is the person's id. */
const auth = {
  handler: () => new Response('auth'),
  api: {
    oauth2UserInfo: ({ headers }: { readonly headers: Headers }) => {
      const userId = headers.get('authorization')?.replace('Bearer ', '')

      return Promise.resolve(userId === undefined ? null : { sub: userId, name: userId })
    },
    getSession: () => Promise.resolve(null),
    getAgentSession: () => Promise.resolve(null)
  }
}

const registryScope = Scope.makeUnsafe()

let npm: FakeNpmRegistry

const started = Effect.runSync(
  Effect.cached(
    Effect.promise(() =>
      runtime.runPromise(
        Effect.gen(function* () {
          const context = Context.add(yield* Effect.context<never>(), NpmRegistry, npm.registry)

          // SAFETY: the stub covers the auth calls the routes under test make.
          return yield* createApp({ context, config: yield* AppConfig, auth: auth as never })
        })
      )
    )
  )
)

const fetchApp = Object.assign(
  (input: RequestInfo | URL, init?: RequestInit) =>
    Effect.runPromise(started).then(api => api.handle(new Request(input, init))),
  { preconnect: () => {} }
)

const client = { baseUrl: 'http://kitman.test', headers: { authorization: `Bearer ${ada}` }, fetch: fetchApp }

const api = new KitmanEffectClient(client)

const seed = Effect.gen(function* () {
  const db = yield* KitmanDb
  const now = toDate(wallClockMillis())

  yield* db.insert(organizations).values({ id: workspaceId, name: 'Acme', slug: workspaceId, createdAt: now })
  yield* db
    .insert(teams)
    .values({ id: teamId, organizationId: workspaceId, name: 'Platform', createdAt: now, updatedAt: now })
  yield* db.insert(users).values({ id: ada, name: 'Ada', email: `${ada}@example.com` })
  yield* db.insert(members).values({ id: `${ada}-member`, organizationId: workspaceId, userId: ada, createdAt: now })
  yield* db.insert(teamMembers).values({ id: `${ada}-team-member`, teamId, userId: ada, createdAt: now })
  yield* db.insert(teams).values({
    id: hiddenTeamId,
    organizationId: workspaceId,
    name: 'Security',
    visibility: 'private',
    createdAt: now,
    updatedAt: now
  })
  yield* db.insert(kits).values({
    id: `${id}-hidden-kit`,
    workspaceId,
    teamId: hiddenTeamId,
    name: '@security/config',
    layer: 'team',
    createdAt: now
  })
})

const triage = {
  name: kitName,
  version: '1.0.0',
  config: `import { defineKit } from '@kitman-sh/sdk/loop'
import triage from './loops/triage'

export default defineKit({
  loops: [triage],
  agents: { triager: { harness: 'claude' } },
  setup: {
    skills: [{ name: 'research', policy: 'recommended', source: { kind: 'local_path', path: 'skills/research' } }],
    plugins: [{ name: 'guard', policy: 'recommended', sources: [{ kind: 'local_path', path: 'plugins/guard' }] }],
    mcpServers: [
      {
        name: 'tracker',
        policy: 'recommended',
        transport: {
          kind: 'streamable_http',
          url: 'https://mcp.tracker.example/v1',
          headers: { authorization: 'Bearer {env:TRACKER_TOKEN}' }
        }
      },
      { name: 'files', policy: 'recommended', transport: { kind: 'stdio', command: 'files-mcp', env: { ROOT: '{env:FILES_ROOT}' } } }
    ]
  }
})
`,
  files: {
    'loops/triage.ts': `import { defineLoop } from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'

export default defineLoop({
  id: 'triage',
  title: 'Triage',
  input: Schema.Struct({}),
  output: Schema.Struct({}),
  agents: {},
  checkout: 'none',
  capabilities: [],
  when: [{ event: 'tracker.issue.labelled', input: {} }],
  run: () => Effect.succeed({})
})
`,
    'skills/research/SKILL.md': 'Research before answering.',
    'plugins/guard/.claude-plugin/plugin.json': encodeJsonStringSync({ name: 'guard' }),
    'plugins/guard/hooks/hooks.json': encodeJsonStringSync({ hooks: { PreToolUse: [], Stop: [] } })
  }
}

contract('Adding an npm Kit through the API and Code Mode', () => {
  beforeAll(
    () =>
      runtime.runPromise(
        Effect.gen(function* () {
          npm = yield* fakeNpmRegistry.pipe(Scope.provide(registryScope), Effect.provide(BunServices.layer))
          yield* seed
          yield* forgetHeld(triage)
          yield* Effect.all([
            npm.publish(triage),
            npm.publishFiles(notAKit, '1.0.0', {
              'package.json': encodeJsonStringSync({ name: notAKit, version: '1.0.0' })
            })
          ]).pipe(Effect.provide(BunServices.layer))
        })
      ),
    60_000
  )

  afterAll(() => runtime.dispose().then(() => Effect.runPromise(Scope.close(registryScope, Exit.void))))

  it.live(
    'previews what the Kit brings and records nothing until Add is confirmed',
    () =>
      Effect.gen(function* () {
        const preview = yield* api.previewKitInstall(workspaceId, { name: kitName })

        expect(preview).toEqual({
          name: kitName,
          version: '1.0.0',
          loops: [
            {
              id: 'triage',
              title: 'Triage',
              when: [{ name: 'tracker-issue-labelled', event: 'tracker.issue.labelled', input: {} }]
            }
          ],
          agents: [{ id: 'triager' }],
          skills: [{ kit: kitName, name: 'research' }],
          plugins: [{ kit: kitName, name: 'guard', hooks: ['PreToolUse', 'Stop'] }],
          mcpServers: [
            { kit: kitName, name: 'tracker', host: 'mcp.tracker.example' },
            { kit: kitName, name: 'files', command: 'files-mcp' }
          ],
          secrets: ['TRACKER_TOKEN', 'FILES_ROOT']
        })
        expect(yield* api.listKitInstalls(workspaceId, { teamId })).toEqual({ items: [] })

        yield* api.addKitInstall(workspaceId, { name: kitName, teamId })

        expect((yield* api.listKitInstalls(workspaceId, { teamId })).items).toMatchObject([
          { name: kitName, owner: 'team', teamId, version: '1.0.0', actsFor: ada }
        ])

        yield* api.removeKitInstall(workspaceId, kitName, { teamId })
      }),
    60_000
  )

  it.live(
    'answers a Team the caller cannot see as not found, for its installs, its Kits and every change to them',
    () =>
      Effect.gen(function* () {
        const hidden = { teamId: hiddenTeamId }

        const status = <A>(request: Effect.Effect<A, { readonly status?: number }>) =>
          Effect.flip(request).pipe(Effect.map(error => error.status))

        const statuses = yield* Effect.all([
          status(api.listKitInstalls(workspaceId, hidden)),
          status(api.addKitInstall(workspaceId, { name: kitName, teamId: hiddenTeamId })),
          status(api.pinKitInstall(workspaceId, kitName, { version: '1.0.0' }, hidden)),
          status(api.unpinKitInstall(workspaceId, kitName, hidden)),
          status(api.removeKitInstall(workspaceId, kitName, hidden)),
          status(api.listOwnerKits(workspaceId, hidden)),
          status(api.listKits(workspaceId, hidden)),
          status(api.getKit(workspaceId, kitName, hidden)),
          status(api.removeKit(workspaceId, kitName, hidden)),
          status(api.listMarketplace(workspaceId, hidden))
        ])

        expect(statuses).toEqual([404, 404, 404, 404, 404, 404, 404, 404, 404, 404])
        expect((yield* api.listKits(workspaceId)).items.map(kit => kit.name)).not.toContain('@security/config')
      }),
    60_000
  )

  it.live(
    'adds, pins, unpins and removes through the generated Code Mode contract, refusing as the API does',
    () =>
      Effect.gen(function* () {
        const handler = createKitmanMcpHttpHandler({
          authorizeRequest: () => Effect.succeed(true),
          dispatchOperation: createSdkOperationDispatcher(new KitmanClient(client))
        })

        yield* Effect.addFinalizer(() => handler.close)

        const execute = (code: string) =>
          Effect.gen(function* () {
            const response = yield* Effect.promise(() =>
              handler(
                new Request('http://localhost/mcp', {
                  method: 'POST',
                  headers: { accept: 'application/json, text/event-stream', 'content-type': 'application/json' },
                  body: encodeJsonStringSync({
                    jsonrpc: '2.0',
                    id: 1,
                    method: 'tools/call',
                    params: { name: 'execute', arguments: { code } }
                  })
                })
              )
            )

            const body = yield* Effect.promise(() => response.text())

            // The MCP response is the SSE stream's last `data:` event; its result is one JSON text.
            const message = yield* decodeJsonString(
              body
                .split('\n')
                .findLast(line => line.startsWith('data: {'))
                ?.slice(6) ?? body
            )

            const [content] =
              RuntimeType.isJsonObject(message) &&
              RuntimeType.isJsonObject(message.result) &&
              Array.isArray(message.result.content)
                ? message.result.content
                : []

            return RuntimeType.isJsonObject(content) && RuntimeType.isString(content.text)
              ? yield* decodeJsonString(content.text)
              : message
          })

        const owner = `{ workspaceId: '${workspaceId}', options: { teamId: '${teamId}' } }`

        const lifecycle: JsonValue = {
          added: { name: kitName, version: '1.0.0' },
          pinned: { version: '1.0.0', pinnedVersion: '1.0.0' },
          unpinned: { version: '1.0.0' },
          listed: { items: [{ name: kitName }] },
          removed: { removed: kitName },
          after: { items: [] }
        }

        expect(
          yield* execute(`async ({ kitman }) => {
          const added = await kitman.kits.installs.add({ workspaceId: '${workspaceId}', input: { name: '${kitName}', teamId: '${teamId}' } })
          const pinned = await kitman.kits.installs.pin({ ...${owner}, name: '${kitName}', input: { version: '1.0.0' } })
          const unpinned = await kitman.kits.installs.unpin({ ...${owner}, name: '${kitName}' })
          const listed = await kitman.kits.installs.list(${owner})
          const removed = await kitman.kits.installs.remove({ ...${owner}, name: '${kitName}' })
          const after = await kitman.kits.installs.list(${owner})
          return { added: added.data, pinned: pinned.data, unpinned: { version: unpinned.data.version, pinnedVersion: unpinned.data.pinnedVersion }, listed: listed.data, removed: removed.data, after: after.data }
        }`)
        ).toMatchObject({ status: 'completed', result: lifecycle })

        const refusal = `${notAKit}@1.0.0 is not a Kitman Kit: add \`kitman kit build\` to its prepack and publish again`

        expect(yield* Effect.flip(api.addKitInstall(workspaceId, { name: notAKit, teamId }))).toMatchObject({
          status: 400,
          responseMessage: refusal
        })
        expect(
          yield* execute(
            `async ({ kitman }) => await kitman.kits.installs.add({ workspaceId: '${workspaceId}', input: { name: '${notAKit}', teamId: '${teamId}' } })`
          )
        ).toMatchObject({
          result: { ok: false, error: { message: `Kitman addKitInstall failed with 400: ${refusal}` } }
        })
      }).pipe(Effect.scoped, Effect.provide(McpPlatformLive)),
    60_000
  )
})
