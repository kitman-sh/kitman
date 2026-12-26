import { contentSecurityPolicy } from '../utils/content-security-policy'

/**
 * Names Nuxt's own inline scripts by hash, so nothing else inline runs. What the app rendered, `html.body`, is left out:
 * a script in there came from someone's words, not from Kitman.
 */
export default defineNitroPlugin(nitroApp => {
  // Vite's development server adds scripts of its own.
  if (import.meta.dev) return

  nitroApp.hooks.hook('render:html', (html, { event }) => {
    setResponseHeader(
      event,
      'content-security-policy',
      contentSecurityPolicy([...html.head, ...html.bodyPrepend, ...html.bodyAppend].join(''))
    )
  })
})
