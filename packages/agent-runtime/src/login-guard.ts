import { loginBytesRedaction, loginRedaction } from '@kitman/core/login-redaction'
import { type Redact, redactStrings, revokeLoginAdvice } from '@kitman/core'
import * as Data from 'effect/Data'
import * as Effect from 'effect/Effect'
import * as Match from 'effect/Match'
import type * as FileSystem from 'effect/FileSystem'
import { type HeldObject, objectsHolding, treeWithout } from './checkout-git'
import type { RunnerLoginInvalid } from './runner-logins'

/** The secret texts of the subscription logins a Runner has now. */
export type KeptLogins = Effect.Effect<readonly string[], RunnerLoginInvalid, FileSystem.FileSystem>

/** What a Step would push holds the login. It names where, and never the text. */
export class LoginInCommit extends Data.TaggedError('LoginInCommit')<{ readonly places: readonly string[] }> {
  override get message() {
    const named = 20
    const more = this.places.length > named ? ` and ${this.places.length - named} more` : ''

    return `Nothing was pushed, as this Runner's subscription login is in ${this.places.slice(0, named).join(', ')}${more}. ${revokeLoginAdvice}`
  }
}

/** An error whose message held the login, which this one says without it. */
export class LoginInFailure extends Data.TaggedError('LoginInFailure')<{ readonly message: string }> {}

export type LoginGuard = ReturnType<typeof loginGuard>

/**
 * Keeps the Runner's subscription logins out of what one attempt sends from this machine. A login the owner replaces
 * meanwhile is looked for until the attempt ends, beside the new one.
 */
export const loginGuard = (kept: KeptLogins = Effect.succeed([])) => {
  const known = new Set<string>()
  /** The git objects that were looked through, and hold none of `known`. */
  const clean = new Set<string>()
  let redaction = loginRedaction([])
  let found = false
  let isTold = false
  let telling: Effect.Effect<void> | undefined

  const holds = (text: string) => {
    const held = redaction.holds(text)

    if (held) found = true

    return held
  }

  const text = (given: string) => (holds(given) ? redaction.text(given) : given)

  const redacted = redactStrings(text)
  const json: Redact = value => (known.size === 0 ? value : redacted(value))

  const readable = (path: string) => text(Buffer.from(path, 'latin1').toString())

  /** Fails when a commit that `revision` reaches and the forge does not have holds a login. */
  const requireCleanCommits = (worktree: string, revision = 'HEAD') =>
    Effect.gen(function* () {
      if (known.size === 0) return
      const holding = yield* objectsHolding(worktree, [revision, '--not', '--remotes=origin'], holds, clean)

      if (holding.length === 0) return

      const placeOf = ({ id, type, path }: HeldObject) =>
        Match.value(type).pipe(
          Match.when('blob', () => readable(path)),
          Match.when('tree', () => `the name of a file in ${path === '' ? 'the root directory' : readable(path)}`),
          Match.orElse(() => `the message of commit ${id.slice(0, 12)}`)
        )

      return yield* new LoginInCommit({ places: [...new Set(holding.map(placeOf))] })
    })

  return {
    /** Reads the logins again. It fails when one cannot be read, and nothing may leave the machine then. */
    refresh: Effect.map(kept, texts => {
      const added = texts.filter(login => !known.has(login))

      if (added.length === 0) return

      for (const login of added) known.add(login)
      clean.clear()
      redaction = loginRedaction([...known])
    }),
    json,
    failure: <E extends Error>(error: E) =>
      holds(error.message) ? new LoginInFailure({ message: text(error.message) }) : error,
    holds,
    holdsIn: (bytes: Uint8Array) =>
      known.size > 0 && holds(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('latin1')),
    /** For the bytes of one file, given in parts. */
    bytes: () => {
      const bytes = loginBytesRedaction(redaction)

      const noting = (redacted: Uint8Array) => {
        if (bytes.found()) found = true

        return redacted
      }

      return { next: (part: Uint8Array) => noting(bytes.next(part)), end: () => noting(bytes.end()) }
    },
    requireCleanCommits,
    /**
     * The commit for a checkpoint of `tree` to go on, and `tree` with each file that holds a login as that commit has it,
     * or left out where it has none. The commit is HEAD, or `start`, where the attempt began, once a commit since holds
     * a login.
     */
    withoutLogins: (worktree: string, tree: string, start: string | undefined) =>
      Effect.gen(function* () {
        if (known.size === 0) return { tree, parent: 'HEAD' }

        const parent = yield* requireCleanCommits(worktree).pipe(
          Effect.as('HEAD'),
          Effect.catchTag('LoginInCommit', error =>
            start === undefined ? Effect.fail(error) : Effect.as(requireCleanCommits(worktree, start), start)
          )
        )

        return { tree: yield* treeWithout(worktree, parent, tree, holds, clean), parent }
      }),
    /** How the Run's owner is told of a login that was found. */
    tellThrough: (told: Effect.Effect<void>) => {
      telling = told
    },
    /** Tells the Run's owner, once, when a login was found. */
    tell: Effect.suspend(() => {
      if (!found || isTold || telling === undefined) return Effect.void
      isTold = true

      return telling
    })
  }
}
