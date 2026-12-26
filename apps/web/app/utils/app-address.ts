import { webAddress } from '@kitman/core/web-address'

/**
 * Where a link leads, given the path the app is served at: a path of the app's, such as `/runs/1`, goes below it, and
 * any other address stays. For a plain `href`; the router and NuxtLink already do this.
 */
export const appHref = (baseUrl: string, href: string) =>
  /^\/(?!\/)/.test(href) && !href.startsWith(webAddress(baseUrl, '/')) ? webAddress(baseUrl, href) : href
