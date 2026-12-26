/**
 * What only the owner of the hosted service can say. A line that needs one of these is left out until it is set, so
 * no page says something nobody has decided.
 */
export interface Legal {
  /** Who runs the hosted service: the person or company, as registered. */
  readonly name?: string
  /** Its postal address. */
  readonly address?: string
  /** Where to write about privacy, accounts and these pages. */
  readonly email?: string
  /** Whose law the terms follow, as in "the law of …". */
  readonly law?: string
  /** Everyone who handles the service's data for it, and what they do. */
  readonly processors?: readonly { readonly name: string; readonly does: string }[]
  /** The day the owner approved the privacy page and the terms. Until then both say that they are drafts. */
  readonly approvedOn?: string
}

export const legal: Legal = {}

/** Who runs it, as one sentence. */
export const runBy = ({ name, address }: Legal) => {
  if (name === undefined) return ''

  return address === undefined ? `Kitman is run by ${name}.` : `Kitman is run by ${name}, ${address}.`
}

export const status = ({ approvedOn }: Legal) =>
  approvedOn === undefined ? 'A draft. It isn’t in force yet.' : `In force since ${approvedOn}.`
