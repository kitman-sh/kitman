import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import { scratchDatabaseUrl } from '@kitman/db/migration-test-support'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import * as Config from 'effect/Config'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Stream from 'effect/Stream'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { baseUrl, appFor, login, root, seeded } from './qa-seed.test-support'
import { encodeJsonStringSync } from '@kitman/core/json'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const cliToken = 'qa-cli-token'

/** Serves `app` on a local port forwarding method, body, and content-type with the signed-in `cookie`. */
const serveApp = (app: Effect.Success<ReturnType<typeof appFor>>, cookie: string) =>
  Effect.acquireRelease(
    Effect.sync(() =>
      Bun.serve({
        port: 0,
        fetch: request => {
          const { pathname, search } = new URL(request.url)

          if (pathname === '/v1/releases/kitman/latest' || pathname.startsWith('/v1/runner-release'))
            return new Response(null, { status: 404 })

          if (request.headers.get('authorization') !== `Bearer ${cliToken}`) return new Response(null, { status: 401 })

          const headers = new Headers({ cookie, origin: baseUrl })
          const contentType = request.headers.get('content-type')

          if (contentType !== null) headers.set('content-type', contentType)

          const hasBody = request.method !== 'GET' && request.method !== 'HEAD'

          return (hasBody ? request.arrayBuffer() : Promise.resolve(undefined)).then(body =>
            app.handle(
              new Request(new URL(pathname + search, baseUrl), {
                method: request.method,
                headers,
                ...(body === undefined ? undefined : { body })
              })
            )
          )
        }
      })
    ),
    server => Effect.promise(() => server.stop(true))
  )

const runInit = (input: {
  readonly apiUrl: string
  readonly workspaceId: string
  readonly repoDir: string
  readonly remoteUrl: string
}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const home = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-surface-cli-' })
    const bin = `${home}/bin`

    yield* fs.makeDirectory(`${home}/kitman`)
    yield* fs.makeDirectory(bin)
    yield* fs.writeFileString(
      `${home}/kitman/config.json`,
      encodeJsonStringSync({ apiUrl: input.apiUrl, activeWorkspaceId: input.workspaceId })
    )
    yield* fs.writeFileString(
      `${home}/kitman/auth.json`,
      encodeJsonStringSync({ sessions: { [input.apiUrl]: { accessToken: 'qa-cli-token' } } })
    )

    // Minimal git shim so init sees our test repository's remote and root without modifying global git config.
    const gitShim = `#!/bin/sh
case "$*" in
  "remote get-url origin") echo "${input.remoteUrl}" ;;
  "rev-parse --show-toplevel") echo "${input.repoDir}" ;;
  "branch --show-current") echo "main" ;;
  "rev-parse HEAD") echo "0000000000000000000000000000000000000001" ;;
  "symbolic-ref --quiet --short refs/remotes/origin/HEAD") echo "origin/main" ;;
  *) exit 1 ;;
esac
`

    yield* fs.writeFileString(`${bin}/git`, gitShim, { mode: 0o755 })

    // No-op systemctl/launchctl so init runs through runner setup cleanly without touching host services.
    const serviceShim = `#!/bin/sh
case "$*" in
  *show*) echo "ActiveState=active" ;;
  *) exit 0 ;;
esac
`

    yield* fs.writeFileString(`${bin}/systemctl`, serviceShim, { mode: 0o755 })
    yield* fs.writeFileString(`${bin}/launchctl`, '#!/bin/sh\nexit 0\n', { mode: 0o755 })

    const currentPath = yield* Config.String('PATH').pipe(Effect.orElseSucceed(() => ''))

    const child = yield* spawner.spawn(
      ChildProcess.make('bun', [`${root}/apps/cli/src/index.ts`, 'init', '--yes', '--api-url', input.apiUrl], {
        cwd: input.repoDir,
        env: {
          HOME: home,
          XDG_CONFIG_HOME: home,
          KITMAN_API_URL: input.apiUrl,
          PATH: `${bin}:${currentPath}`
        },
        extendEnv: true
      })
    )

    const [status, stdout, stderr] = yield* Effect.all(
      [
        child.exitCode,
        Stream.mkString(Stream.decodeText(child.stdout)),
        Stream.mkString(Stream.decodeText(child.stderr))
      ],
      { concurrency: 3 }
    )

    return { status, output: stdout + stderr }
  }).pipe(Effect.scoped)

contract('Surface offer refusal and re-offer (real Postgres)', () => {
  it.effect(
    'records declineSurfaceOffer, suppresses both remote readiness and kitman init, and reofferSurface restores both',
    () =>
      Effect.gen(function* () {
        const url = yield* scratchDatabaseUrl('surface_offer')
        yield* seeded(url)
        const app = yield* appFor(url)
        const owner = yield* login(app, 'qa@kitman.test')
        const member = yield* login(app, 'qa-member@kitman.test')
        const workspace = (yield* owner.listWorkspaces()).items[0]?.id ?? ''

        const repos = (yield* owner.listRepoBindings(workspace)).items
        const storefront = repos.find(row => row.name === 'storefront')

        if (!storefront) return yield* Effect.die('Missing storefront repository')

        const cookie = yield* Effect.promise(() =>
          app
            .handle(
              new Request('http://localhost:3000/v1/auth/sign-in/email', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: encodeJsonStringSync({ email: 'qa@kitman.test', password: 'test-qa-password' })
              })
            )
            .then(response =>
              response.headers
                .getSetCookie()
                .map(entry => entry.split(';')[0])
                .join('; ')
            )
        )

        const server = yield* serveApp(app, cookie)
        const apiUrl = `http://127.0.0.1:${server.port}`

        const fs = yield* FileSystem.FileSystem
        const repoDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-storefront-' })
        yield* fs.writeFileString(
          `${repoDir}/kitman.config.ts`,
          "import { defineRepository } from '@kitman-sh/sdk/repository'\nexport default defineRepository({ checks: { test: 'true' } })\n"
        )
        yield* fs.makeDirectory(`${repoDir}/apps/storefront`, { recursive: true })
        yield* fs.writeFileString(`${repoDir}/apps/storefront/nuxt.config.ts`, 'export default {}\n')

        const remoteUrl = `https://github.com/${storefront.owner}/${storefront.name}.git`

        // Regular member cannot decline or reoffer.
        const memberDecline = yield* Effect.flip(member.declineSurfaceOffer(workspace, storefront.id))
        expect(memberDecline.status).toBe(403)

        // Initial state offers a surface from the stored reading.
        expect((yield* owner.getRepositoryReadiness(workspace, storefront.id)).offerSurface).toBe(true)

        // Owner declines (and repeating is idempotent, keeping original by/at).
        const firstDecline = yield* owner.declineSurfaceOffer(workspace, storefront.id)
        expect(firstDecline.surfaceOffer).toMatchObject({
          declined: true,
          by: expect.any(String),
          at: expect.any(String)
        })

        const secondDecline = yield* owner.declineSurfaceOffer(workspace, storefront.id)
        expect(secondDecline.surfaceOffer).toEqual(firstDecline.surfaceOffer)

        // Both a fresh remote readiness read and a fresh kitman init no longer offer a surface.
        expect((yield* owner.getRepositoryReadiness(workspace, storefront.id)).offerSurface).toBe(false)

        const initAfterDecline = yield* runInit({ apiUrl, workspaceId: workspace, repoDir, remoteUrl })
        expect(initAfterDecline.output).toContain('Verifications: already set up')
        expect(initAfterDecline.output).not.toContain('Surface: frontend detected')
        expect(initAfterDecline.status).toBe(0)

        // Member cannot reoffer.
        const memberReoffer = yield* Effect.flip(member.reofferSurface(workspace, storefront.id))
        expect(memberReoffer.status).toBe(403)

        // Owner reoffers (idempotent).
        const reoffered = yield* owner.reofferSurface(workspace, storefront.id)
        expect(reoffered.surfaceOffer).toBeUndefined()

        // Both a fresh remote readiness read and a fresh kitman init offer a surface again.
        expect((yield* owner.getRepositoryReadiness(workspace, storefront.id)).offerSurface).toBe(true)

        const initAfterReoffer = yield* runInit({ apiUrl, workspaceId: workspace, repoDir, remoteUrl })
        expect(initAfterReoffer.output).toContain('Verifications: already set up')
        expect(initAfterReoffer.output).toContain('Surface: frontend detected at apps/storefront (nuxt)')
        expect(initAfterReoffer.status).toBe(0)
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    300000
  )
})
