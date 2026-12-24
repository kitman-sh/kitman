# Describe what people see as Surfaces, and let Build look at them

- Status: Accepted
- Date: 2026-12-20
- Amends: [ADR-0112](0112-describe-a-repository-to-kitman-with-define-repository.md) (`surfaces` replace the reserved `start` command and its conventional task; `sandbox.services` may name surfaces)

## Context

Build never looks at what it rendered. A UX audit of Kitman's own web app on 2026-12-19 found about 80 problems, among them agent-written explanations and apologies, clipped text and pages that scroll sideways, and an earlier Mission that closed 56 polish Tasks did not keep them away. A reviewer that reads only the diff cannot see a page.

ADR-0112 gave a repository one way to say how its software comes up: the reserved `start` command with a `url` that answers once it is ready. It says nothing about how to sign in, what to seed, how to take a picture of the result, which files change it, or what rules it is judged against. Nothing reads `start` yet. A repository may have several things people see (a web app, a desktop app, a CLI's output), and each is brought up and pictured with different tools. Kitman must not pick those tools for people: a browser driver chosen by Kitman would be wrong for a desktop app and stale within a year.

## Decision

1. **A Surface is something a person sees, and how to bring it up.** `defineRepository` takes `surfaces`, keyed by name. Each declares:
   - `up`: how to start it; `ports`: the names of the port variables Kitman fills with a free port each (none, one or several); `address`: where it is once up, a string with those variables in it that Kitman never interprets (a URL, a simulator id, a window title);
   - `ready`, `prepare` (signs in, seeds, writes what it keeps into `$KITMAN_SURFACE_STATE`, with the Secrets it names) and `capture` (takes the pictures);
   - `paths`, required: the files that change it; `guide`, the file whose rules a look judges against; `variants`, named and opaque to Kitman, such as widths or a colour scheme; `skills`, an optional hint for agents exploring by hand.
2. **Every hook is `{ module } | { command }`, stated, never inferred from the string.** A module's default export is `defineReady`, `definePrepare` or `defineCapture` from `@kitman-sh/sdk/surface`, and the `kitman` binary runs it after `setup`, with the repository's own dependencies. A command speaks the same contract as JSON on stdin and stdout, for any language. The config still evaluates once to a plain value (ADR-0112 §2, §4): naming a module never imports it at evaluation.
3. **Capture is a contract, not a tool.** In: `{ address, stateDir, outDir, targets: [{ id, locator }], variant }`. Out: `{ captures: [{ target, variant, status: 'captured', file, mediaType } | { target, variant, status: 'missing' }], problems: [{ target?, message }] }`. `locator` and `variant` are opaque to Kitman; `defineCapture<Variant, Locator>` types them for the package that implements it.
4. **`surfaces` replace `commands.start` in one cut** ([ADR-0037](0037-direct-canonical-prelaunch-cutover.md)). The reserved commands are `setup`, `after-merge` and `deploy`; `start` becomes an ordinary command name, and the conventions no longer read a `start` task, since a surface needs `paths`, which no task runner states. `extends` merges surfaces by name, replaces a surface whole, and `false` removes an inherited one. A `sandbox.services` entry names the surfaces it serves as well as the checks.
5. **No surface, no look, no cost.** Without a surface, or when a change touches none of a surface's `paths`, nothing is brought up and nothing is captured. Onboarding offers to add a surface when the model sees a frontend; Kitman never adds one by itself.
6. **The SDK gives any Loop the pieces** (`@kitman-sh/sdk/loop`): `changedSurfaces()` names the surfaces whose `paths` a change touches; `surface(name)` is a scope that allocates its ports, starts its services, runs `up`, `ready` and `prepare`, and tears all of it down when the scope ends; `capture(surface, { targets, variants })` runs its capture hook into Run Files; `captureBaseline(shots, { at: 'base' })` captures the same targets at the settled base head, in its own worktree and services, cached by commit and config digest, with a page the base lacks coming back `missing`; and an agent Step takes `surfaces`, which hands its agent each surface's address, state directory and skills.
7. **The CLI brings a surface up too.** `kitman surface up <name>` brings it up on the host as a Loop's `surface(name)` would and prints its address and state directory until stopped, and `kitman surface run <name> -- <command>` runs a command against it, with `KITMAN_SURFACE_ADDRESS` and `KITMAN_SURFACE_STATE` set, then tears it down, so a check can measure a running surface.
8. **Build looks.** Look runs inside Build's review rally, after verify and beside review, only when the change touches a surface's `paths`, and is skipped on a fix round that touched none of them. It captures base and head, and its agent judges the head against the base and the surface's `guide`. Its findings are review findings, with the same severities and rebuttals: a blocker or major is only an objective defect (a console or page error, overflow, clipping, overlap, contrast below the guide's, internals shown to people) or a breach of a rule the guide states, never taste, which is a minor. The before and after pairs are Run Files, linked from the ChangeRequest.
9. **Our choices ship as packages.** `@kitman-sh/capture-agent-browser` and `@kitman-sh/capture-agent-desktop` implement `defineCapture` with those tools, are published like the SDK, and a repository extends or imports them like any other. Kitman's own repository is their first user: its `web` surface signs in to a QA seed and captures with agent-browser.
10. **A UX patrol is a Loop, not a feature.** The software-engineering Kit's UX Patrol Loop composes `surface` (or a deployed address), an agent and `capture` over every page it finds, and files a Task for each problem it confirms, with its captures as evidence. A Team runs it on a Schedule, weekly by default.

## Consequences

- A repository of any stack can be looked at, with tools it chooses, by stating them where its code is reviewed. As with every part of the Repository Profile, a branch that adds or changes a surface is looked at with the base branch's surfaces, so a new surface first applies to the change after it merges.
- Look costs a Build the time to bring a surface up twice (base, cached, and head), and only for changes to its `paths`.
- Look's pairs are data, so a person's merge decision can show them beside checks and review once the Decision Inbox renders a before/after block.
- `commands.start`, `RepositoryStartCommand` and the conventional `start` task are deleted with no fallback; a config that still declares `start` with a `url` fails to validate.

## Rejected alternatives

- **Keep `start` and add hooks beside it.** It would leave two ways to say how software comes up, and `start` has no `paths`, so every change would pay for a look.
- **Kitman ships one browser driver.** It chooses people's tools, cannot picture a desktop app, and would make every driver upgrade a Kitman release.
- **Infer module or command from the hook string.** `./ready.ts` is a valid shell command and a valid module path; guessing makes the config mean different things on different machines.
- **Look as a separate Loop after Build.** Its findings would arrive after the ChangeRequest is open, outside the rounds that fix them.
