# Reuse the proof a tree landed on

- Status: Accepted
- Date: 2026-12-24
- Task: KIT-1459

## Context

Conductor checks a train or a head before it lands. Release then gated the merged revision, which is usually the same git tree, and ran every check on a Runner again. Evidence was already kept by tree, but three things defeated it. A check that reads the target ran at every verify. A pass on the forge's own CI was no evidence at all. And a landing runs only the pipeline, so the repository's other checks had none at that tree.

## Decision

**A pass is keyed by what it depends on**: the tree, the check's definition (name, command, directory, and the setup of its checkout), and, for a check that reads the target, the target's head. The Runner resolves that head before any check runs. If the target moves meanwhile, the evidence is filed under the older head and is only ever reused too little.

**A pass proves a tree to a gate for 24 hours.** Older ones run again and the new result replaces them, a failure too. An `inner` verify keeps reusing them, because it only looks for what a change broke. A baseline's do not expire.

**A pipeline that passed on a tree proves the repository's checks there**, for a `verify` that asks with `reuseProof`. This is the rule Conductor lands by ([ADR-0130](0130-land-changerequests-from-a-line-with-conductor.md)): where the forge runs CI its pipeline decides, and where it runs none the repository's `pipeline` checks do. Never covered are checks that read the target, checks an agent named, and a check whose own failure at the tree stands.

**The forge's word is read, not remembered.** Kitman offers the Runner the commits whose pipeline it heard pass in the last 24 hours. The Runner, which has the repository, says which of them have the tree it is about to verify. Kitman then reads that commit's checks on the forge, because GitHub reports a pass for each suite, and only a commit whose every check passed or was skipped, with none failed, counts.

**A check that runs again does not take back its pass.** GitHub's merge queue passes a commit, and the target's `push` CI then starts on that same commit, just as the Release does. So of the checks with one name, from one app, on the commit, a pass counts while another run of it is still going or was canceled. A run that failed takes the pass back, and a name that has not passed yet leaves the commit unproven. This is only what a gate reuses: Conductor still waits for every running check before it lands.

The result names the pipeline in `proof` and leaves the covered checks out of `checks`. No evidence is written for a check that did not run.

## Consequences

- A Release of a tree that just landed runs only the checks that read the target, and none when its head has not moved since they ran.
- The forge cannot be read, the commit cannot be fetched, or the Runner is from before this: the checks run, as they did.
- A repository whose pipeline does not cover its other checks releases without them running at the merged tree. Such a repository forks the gate and leaves `reuseProof` out, or makes the missing checks part of the pipeline.
- A squash or a rebase keeps the tree, so the proof survives it. A merge onto a target that had moved does not.

## Not doing

- Evidence rows for the forge's jobs: their names and commands are not the repository's checks, and a row would claim a command ran.
- A setting for the 24 hours: no repository has needed another number.
- Reuse by default in every `verify`: a Loop that asks for every check gets every check.
