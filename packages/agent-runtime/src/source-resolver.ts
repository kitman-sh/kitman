import { tmpdir } from 'node:os'
import * as Context from 'effect/Context'
import * as Data from 'effect/Data'
import * as Effect from 'effect/Effect'
import type * as Exit from 'effect/Exit'
import type { ChildProcessSpawner } from 'effect/process'
import { NpmRegistry } from '@kitman/core/npm-registry'
import { runCommand } from './command'

/** A source's version could not be resolved. */
export class SourceResolutionFailed extends Data.TaggedError('SourceResolutionFailed')<{ readonly reason: string }> {
  override get message() {
    return this.reason
  }
}

type SourceResolverService = {
  /** The commit that branch or tag `ref` names in `url`, or its default branch head when `ref` is absent. */
  readonly gitCommit: (
    url: string,
    ref: string | undefined
  ) => Effect.Effect<string, SourceResolutionFailed, ChildProcessSpawner.ChildProcessSpawner>
  /** The version npm's `latest` dist-tag names. */
  readonly npmLatest: (packageName: string) => Effect.Effect<string, SourceResolutionFailed>
}

export const isCommitHash = (ref: string | undefined): ref is string =>
  ref !== undefined && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(ref)

const gitCommit: SourceResolverService['gitCommit'] = (url, ref) =>
  Effect.gen(function* () {
    const patterns = ref === undefined ? ['HEAD'] : [ref, `${ref}^{}`]

    // Outside any checkout, so the caller's repository, broken or untrusted, plays no part.
    const output = yield* runCommand('git', ['ls-remote', '--', url, ...patterns], {
      cwd: tmpdir(),
      timeout: '1 minute'
    }).pipe(Effect.mapError(error => new SourceResolutionFailed({ reason: error.message })))

    const lines = output.split('\n').map(line => line.split('\t'))

    const names =
      ref === undefined ? ['HEAD'] : ref.startsWith('refs/') ? [ref] : [`refs/heads/${ref}`, `refs/tags/${ref}`]

    const commit = (
      lines.find(([, name]) => names.some(candidate => name === `${candidate}^{}`)) ??
      lines.find(([, name]) => names.includes(name ?? ''))
    )?.[0]

    if (!isCommitHash(commit))
      return yield* new SourceResolutionFailed({ reason: `${url} has no ${ref ?? 'default branch'}` })

    return commit
  })

const npmLatest: SourceResolverService['npmLatest'] = packageName =>
  NpmRegistry.use(registry => registry.latest(packageName)).pipe(
    Effect.mapError(error => new SourceResolutionFailed({ reason: error.message }))
  )

/** Resolves the version of git and npm sources at sync time; tests substitute a fake. */
export const SourceResolver = Context.Reference<SourceResolverService>('kitman/agent-runtime/SourceResolver', {
  defaultValue: () => ({ gitCommit, npmLatest })
})

/** Resolves each git ref and npm package once while `effect` runs, so one sync asks each source once. */
export const withSourceResolutionCache = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const resolver = yield* SourceResolver
    const answers = new Map<string, Exit.Exit<string, SourceResolutionFailed>>()

    const once = <Requirements>(key: string, resolve: Effect.Effect<string, SourceResolutionFailed, Requirements>) =>
      Effect.suspend(
        () =>
          answers.get(key) ??
          resolve.pipe(
            Effect.exit,
            Effect.flatMap(exit => {
              answers.set(key, exit)

              return exit
            })
          )
      )

    return yield* effect.pipe(
      Effect.provideService(SourceResolver, {
        gitCommit: (url, ref) => once(`git:${url}#${ref ?? ''}`, resolver.gitCommit(url, ref)),
        npmLatest: packageName => once(`npm:${packageName}`, resolver.npmLatest(packageName))
      })
    )
  })
