import { createKitmanQueryApi } from '../queries/kitman-query-api'
import { serverApiBaseUrl } from '../utils/server-api-base-url'

export function useKitmanQueryApi() {
  const config = useRuntimeConfig()
  const requestHeaders = import.meta.server ? useRequestHeaders(['cookie']) : undefined

  const baseUrl = import.meta.server ? serverApiBaseUrl(config) : config.public.kitmanApiBaseUrl

  return createKitmanQueryApi({
    baseUrl,
    ...(requestHeaders?.cookie === undefined ? undefined : { cookieHeader: requestHeaders.cookie })
  })
}
