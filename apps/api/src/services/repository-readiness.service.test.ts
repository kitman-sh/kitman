import { describe, expect, it } from '@effect/vitest'
import { ForgeWrites, VerificationStore, type ConfigurationChanges } from '@kitman/application'
import type { ApprovedVerification, RepoBinding } from '@kitman/core'
import { TestFailure } from '@kitman/core/test-failure'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as TestClock from 'effect/testing/TestClock'
import { RepositoryReadinessService, RepositoryReadinessServiceLive } from './repository-readiness.service'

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

/** The service over a forge holding `files` on `main`, and the checks Kitman approved. */
const readiness = (
  files: Readonly<Record<string, string>> | Error,
  approved: readonly ApprovedVerification[] = [],
  repository: RepoBinding = binding
) => {
  const reads: string[] = []

  const configuration: ConfigurationChanges = {
    forge: 'GitHub',
    supported: true,
    readText: ({ path, ref }) =>
      files instanceof Error ? Effect.fail(files) : Effect.sync(() => (reads.push(`${ref}:${path}`), files[path])),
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
        Layer.succeed(VerificationStore)(
          VerificationStore.of({ list: () => Effect.succeed(approved), approve: notUsed, remove: notUsed })
        )
      )
    )
  )

  return Effect.map(
    RepositoryReadinessService.use(service => service.of(repository)).pipe(Effect.provide(layer)),
    result => ({ result, reads })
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
      Layer.mergeAll(
        Layer.succeed(ForgeWrites)(
          ForgeWrites.of({
            comments: notUsed,
            changeRequests: notUsed,
            releases: notUsed,
            configuration: () => Effect.succeed(configuration)
          })
        ),
        Layer.succeed(VerificationStore)(
          VerificationStore.of({ list: () => Effect.succeed([]), approve: notUsed, remove: notUsed })
        )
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

      expect(result).toEqual({ checks: 'none', sources: [] })
      expect(reads).toContain('main:Makefile')
    })
  )

  it.effect('resolves the conventional checks a task runner declares', () =>
    Effect.gen(function* () {
      const { result } = yield* readiness({ Makefile: 'test:\n\tgo test ./...\nlint:\n\tgo vet ./...\n' })

      expect(result).toEqual({ checks: 'resolved', sources: ['Makefile'] })
    })
  )

  it.effect('resolves a kitman.config.ts', () =>
    Effect.gen(function* () {
      const { result } = yield* readiness({
        'kitman.config.ts': "import { defineRepository } from '@kitman-sh/sdk/repository'\n"
      })

      expect(result).toEqual({ checks: 'resolved', sources: ['kitman.config.ts'] })
    })
  )

  it.effect('resolves the checks Kitman approved without reading the forge', () =>
    Effect.gen(function* () {
      const approved: ApprovedVerification = {
        id: 'verification-1',
        repoBindingId: 'repo-1',
        name: 'test',
        command: 'go test ./...',
        approvedByUserId: 'user-1',
        createdAt: '2026-01-01T00:00:00.000Z'
      }

      const { result, reads } = yield* readiness({}, [approved])

      expect(result).toEqual({ checks: 'resolved', sources: ['approved in Kitman'] })
      expect(reads).toEqual([])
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
      expect((yield* readiness(new Error('forge down'))).result).toEqual({ checks: 'unknown', sources: [] })
      expect((yield* readiness({}, [], { ...binding, provider: 'generic_git' })).result).toEqual({
        checks: 'unknown',
        sources: []
      })
    })
  )
})
