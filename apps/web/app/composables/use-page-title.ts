import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'

// Only the client head resolves an entry's refs and getters before storing its input; an unresolved title decodes to none.
const decodeTitledEntry = Schema.decodeUnknownOption(Schema.Struct({ title: Schema.NonEmptyString }))

/** The title the current page gives the document, without the app's title template. */
export function usePageTitle() {
  const head = injectHead()

  const title = shallowRef<string>()

  function read() {
    let latest: string | undefined

    for (const entry of head.entries.values()) {
      latest = Option.getOrUndefined(decodeTitledEntry(entry.input))?.title ?? latest
    }

    title.value = latest
  }

  read()

  const unhook = head.hooks?.hook('entries:updated', read)

  onScopeDispose(() => unhook?.())

  return readonly(title)
}
