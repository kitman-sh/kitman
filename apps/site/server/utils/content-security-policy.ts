import { createHash } from 'node:crypto'

/** Inline scripts that run. JSON in a script does not, so it needs no leave. */
const inlineScripts = (html: string) =>
  [...html.matchAll(/<script(?![^>]*\ssrc=)([^>]*)>([\s\S]*?)<\/script>/gu)].flatMap(([, attributes = '', code = '']) =>
    /\stype="application\/(?:ld\+)?json"/u.test(attributes) ? [] : [code]
  )

const hash = (code: string) => `'sha256-${createHash('sha256').update(code).digest('base64')}'`

/** The page's policy, for the top of its head. `frame-ancestors` only counts in a header, so nuxt.config.ts sets it. */
export const policyTag = (html: string) => {
  const policy = [
    "default-src 'self'",
    ["script-src 'self'", ...new Set(inlineScripts(html).map(hash))].join(' '),
    // Vue writes colours and sizes as style attributes.
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'"
  ].join('; ')

  return `<meta http-equiv="Content-Security-Policy" content="${policy}">`
}
