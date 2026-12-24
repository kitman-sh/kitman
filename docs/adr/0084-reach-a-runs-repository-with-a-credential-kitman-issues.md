# Reach a Run's repository with a credential Kitman issues

- Status: Accepted
- Amended by: [ADR-0126](0126-give-each-work-unit-its-own-access-and-deploy-where-the-app-lives.md) (the credential is asked for by Work Unit and purpose)
- Date: 2026-11-03
- Amends: [ADR-0077](0077-split-the-runner-rpc-into-replica-journal-and-capability-groups.md) (the replica group gains `GitCredential`, additively)

## Context

A Runner clones, fetches and pushes a RepoBinding's repository itself. It used the URL `kitman init` saved, which is the creator's own remote and often an SSH URL, and authenticated with whatever git auth its machine had. Kitman holds the Workspace's ForgeConnection credential but never gave it to a Runner.

So a Run worked only on a Runner that had the creator's kind of access. On 2026-11-03 a Plan Run failed at its first Step with `Permission denied (publickey)`: the Runner had been started without an SSH agent. A Runner on another machine, a shared Runner or a container would fail the same way.

## Decision

- **Kitman issues the credential.** Before each git transfer, the Runner asks `GitCredential` for the RepoBinding. Kitman answers from the Workspace's connected ForgeConnection for that forge and host: a GitHub installation token as `x-access-token`, or a GitLab access token as `oauth2`. It answers only for a binding in the Runner's Workspace, and for a Team's binding only to a Runner that serves that Team.
- **Over HTTPS, for one process.** With a credential, the Runner reaches `https://<host>/<owner>/<name>.git`. The credential is an `Authorization` header that git applies to that host only, set in the environment of the one git process (`GIT_CONFIG_COUNT`). It never goes into argv, a URL, git config on disk, or anything the agent's sandbox sees. An existing clone moves to the HTTPS URL. Such a transfer reads no global git config, since a developer's `url.<ssh>.insteadOf https://…` would rewrite it back to SSH without the credential. System config and proxy variables still apply.
- **Asked for each transfer.** A Step can outlive a token. GitHub's installation tokens last an hour, and Kitman keeps each one until five minutes before it expires.
- **No connection, no change.** Without a ForgeConnection, or if Kitman can't be reached, the Runner falls back to its own git auth with the binding's saved URL, as before. Git never prompts.

## Consequences

- Any Runner can work on a connected repository with no git setup of its own.
- A GitLab OAuth token works for every repository its user can reach, not just the one Run's repository, for as long as it lives. It stays on the Runner host, outside the sandbox. A repository-scoped GitLab token (a project or group access token) would narrow this.
- The HTTPS URL is assumed to follow the binding's host, owner and name, which `repositoryUrl` already assumes. A self-managed forge served under a path prefix would need its connection's base URL.

## Not doing

- Handing the credential to the agent. The agent's Steps push through the Runner.
- Requiring every Runner to be set up with SSH keys or a credential helper.
