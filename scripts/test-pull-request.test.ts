import { describe, expect, test } from 'bun:test'
import * as BunServices from '@effect/platform-bun/BunServices'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import { vitestFilesOf } from './test-affected'
import {
  choosePullRequestTests,
  everyTest,
  maxShards,
  recordedContractTests,
  shardSeconds,
  vitestArguments,
  wholeRepositoryTests,
  wholeRunShards
} from './test-pull-request'
import { DEFAULT_FILE_WEIGHT, shardWeightOf } from './vitest-shard-sequencer'

const root = `${import.meta.dir}/..`

const near = 'packages/core/src/near.test.ts'

const middle = 'packages/core/src/middle.test.ts'

const far = 'apps/api/src/far.test.ts'

const unrelated = 'apps/web/unrelated.test.ts'

const always = 'packages/db/src/migration-history.test.ts'

const tests = [unrelated, far, middle, near, always]

const changed = ['packages/core/src/module.ts']

const distanceOf = new Map([
  [changed[0] ?? '', 0],
  [near, 1],
  [middle, 2],
  [far, 3]
])

/** The recorded time of one of the files above that take `share` of a shard. */
const shardsOf = (share: number) => {
  const [start, second] = [shardWeightOf(near, {}), shardWeightOf(near, { [near]: DEFAULT_FILE_WEIGHT + 1 })]

  return DEFAULT_FILE_WEIGHT + (share * shardSeconds - start) / (second - start)
}

const choose = (options: Partial<Parameters<typeof choosePullRequestTests>[0]> = {}) =>
  choosePullRequestTests({ tests, distanceOf, changed, weights: {}, ...options })

describe('the tests of a pull request', () => {
  test('are those the change reaches and those that read the whole repository, on one shard while they fit', () => {
    expect(choose()).toEqual({ kind: 'some', run: [always, near, middle, far], left: [], shards: 1 })
  })

  test('take as many shards as their recorded time needs, and never more than files', () => {
    const weights = { [near]: shardsOf(1), [middle]: shardsOf(1), [far]: shardsOf(0.5) }

    expect(choose({ weights })).toMatchObject({ run: [always, near, middle, far], shards: 3 })
    expect(choose({ tests: [near], weights: { [near]: shardsOf(3) } })).toMatchObject({ run: [near], shards: 1 })
  })

  test('are the nearest that fit when the change reaches more, and name what is left', () => {
    const weights = { [near]: shardsOf(2.5), [middle]: shardsOf(2.5), [far]: shardsOf(1) }

    expect(choose({ weights })).toEqual({ kind: 'some', run: [always, near, far], left: [middle], shards: 3 })
  })

  test('of those as near are the changed packages’ own first, before shorter ones elsewhere', () => {
    const same = new Map([...distanceOf, [far, 2]])

    expect(choose({ distanceOf: same, weights: { [middle]: 9 } })).toMatchObject({ run: [always, near, middle, far] })
  })

  test('have every changed test file, however long', () => {
    const weights = { [far]: shardsOf(2 * maxShards) }
    const own = new Map([...distanceOf, [far, 0]])

    expect(choose({ changed: [...changed, far], distanceOf: own, weights })).toMatchObject({
      run: [always, far],
      left: [near, middle],
      shards: 2
    })
  })

  test.each([
    'bun.lock',
    'vitest.config.ts',
    'packages/core/package.json',
    'bunfig.toml',
    'packages/db/src/migration-test-global-setup.ts',
    'apps/mcp/src/code-mode.test-setup.ts',
    'apps/web/test/mounted-setup.ts',
    '.github/workflows/ci.yml',
    '.github/actions/platform/action.yml'
  ])('are all of them for a change to %s, which any test may depend on', file => {
    expect(choose({ changed: [file] })).toEqual({ kind: 'every', shards: wholeRunShards })
  })

  test('are none for documentation that no test reads', () => {
    expect(choose({ changed: ['docs/research/notes.md'], distanceOf: new Map() })).toEqual({
      kind: 'some',
      run: [],
      left: [],
      shards: 0
    })
  })

  test('are always those of a recorded contract, also when nearer ones fill the shards', () => {
    const weights = { [near]: shardsOf(maxShards) }

    const distances = new Map([...distanceOf, ...recordedContractTests.map(file => [file, 4] as const)])

    expect(choose({ tests: [...tests, ...recordedContractTests], distanceOf: distances, weights })).toMatchObject({
      run: expect.arrayContaining([...recordedContractTests]),
      left: [near]
    })
  })

  test('name only files Vitest runs as those that always run', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const always = [...wholeRepositoryTests, ...recordedContractTests]

      const missing = yield* Effect.filter(always, file => Effect.map(fs.exists(`${root}/${file}`), exists => !exists))

      expect(missing).toEqual([])
      expect(vitestFilesOf(always)).toEqual(always)
    }).pipe(Effect.provide(BunServices.layer), Effect.runPromise))
})

describe('scripts/test-pull-request.ts --shards', () => {
  test('prints one number for each shard, all of them when it cannot tell what changed', () => {
    const ran = Bun.spawnSync(['bun', `${root}/scripts/test-pull-request.ts`, '--shards'], {
      cwd: root,
      env: { ...Bun.env, KITMAN_BASE_REVISION: 'no-such-commit' }
    })

    expect(ran.exitCode, ran.stderr.toString()).toBe(0)
    expect(ran.stdout.toString()).toBe('[1,2,3,4,5,6,7,8,9,10,11,12,13,14]\n')
  })
  test('fails without a shard, instead of running every test at once', () => {
    const ran = Bun.spawnSync(['bun', `${root}/scripts/test-pull-request.ts`], { cwd: root })

    expect(ran.stdout.toString()).toContain('--shard=')
    expect(ran.exitCode).toBe(1)
  })
})

describe('what a shard has Vitest run', () => {
  test('is the chosen files, no name when every test runs, and nothing without a file', () => {
    expect(vitestArguments({ kind: 'some', run: [near], left: [], shards: 1 }, '--shard=1/1')).toEqual([
      '--shard=1/1',
      near
    ])
    expect(vitestArguments(everyTest, '--shard=1/14')).toEqual(['--shard=1/14'])
    expect(vitestArguments({ kind: 'some', run: [], left: [], shards: 0 }, '--shard=1/1')).toBeUndefined()
  })
})
