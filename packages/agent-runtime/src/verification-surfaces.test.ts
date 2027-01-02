import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import type { SurfacesSpec, VerificationWorkUnit } from '@kitman/core'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import { runCommand } from './command'
import {
  approvedProfileVariable,
  readApprovedSurface,
  readRepositoryProfile,
  serializeApprovedProfile
} from './repository-profile'
import { surfaceRepository } from './surface.test-support'
import { verificationExecutor } from './verification-executor'
import * as Option from 'effect/Option'

const profile = `{
  commands: { setup: 'make ready' },
  surfaces: {
    web: {
      up: { command: 'serve', directory: 'apps/web' },
      ports: ['PORT'],
      address: 'http://localhost:$PORT',
      capture: { module: './capture.ts' },
      variants: { wide: { width: 1440 }, narrow: { width: 390 } },
      skills: ['browse'],
      guide: 'apps/web/DESIGN.md',
      paths: ['apps/web/**']
    },
    admin: {
      up: { command: 'admin' },
      ready: { command: 'wait' },
      address: 'window',
      guide: 'apps/admin/GUIDE.md',
      paths: ['apps/admin/**']
    }
  }
}`

const forge = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const seed = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-surfaces-seed-' })
  const origin = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-surfaces-origin-' })
  const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-surfaces-replica-' })

  const git = (...args: string[]) =>
    Effect.map(
      runCommand('git', [
        '-C',
        seed,
        '-c',
        'user.name=Kitman',
        '-c',
        'user.email=kitman@example.test',
        '-c',
        'commit.gpgsign=false',
        ...args
      ]),
      output => output.trim()
    )

  /** Commits `text` as `path` on the branch checked out, pushes it and gives its commit. */
  const push = (path: string, text: string) =>
    Effect.gen(function* () {
      yield* fs.makeDirectory(`${seed}/${path.slice(0, path.lastIndexOf('/'))}`, { recursive: true })
      yield* fs.writeFileString(`${seed}/${path}`, text)
      yield* git('add', '--all', '--force')
      yield* git('commit', '--quiet', '-m', path)
      yield* git('push', '--quiet', '--force', origin, 'HEAD')

      return yield* git('rev-parse', 'HEAD')
    })

  yield* runCommand('git', ['init', '--quiet', '--bare', '--initial-branch', 'main', origin])
  yield* git('init', '--quiet', '--initial-branch', 'main')
  yield* surfaceRepository(seed, profile)

  const base = yield* push('apps/web/DESIGN.md', '# Web\n')

  const read = (surfaces: SurfacesSpec, overrides: Partial<VerificationWorkUnit> = {}) =>
    verificationExecutor({ rootDir, known: () => Effect.die('no checks to look up') })({
      kind: 'verification',
      workspaceId: 'workspace-1',
      resourceClass: 'io',
      id: 'verification-1',
      runId: 'run-1',
      stepKey: 'surfaces',
      lease: {
        leaseOwnerId: 'runner-1',
        runnerReplicaId: 'replica-1',
        leaseId: 'lease-1',
        attempt: 1,
        fencingToken: '1',
        capacitySlot: 'slot-1',
        leaseExpiresAt: '2999-01-01T00:00:00.000Z',
        lastHeartbeatAt: '2999-01-01T00:00:00.000Z'
      },
      repoBinding: {
        id: 'repo-1',
        provider: 'github',
        host: 'github.com',
        owner: 'kitman',
        name: 'demo',
        repositoryUrl: origin,
        defaultTargetBranch: 'main'
      },
      revision: 'origin/main',
      checks: [],
      surfaces,
      ...overrides
    })

  return { base, git, push, read }
})

const web = { name: 'web', paths: ['apps/web/**'] }

describe("reading a repository's Surfaces", () => {
  it.live('reads each with its guide at the target branch head, and says which guide is missing', () =>
    Effect.gen(function* () {
      const { base, git, push, read } = yield* forge

      yield* git('checkout', '--quiet', '-b', 'change')
      yield* push('apps/web/DESIGN.md', '# Changed\n')

      const outcome = yield* read({ kind: 'describe' }, { revision: 'origin/change' })

      expect(outcome).toMatchObject({ status: 'completed', evidence: { head: { revision: base } } })
      expect(outcome.evidence?.surfaces).toEqual({
        kind: 'described',
        baseCommit: base,
        surfaces: [
          {
            definition: {
              name: 'web',
              up: { command: 'serve', workingDirectory: 'apps/web' },
              capture: { module: './capture.ts' },
              address: 'http://localhost:$PORT',
              ports: ['PORT'],
              secrets: [],
              variants: { wide: { width: 1440 }, narrow: { width: 390 } },
              postgres: false,
              paths: ['apps/web/**'],
              guide: 'apps/web/DESIGN.md',
              skills: ['browse'],
              setup: { command: 'make ready' }
            },
            guide: { path: 'apps/web/DESIGN.md', text: '# Web\n' }
          },
          { definition: expect.objectContaining({ name: 'admin', guide: 'apps/admin/GUIDE.md' }), guide: null }
        ],
        problems: [
          {
            surface: 'admin',
            path: 'apps/admin/GUIDE.md',
            message: expect.stringContaining('apps/admin/GUIDE.md')
          }
        ]
      })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('leaves out a guide too large for a Step to give, with a problem naming its path', () =>
    Effect.gen(function* () {
      const { push, read } = yield* forge

      yield* push('apps/web/DESIGN.md', 'é'.repeat(70 * 1024))

      const outcome = yield* read({ kind: 'describe' })

      expect(outcome.evidence?.surfaces).toMatchObject({
        surfaces: [{ guide: null }, { guide: null }],
        problems: [{ surface: 'web', path: 'apps/web/DESIGN.md' }, { surface: 'admin' }]
      })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('fails with why the file does not evaluate', () =>
    Effect.gen(function* () {
      const { push, read } = yield* forge

      yield* push('./kitman.config.ts', 'export default 1\n')

      expect(yield* read({ kind: 'describe' })).toMatchObject({
        status: 'failed',
        failureSummary: expect.stringContaining('kitman.config.ts')
      })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('reads none from a repository that declares none', () =>
    Effect.gen(function* () {
      const { git, push, read } = yield* forge

      yield* git('rm', '--quiet', 'kitman.config.ts')
      const baseCommit = yield* push('packages/db/schema.ts', 'export {}\n')

      expect((yield* read({ kind: 'describe' })).evidence?.surfaces).toEqual({
        kind: 'described',
        baseCommit,
        surfaces: [],
        problems: []
      })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})

describe('naming the files a change deletes', () => {
  it.live('names those asked for that the first commit has and the second lacks, a renamed one too', () =>
    Effect.gen(function* () {
      const { git, push, read } = yield* forge

      yield* push('apps/web/gone.vue', '<template>gone</template>\n')
      yield* push('apps/web/moved.vue', '<template>moved</template>\n')
      const from = yield* push('apps/web/kept.vue', '<template>kept</template>\n')

      yield* git('rm', '--quiet', 'apps/web/gone.vue')
      yield* git('mv', 'apps/web/moved.vue', 'apps/web/renamed.vue')
      const to = yield* push('apps/web/kept.vue', '<template>changed</template>\n')

      const files = ['gone', 'moved', 'kept', 'never'].map(name => `apps/web/${name}.vue`)

      expect((yield* read({ kind: 'deleted', from, to, files })).evidence?.surfaces).toEqual({
        kind: 'deleted',
        files: ['apps/web/gone.vue', 'apps/web/moved.vue']
      })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})

describe('naming the Surfaces a change touches', () => {
  it.live('names those whose paths match a file that differs between the two commits', () =>
    Effect.gen(function* () {
      const { base, push, read } = yield* forge
      const touchesWeb = yield* push('apps/web/x.vue', '<template />\n')
      const touchesDb = yield* push('packages/db/schema.ts', 'export {}\n')

      const changed = (from: string, to: string) =>
        Effect.map(
          read({ kind: 'changed', from, to, surfaces: [web, { name: 'admin', paths: ['apps/admin/**'] }] }),
          outcome => outcome.evidence?.surfaces
        )

      expect(yield* changed(base, touchesDb)).toEqual({ kind: 'changed', surfaces: ['web'] })
      expect(yield* changed(touchesWeb, touchesDb)).toEqual({ kind: 'changed', surfaces: [] })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('still names none for pinned commits once a later push touches a Surface', () =>
    Effect.gen(function* () {
      const { base, push, read } = yield* forge
      const to = yield* push('packages/db/schema.ts', 'export {}\n')
      const pinned = { kind: 'changed', from: base, to, surfaces: [web] } as const

      expect((yield* read(pinned)).evidence?.surfaces).toEqual({ kind: 'changed', surfaces: [] })

      yield* push('apps/web/x.vue', '<template />\n')

      expect((yield* read(pinned)).evidence?.surfaces).toEqual({ kind: 'changed', surfaces: [] })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('reads a pinned commit that its branch was since moved off', () =>
    Effect.gen(function* () {
      const { base, git, push, read } = yield* forge
      const to = yield* push('apps/web/x.vue', '<template />\n')

      yield* git('reset', '--quiet', '--hard', base)
      yield* push('packages/db/schema.ts', 'export {}\n')

      const outcome = yield* read({ kind: 'changed', from: base, to, surfaces: [web] })

      expect(outcome.evidence?.surfaces).toEqual({ kind: 'changed', surfaces: ['web'] })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})

describe('approved profile serialization', () => {
  it.live('round-trips a resolved profile and fails closed on missing or invalid files', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-approved-unit-' })

      yield* surfaceRepository(dir, profile)

      const read = yield* readRepositoryProfile(dir, '')
      const file = `${dir}/approved.json`

      yield* fs.writeFileString(file, yield* serializeApprovedProfile(read), { mode: 0o600 })

      const found = yield* readApprovedSurface(file, 'web')

      expect(found.declared).toEqual(['web', 'admin'])
      expect(found.setup).toEqual({ command: 'make ready' })
      expect(Option.getOrUndefined(found.surface)).toMatchObject({
        name: 'web',
        up: { command: 'serve', workingDirectory: 'apps/web' },
        address: 'http://localhost:$PORT',
        ports: ['PORT']
      })

      const nullFile = `${dir}/null.json`

      yield* fs.writeFileString(nullFile, yield* serializeApprovedProfile(Option.none()), { mode: 0o600 })
      expect(yield* readApprovedSurface(nullFile, 'web')).toEqual({
        surface: Option.none(),
        declared: [],
        setup: undefined
      })

      const badJson = `${dir}/bad.json`

      yield* fs.writeFileString(badJson, '{"extra":true}', { mode: 0o600 })
      expect((yield* Effect.flip(readApprovedSurface(badJson, 'web'))).message).toContain(approvedProfileVariable)

      expect((yield* Effect.flip(readApprovedSurface(`${dir}/missing.json`, 'web'))).message).toContain(
        approvedProfileVariable
      )
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})
