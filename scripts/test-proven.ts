// The whole `test` check of kitman.config.ts. The merge queue ran the whole suite on the very commit that became
// master's head, so at such a commit this asks GitHub for that result and ends. Anywhere else, and whenever GitHub
// does not say so, it runs the whole suite: not knowing never fails the check, and never passes it.
import * as Console from 'effect/Console'
import * as Effect from 'effect/Effect'
import * as FetchHttpClient from 'effect/http/FetchHttpClient'
import * as HttpClient from 'effect/http/HttpClient'
import * as HttpClientResponse from 'effect/http/HttpClientResponse'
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

type Checkout = {
  readonly git: (...args: readonly string[]) => Effect.Effect<string, { readonly message: string }>
  /** Runs the whole suite, and gives its exit code. */
  readonly runWhole: Effect.Effect<number, { readonly message: string }>
}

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

/** Gives the exit code of the whole suite, or 0 where the merge queue passed it on this very commit. */
export const testProven = (checkout: Checkout) =>
  Effect.gen(function* () {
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

  const exitCode = yield* testProven({
    git: (...args) =>
      runCommand('git', args).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner)),
    runWhole: spawner
      .spawn(
        ChildProcess.make('bun', ['run', 'test'], {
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
  })

  yield* Effect.sync(() => (process.exitCode = exitCode))
}).pipe(Effect.provide(FetchHttpClient.layer))

if (import.meta.main) runScript(main)
