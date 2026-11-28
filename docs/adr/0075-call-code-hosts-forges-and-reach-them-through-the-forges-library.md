# Call code hosts Forges and reach them through the forges library

- Status: Accepted
- Date: 2026-10-25
- Amends: [ADR-0066](0066-connect-code-hosts-in-one-click.md), which names GitHub and GitLab as the only code hosts

## Context

Kitman supports GitHub and GitLab through its own adapters in `apps/api` and `packages/application`. Each new forge would need another hand-written adapter for repositories, merge or pull requests, review threads, checks, contents and webhooks.

The [`forges`](https://forges.link) library (MIT, TypeScript, no runtime dependencies) gives one API across GitHub, GitHub Enterprise Server, GitLab, Forgejo, Gitea, Gitee, Bitbucket and Azure DevOps, with more providers added experimentally. It calls the hosts "forges". It reports which operations each forge supports, ingests webhook deliveries, and lets new providers be written against a public kit.

## Decision

- **"Forge" replaces "code host" in every name.** CodeHostConnection becomes ForgeConnection, along with ForgeCapability, ForgeContentAccess, ForgeEventIngress, ForgeEventReceipt and ForgeIdentityLink. Routes, tables, API fields, CLI flags and UI copy follow, in one breaking rename with a data migration, as allowed in 0.x.
- **Kitman reaches every forge through `forges`.** Repositories, ChangeRequests and their review threads, checks, contents and webhook ingestion go through its providers. Kitman's own GitHub and GitLab adapters are removed.
- **Kitman keeps what `forges` doesn't own.** Kitman still owns connecting (the GitHub App, GitLab OAuth and access tokens), the encrypted credentials, the routing of verified deliveries to a ForgeConnection and RepoBinding, and its domain terms. A ChangeRequest stays a ChangeRequest, whichever forge calls it a pull or merge request.
- **What a forge can do is asked, not assumed.** A ForgeCapability is effective only when the provider reports the operation as supported for that connection's credential. An unsupported or emulated operation fails closed, the same way a missing grant does.
- **Events arrive by webhook.** Kitman creates the webhooks a connection needs. A forge without webhooks is connected for reading and delivery only, and Kitman doesn't poll it to start Task automation.

## Consequences

- Any forge `forges` supports can be connected with an access token. One-click connecting stays limited to GitHub.com and GitLab.com, where Kitman has an app.
- Fixes and new forges go upstream into `forges` instead of into Kitman.
- `forges` is pre-1.0. Kitman follows its releases and covers the operations it depends on with contract tests against recorded provider responses.

## Not doing

- Polling forges that lack webhooks.
- Exposing `forges`' own vocabulary, such as threads and refs, in Kitman's domain.
