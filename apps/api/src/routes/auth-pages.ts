import { Elysia } from 'elysia'

type AuthPageRoutesOptions = {
  readonly signInProviders: readonly ('github' | 'gitlab')[]
}

const page = (body: string, extraHeaders?: Record<string, string>) =>
  new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Kitman Auth</title></head><body>${body}</body></html>`,
    { headers: { 'content-type': 'text/html; charset=utf-8', ...extraHeaders } }
  )

const escapeHtml = (value: string) =>
  value
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')

const hiddenInput = (name: string, value: string | null) =>
  value === null ? '' : `<input type="hidden" name="${name}" value="${escapeHtml(value)}">`

export type BrowserPost = (
  url: string,
  init: { readonly method: 'POST'; readonly headers: { readonly 'content-type': string }; readonly body: string }
) => Promise<{ readonly json: () => Promise<{ readonly url?: string }> }>

// The handler below runs in the browser: the page embeds its source, so it must stay self-contained.

/** Posts OAuth consent to Better Auth and follows the URL it returns. */
export function postOAuthConsent(
  form: { readonly elements: { readonly namedItem: (name: string) => { readonly value: string } | null } },
  post: BrowserPost,
  assign: (url: string) => void
) {
  const scope = form.elements.namedItem('scope')?.value || ''
  const oauthQuery = form.elements.namedItem('oauth_query')?.value || ''

  return post('/v1/auth/oauth2/consent', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ accept: true, scope: scope || undefined, oauth_query: oauthQuery })
  })
    .then(response => response.json())
    .then(data => {
      if (data.url) assign(data.url)
    })
}

const formScript = (formId: string, handler: (...args: never[]) => Promise<void>) => `<script>
document.getElementById('${formId}').addEventListener('submit', (event) => {
  event.preventDefault()
  ;(${handler.toString()})(event.currentTarget, fetch, (url) => window.location.assign(url))
})
</script>`

const consentScript = formScript('oauth-consent', postOAuthConsent)

export const createAuthPageRoutes = (options: AuthPageRoutesOptions) =>
  new Elysia({ tags: ['Auth Pages'] })
    .get('/v1/sign-in-providers', () => ({ providers: [...options.signInProviders] }), { detail: { hide: true } })
    .get('/oauth/consent', ({ request }) => {
      const query = new URL(request.url).searchParams
      const oauthQuery = query.get('oauth_query') ?? query.toString()

      const hiddenFields = [
        hiddenInput('code', query.get('code')),
        hiddenInput('client_id', query.get('client_id')),
        hiddenInput('scope', query.get('scope')),
        hiddenInput('oauth_query', oauthQuery)
      ].join('')

      return page(
        `<main><h1>Authorize Kitman CLI</h1><p>Allow the Kitman CLI to access your Kitman account from this terminal.</p><form id="oauth-consent" method="post" action="/v1/auth/oauth2/consent">${hiddenFields}<button type="submit">Authorize</button></form></main>${consentScript}`,
        { 'content-security-policy': "frame-ancestors 'none'" }
      )
    })
