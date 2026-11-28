# Ship one Kit per domain, with no shipped layer

- Status: Accepted
- Date: 2026-11-08
- Amends: [ADR-0058](0058-deploy-loops-and-configuration-as-packages-from-ci.md) (Loops resolve from Team and Workspace only) and [ADR-0081](0081-make-the-kit-the-one-unit-people-share-install-and-deploy.md) (Kitman's own Loops are a Kit installed like any other)

## Context

Kitman shipped its Loops and Agents as `@kitman-sh/loops`, deployed at each release into a shipped layer that belonged to no Workspace and sat below every Workspace's Kits. Its skills came in eight more Kits: Matt Pocock's process, Addy Osmani's process, engineering practice, Ponytail, backend, frontend, DevOps and Stripe. Building software in Kitman's style took the Loops plus several of those Kits, and nobody could remove the Loops: a Workspace that wanted only its own Kits still resolved Kitman's.

## Decision

- **An official Kit covers one domain whole.** `@kitman-sh/software-engineering` holds the software Loops, the Agents they run and every skill those use. Where Matt Pocock's and Addy Osmani's skills overlap, Matt's win, and Addy's fill the gaps; the reviews keep one of each, `code-review` and `code-review-and-quality`. Ponytail and the Stripe and Chrome DevTools MCP servers are left out. `@kitman-sh/go-to-market` stays a Kit of its own.
- **There is no shipped layer.** A Loop or Agent id resolves from the Team's Kits, then the Workspace's. The migration deletes the shipped Kit rows, and a Kit always belongs to a Workspace.
- **A new Workspace installs `@kitman-sh/software-engineering` for its creator.** Each release still holds every official Kit as its npm version, so the install needs no npm. Task Types keep naming Loop ids (`build`, `research`), which resolve while a Kit declares them.
- **Every official Kit uninstalls.** A Workspace that runs only its own Kits removes them all; a Task Type whose default Loop no Kit declares then starts nothing.
- **The platform owns the `kitman` skill and the `judge` Agent.** Every Step and `kitman sync` get the `kitman` skill, embedded in the Runner, after the Run's Kits, so a Kit's own copy wins. Oversight judges with the platform's `judge` Agent; a Kit's `judge` layers over it, as an Agent over the one it extends.
- **Every official Kit packs the same way.** The release publishes each `kits/<slug>` with its source and its build, and `kitman.config.ts` as its entry. The software-engineering Kit also exports `loops`, which `kitman loop fork` spreads.

## Consequences

- One install gives a Workspace everything Kitman's own workflow needs, and a Workspace can run without any official Kit.
- A fork of a Loop is an ordinary deploy: a deployed Kit wins an id over an installed one in its layer.
- `@kitman-sh/loops` and the eight skill Kits are deprecated on npm. A Workspace that installed them uninstalls them and installs `@kitman-sh/software-engineering`.
- A Workspace that uninstalls the Kit keeps Task Types that name its Loops. They start nothing rather than being cleared, so reinstalling the Kit restores them.
