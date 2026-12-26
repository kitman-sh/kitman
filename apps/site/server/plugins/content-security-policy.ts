/**
 * Pages are files made at build time, so a nonce would be the same for everyone. Each page names its own inline scripts
 * by hash instead, and nothing else inline runs.
 */
export default defineNitroPlugin(nitroApp => {
  // Vite's development server adds scripts of its own.
  if (import.meta.dev) return

  nitroApp.hooks.hook('render:html', html => {
    html.head.unshift(policyTag([...html.head, ...html.bodyPrepend, ...html.body, ...html.bodyAppend].join('')))
  })
})
