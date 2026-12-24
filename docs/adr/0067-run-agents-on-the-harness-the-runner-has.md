# Run agents on the Harness the Runner has

- Status: Accepted
- Amended by: [ADR-0117](0117-offer-an-opencode-model-only-where-its-provider-is-signed-in.md) (a Runner looks for OpenCode too, and reports the providers it is signed in to)
- Date: 2026-10-18

## Context

Kitman's shipped Agents name Pi as their Harness, and a herdr Runner offers only Pi and refuses to start without it. Most developers already have Claude Code or Codex installed and logged in, so the first thing Kitman asks of them is to install and log in to another coding agent. The step executor already launches Claude Code, Codex and Pi.

## Decision

- **A Runner offers every supported Harness it finds installed and logged in:** Pi, Claude Code and Codex. It checks each Harness's own login and the provider keys in its environment, and reports what it found, and what is missing for the others, in its capabilities and in `kitman runner doctor`. A Runner with none of them offers no agent Steps.
- **A Runner has a default Harness:** the one its owner chose, else the first it finds logged in of Pi, Claude Code and Codex.
- **An Agent may name a Harness or leave it out.** One that names it runs only on Runners that offer it. One that leaves it out runs on the claiming Runner's default Harness. Kitman's shipped Agents leave it out.
- **Effort carries over.** An Agent's effort maps to each Harness's own control, as the Harness adapters already do.

## Consequences

- Two Runs of the same shipped Agent may use different Harnesses; the StepAttempt records the one it ran.
- A Workspace that wants one Harness everywhere names it on its Agents, through a Package.
- OpenCode stays launchable by an Agent that names it, but a Runner does not look for it.
