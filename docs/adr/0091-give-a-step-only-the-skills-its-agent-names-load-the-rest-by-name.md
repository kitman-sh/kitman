# Give a Step only the skills its Agent names; load the rest by name

- Status: Accepted
- Date: 2026-11-08
- Amends: [ADR-0081](0081-make-the-kit-the-one-unit-people-share-install-and-deploy.md) (a Kit's skills no longer reach every agent Step)

## Context

Every agent Step listed every skill of every Kit the Run's Owner has, whatever its role. On Claude Code the listing cost tokens on every turn, and implementers made no Skill call in six days. On pi, Steps read whatever was installed, such as router and workflow skills that pulled in more, and read the same skill again and again. Every Step also had the same tools, so an implementer carried web tools and a researcher could not ask for them.

## Decision

- **An Agent declares `tools` and `skills`.** `tools` names capabilities from `web`, `subagents`, `artifacts` and `browser`, and the Kit build refuses any other. `skills` names the skills the Agent lists. Both layer as `fallbacks` does: naming one replaces the inherited list, and an empty list clears it.
- **A Step lists only its Agent's skills.** They go where the Harness loads skills. The Run's other Kit skills are written unlisted to the StepAttempt's directory.
- **The agent loads the rest by name.** The Kitman step tool `skills` lists them, and `skills({ name })` returns a skill's SKILL.md body and its directory. The step server remembers what it sent in this StepAttempt: asking again returns a one-line reminder, and `reload: true` sends it again after compaction.
- **A missing named skill is said, not failed.** The API checks the Agent's skill names against the Run's Kits' setup skills when it builds the brief and adds `Named skills not installed: ...`; the prompt holds the fallback.
- **Capabilities apply where a Harness has an allowlist.** Claude Code maps them to its tools and Claude in Chrome. pi and Codex ignore them: pi has no web or browser tool and no equivalent for the rest, and Codex has no allowlist flag.
- **The shipped Agents declare what their roles use**, from the operator's skill use and Step transcripts. Steps no longer list the kitman skill; humans still get it through sync.

## Consequences

- A Step's skill listing is a handful of entries, and a skill it never uses costs nothing.
- An older Runner ignores the new brief fields and lists every skill, as before.
- An Agent that extends another and wants its parent's skills must restate them.
- Sync to human harnesses ([ADR-0015](0015-materialize-only-active-kit-skills-by-default.md)) is unchanged.
