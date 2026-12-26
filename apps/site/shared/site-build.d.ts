/** What nuxt.config.ts knows when it builds the server. */
declare module '#site-build' {
  export const sitePages: readonly string[]
  /** The folder of the share images' fonts. */
  export const ogFonts: string
}
