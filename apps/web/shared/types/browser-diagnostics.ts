const navigationCancelledEnrichmentPaths = [
  /^\/v1\/workspaces\/[^/]+\/(?:decisions|kits|memories)$/,
  /^\/v1\/teams\/[^/]+$/,
  /^\/v1\/teams\/[^/]+\/tasks$/,
  /^\/v1\/teams\/[^/]+\/(?:decisions|kits)$/,
  /^\/v1\/tasks\/[^/]+\/context-packs\/latest$/
]

export function isExpectedNavigationAbort(url: string, errorText: string | undefined) {
  if (errorText !== 'net::ERR_ABORTED') return false

  try {
    const pathname = new URL(url).pathname

    return pathname.startsWith('/_nuxt/') || navigationCancelledEnrichmentPaths.some(pattern => pattern.test(pathname))
  } catch {
    return false
  }
}
