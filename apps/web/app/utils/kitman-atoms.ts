import { AsyncResult, Atom } from '@effect/atom-vue'
import { KitmanClientError, KitmanEffectClient, type KitmanFetch } from '@kitman-sh/sdk/effect'
import * as Cause from 'effect/Cause'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import * as Reactivity from 'effect/reactivity/Reactivity'
import * as Schema from 'effect/Schema'
import { requestErrorKind, requestErrorMessage } from './browser-request'

/** The Kitman API as the signed-in browser reaches it. */
export class KitmanApi extends Context.Service<
  KitmanApi,
  { readonly client: KitmanEffectClient; readonly defer?: boolean }
>()('@kitman/web/KitmanApi') {}

export const withApi = <A, E>(use: (client: KitmanEffectClient) => Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    const api = yield* KitmanApi

    if (api.defer === true) return yield* Effect.never

    return yield* use(api.client)
  })

const credentialedFetch: KitmanFetch = (input, init) => fetch(input, { ...init, credentials: 'include' })

const ssrDeferredFetch: KitmanFetch = (_input, init) =>
  new Promise<Response>((_resolve, reject) => {
    const abort = () => reject(init?.signal?.reason ?? new DOMException('Aborted', 'AbortError'))

    if (init?.signal?.aborted) {
      abort()

      return
    }

    init?.signal?.addEventListener('abort', abort, { once: true })
  })

export const kitmanApiLayer = (baseUrl: string, fetchImpl: KitmanFetch = credentialedFetch) =>
  Layer.succeed(KitmanApi)({ client: new KitmanEffectClient({ baseUrl, fetch: fetchImpl }) })

/**
 * Provides `KitmanApi` during SSR without firing unauthenticated fetches to the public API:
 * `withApi` suspends until the SSR request disposes its `AtomRegistry`.
 */
export const kitmanServerApiLayer = Layer.succeed(KitmanApi)({
  client: new KitmanEffectClient({ baseUrl: 'http://ssr.invalid', fetch: ssrDeferredFetch }),
  defer: true
})

/** Runs atoms against the Kitman API; the app's registry points it at the configured API. */
export const kitmanRuntime = Atom.runtime(kitmanApiLayer(''))

/** A value for `kitmanRuntime.layer`, keeping the Reactivity its atoms invalidate through. */
export const kitmanRuntimeLayer = (api: Layer.Layer<KitmanApi>) => Layer.provideMerge(api, Reactivity.layer)

/** Makes the reads tagged with any of `keys` fetch again; the live bridge calls it. */
export const invalidateKeysAtom = kitmanRuntime.fn((keys: readonly string[]) => Reactivity.invalidate(keys))

const reactivityAtom = kitmanRuntime.atom(Effect.service(Reactivity.Reactivity))

/**
 * Tags a read with `keys` and those `keysOf` finds in what it read: it is read again when one of them is invalidated. A
 * read under way may have begun before the change, so one more follows it, however many changes come meanwhile: a page
 * whose reads started over for each would show none while changes keep coming.
 */
export const taggedWith =
  <Found>(keys: readonly string[], keysOf: (found: Found) => readonly string[] = () => []) =>
  <A extends Found, E>(atom: Atom.Atom<AsyncResult.AsyncResult<A, E>>) =>
    Atom.transform(
      atom,
      get => {
        const reactivity = AsyncResult.getOrThrow(get(reactivityAtom))
        let read = get.once(atom)
        let due = false
        let unfollow = () => {}

        const readIfDue = () => {
          if (!due || read.waiting) return

          due = false
          get.refresh(atom)
        }

        const changed = () => {
          due = true
          readIfDue()
        }

        const follow = () => {
          const found = Option.toArray(AsyncResult.value(read)).flatMap(value => keysOf(value))

          unfollow()
          unfollow = reactivity.registerUnsafe([...keys, ...found], changed)
        }

        follow()
        get.addFinalizer(() => unfollow())

        get.subscribe(atom, value => {
          read = value
          follow()
          get.setSelf(value)
          readIfDue()
        })

        return read
      },
      { initialValueTarget: atom }
    )

/** What a failed read or write says to a person. */
export const failureMessage = <E>(cause: Cause.Cause<E>) => {
  const error = Cause.squash(cause)

  return error instanceof KitmanClientError && error.status !== undefined
    ? requestErrorMessage(requestErrorKind(error.status), error.status, error)
    : requestErrorMessage('network')
}

/** A failed optimistic change's message, which says the change shown at once was undone. */
export const undoneMessage = <E>(cause: Cause.Cause<E>) => `${failureMessage(cause)} Your change was undone.`

/** The error code a failed request carried, such as a domain error's `_tag`. */
export const failureCode = <E>(cause: Cause.Cause<E>) => {
  const error = Cause.squash(cause)

  return error instanceof KitmanClientError ? error.code : undefined
}

/** Whether a TaskNotFound failure says its key was given to a Task that was deleted. */
export const deletedTask = <E>(cause: Cause.Cause<E>) => {
  const error = Cause.squash(cause)
  const details = error instanceof KitmanClientError ? error.details : undefined

  return Option.getOrUndefined(Schema.decodeUnknownOption(DeletedDetails)(details))?.deleted === true
}

const DeletedDetails = Schema.Struct({ deleted: Schema.Boolean })

/** The current revision a TaskChanged failure reports. */
export const changedRevision = <E>(cause: Cause.Cause<E>) => {
  const error = Cause.squash(cause)
  const details = error instanceof KitmanClientError ? error.details : undefined

  return Option.getOrUndefined(Schema.decodeUnknownOption(ChangedDetails)(details))?.revision
}

const ChangedDetails = Schema.Struct({ revision: Schema.Int })

export type ReadView<A> =
  | { readonly state: 'loading' }
  | { readonly state: 'failed'; readonly message: string }
  | { readonly state: 'ready'; readonly value: A; readonly refreshing: boolean }
  /** The last value read, after reading it again failed. */
  | { readonly state: 'stale'; readonly value: A; readonly message: string }

export const denied = <E>(cause: Cause.Cause<E>) => {
  const error = Cause.squash(cause)

  return error instanceof KitmanClientError && (error.status === 401 || error.status === 403 || error.status === 404)
}

/** A read atom's result as a screen shows it; a last value in `forgotten` does not show as stale. */
export const readView = <A, E>(
  result: AsyncResult.AsyncResult<A, E>,
  options?: { readonly forgotten?: ReadonlySet<unknown> }
): ReadView<A> => {
  if (AsyncResult.isSuccess(result)) return { state: 'ready', value: result.value, refreshing: result.waiting }

  if (AsyncResult.isFailure(result))
    return Option.isSome(result.previousSuccess) && !options?.forgotten?.has(result.previousSuccess.value.value)
      ? { state: 'stale', value: result.previousSuccess.value.value, message: failureMessage(result.cause) }
      : { state: 'failed', message: failureMessage(result.cause) }

  return { state: 'loading' }
}

export const queryReadView = <A>(query: {
  readonly data: A | undefined
  readonly error: Error | null
  readonly isFetching: boolean
}): ReadView<A> => {
  if (query.error !== null)
    return query.data === undefined
      ? { state: 'failed', message: query.error.message }
      : { state: 'stale', value: query.data, message: query.error.message }

  return query.data === undefined
    ? { state: 'loading' }
    : { state: 'ready', value: query.data, refreshing: query.isFetching }
}

/** The value of a settled successful read, for what its reader may since have lost access to. */
export const revalidatedValue = <A>(view: ReadView<A>) =>
  view.state === 'ready' && !view.refreshing ? view.value : undefined

/** The value a read shows, current or stale, once there is one. */
export const readValue = <A>(view: ReadView<A>) =>
  view.state === 'ready' || view.state === 'stale' ? view.value : undefined
