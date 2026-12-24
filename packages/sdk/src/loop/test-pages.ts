/** The sections of an HTML Run File in a test Run. */
export type TestPage = { readonly ids: readonly string[]; readonly changed: readonly string[] }

/** The HTML Run Files of a test Run by id, which `testLoop`'s `pages` sets. */
export const testPages = (): ReadonlyMap<string, TestPage> => new Map()
