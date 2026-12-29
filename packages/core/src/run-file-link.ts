const linkTarget = /\]\(run-file:([\w-]+)\)/gu

/** A Markdown link to a Run File, which has no address until Kitman posts the text to a forge. */
export const linkToRunFile = (label: string, { id }: { readonly id: string }) =>
  `[${label}](run-file:${encodeURIComponent(id)})`

/** `markdown` with each `linkToRunFile` link pointing where `addressOf` says the Run File is. */
export const withRunFileAddresses = (markdown: string, addressOf: (id: string) => string) =>
  markdown.replaceAll(linkTarget, (_, id: string) => `](${addressOf(id)})`)
