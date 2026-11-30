/** The name a When Clause left unnamed takes: its Event type in kebab-case, as `change-request-pipeline`. */
export const eventWhenClauseName = (event: string) =>
  event
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')

/** A When Clause's name, or, in a manifest built before they had names, its Event's. */
export const whenClauseName = (clause: { readonly name?: string | undefined; readonly event: string }) =>
  clause.name ?? eventWhenClauseName(clause.event)

/**
 * The name a named When Clause's settings were kept under while it was unnamed: its Event's, unless a clause of the
 * Loop still goes by it.
 */
export const formerWhenClauseName = (
  clause: { readonly name?: string | undefined; readonly event: string },
  clauses: readonly { readonly name?: string | undefined; readonly event: string }[]
) => {
  const former = eventWhenClauseName(clause.event)

  return clause.name === undefined || clause.name === former || clauses.some(other => whenClauseName(other) === former)
    ? undefined
    : former
}
