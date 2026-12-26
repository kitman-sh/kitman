import { webAddress } from '@kitman/core/web-address'
import { appHref } from '../utils/app-address'

/** The app's paths as addresses, at whatever path it is served. */
export function useAppAddress() {
  const { baseURL } = useRuntimeConfig().app

  return {
    href: (path: string) => appHref(baseURL, path),
    /** The whole address, in a browser, for what leaves the app: a copied link, or the way back from a sign-in. */
    url: (path: string) => webAddress(new URL(baseURL, window.location.origin).href, path)
  }
}
