// The Vitest tests of a pull request in CI: those its change may affect, the nearest by imports first, on as few shards
// as they need. The merge queue runs every test before the merge, and 20 jobs of all pull requests run at once.
//   bun scripts/test-pull-request.ts --shards     prints the shards' numbers as a JSON array, empty without a test to run
//   bun scripts/test-pull-request.ts --shard=2/4  runs one of them
import * as Config from 'effect/Config'
import * as Console from 'effect/Console'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import { runScript, ScriptError } from './script'
import { changedFiles, exitAs, git, isDocOnlyChange, mergeBase, repositoryAt, vitestFilesOf } from './test-affected'
import { affectsEveryTest, distances, importsIn, packageOf, readsIn } from './test-distance'
import { shardWeightOf } from './vitest-shard-sequencer'

/** How many shards the merge queue runs every test on, as `ci.yml` has it. */
export const wholeRunShards = 14

/**
 * The most shards for a change's own choice of tests. Of the pull request runs in which a change broke a Vitest test, from
 * 26 to 29 December 2026, 3 shards of the nearest tests still fail each one, and 2 miss one, four failures aside that looked like
 * timing. They were few, so one more.
 */
export const maxShards = 4

/**
 * The worker seconds of tests one shard takes, by `shardWeightOf`: what each has when every test runs on
 * `wholeRunShards`. That is 77 seconds on GitHub's median host, and 107 on one 1.4 times slower.
 */
export const shardSeconds = 370

/**
 * Tests that read files of the whole repository through what they import or start, where neither an import nor `readsIn`
 * leads from each change to them. They always run; none takes over 3 seconds.
 */
export const wholeRepositoryTests: readonly string[] = [
  'apps/api/scripts/operation-contracts-file.test.ts',
  'apps/api/src/infra/config.test.ts',
  'apps/mcp/src/docs/docs-search.test.ts',
  'apps/site/test/guides.test.ts',
  'apps/web/content/docs.test.ts',
  'apps/web/guards/routes.test.ts',
  'packages/agent-runtime/src/checkout-git.test.ts',
  'packages/brand/src/logo.test.ts',
  'packages/capture-agent-browser/src/package-boundary.test.ts',
  'packages/capture-agent-desktop/src/package-boundary.test.ts',
  'packages/core/scripts/error-classes.test.ts',
  'packages/core/src/bug-evidence.test.ts',
  'packages/db/src/migration-cutover.test.ts',
  'packages/db/src/migration-history.test.ts'
]

/**
 * Tests that compare the code with a recorded contract: what older Runners and bundles send, and what Runs have stored.
 * What breaks one is often many imports away, where `maxShards` cuts it off. They always run; none takes over 3 seconds.
 */
export const recordedContractTests: readonly string[] = [
  'packages/live/src/rpc/runner-group.test.ts',
  'packages/live/src/rpc/runner-protocol.test.ts',
  'packages/sdk/src/loop/host-step.test.ts',
  'packages/sdk/src/program/host-steps.test.ts'
]

/**
 * What can break any test, or any of a workspace, beside what `affectsEveryTest` names. The scripts every shard starts
 * with, such as the sequencer, are not here: a break in one fails a single shard too.
 */
const setUpInCi = [
  '.github/{actions/**,workflows/ci.yml}',
  '**/package.json',
  'bunfig.toml',
  '**/{*test-setup,*test-global-setup,mounted-setup}.ts'
].map(glob => new Bun.Glob(glob))

export type PullRequestTests =
  | { readonly kind: 'every'; readonly shards: number }
  | {
      readonly kind: 'some'
      /** The test files to run. */
      readonly run: readonly string[]
      /** The others the change may affect, nearest first, which only the merge queue runs. */
      readonly left: readonly string[]
      readonly shards: number
    }

export const everyTest: PullRequestTests = { kind: 'every', shards: wholeRunShards }

/**
 * Chooses among `tests` for a change to `changed`: those that always run and the changed ones, however
 * long, then the nearest others that fit on `maxShards`. Of those as near, the changed packages' own come first, then the
 * shortest.
 */
export const choosePullRequestTests = (options: {
  readonly tests: readonly string[]
  readonly distanceOf: ReadonlyMap<string, number>
  readonly changed: readonly string[]
  readonly weights?: Readonly<Record<string, number>>
}): PullRequestTests => {
  const { tests, distanceOf, changed, weights } = options

  if (affectsEveryTest(changed) || changed.some(file => setUpInCi.some(glob => glob.match(file)))) return everyTest

  if (changed.length === 0 || isDocOnlyChange(changed)) return { kind: 'some', run: [], left: [], shards: 0 }

  const always = new Set([...wholeRepositoryTests, ...recordedContractTests])
  const distance = (file: string) => (always.has(file) ? -1 : (distanceOf.get(file) ?? Number.MAX_SAFE_INTEGER))

  const changedPackages = new Set(changed.map(packageOf))
  const elsewhere = (file: string) => (changedPackages.has(packageOf(file)) ? 0 : 1)

  const affected = tests
    .filter(file => always.has(file) || distanceOf.has(file))
    .toSorted()
    .toSorted(
      (one, other) =>
        distance(one) - distance(other) ||
        elsewhere(one) - elsewhere(other) ||
        shardWeightOf(one, weights) - shardWeightOf(other, weights)
    )

  const run: string[] = []
  const left: string[] = []
  let seconds = 0

  for (const file of affected) {
    const weight = shardWeightOf(file, weights)

    if (distance(file) > 0 && seconds + weight > maxShards * shardSeconds) left.push(file)
    else {
      run.push(file)
      seconds += weight
    }
  }

  return { kind: 'some', run, left, shards: Math.min(maxShards, run.length, Math.ceil(seconds / shardSeconds)) }
}

/** The tests of the change checked out here, every one when it cannot be told from its target. */
const chosen = Effect.gen(function* () {
  const root = yield* git('.', 'rev-parse', '--show-toplevel')
  const base = yield* mergeBase(root, yield* Config.option(Config.String('KITMAN_BASE_REVISION')))

  if (Option.isNone(base)) return everyTest

  const changed = yield* changedFiles(root, base.value)
  const { files, texts } = yield* repositoryAt(root)
  const tests = vitestFilesOf(files)
  const distanceOf = distances(files, importsIn(root, files, texts), changed, readsIn(files, texts, tests))

  return choosePullRequestTests({ tests, distanceOf, changed })
})

/** What Vitest gets for one shard of `choice`; undefined without a file, as it would then run every one. */
export const vitestArguments = (choice: PullRequestTests, shard: string) => {
  if (choice.kind === 'every') return [shard]

  return choice.run.length === 0 ? undefined : [shard, ...choice.run]
}

const main = Effect.gen(function* () {
  const shard = process.argv[2]

  if (shard === undefined || (shard !== '--shards' && !/^--shard=\d+\/\d+$/u.test(shard)))
    return yield* new ScriptError({ message: 'Give --shards, or a shard such as --shard=2/4' })

  const choice = yield* chosen

  if (shard === '--shards')
    return yield* Console.log(`[${Array.from({ length: choice.shards }, (_, index) => index + 1).join(',')}]`)

  const run = vitestArguments(choice, shard)

  if (run === undefined) return yield* Console.log('No test reads what changed, so none runs.')

  yield* Console.log(
    choice.kind === 'every'
      ? 'This change may affect any test, so every one runs.'
      : `Running the ${choice.run.length} test files nearest the change. The merge queue runs every test.${
          choice.left.length === 0
            ? ''
            : ` Left to it, though the change may affect them: ${choice.left.length}, the nearest ${choice.left.slice(0, 5).join(', ')}`
        }`
  )

  yield* exitAs('bun', ['run', 'test:vitest', ...run])
})

if (import.meta.main) runScript(main)
