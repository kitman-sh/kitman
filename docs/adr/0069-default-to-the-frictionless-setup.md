# Default to the frictionless setup

- Status: Accepted
- Date: 2026-10-20
- Supersedes: the trust, review and pinning gates in [0010](0010-use-kit-backed-agent-environments-and-user-hosted-sandboxes.md), [0018](0018-make-agentenvironment-sync-converge-by-default.md), [0020](0020-implement-all-skillsource-materializers-in-first-sync-version.md) and [0036](0036-use-one-governed-marketplace-resource-lifecycle.md)

## Context

Runners are deployed through infrastructure as code, with no human present. A step that waits for a person to trust a hook, approve a source or pick a version stops them silently. People who sync their setup to another account or machine expect it to work there as it did before, without trusting everything again.

## Decision

- **Friction is the user's opt-in.** Kitman never adds a review gate, approval list, version pin or trust prompt by default. A user or Workspace can turn one on; until they do, Kitman installs and runs what the resolved AgentEnvironment names.
- **Kitman trusts what it installs.** `kitman sync` writes the Harness's own trust state for the hooks, plugins and skills it installs, such as Codex's `[hooks.state.*]` entries. A Runner also passes the Harness's trust bypass. Attended and unattended sessions behave the same.
- **Latest is a choice users can make.** A user can follow the latest Harness, plugin, skill and Kit versions. A pin is something a user sets, and a Kit's pin is a recommendation they can override.

## Consequences

- A specification that adds a gate makes it a setting that is off by default, or it names the human who asked for it on.
- Writing trust state ties Kitman to each Harness's trust format, so sync tests fail when a Harness release changes it.
- Provenance, hashes and review status stay recorded and visible: they inform the user and power the gates they opt into.
