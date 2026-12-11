import { describe, expect, it } from '@effect/vitest'
import { encodeJsonStringSync } from '@kitman/core/json'
import { TestFailure } from '@kitman/core/test-failure'
import * as Effect from 'effect/Effect'
import { remoteChecks } from './repository-readiness'

/** A repository's files at one revision, read one path at a time as a forge serves them. */
const files = (tree: Readonly<Record<string, string>>) => {
  const read: string[] = []

  return {
    read,
    readText: (path: string) => Effect.sync(() => (read.push(path), tree[path]))
  }
}

describe('remoteChecks', () => {
  it.effect('finds none in a Go repository with no task runner', () =>
    Effect.gen(function* () {
      const repository = files({ 'go.mod': 'module example.com/api\n', 'main.go': 'package main\n' })

      expect(yield* remoteChecks(repository.readText, '')).toEqual({ checks: [] })
    })
  )

  it.effect("reads the conventional checks of a mise.toml, a justfile, a Makefile and package.json's scripts", () =>
    Effect.gen(function* () {
      const repository = files({
        'mise.toml': '[tasks.lint]\nrun = "go vet ./..."\n',
        justfile: 'test:\n    go test ./...\n',
        Makefile: 'typecheck:\n\ttsc --noEmit\n',
        'package.json': encodeJsonStringSync({ scripts: { check: 'biome check' } })
      })

      expect(yield* remoteChecks(repository.readText, '')).toEqual({
        checks: [
          { name: 'typecheck', source: 'Makefile' },
          { name: 'lint', source: 'mise.toml' },
          { name: 'test', source: 'justfile' },
          { name: 'check', source: 'package.json' }
        ]
      })
    })
  )

  it.effect("names the kitman.config.ts nearest the path prefix, and skips a Kit's", () =>
    Effect.gen(function* () {
      const repository = files({
        'kitman.config.ts':
          "import { defineRepository } from '@kitman-sh/sdk/repository'\nexport default defineRepository({})\n",
        'kits/review/kitman.config.ts':
          "import { defineKit } from '@kitman-sh/sdk/loop'\nexport default defineKit({})\n"
      })

      expect(yield* remoteChecks(repository.readText, 'kits/review')).toEqual({
        config: 'kitman.config.ts',
        checks: []
      })
    })
  )

  it.effect("reads the path prefix's tasks, and none of another directory's", () =>
    Effect.gen(function* () {
      const repository = files({
        'services/api/package.json': encodeJsonStringSync({ scripts: { test: 'vitest run' } }),
        'services/web/package.json': encodeJsonStringSync({ scripts: { lint: 'oxlint' } })
      })

      expect(yield* remoteChecks(repository.readText, 'services/api')).toEqual({
        checks: [{ name: 'test', source: 'services/api/package.json' }]
      })
    })
  )

  it.effect('downloads no lockfile', () =>
    Effect.gen(function* () {
      const repository = files({ 'package.json': encodeJsonStringSync({ scripts: { test: 'vitest run' } }) })

      yield* remoteChecks(repository.readText, 'services/api')

      expect(repository.read.filter(path => /lock/u.test(path))).toEqual([])
    })
  )

  it.effect('fails when the forge cannot read a file, rather than finding no checks', () =>
    Effect.gen(function* () {
      const failing = (path: string) =>
        path === 'Makefile' ? Effect.fail(new TestFailure({ message: 'forge down' })) : Effect.undefined

      expect((yield* Effect.flip(remoteChecks(failing, ''))).message).toBe('forge down')
    })
  )
})
