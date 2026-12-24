# Measure layout guards in Chromium over the web surface

- Status: Accepted
- Date: 2026-12-20

## Context

`apps/web/DESIGN.md` already held most of the rules the 2026-12-19 UX audit found broken, and a polish Mission that fixed 56 Tasks did not keep them fixed, because the rules were prose. Mission _Kitman speaks plainly_ turns them into guards that fail the build. Five are structural: no raw identifiers in visible text, one page frame with one `h1`, no paragraph under a page title, no drawers, and no status derived outside the projection. Three are about layout: a key never truncates, a row's title keeps at least 40% of the row at 390px, and no page or table scrolls sideways at 834 or 390px.

The web suite's mounted tests run in happy-dom, which has no layout engine: every element measures zero, so a layout guard there can never fail.

## Decision

- **The structural guards run in the web suite**, over mounted pages, in `apps/web/app/guards/`.
- **The layout guards measure real pages in Chromium over Kitman's own `web` surface.** A `web-layout` check runs under `kitman surface run web` ([ADR-0116](0116-describe-what-people-see-as-surfaces-and-let-build-look-at-them.md)), so the surface is up with its QA seed and test sign-in; it opens every page at 390, 834 and 1440px in light and dark, and measures each guard in the page. It runs only when the change touches the `web` surface's `paths`.

## Consequences

- The guards measure the pages people see, with seeded long titles and real data shapes, which is where the audit's truncation and overflow came from.
- The check needs Postgres, the API, the web app and a browser, and takes minutes, so it runs on changes to the web app only.
- The QA seed is part of the gate: data the guards must see is seeded there.

## Rejected alternatives

- **Vitest browser mode over mounted components.** Nuxt's test utilities barely support it, and fixtures would miss the data shapes that broke real pages.
- **Asserting layout classes in happy-dom** (`shrink-0` on keys, `min-w-0` on titles). It checks intent, not layout, and misses overflow from a parent's width.
