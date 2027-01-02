import { describe, expect, it } from '@effect/vitest'
import { ForgeWrites, type ConfigurationChanges } from '@kitman/application'
import type { RepoBinding, RepositoryReadinessReading } from '@kitman/core'
import { TestFailure } from '@kitman/core/test-failure'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as Layer from 'effect/Layer'
import * as TestClock from 'effect/testing/TestClock'
import {
  RepositoryReadinessService,
  RepositoryReadinessServiceLive,
  RepositoryReadinessStore
} from './repository-readiness.service'

const binding: RepoBinding = {
  id: 'repo-1',
  workspaceId: 'ws_1',
  provider: 'github',
  host: 'github.com',
  owner: 'acme',
  name: 'api',
  defaultTargetBranch: 'main',
  credentialRefs: [{ kind: 'none' }],
  status: 'active',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z'
}

const notUsed = () => Effect.fail(new TestFailure({ message: 'not used' }))

/** The service over a forge holding `files` on `main`. */
const readiness = (
  files: Readonly<Record<string, string>> | Error,
  repository: RepoBinding = binding,
  options?: {
    readonly stored?: RepositoryReadinessReading | null
    readonly listFiles?: boolean | NonNullable<ConfigurationChanges['listFiles']>
  }
) => {
  const reads: string[] = []
  const saved: RepositoryReadinessReading[] = []

  const configuration: ConfigurationChanges = {
    forge: 'GitHub',
    supported: true,
    readText: ({ path, ref }) =>
      files instanceof Error ? Effect.fail(files) : Effect.sync(() => (reads.push(`${ref}:${path}`), files[path])),
    ...(options?.listFiles === true
      ? {
          listFiles: () => (files instanceof Error ? Effect.fail(files) : Effect.succeed(Object.keys(files)))
        }
      : options?.listFiles === undefined || options.listFiles === false
        ? undefined
        : { listFiles: options.listFiles }),
    commit: notUsed,
    open: notUsed,
    state: notUsed
  }

  const layer = RepositoryReadinessServiceLive.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(ForgeWrites)(
          ForgeWrites.of({
            comments: notUsed,
            changeRequests: notUsed,
            releases: notUsed,
            configuration: () => Effect.succeed(configuration)
          })
        ),
        Layer.succeed(RepositoryReadinessStore)({
          load: () => Effect.succeed(options?.stored ?? null),
          save: (_ws, _id, reading) => Effect.sync(() => void saved.push(reading))
        })
      )
    )
  )

  return Effect.map(
    RepositoryReadinessService.use(service => service.of(repository)).pipe(Effect.provide(layer)),
    result => ({ result, reads, saved })
  )
}

/** Reads a binding `times` times through one service over a forge holding `files`, `minutesApart` apart. */
const readRepeatedly = (files: Readonly<Record<string, string>>, times: number, minutesApart: number) => {
  const reads: string[] = []

  const configuration: ConfigurationChanges = {
    forge: 'GitHub',
    supported: true,
    readText: ({ path }) => Effect.sync(() => (reads.push(path), files[path])),
    commit: notUsed,
    open: notUsed,
    state: notUsed
  }

  const layer = RepositoryReadinessServiceLive.pipe(
    Layer.provide(
      Layer.succeed(ForgeWrites)(
        ForgeWrites.of({
          comments: notUsed,
          changeRequests: notUsed,
          releases: notUsed,
          configuration: () => Effect.succeed(configuration)
        })
      )
    )
  )

  return RepositoryReadinessService.use(service =>
    Effect.gen(function* () {
      const perReading: number[] = []

      for (let reading = 0; reading < times; reading++) {
        const before = reads.length

        yield* service.of(binding)
        perReading.push(reads.length - before)
        yield* TestClock.adjust(`${minutesApart} minutes`)
      }

      return perReading
    })
  ).pipe(Effect.provide(layer))
}

describe('RepositoryReadinessService', () => {
  it.effect('finds no checks in a Go repository with no task runner, reading its default target branch', () =>
    Effect.gen(function* () {
      const { result, reads } = yield* readiness({ 'go.mod': 'module example.com/api\n' })

      expect(result).toEqual({
        checks: 'none',
        sources: [],
        frontends: [],
        hasSurface: false,
        offerSurface: false,
        readAt: expect.any(String)
      })
      expect(reads).toContain('main:Makefile')
    })
  )

  it.effect('resolves the conventional checks a task runner declares', () =>
    Effect.gen(function* () {
      const { result } = yield* readiness({ Makefile: 'test:\n\tgo test ./...\nlint:\n\tgo vet ./...\n' })

      expect(result).toEqual({
        checks: 'resolved',
        sources: ['Makefile'],
        frontends: [],
        hasSurface: false,
        offerSurface: false,
        readAt: expect.any(String)
      })
    })
  )

  it.effect('resolves a kitman.config.ts', () =>
    Effect.gen(function* () {
      const { result } = yield* readiness({
        'kitman.config.ts': "import { defineRepository } from '@kitman-sh/sdk/repository'\n"
      })

      expect(result).toEqual({
        checks: 'resolved',
        sources: ['kitman.config.ts'],
        frontends: [],
        hasSurface: false,
        offerSurface: false,
        readAt: expect.any(String)
      })
    })
  )

  it.effect('reads the forge again only after five minutes', () =>
    Effect.gen(function* () {
      const [first, soon, later] = yield* readRepeatedly({ 'go.mod': 'module example.com/api\n' }, 3, 3)

      expect(first).toBeGreaterThan(0)
      expect(soon).toBe(0)
      expect(later).toBe(first)
    })
  )

  it.effect('cannot tell when the forge fails, or the repository is plain git', () =>
    Effect.gen(function* () {
      expect((yield* readiness(new Error('forge down'))).result).toEqual({
        checks: 'unknown',
        sources: [],
        frontends: [],
        hasSurface: false,
        offerSurface: false
      })
      expect((yield* readiness({}, { ...binding, provider: 'generic_git' })).result).toEqual({
        checks: 'unknown',
        sources: [],
        frontends: [],
        hasSurface: false,
        offerSurface: false
      })
    })
  )

  it.live(
    'offers a surface for a nested Nuxt app with checks-only kitman.config.ts, not when extended or Go-only',
    () =>
      Effect.gen(function* () {
        const checksOnly = yield* readiness(
          {
            'kitman.config.ts':
              "import { defineRepository } from '@kitman-sh/sdk/repository'\nexport default defineRepository({ checks: { test: 'bun test' } })\n",
            'apps/web/nuxt.config.ts': 'export default {}\n'
          },
          binding,
          { listFiles: true }
        )

        expect(checksOnly.result).toEqual({
          checks: 'resolved',
          sources: ['kitman.config.ts'],
          frontends: [{ directory: 'apps/web', kind: 'nuxt' }],
          hasSurface: false,
          offerSurface: true,
          readAt: expect.any(String)
        })
        expect(checksOnly.saved).toHaveLength(1)

        const declined = yield* readiness(
          {
            'kitman.config.ts':
              "import { defineRepository } from '@kitman-sh/sdk/repository'\nexport default defineRepository({ checks: { test: 'bun test' } })\n",
            'apps/web/nuxt.config.ts': 'export default {}\n'
          },
          { ...binding, surfaceOffer: { declined: true, by: 'user-1', at: '2026-01-01T00:00:00.000Z' } },
          { listFiles: true }
        )

        expect(declined.result.offerSurface).toBe(false)

        const extended = yield* readiness(
          {
            'base.config.ts': `import { defineRepository } from '@kitman-sh/sdk/repository'
export default defineRepository({
  surfaces: {
    web: {
      up: { command: 'bun run dev --port $PORT' },
      ports: ['PORT'],
      address: 'http://localhost:$PORT',
      paths: ['apps/web/**']
    }
  }
})
`,
            'kitman.config.ts':
              "import { defineRepository } from '@kitman-sh/sdk/repository'\nexport default defineRepository({ extends: ['./base.config.ts'], checks: { test: 'bun test' } })\n",
            'apps/web/nuxt.config.ts': 'export default {}\n'
          },
          binding,
          { listFiles: true }
        )

        expect(extended.result.hasSurface).toBe(true)
        expect(extended.result.offerSurface).toBe(false)

        const goOnly = yield* readiness({ 'go.mod': 'module example.com/api\n' }, binding, { listFiles: true })

        expect(goOnly.result.frontends).toEqual([])
        expect(goOnly.result.offerSurface).toBe(false)
      })
  )

  it.effect('reads the files directly when the forge cannot list them all, or takes too long to', () =>
    Effect.gen(function* () {
      const files = { Makefile: 'test:\n\tgo test ./...\n' }

      const listings = [
        () => Effect.undefined,
        () => Effect.fail(new TestFailure({ message: 'listing failed' })),
        () => Effect.never
      ]

      for (const listFiles of listings) {
        const reading = yield* Effect.forkChild(readiness(files, binding, { listFiles }))

        yield* TestClock.adjust('1 minute')

        expect((yield* Fiber.join(reading)).result).toMatchObject({ checks: 'resolved', sources: ['Makefile'] })
      }
    })
  )

  it.effect('answers from the stored reading when the forge cannot be read', () =>
    Effect.gen(function* () {
      const stored: RepositoryReadinessReading = {
        frontends: [{ directory: 'apps/storefront', kind: 'nuxt' }],
        hasSurface: false,
        checks: 'resolved',
        sources: ['kitman.config.ts'],
        readAt: '2026-01-01T00:00:00.000Z'
      }

      const { result } = yield* readiness(new Error('forge unreachable'), binding, { stored })

      expect(result).toEqual({
        checks: 'resolved',
        sources: ['kitman.config.ts'],
        frontends: [{ directory: 'apps/storefront', kind: 'nuxt' }],
        hasSurface: false,
        offerSurface: true,
        readAt: '2026-01-01T00:00:00.000Z'
      })
    })
  )
})
