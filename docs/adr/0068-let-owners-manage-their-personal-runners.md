# Let owners manage their personal Runners

- Status: Accepted
- Date: 2026-10-19
- Amends: [ADR-0032](0032-separate-agentrunner-ownership-access-and-execution-routing.md)

## Context

ADR-0032 gave only `workspace` Runners a Project access mode. A personal Runner reached every Project its owner could access, and only a Workspace admin could manage any Runner. The Runners page offered "Grant project" on a personal Runner, and the server refused it with a generic error. A developer could not choose which Projects their own machine works on.

## Decision

- **A personal Runner has a Project access mode too:** `all` (the default, every Project its owner can access) or `selected` (only the Projects granted to it, still within its owner's access). Grants work as they do for a `workspace` Runner. Its owner's Runs in no Project still go to it either way.
- **Its owner manages it:** a personal Runner's owner, or a Workspace admin, switches its mode and adds or removes its grants. Changing who owns a Runner, or its kind, stays with Workspace admins.
- **Its owner renames or removes it:** a personal Runner's owner, or a Workspace admin, renames a Runner or removes its registration. Removing deletes the Runner with its replicas and grants, so Kitman sends it no more work; the machine's credential is untouched, and pairing it again registers a new Runner.
- **Members see Runners:** a Workspace member lists the Workspace's shared and Project Runners and their own personal ones; admins see all.
- **A refusal says what and why:** for example, that the Runner already reaches every Project and must be switched to selected Projects first.
- Audit metadata and live events about a personal Runner leave out its owner's user id.

## Consequences

- `RunnerOwnership` for `personal` carries `projectAccess`, decoded as `all` when a client leaves it out.
- The `runners` scope check and the grant triggers accept a `selected` personal Runner; existing personal Runners migrate to `all`.
