# Give the public site an app of its own

- Status: Accepted
- Date: 2026-12-26

## Context

kitman.sh was the app. A person who did not know Kitman met a sign-in page, and the guides were inside the app, drawn for people who already used it. Kitman needs pages anyone can read and find: what it is, how to start, the Loops, the Kits, what changed.

The guides have four readers already: the app, `kitman docs`, Code Mode MCP and people on GitHub. The app and the site also need to look like one thing, and the app's look lived in the app.

## Decision

1. **The public site is `apps/site`**, a Nuxt app beside `apps/web`, with an image of its own. It has no session, no database and no call to the API.
2. **Its pages are files.** The build renders every page, and with them the sitemap, `llms.txt`, a Markdown twin of every guide and a share image for each page. The server answers with files; it renders only the page for an address that is not there, and what a page asks for by name, such as newer releases.
3. **The guides stay in `apps/web/content/docs`**, one Markdown file each, in the order of `docs-groups.ts`. The app, the CLI, MCP and the site all read them there. The blocks that only the web can show, such as a step told three ways, become plain Markdown through `plainGuide` for everyone else.
4. **The app moves to `/app`** on the same domain. The site has the root and sends the app's old addresses on. Whoever hosts only the app keeps it at the root.
5. **The brand is a package**, `packages/brand`: the colours, the typefaces' names, and Kitman itself. The site and the app both draw from it.
6. **Each page carries its own Content-Security-Policy**, naming its inline scripts by hash. A page made at build time cannot have a nonce, which has to be new for each request.

## Consequences

- A visitor gets a page without waiting for anything to be computed, and the site stays up when the API is down.
- A change to a guide shows on the site with the next release of its image, not before.
- A page, a guide or a link that breaks fails the site's build or its tests: the build follows every link, and a test checks every heading a link names.
- Every address of the app has a path in front of it now. Code that joins an origin and a path is wrong when the app is not at the root.
- There is one more image to build, smoke and release.

## Not doing

- **The site as pages of the app.** Every visitor would load an app made for people who are signed in, and each would limit how the other can look.
- **The app on a domain of its own, such as `app.kitman.sh`.** One domain is easier to remember, and the old links can still be answered where they point.
- **A static host for the site.** It would serve the files as well, but the redirects, the headers and the few live answers would need a second home, and it could not be hosted from the same images as the rest.
- **The guides in a package of their own.** Nothing gains from the move yet, and every reader's path to them would change.
