/**
 * A route `transform` that reads the query back as the strings its URL carries. For a Standard Schema query, Elysia
 * splits a value at its commas and reads one in brackets or braces as JSON; these routes take each value as the string
 * it was, so a comma-separated list or a JSON-encoded value reaches the route as sent.
 */
export function rawQuery<Query extends object>(context: { readonly request: Request; readonly query: Query }) {
  const { query } = context

  for (const key of Object.keys(query)) Reflect.deleteProperty(query, key)

  for (const [key, value] of new URL(context.request.url).searchParams) Reflect.set(query, key, value)
}

/** Elysia leaves a path's `%2F` encoded; a scoped Kit name holds one, and a Loop id can. */
export function decodePathSlashes({ params }: { readonly params?: Record<string, string | undefined> }) {
  if (params === undefined) return

  for (const [key, value] of Object.entries(params)) params[key] = value?.replace(/%2F/gi, '/')
}
