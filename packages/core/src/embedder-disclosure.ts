export const EmbedderOptOutDisclosure =
  "Switching off stops new sends, and text already sent to a route before the switch is outside Kitman's reach." as const

export const EmbedderQueryDisclosure = 'Text people type into search is sent to embed the query.' as const

/** Plain-language disclosure of where a Runner's reported embedder route sends text. */
export function describeEmbedderRoute(route: {
  readonly kind: 'runner_host' | 'network'
  readonly host: string
}): string {
  return route.kind === 'runner_host' ? "on the Runner's host" : `sent to ${route.host}`
}
