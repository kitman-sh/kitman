# Hold a GitLab agent to plain comments in Egress

- Status: Accepted
- Date: 2026-12-30
- Amends: [ADR-0090](0090-give-a-step-secret-references-and-swap-the-values-outside-its-sandbox.md) (a request body is read, though never changed, for one kind of reference)

## Context

An agent in an Environment reads its repository's forge and comments there, and may not push, open, approve or merge. On GitHub its token's permissions say exactly that. On GitLab commenting needs `create_work_item`, and GitLab runs a comment's quick actions, such as `/approve` and `/merge`, with the rights of the token's user, whatever the token itself may do. This is from GitLab's source and was not tried on a real GitLab.

## Decision

- **A reference may have a `use`.** With `gitlab_agent`, Egress swaps it only in a request that reads, fetches with git, or adds a comment to an issue or merge request, and refuses any other.
- **Nothing that answers with another credential is reached.** GitLab answers a Git LFS batch with a token of the user's that these rules do not hold, and `/jwt/auth` with one for its registry. So a read is of the REST API or of git's refs, and there is no Git LFS. This too is from GitLab's source or documentation, not tried.
- **A comment is JSON with a `body` and nothing else**, up to 1 MiB, and no line of it starts with a slash. Egress reads the body to decide, and refuses one it cannot read.
- **An Egress that does not know a `use` is given no such reference**, since it would swap it in any request.

## Considered options

- No commenting on GitLab, by a token without `create_work_item`: sure and simple, but an agent could not answer on its own merge request there.
- Refusing GitLab's quick actions by name: GitLab adds new ones, so the list would fall behind.
- A GitLab user that may neither approve nor merge: each customer would have to make one.

## Consequences

- A comment with a path such as `/tmp` at the start of a line is refused, also in a code block. The refusal says why.
- Git LFS files that an agent's git fetches stay pointers, as `GIT_LFS_SKIP_SMUDGE` has it, so that a checkout does not fail.
- An agent cannot start or answer a discussion, create an issue or call GraphQL there.
