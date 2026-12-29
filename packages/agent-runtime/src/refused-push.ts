import { heldWorkBundle, RefusedPush, RunnerAppliedChange } from '@kitman/core'
import * as Data from 'effect/Data'
import * as ByteSize from 'effect/ByteSize'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Schema from 'effect/Schema'
import { gitAt, gitIn, withScratchIndex, type Git } from './checkout-git'
import { tempDirectoryScoped } from './temp-directory'

/** The forge refused a push because its credential may not change a workflow file the push changes. */
export class WorkflowPushRefused extends Data.TaggedError('WorkflowPushRefused')<RefusedPush> {
  override get message() {
    return `GitHub refused the push: it changes the workflow file ${this.file}, and the credential it was made with lacks the ${this.missing}.`
  }
}

/** GitHub names a GitHub App's `workflows` permission, and a person's token's or an OAuth app's `workflow` scope. */
const workflowRefusal =
  /refusing to allow an? .+? to create or update workflow `?(?<file>.+?)`? without `?workflows?`? (?<kind>permission|scope)/

/** `error` as a `WorkflowPushRefused` when that is what the forge said, else as it is. */
export const pushFailure = <E extends Error>(error: E) => {
  const { file, kind } = workflowRefusal.exec(error.message)?.groups ?? {}

  return file === undefined
    ? error
    : new WorkflowPushRefused({ file, missing: kind === 'scope' ? 'workflow scope' : 'workflows permission' })
}

/** What pushing a finished Step's work reports that its commit does not say, kept with work held for a person. */
export const HeldDelivery = Schema.Struct({
  refused: RefusedPush,
  merge: Schema.optionalKey(
    Schema.Struct({
      from: Schema.String,
      target: Schema.String,
      conflicted: Schema.Array(Schema.String),
      automerged: Schema.optionalKey(Schema.String),
      clean: Schema.optionalKey(Schema.Literals(['up_to_date', 'merged'])),
      /** The head the merge left, before what else the Step changed. */
      commit: Schema.String
    })
  ),
  appliedChange: Schema.optionalKey(RunnerAppliedChange)
})

export type HeldDelivery = (typeof HeldDelivery)['Type']

const HeldDeliveryJson = Schema.fromJsonString(HeldDelivery)

const deliveryFile = 'kitman-delivery.json'

/** GitHub refuses a file over 100 MB. */
const largestWholeBundle = ByteSize.mebibytes(50)

/** The history a bundle leaves out, as the forge has it. */
export type BundledSince = {
  /** The default branch, which stays. */
  readonly since: string
  /** Where the work began: also left out of a bundle too large without it, as its branch may be deleted meanwhile. */
  readonly base?: string | undefined
}

/**
 * Commits `revision` as a git bundle, a file the forge does not read for workflow files, without the history of `since`.
 * The commit has no parent, which tells it from a plain checkpoint.
 */
export const bundled = (
  worktree: string,
  held: BundledSince & { readonly ref: string; readonly revision: string; readonly delivery?: HeldDelivery },
  largest: ByteSize.ByteSize = largestWholeBundle
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const git = gitAt(worktree)
    const directory = yield* tempDirectoryScoped(fs, { prefix: 'kitman-bundle-' })

    // A bundle holds references, not bare commits.
    yield* Effect.acquireRelease(git('update-ref', held.ref, held.revision), () =>
      Effect.ignore(git('update-ref', '-d', held.ref))
    )
    const bundle = `${directory}/${heldWorkBundle}`

    const create = (...left: readonly string[]) =>
      git('bundle', 'create', '--quiet', bundle, held.ref, ...left.map(revision => `^${revision}`))

    yield* create(held.since)

    if (held.base !== undefined && (yield* fs.stat(bundle)).size > largest) yield* create(held.since, held.base)

    if (held.delivery !== undefined)
      yield* fs.writeFileString(
        `${directory}/${deliveryFile}`,
        yield* Schema.encodeEffect(HeldDeliveryJson)(held.delivery)
      )

    return yield* withScratchIndex(worktree, 'empty', scratch =>
      Effect.gen(function* () {
        for (const name of [heldWorkBundle, ...(held.delivery === undefined ? [] : [deliveryFile])]) {
          const blob = (yield* scratch('hash-object', '-w', '--no-filters', `${directory}/${name}`)).trim()

          yield* scratch('update-index', '--add', '--cacheinfo', `100644,${blob},${name}`)
        }

        const tree = (yield* scratch('write-tree')).trim()

        return (yield* scratch('commit-tree', tree, '-m', 'Kitman checkpoint, as a git bundle')).trim()
      })
    )
  }).pipe(Effect.scoped)

const isBundled = (git: Git, revision: string) =>
  Effect.map(git('rev-list', '--parents', '--max-count=1', revision), listed => listed.trim().split(' ').length === 1)

/**
 * The commit a fetched checkpoint `revision` holds: itself, or the one in its bundle, which it adds to `repository`
 * after `fetchOrigin` has brought the history the bundle builds on.
 */
export const heldRevision = <E, R>(
  repository: string,
  { ref, revision }: { readonly ref: string; readonly revision: string },
  fetchOrigin: Effect.Effect<void, E, R>
) =>
  Effect.gen(function* () {
    const git = gitIn(repository)

    if (!(yield* isBundled(git, revision))) return revision
    yield* fetchOrigin

    const fs = yield* FileSystem.FileSystem
    const directory = yield* tempDirectoryScoped(fs, { prefix: 'kitman-bundle-' })
    const files = `${directory}/files`
    yield* fs.makeDirectory(files)
    yield* git.with({ workTree: files, env: { GIT_INDEX_FILE: `${directory}/index` } })(
      'checkout',
      revision,
      '--',
      `:(top)${heldWorkBundle}`
    )
    yield* git('fetch', '--quiet', `${files}/${heldWorkBundle}`, ref)

    return (yield* git('rev-parse', '--verify', 'FETCH_HEAD^{commit}')).trim()
  }).pipe(Effect.scoped)

/** What was kept with the finished work that `revision`, a bundled checkpoint, holds. */
export const heldDelivery = (worktree: string, revision: string) =>
  Effect.flatMap(
    gitAt(worktree)('cat-file', 'blob', `${revision}:${deliveryFile}`),
    Schema.decodeUnknownEffect(HeldDeliveryJson)
  )
