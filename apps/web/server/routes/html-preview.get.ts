/**
 * The document an HTML Run File is shown in. A frame made from the file's text would take on the app's own policy and
 * run none of its scripts, so the viewer sends the text to this page instead, whose policy gives it an origin of its
 * own: no cookies, no storage and no way into Kitman, however it is opened.
 */
const page = `<!DOCTYPE html>
<title>Preview</title>
<script>
  addEventListener('message', event => {
    if (parent === window || event.source !== parent) return
    document.open()
    document.write(event.data)
    document.close()
  })
</script>
`

export default defineEventHandler(
  () =>
    new Response(page, {
      headers: {
        'content-type': 'text/html; charset=utf-8',
        'content-security-policy': "sandbox allow-scripts; frame-ancestors 'self'",
        'x-frame-options': 'SAMEORIGIN'
      }
    })
)
