import { createHash } from 'node:crypto'

/** Inline scripts that run. JSON in a script does not, so it needs no leave. */
const inlineScripts = (html: string) =>
  [...html.matchAll(/<script(?![^>]*\ssrc=)([^>]*)>([\s\S]*?)<\/script>/gu)].flatMap(([, attributes = '', code = '']) =>
    /\stype="(?:application\/(?:ld\+)?json|speculationrules)"/u.test(attributes) ? [] : [code]
  )

const hash = (code: string) => `'sha256-${createHash('sha256').update(code).digest('base64')}'`

/**
 * What the app's pages may run. It says nothing about images, media and connections: files and avatars come from
 * whatever storage and address an installation uses.
 */
export const contentSecurityPolicy = (html: string) =>
  [
    ["script-src 'self'", ...new Set(inlineScripts(html).map(hash))].join(' '),
    "worker-src 'self'",
    "frame-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'"
  ].join('; ')
