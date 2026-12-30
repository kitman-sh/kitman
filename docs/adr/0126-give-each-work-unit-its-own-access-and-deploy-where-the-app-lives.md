# Give each Work Unit its own access, and deploy where the app lives

- Status: Accepted
- Date: 2026-12-23
- Amends: [ADR-0084](0084-reach-a-runs-repository-with-a-credential-kitman-issues.md) (the credential is asked for by Work Unit and purpose, not by RepoBinding), [ADR-0097](0097-keep-runner-settings-in-the-control-plane.md) (a machine's consent to deploys is local too)

## Context

A Runner asks for a git credential by RepoBinding. On GitLab the answer is the connection's OAuth token, which works on every repository its user can reach. An agent Step has no forge access at all, so it cannot read a pipeline or comment.

A deploy runs on the personal Runner of whoever started it, with that machine's environment, from the base branch's script. It needs that person's SSH keys. A Runner that only loses its connection keeps its deploy running while Kitman starts the next attempt.

## Decision

- **Access is asked for by Work Unit and purpose**: `fetch`, `push` or `agent`. Kitman answers only for the repository and purpose the Work Unit holds, with a token for that one repository. Merging, approving, opening, tagging and releasing stay in the control plane.
- **A transfer outside a Work Unit names one RepoBinding the Runner may serve.** `RepositoryFetchAccess` reads it, for the probe of whether the Runner reaches it and the clone it deletes checkpoint refs from. `CheckpointCleanupAccess` pushes to it, only while Kitman lists a settled checkpoint there for that Runner. A removed RepoBinding is read only while it has such a checkpoint. `GitCredential` stays for older Runners alone.
- **One command may use a further repository its config names.** The Runner reports the `repositories` of the Repository Profile it read at the repository's default branch, not at the Run's base branch, which a Run can be given and no merge need have approved, and Kitman records those of the command the Work Unit runs. Each must be bound in the Workspace, served by that Runner, reached by a connection, and not a private Team's other than the Run's. Until the command ends `ForgeAccess` answers for them by name, with a token for that repository alone and never the connection's own. The command must run at a revision merged to the default branch, with that branch's command line, any tags a deploy names merged there too, no `env` its Loop program chose but the Deploy Target, and no warm base or shared package cache, since unmerged code could otherwise use a repository no one approved it for. Agent Steps, checks and Loop programs hold no such record, so Kitman refuses them. A `build` that pushes images with a Registry Connection is held to the same: a merged revision, the default branch's command line, no `env` from its program, and no warm base or shared package cache.
- **A Deploy Target names its Runners.** A deploy Runner stands where the target already trusts it, on the node, in its network or in its cloud, and dials out. It runs no agents. Kitman builds no SSH, SigV4 or metadata feature.
- **Consent has two sides.** The machine itself records which repository and Deploy Target it accepts, and refuses all else, whatever the control plane says.
- **Released code only.** The script runs at the released tag, never at the base branch's head. A tag that no longer names the commit it was released at is refused. For a rollback or rerun, a person, never an agent, may choose a newer released tag to supply the script.
- **A person approves a change to how a target deploys.** Before a target's Secrets are issued, the control plane compares the git hashes of its deploy files at that tag, read from the forge, with those last approved. A difference, an unreadable hash or a first deploy waits for a person, in a full-auto Team too.
- **One deploy at a time.** A Runner ends its deploy by its own clock before the lease can pass to another attempt.

## Consequences

- A Deploy Target that names no Runner deploys as before, so each target moves when its owner names one.
- A Runner with the Docker socket is root on that node. Kitman says so and does not call it sandboxed.
- Hashes say that a deploy file changed, not how. GitHub cuts a comparison's file list at 300, so a diff could miss one.
- Merged application code still runs in production with production's secrets. Review and the release gate protect that, not this.

## Rejected alternatives

- **OIDC for one pool that deploys to several accounts.** It waits until a customer needs it.
- **`protected_paths`.** It reports a change and blocks nothing.
