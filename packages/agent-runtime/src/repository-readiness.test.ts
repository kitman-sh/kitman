import { describe, expect, it } from '@effect/vitest'
import { encodeJsonStringSync } from '@kitman/core/json'
import { TestFailure } from '@kitman/core/test-failure'
import * as Effect from 'effect/Effect'
import { detectFrontendsFromPaths, remoteChecks } from './repository-readiness'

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

      expect(yield* remoteChecks(repository.readText, '')).toEqual({
        checks: [],
        frontends: [],
        hasSurface: false
      })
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
        ],
        frontends: [],
        hasSurface: false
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
        checks: [],
        frontends: [],
        hasSurface: false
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
        checks: [{ name: 'test', source: 'services/api/package.json' }],
        frontends: [],
        hasSurface: false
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

  it.live('detects a nested apps/web Nuxt app alongside a checks-only kitman.config.ts', () =>
    Effect.gen(function* () {
      const repository = files({
        'kitman.config.ts':
          "import { defineRepository } from '@kitman-sh/sdk/repository'\nexport default defineRepository({ checks: { test: 'bun test' } })\n",
        'apps/web/nuxt.config.ts': 'export default {}\n'
      })

      const result = yield* remoteChecks(repository.readText, '', {
        listFiles: Effect.succeed(['kitman.config.ts', 'apps/web/nuxt.config.ts'])
      })

      expect(result).toEqual({
        config: 'kitman.config.ts',
        checks: [],
        frontends: [{ directory: 'apps/web', kind: 'nuxt' }],
        hasSurface: false
      })
    })
  )

  it.live('sees a Surface inherited through extends, and respects false removing it', () =>
    Effect.gen(function* () {
      const inherited = files({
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
        'kitman.config.ts': `import { defineRepository } from '@kitman-sh/sdk/repository'
export default defineRepository({
  extends: ['./base.config.ts'],
  checks: { test: 'bun test' }
})
`,
        'apps/web/nuxt.config.ts': 'export default {}\n'
      })

      expect(
        yield* remoteChecks(inherited.readText, '', {
          listFiles: Effect.succeed(['base.config.ts', 'kitman.config.ts', 'apps/web/nuxt.config.ts'])
        })
      ).toEqual({
        config: 'kitman.config.ts',
        checks: [],
        frontends: [{ directory: 'apps/web', kind: 'nuxt' }],
        hasSurface: true
      })

      const removed = files({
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
        'kitman.config.ts': `import { defineRepository } from '@kitman-sh/sdk/repository'
export default defineRepository({
  extends: ['./base.config.ts'],
  surfaces: { web: false },
  checks: { test: 'bun test' }
})
`,
        'apps/web/nuxt.config.ts': 'export default {}\n'
      })

      expect(
        yield* remoteChecks(removed.readText, '', {
          listFiles: Effect.succeed(['base.config.ts', 'kitman.config.ts', 'apps/web/nuxt.config.ts'])
        })
      ).toEqual({
        config: 'kitman.config.ts',
        checks: [],
        frontends: [{ directory: 'apps/web', kind: 'nuxt' }],
        hasSurface: false
      })
    })
  )

  it.live('gives a config and what it extends one second together to evaluate', () =>
    Effect.gen(function* () {
      const busy = (body: string) => `import { defineRepository } from '@kitman-sh/sdk/repository'
const end = Date.now() + 700
while (Date.now() < end) {}
export default defineRepository(${body})
`

      const surfaces = `surfaces: {
    web: {
      up: { command: 'bun run dev --port $PORT' },
      ports: ['PORT'],
      address: 'http://localhost:$PORT',
      paths: ['apps/web/**']
    }
  }`

      const alone = files({ 'kitman.config.ts': busy(`{ ${surfaces} }`) })

      const extending = files({
        'base.config.ts': busy('{}'),
        'kitman.config.ts': busy(`{ extends: ['./base.config.ts'], ${surfaces} }`)
      })

      expect((yield* remoteChecks(alone.readText, '')).hasSurface).toBe(true)
      expect((yield* remoteChecks(extending.readText, '')).hasSurface).toBe(false)
    })
  )

  it('detects supported frontends at any depth and ignores node_modules, vendor and build output', () => {
    const found = detectFrontendsFromPaths([
      'apps/next/next.config.mjs',
      'apps/vite-ok/vite.config.ts',
      'apps/vite-ok/index.html',
      'apps/vite-no-html/vite.config.ts',
      'apps/svelte/svelte.config.js',
      'apps/astro/astro.config.mjs',
      'apps/desktop/src-tauri/tauri.conf.json',
      'apps/electron/electron-builder.yml',
      'node_modules/pkg/nuxt.config.ts',
      'vendor/lib/next.config.js',
      'dist/app/vite.config.ts',
      'dist/app/index.html',
      '.output/nuxt.config.ts',
      'build/astro.config.ts'
    ])

    expect(found).toEqual([
      { directory: 'apps/astro', kind: 'astro' },
      { directory: 'apps/desktop', kind: 'tauri' },
      { directory: 'apps/electron', kind: 'electron' },
      { directory: 'apps/next', kind: 'next' },
      { directory: 'apps/svelte', kind: 'sveltekit' },
      { directory: 'apps/vite-ok', kind: 'vite' }
    ])
  })
})
