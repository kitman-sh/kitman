# Give Teams the pieces for release flows, and let each compose its own

- Status: Accepted
- Date: 2026-11-22
- Amends: the [Release Trigger](../../CONTEXT.md#release-trigger) as KIT-265 built it (the trigger only says when Release runs, and the version read from a Project's name becomes one Version Scheme among others)

## Context

Under a `milestone` or `project` Release Trigger, Shepherd merges each Task's ChangeRequest to the base branch and starts no Release. That holds nothing back: a Release tags the base branch, so it ships every ChangeRequest merged since the last tag. In Kitman's own Team each `0.10.x` Release on merge ships the `0.11.0` Project's merged work before its Milestone closes, and `0.11.0-rc.1` is a name, not a gate.

A first design made Kitman hold a Project's work on a branch named after it, cut candidates from it and land it at the Project's close. That is one team's flow. Kitman's users run release branches, git-flow, trunk with flags and maintenance lines, and name their Projects anything.

## Decision

Kitman ships pieces, and a Team composes its flow from them, in settings with no code, or in its own Kit. Kitman decides no branch names, no version scheme and no flow. Unset, everything is as today. Kitman ships the common flows built from the pieces, and a Team's own flow needs no change to Kitman: it is just code.

1. **Three questions, three primitives.**
   - Where work merges: a target branch, set on a Project, a Milestone or a Task, over the repository's default (KIT-383, KIT-401).
   - When Release runs: the Release Trigger. It decides that and nothing else; it holds no work back and picks no branch or version. `manual` is added, under which Release runs only when a person, a Schedule or a Loop starts it (KIT-423).
   - What a Release does: its Inputs, which a Team sets as Input Defaults, for example a `deployTarget` for a Milestone (KIT-392).
2. **A version comes from a Version Scheme a Team picks.** A scheme says what the previous version is and what the next one is. Kitman ships the common ones:
   - Semver read from the tags reachable from what is tagged (KIT-386, KIT-422).
   - The Project's name as its version, with a candidate (`-rc.N`) per Milestone and the version itself at the Project's close, as Kitman's own Team releases today (KIT-380).
   - CalVer, a calendar version.

   Unset, each Release versions as today: the next tag under the `merge` trigger, the Project's name when `release.due` starts the Run, and no version when that Project is not named by one. The Tasks that build the schemes name them and their settings.

   How far a version bumps is a **Bump Policy**, chosen the same way. Kitman ships: by Task Outcome, by Conventional Commits, by label, and fixed. A Team picks a scheme and a policy with an Input Default (KIT-392); a Kit adds its own scheme or policy as a Layer (decision 8).

3. **Releases and deploys are records.** A Release's contents are read from the repository: the ChangeRequests that merged as commits between the previous version and this one (KIT-415, KIT-414, KIT-391). A deploy is recorded against a Deploy Target (KIT-398). Views and rules read the records.
4. **One safety rule, checked on facts.** A deploy that would take away work its Deploy Target runs asks first. That covers a tag cut from a side branch, without a rule about names (KIT-388).
5. **Approval follows the work.** A revision made by merging an approved ChangeRequest onto an approved revision is approved, so a branch of approved work is not reviewed again (KIT-384).
6. **Loops are small and compose.** Land, Deploy, Backport and Revert are Loops of their own, built of the Steps Shepherd is built of. Release calls the ones it needs (KIT-420, KIT-388, KIT-402, KIT-403, KIT-387).
7. **Kitman says what it alone knows, as Events.** `release.due` says what closed and where its work is: the Project, the closed Milestone, whether it closes the Project, the repository and the Tasks it ships. `release.published` and `deploy.finished` follow the records. Two more say that a target branch has work nothing delivers, or conflicts (KIT-393).
8. **Every choice is a service a Kit can replace.** Each Step, Version Scheme and Bump Policy is a typed Effect service with a Layer. Settings choose among the shipped implementations; code adds new ones, replaces one, or puts a Step of its own between two. Where Kitman ships one implementation of a choice, it is still a service, so a second needs no change to Kitman.

### Deploy Target, not environment

Where a Release goes is a **Deploy Target**. "Environment" already means where an agent or a project runs ([AgentEnvironment](../../CONTEXT.md#agentenvironment), [DevelopmentEnvironment](../../CONTEXT.md#developmentenvironment)), and "deploy" in the CLI means [Kit Deploy](../../CONTEXT.md#kit-deploy). Deploy Target is the word Release's `deployTarget` Input uses today, so it names the place without taking either word from what it already means.

### KIT-380's open questions this settles

1. **What a non-merge Release Trigger is for.** It says when Release runs and holds nothing back; where a Project's work merges is its own setting (this ADR, decision 1; KIT-383).
2. **Which tag a Release proposes once a prerelease exists.** The next one the Team's Version Scheme gives, by the `versions` Step (decision 2; KIT-386).
3. **Whether a release candidate deploys like a release.** A Team chooses, and a deploy that would take live work away asks first (decision 4; KIT-388).
4. **How a Run shows the fallback** when a Task in no Project releases on merge under a `milestone` or `project` trigger. The Run keeps the trigger and layer that were set and adds why it released on merge (KIT-380).

## Rejected alternatives

- **Kitman holds a Project on a release branch by itself.** One flow, built in.
- **Hold the whole repository until the Milestone closes.** It stops hotfixes and every Task outside the Project.
- **Feature flags.** Code each change must write; Kitman cannot enforce them. A Team may still use them.
- **One version scheme for everyone.** Semver from tags alone drops the Project-named flow Kitman's own Team uses; the Project's name alone (KIT-265) ties a naming habit to releasing. Both ship, as schemes.
- **Typed release settings beside the trigger.** They would put a Kit's Input names into the platform, and a forked Release would not get them.
- **Never deploy a prerelease to production.** A rule about names. The danger is deploying something that lacks what is live, whatever it is called.

## Consequences

- A Team that wants held work sets it up; a guide shows how (KIT-389).
- Out of the box a non-merge trigger still only batches Releases.
- A long-lived branch drifts, and an agent settles its conflicts.
- Task done means merged, not released, until a Team maps `released` (KIT-421).
- The [Release Trigger](../../CONTEXT.md#release-trigger) glossary entry changes as the Tasks above land: the version read from a Project's name moves into the Version Scheme that reads it (KIT-380, KIT-422), and KIT-423 adds `manual`.
- Deploy Target, Version Scheme and Bump Policy get their glossary entries with the Tasks that build them: Deploy Target with KIT-398, Version Scheme and Bump Policy with KIT-386 and KIT-422.
