// The whole `test` check of kitman.config.ts. The merge queue ran the whole suite on the very commit that became
// master's head, so at such a commit this asks GitHub for that result and ends. Anywhere else, and whenever GitHub
// does not say so, it runs the whole suite: not knowing never fails the check, and never passes it.
//
// Only a person's or an agent's own `kitman verify run` of work that is not on master gets the tests nearest the change
// instead. Kitman keeps no result of that. It keeps a Verification's by tree, and a Release takes one from another
// branch as its proof, so a Verification never gets the short run, whatever it has checked out.
import * as Config from 'effect/Config'
import * as Console from 'effect/Console'
import * as Effect from 'effect/Effect'
import * as FetchHttpClient from 'effect/http/FetchHttpClient'
import * as HttpClient from 'effect/http/HttpClient'
import * as HttpClientResponse from 'effect/http/HttpClientResponse'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { runCommand, runScript, ScriptError } from './script'

const api = 'https://api.github.com/repos/kitman-sh/kitman'

/** The check the merge rules wait for, and the workflow it is the result of. */
const requiredCheck = 'platform'

const workflow = '.github/workflows/ci.yml'

const Runs = Schema.Struct({
  workflow_runs: Schema.Array(
    Schema.Struct({
      path: Schema.String,
      event: Schema.String,
      head_sha: Schema.String,
      check_suite_id: Schema.Finite,
      html_url: Schema.String
    })
  )
})

const CheckRuns = Schema.Struct({
  check_runs: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      head_sha: Schema.String,
      status: Schema.String,
      conclusion: Schema.NullOr(Schema.String)
    })
  )
})

const read = <A, I>(path: string, schema: Schema.Codec<A, I>) =>
  Effect.gen(function* () {
    const response = yield* HttpClient.get(`${api}${path}`, { headers: { accept: 'application/vnd.github+json' } })

    if (response.status !== 200) return yield* new ScriptError({ message: `it answered ${response.status}` })

    return yield* HttpClientResponse.schemaBodyJson(schema)(response)
  })

/**
 * The merge queue's run whose required check passed on exactly `commit`; undefined when there is none. A pull request's
 * run is no proof: GitHub names it by the branch's commit, but it tested that commit merged with its target.
 */
const provingRun = (commit: string) =>
  Effect.gen(function* () {
    const { workflow_runs: runs } = yield* read(`/actions/runs?head_sha=${commit}&event=merge_group&per_page=100`, Runs)

    for (const run of runs) {
      if (run.head_sha !== commit || run.event !== 'merge_group' || run.path !== workflow) continue

      const { check_runs: checks } = yield* read(
        `/check-suites/${run.check_suite_id}/check-runs?check_name=${requiredCheck}&filter=latest`,
        CheckRuns
      )

      const isPassed = checks.some(
        check =>
          check.name === requiredCheck &&
          check.head_sha === commit &&
          check.status === 'completed' &&
          check.conclusion === 'success'
      )

      if (isPassed) return run.html_url
    }

    return undefined
  })

/**
 * Whether the Runner or the CLI started this for a `kitman verify run`, by what `KITMAN_WORK_UNIT` lists: the work that
 * started a process, innermost last, and then the check. Without it, or in any other form, this is not known to be one.
 */
export const isVerifyRun = (workUnits: string | undefined) =>
  (workUnits ?? '')
    .split(':')
    .findLast(id => !id.startsWith('check-'))
    ?.startsWith('verify-run-') === true

type Checkout = {
  readonly git: (...args: readonly string[]) => Effect.Effect<string, { readonly message: string }>
  /** Runs the whole suite, and gives its exit code. */
  readonly runWhole: Effect.Effect<number, { readonly message: string }>
  /** Runs the tests nearest the change, and gives their exit code. */
  readonly runAffected: Effect.Effect<number, { readonly message: string }>
  /** What `KITMAN_WORK_UNIT` has. */
  readonly workUnits: string | undefined
}

/** Why this checkout is not a commit of master as it is; undefined when it is one. */
const offMaster = ({ git }: Pick<Checkout, 'git'>) =>
  Effect.gen(function* () {
    if ((yield* git('status', '--porcelain')) !== '') return 'the checkout has uncommitted changes'

    // Without an `origin/master` git fails too.
    return yield* git('merge-base', '--is-ancestor', 'HEAD', 'origin/master').pipe(
      Effect.as(undefined),
      Effect.orElseSucceed(() => 'this commit is not known to be on master')
    )
  }).pipe(Effect.orElseSucceed(() => 'git cannot tell what is checked out'))

/** Why the whole suite has to run here, or where GitHub shows that it passed on this very commit. */
const proofHere = ({ git }: Pick<Checkout, 'git'>) =>
  Effect.gen(function* () {
    const changed = yield* git('status', '--porcelain')

    if (changed !== '') return { because: 'the checkout has uncommitted changes' }
    const commit = yield* git('rev-parse', 'HEAD')
    const run = yield* provingRun(commit)

    return run === undefined
      ? { because: `the merge queue shows no passed \`${requiredCheck}\` on ${commit}` }
      : { commit, run }
  }).pipe(
    Effect.timeoutOrElse({
      duration: '20 seconds',
      orElse: () => Effect.succeed({ because: 'GitHub did not answer in 20 seconds' })
    }),
    Effect.catch(error => Effect.succeed({ because: `no proof could be looked up: ${error.message}` }))
  )

/**
 * Gives the exit code of the whole suite, or 0 where the merge queue passed it on this very commit. In a `kitman verify
 * run` of work that is not on master, it gives that of the tests nearest the change.
 */
export const testProven = (checkout: Checkout) =>
  Effect.gen(function* () {
    const because = isVerifyRun(checkout.workUnits) ? yield* offMaster(checkout) : undefined

    if (because !== undefined) {
      yield* Console.log(
        `Running only the tests nearest the change, as \`bun run test:affected\` does: this is a \`kitman verify run\`, and ${because}. CI runs every test before the merge.`
      )

      return yield* checkout.runAffected
    }

    const proof = yield* proofHere(checkout)

    if ('run' in proof) {
      yield* Console.log(
        `No test runs here: the merge queue's \`${requiredCheck}\` check ran the whole suite on ${proof.commit} and passed, at ${proof.run}`
      )

      return 0
    }

    yield* Console.log(`Running the whole suite, as ${proof.because}.`)

    return yield* checkout.runWhole
  })

const main = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner

  const run = (script: string) =>
    spawner
      .spawn(
        ChildProcess.make('bun', ['run', script], {
          stdin: 'inherit',
          stdout: 'inherit',
          stderr: 'inherit',
          detached: false
        })
      )
      .pipe(
        Effect.flatMap(child => child.exitCode),
        Effect.scoped
      )

  const exitCode = yield* testProven({
    git: (...args) =>
      runCommand('git', args).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner)),
    runWhole: run('test'),
    runAffected: run('test:affected'),
    workUnits: Option.getOrUndefined(yield* Config.option(Config.String('KITMAN_WORK_UNIT')))
  })

  yield* Effect.sync(() => (process.exitCode = exitCode))
}).pipe(Effect.provide(FetchHttpClient.layer))

if (import.meta.main) runScript(main)
