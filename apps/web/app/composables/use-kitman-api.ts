import { KitmanEffectClient, type KitmanFetch } from '@kitman-sh/sdk/effect'

const credentialedFetch: KitmanFetch = (input, init) => fetch(input, { ...init, credentials: 'include' })

/** The SDK the web calls Kitman through; a server render passes the request's cookie in `headers`. */
export function createKitmanClient(baseUrl: string, options: { readonly headers?: HeadersInit } = {}) {
  return new KitmanEffectClient({
    baseUrl: resolveKitmanBrowserApiBaseUrl(baseUrl),
    fetch: credentialedFetch,
    ...(options.headers === undefined ? undefined : { headers: options.headers })
  })
}

/** A Kitman API URL for an operation the SDK does not have; a query value left undefined is left out. */
export function kitmanApiUrl(
  baseUrl: string,
  path: string,
  query: { readonly [name: string]: string | number | undefined } = {}
) {
  const url = new URL(`${resolveKitmanBrowserApiBaseUrl(baseUrl)}${path}`)

  for (const [name, value] of Object.entries(query)) if (value !== undefined) url.searchParams.set(name, String(value))

  return url
}

export function useKitmanApiBaseUrl() {
  const config = useRuntimeConfig()

  return resolveKitmanBrowserApiBaseUrl(config.public.kitmanApiBaseUrl)
}

export function resolveKitmanBrowserApiBaseUrl(baseUrl: string, currentOrigin = browserCurrentOrigin()) {
  if (currentOrigin.length === 0) return baseUrl

  try {
    const configured = new URL(baseUrl)
    const current = new URL(currentOrigin)
    const sameLoopbackHost = isLocalhostAlias(configured.hostname) && isLocalhostAlias(current.hostname)

    if (sameLoopbackHost && configured.protocol === current.protocol && configured.port === current.port) {
      configured.protocol = current.protocol
      configured.hostname = current.hostname
      configured.port = current.port

      return configured.toString().replace(/\/$/, '')
    }
  } catch {
    return baseUrl
  }

  return baseUrl
}

function isLocalhostAlias(hostname: string) {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]' || hostname === '::1'
}

function browserCurrentOrigin() {
  return import.meta.client ? window.location.origin : ''
}
